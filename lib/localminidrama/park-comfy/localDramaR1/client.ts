import "server-only";

import { createHash } from "node:crypto";

import {
  LOCAL_DRAMA_R1_CONTRACT_DOCUMENT_SHA256,
  assertLocalDramaR1ContractDocumentSha256,
  isLocalDramaR1Operation,
  type LocalDramaR1Operation,
} from "./contract";
import { LocalDramaR1Error, isLocalDramaR1ContractErrorCode } from "./errors";
import type {
  LocalDramaR1ArtifactMetadata,
  LocalDramaR1ArtifactResponse,
  LocalDramaR1Capability,
  LocalDramaR1Job,
  LocalDramaR1Port,
  LocalDramaR1PreparedContext,
  LocalDramaR1Range,
  LocalDramaR1VerifiedContent,
} from "./types";
import {
  parseLocalDramaR1ArtifactResponse,
  parseLocalDramaR1Capability,
  parseLocalDramaR1ErrorBody,
  parseLocalDramaR1Job,
  parseLocalDramaR1PreparedContext,
} from "./validate";

const LOOPBACK_HOSTNAMES = new Set([
  "127.0.0.1",
  "::1",
  "0:0:0:0:0:0:0:1",
  "localhost",
]);

const DEFAULT_MAX_JSON_BYTES = 64 * 1024;
const DEFAULT_MAX_CONTENT_BYTES = 256 * 1024 * 1024;
const MIN_BEARER_LENGTH = 32;
const MAX_BEARER_LENGTH = 512;
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
const ETAG_PATTERN = /^"([0-9a-f]{64})"$/;
const CONTENT_RANGE_PATTERN = /^bytes (\d+)-(\d+)\/(\d+)$/;

export type LocalDramaR1Fetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export type LocalDramaR1HttpClientOptions = {
  /** Explicit loopback origin, e.g. `http://<loopback>:<port>`. No default. */
  readonly endpoint: string;
  /** Fresh private Bearer token per request. No default or baked token. */
  readonly auth: () => string | Promise<string>;
  readonly fetchImpl?: LocalDramaR1Fetch;
  readonly maxJsonBytes?: number;
  readonly maxContentBytes?: number;
  /** Optional explicit pin check; must equal the frozen document hash. */
  readonly contractDocumentSha256?: string;
};

type NormalizedEndpoint = {
  readonly origin: string;
  readonly protocol: "http:" | "https:";
};

function normalizeEndpoint(endpoint: unknown): NormalizedEndpoint {
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    throw new LocalDramaR1Error("endpoint_invalid", {
      message: "A local-drama-r1 loopback endpoint is required.",
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new LocalDramaR1Error("endpoint_invalid", {
      message: "The local-drama-r1 endpoint is not a valid URL.",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LocalDramaR1Error("endpoint_invalid");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new LocalDramaR1Error("endpoint_invalid");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new LocalDramaR1Error("endpoint_invalid", {
      message: "The endpoint must be an origin without a path.",
    });
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(hostname)) {
    throw new LocalDramaR1Error("endpoint_not_loopback", {
      message: "The local-drama-r1 endpoint must be loopback.",
    });
  }
  return { origin: parsed.origin, protocol: parsed.protocol };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const body = response.body;
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const value = next.value;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new LocalDramaR1Error("response_too_large", {
          message: "The local-drama-r1 response exceeded its bounded size.",
        });
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // The stream is already settled or cancelled.
    }
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function parseIntegerHeader(value: string | null, label: string): number {
  if (value === null || !/^\d{1,15}$/.test(value)) {
    throw new LocalDramaR1Error("content_integrity", {
      message: `The local-drama-r1 ${label} header is invalid.`,
    });
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new LocalDramaR1Error("content_integrity", {
      message: `The local-drama-r1 ${label} header is invalid.`,
    });
  }
  return parsed;
}

function parseEtag(value: string | null): string {
  const match = value === null ? null : ETAG_PATTERN.exec(value);
  if (match === null || match[1] === undefined) {
    throw new LocalDramaR1Error("content_integrity", {
      message: "The local-drama-r1 ETag is not a quoted SHA-256.",
    });
  }
  return match[1];
}

function assertVideoMime(value: string | null): void {
  const mime = (value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime !== "video/mp4") {
    throw new LocalDramaR1Error("content_integrity", {
      message: "The local-drama-r1 content type is not video/mp4.",
    });
  }
}

function requestIdSegment(requestId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(requestId)) {
    throw new LocalDramaR1Error("invalid_request", {
      message: "The local-drama-r1 request id is invalid.",
    });
  }
  return encodeURIComponent(requestId);
}

function contextSegment(contextId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(contextId)) {
    throw new LocalDramaR1Error("invalid_request", {
      message: "The local-drama-r1 context id is invalid.",
    });
  }
  return encodeURIComponent(contextId);
}

/**
 * Typed server-only `local-drama-r1` HTTP client.
 *
 * There is no built-in endpoint or token, no baked provider port, no redirect
 * following, no fixture and no default project. Every request independently
 * authenticates with a fresh Bearer token supplied by the injected callback.
 */
export class LocalDramaR1HttpClient implements LocalDramaR1Port {
  private readonly origin: string;
  private readonly protocol: "http:" | "https:";
  private readonly auth: () => string | Promise<string>;
  private readonly fetchImpl: LocalDramaR1Fetch;
  private readonly maxJsonBytes: number;
  private readonly maxContentBytes: number;

  constructor(options: LocalDramaR1HttpClientOptions) {
    const endpoint = normalizeEndpoint(options.endpoint);
    if (options.contractDocumentSha256 !== undefined) {
      assertLocalDramaR1ContractDocumentSha256(
        options.contractDocumentSha256,
      );
    }
    if (typeof options.auth !== "function") {
      throw new LocalDramaR1Error("auth_invalid", {
        message: "An injected Bearer callback is required.",
      });
    }
    this.origin = endpoint.origin;
    this.protocol = endpoint.protocol;
    this.auth = options.auth;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxJsonBytes = options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES;
    this.maxContentBytes =
      options.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES;
  }

  /** Read-only diagnostic; never includes the endpoint or a token. */
  readonly contractDocumentSha256 =
    LOCAL_DRAMA_R1_CONTRACT_DOCUMENT_SHA256;

  private async authorization(): Promise<string> {
    const token = await this.auth();
    if (
      typeof token !== "string" ||
      token.length < MIN_BEARER_LENGTH ||
      token.length > MAX_BEARER_LENGTH ||
      CONTROL_OR_SPACE.test(token)
    ) {
      throw new LocalDramaR1Error("auth_invalid", {
        message: "The injected Bearer token is invalid.",
      });
    }
    return `Bearer ${token}`;
  }

  private async requestJson(
    path: string,
    init: RequestInit,
  ): Promise<unknown> {
    const authorization = await this.authorization();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.origin}${path}`, {
        ...init,
        redirect: "manual",
        cache: "no-store",
        headers: {
          accept: "application/json",
          authorization,
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
      });
    } catch {
      throw new LocalDramaR1Error("transport_unavailable", {
        message: "The local-drama-r1 host is unreachable.",
      });
    }
    this.rejectRedirect(response);
    const bytes = await readBoundedBytes(response, this.maxJsonBytes);
    const text = new TextDecoder().decode(bytes);
    if (response.status === 200) {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new LocalDramaR1Error("response_invalid", {
          message: "The local-drama-r1 success body is not naked JSON.",
        });
      }
    }
    throw this.errorFromBody(response.status, text);
  }

  private rejectRedirect(response: Response): void {
    if (
      response.type === "opaqueredirect" ||
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    ) {
      throw new LocalDramaR1Error("redirect_rejected", {
        message: "The local-drama-r1 transport rejects redirects.",
      });
    }
  }

  private errorFromBody(status: number, text: string): LocalDramaR1Error {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return new LocalDramaR1Error("response_invalid", {
        message: "The local-drama-r1 error body is not JSON.",
        status,
      });
    }
    let body: { code: string; message: string };
    try {
      body = parseLocalDramaR1ErrorBody(parsed);
    } catch {
      return new LocalDramaR1Error("response_invalid", {
        message: "The local-drama-r1 error body is invalid.",
        status,
      });
    }
    return new LocalDramaR1Error(
      isLocalDramaR1ContractErrorCode(body.code)
        ? body.code
        : "response_invalid",
      { message: body.message, status },
    );
  }

  async capability(): Promise<LocalDramaR1Capability> {
    const raw = await this.requestJson("/v1/drama/capabilities", {
      method: "GET",
    });
    return parseLocalDramaR1Capability(raw);
  }

  async prepareContext(input: {
    registrationId: string;
    sourceContextId: string;
  }): Promise<LocalDramaR1PreparedContext> {
    const body = JSON.stringify({
      registrationId: input.registrationId,
      sourceContextId: input.sourceContextId,
    });
    const raw = await this.requestJson("/v1/drama/contexts", {
      method: "POST",
      body,
    });
    return parseLocalDramaR1PreparedContext(raw);
  }

  async createRequest(input: {
    contextId: string;
    requestId: string;
    operation: LocalDramaR1Operation;
  }): Promise<LocalDramaR1Job> {
    if (!isLocalDramaR1Operation(input.operation)) {
      throw new LocalDramaR1Error("invalid_operation");
    }
    const body = JSON.stringify({
      contextId: input.contextId,
      requestId: input.requestId,
      operation: input.operation,
    });
    const raw = await this.requestJson("/v1/drama/jobs", {
      method: "POST",
      body,
    });
    return parseLocalDramaR1Job(raw);
  }

  async queryRequest(input: {
    contextId: string;
    requestId: string;
  }): Promise<LocalDramaR1Job> {
    const path = `/v1/drama/requests/${requestIdSegment(
      input.requestId,
    )}?contextId=${contextSegment(input.contextId)}`;
    const raw = await this.requestJson(path, { method: "GET" });
    return parseLocalDramaR1Job(raw);
  }

  async getArtifact(input: {
    contextId: string;
    requestId: string;
  }): Promise<LocalDramaR1ArtifactResponse> {
    const path = `/v1/drama/requests/${requestIdSegment(
      input.requestId,
    )}/artifact?contextId=${contextSegment(input.contextId)}`;
    const raw = await this.requestJson(path, { method: "GET" });
    return parseLocalDramaR1ArtifactResponse(raw);
  }

  private expectedContentPath(
    requestId: string,
    contextId: string,
  ): { pathname: string; contextId: string } {
    return {
      pathname: `/v1/drama/requests/${requestIdSegment(
        requestId,
      )}/artifact/content`,
      contextId: contextSegment(contextId),
    };
  }

  private assertSameOriginContentUrl(input: {
    url: string;
    requestId: string;
    contextId: string;
  }): URL {
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      throw new LocalDramaR1Error("content_integrity", {
        message: "The local-drama-r1 artifact URL is invalid.",
      });
    }
    const expected = this.expectedContentPath(input.requestId, input.contextId);
    const keys = [...parsed.searchParams.keys()];
    if (
      parsed.origin !== this.origin ||
      parsed.protocol !== this.protocol ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      parsed.pathname !== expected.pathname ||
      keys.length !== 1 ||
      keys[0] !== "contextId" ||
      parsed.searchParams.get("contextId") !== input.contextId
    ) {
      throw new LocalDramaR1Error("content_integrity", {
        message: "The local-drama-r1 artifact URL is not the same-origin content URL.",
      });
    }
    return parsed;
  }

  private rangeHeader(range: LocalDramaR1Range): string {
    if (range.suffix !== undefined) {
      if (
        range.start !== undefined ||
        range.end !== undefined ||
        !Number.isSafeInteger(range.suffix) ||
        range.suffix <= 0
      ) {
        throw new LocalDramaR1Error("invalid_range");
      }
      return `bytes=-${range.suffix}`;
    }
    if (!Number.isSafeInteger(range.start) || (range.start ?? -1) < 0) {
      throw new LocalDramaR1Error("invalid_range");
    }
    if (
      range.end !== undefined &&
      (!Number.isSafeInteger(range.end) || range.end < (range.start ?? 0))
    ) {
      throw new LocalDramaR1Error("invalid_range");
    }
    return `bytes=${range.start}-${range.end ?? ""}`;
  }

  async downloadContent(input: {
    contextId: string;
    requestId: string;
    metadata: LocalDramaR1ArtifactMetadata;
    range?: LocalDramaR1Range;
  }): Promise<LocalDramaR1VerifiedContent> {
    const target = this.assertSameOriginContentUrl({
      url: input.metadata.url,
      requestId: input.requestId,
      contextId: input.contextId,
    });
    const authorization = await this.authorization();
    const rangeHeader =
      input.range === undefined ? undefined : this.rangeHeader(input.range);
    let response: Response;
    try {
      response = await this.fetchImpl(target.href, {
        method: "GET",
        redirect: "manual",
        cache: "no-store",
        headers: {
          accept: "video/mp4",
          authorization,
          ...(rangeHeader === undefined ? {} : { range: rangeHeader }),
        },
      });
    } catch {
      throw new LocalDramaR1Error("transport_unavailable", {
        message: "The local-drama-r1 host is unreachable.",
      });
    }
    this.rejectRedirect(response);
    if (response.status !== 200 && response.status !== 206) {
      const bytes = await readBoundedBytes(response, this.maxJsonBytes);
      throw this.errorFromBody(response.status, new TextDecoder().decode(bytes));
    }
    assertVideoMime(response.headers.get("content-type"));
    const etagSha256 = parseEtag(response.headers.get("etag"));
    const contentLength = parseIntegerHeader(
      response.headers.get("content-length"),
      "Content-Length",
    );
    const totalBytes = input.metadata.bytes;

    if (response.status === 200) {
      if (rangeHeader !== undefined) {
        throw new LocalDramaR1Error("content_range_invalid", {
          message: "The host ignored the requested Range.",
        });
      }
      const bytes = await readBoundedBytes(
        response,
        Math.min(this.maxContentBytes, totalBytes + 1),
      );
      if (bytes.byteLength !== totalBytes || contentLength !== bytes.byteLength) {
        throw new LocalDramaR1Error("content_integrity", {
          message: "The local-drama-r1 content length does not match metadata.",
        });
      }
      const sha256 = sha256Hex(bytes);
      if (
        sha256 !== input.metadata.sha256 ||
        etagSha256 !== input.metadata.sha256
      ) {
        throw new LocalDramaR1Error("content_integrity", {
          message: "The local-drama-r1 content hash does not match metadata.",
        });
      }
      return Object.freeze({
        bytes,
        sha256,
        etagSha256,
        mime: "video/mp4" as const,
        totalBytes,
        partial: false,
        status: 200 as const,
      });
    }

    if (rangeHeader === undefined) {
      throw new LocalDramaR1Error("content_range_invalid", {
        message: "The host returned 206 without a requested Range.",
      });
    }
    const contentRange = response.headers.get("content-range");
    const match = contentRange === null ? null : CONTENT_RANGE_PATTERN.exec(contentRange);
    if (match === null) {
      throw new LocalDramaR1Error("content_range_invalid", {
        message: "The local-drama-r1 Content-Range is invalid.",
      });
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = Number(match[3]);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      !Number.isSafeInteger(total) ||
      start < 0 ||
      end < start ||
      end >= total ||
      total !== totalBytes
    ) {
      throw new LocalDramaR1Error("content_range_invalid", {
        message: "The local-drama-r1 Content-Range does not match the artifact.",
      });
    }
    const expectedLength = end - start + 1;
    if (etagSha256 !== input.metadata.sha256) {
      throw new LocalDramaR1Error("content_integrity", {
        message: "The local-drama-r1 ETag does not match the artifact hash.",
      });
    }
    if (
      input.range !== undefined &&
      !this.rangeMatches(input.range, { start, end, total })
    ) {
      throw new LocalDramaR1Error("content_range_invalid", {
        message: "The local-drama-r1 Content-Range does not match the requested range.",
      });
    }
    const bytes = await readBoundedBytes(
      response,
      Math.min(this.maxContentBytes, expectedLength + 1),
    );
    if (contentLength !== expectedLength || bytes.byteLength !== expectedLength) {
      throw new LocalDramaR1Error("content_integrity", {
        message: "The local-drama-r1 partial content length is invalid.",
      });
    }
    const coversWhole = start === 0 && end === total - 1;
    if (coversWhole && sha256Hex(bytes) !== input.metadata.sha256) {
      throw new LocalDramaR1Error("content_integrity", {
        message: "The local-drama-r1 full-range content hash does not match.",
      });
    }
    return Object.freeze({
      bytes,
      sha256: coversWhole ? sha256Hex(bytes) : null,
      etagSha256,
      mime: "video/mp4" as const,
      totalBytes,
      partial: !coversWhole,
      status: 206 as const,
      ...(contentRange === null ? {} : { contentRange }),
    });
  }

  private rangeMatches(
    requested: LocalDramaR1Range,
    actual: { start: number; end: number; total: number },
  ): boolean {
    const length = actual.end - actual.start + 1;
    if (requested.suffix !== undefined) {
      return (
        actual.end === actual.total - 1 &&
        length === Math.min(requested.suffix, actual.total)
      );
    }
    if (requested.start !== actual.start) return false;
    if (requested.end !== undefined) return requested.end === actual.end;
    return actual.end === actual.total - 1;
  }
}

export function createLocalDramaR1HttpClient(
  options: LocalDramaR1HttpClientOptions,
): LocalDramaR1HttpClient {
  return new LocalDramaR1HttpClient(options);
}
