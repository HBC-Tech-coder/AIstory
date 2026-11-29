import "server-only";

import {
  LOCAL_DRAMA_IMPORT_CONTRACT,
  LOCAL_DRAMA_IMPORT_LIMITS,
  LOCAL_DRAMA_IMPORT_PATHS,
  LOCAL_DRAMA_IMPORT_REQUEST_ID,
  LOCAL_DRAMA_HOST_SAFE_ID,
  LOCAL_DRAMA_IMPORT_SHA256,
  LOCAL_DRAMA_IMPORT_CONTROL,
} from "./contract";
import {
  LocalDramaImportError,
  isLocalDramaImportContractErrorCode,
} from "./errors";
import type {
  LocalDramaContextSnapshot,
  LocalDramaImportChunkResponse,
  LocalDramaImportCreateInput,
  LocalDramaImportCreateUploadInput,
  LocalDramaImportPort,
  LocalDramaImportResult,
  LocalDramaImportUploadResponse,
} from "./types";
import {
  parseLocalDramaContextSnapshot,
  parseLocalDramaImportChunkResponse,
  parseLocalDramaImportErrorBody,
  parseLocalDramaImportResult,
  parseLocalDramaImportUploadResponse,
} from "./validate";

const LOOPBACK_HOSTNAMES = new Set([
  "127.0.0.1",
  "::1",
  "0:0:0:0:0:0:0:1",
  "localhost",
]);

const DEFAULT_MAX_JSON_BYTES = LOCAL_DRAMA_IMPORT_LIMITS.jsonEnvelopeBytes;
const MIN_BEARER_LENGTH = 32;
const MAX_BEARER_LENGTH = 512;

export type LocalDramaImportFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export type LocalDramaImportHttpClientOptions = {
  /** Explicit loopback origin, e.g. `http://<loopback>:<port>`. No default. */
  readonly endpoint: string;
  /** Fresh private Bearer token per request. No default or baked token. */
  readonly auth: () => string | Promise<string>;
  readonly fetchImpl?: LocalDramaImportFetch;
  readonly maxJsonBytes?: number;
  readonly maxChunkBytes?: number;
};

type NormalizedEndpoint = {
  readonly origin: string;
  readonly protocol: "http:" | "https:";
};

function normalizeEndpoint(endpoint: unknown): NormalizedEndpoint {
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    throw new LocalDramaImportError("endpoint_invalid", {
      message: "A local-drama-import-r1 loopback endpoint is required.",
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new LocalDramaImportError("endpoint_invalid", {
      message: "The local-drama-import-r1 endpoint is not a valid URL.",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LocalDramaImportError("endpoint_invalid");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new LocalDramaImportError("endpoint_invalid");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new LocalDramaImportError("endpoint_invalid", {
      message: "The endpoint must be an origin without a path.",
    });
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(hostname)) {
    throw new LocalDramaImportError("endpoint_not_loopback", {
      message: "The local-drama-import-r1 endpoint must be loopback.",
    });
  }
  return { origin: parsed.origin, protocol: parsed.protocol };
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
        throw new LocalDramaImportError("response_too_large", {
          message: "The local-drama-import-r1 response exceeded its bounded size.",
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

function requestIdSegment(requestId: unknown): string {
  if (
    typeof requestId !== "string" ||
    !LOCAL_DRAMA_IMPORT_REQUEST_ID.test(requestId)
  ) {
    throw new LocalDramaImportError("request_invalid", {
      message: "The local-drama-import-r1 request id is invalid.",
    });
  }
  return encodeURIComponent(requestId);
}

function boundedIdSegment(value: unknown, label: string): string {
  if (typeof value !== "string" || !LOCAL_DRAMA_HOST_SAFE_ID.test(value)) {
    throw new LocalDramaImportError("request_invalid", {
      message: `The local-drama-import-r1 ${label} is invalid.`,
    });
  }
  return encodeURIComponent(value);
}

/**
 * Typed server-only `local-drama-import-r1` + `local-drama-context-snapshot-r2`
 * HTTP client.
 *
 * There is no built-in endpoint or token, no redirect following, no Cookie or
 * Origin header and no default project. Every request independently
 * authenticates with a fresh Bearer token supplied by the injected callback.
 */
export class LocalDramaImportHttpClient implements LocalDramaImportPort {
  private readonly origin: string;
  private readonly auth: () => string | Promise<string>;
  private readonly fetchImpl: LocalDramaImportFetch;
  private readonly maxJsonBytes: number;
  private readonly maxChunkBytes: number;

  constructor(options: LocalDramaImportHttpClientOptions) {
    const endpoint = normalizeEndpoint(options.endpoint);
    if (typeof options.auth !== "function") {
      throw new LocalDramaImportError("auth_invalid", {
        message: "An injected Bearer callback is required.",
      });
    }
    this.origin = endpoint.origin;
    this.auth = options.auth;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxJsonBytes = options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES;
    this.maxChunkBytes =
      options.maxChunkBytes ?? LOCAL_DRAMA_IMPORT_LIMITS.rawChunkBytes;
  }

  readonly contract = LOCAL_DRAMA_IMPORT_CONTRACT;

  private async authorization(): Promise<string> {
    const token = await this.auth();
    if (
      typeof token !== "string" ||
      token.length < MIN_BEARER_LENGTH ||
      token.length > MAX_BEARER_LENGTH ||
      LOCAL_DRAMA_IMPORT_CONTROL.test(token) ||
      /\s/.test(token)
    ) {
      throw new LocalDramaImportError("auth_invalid", {
        message: "The injected Bearer token is invalid.",
      });
    }
    return `Bearer ${token}`;
  }

  private async requestJson(path: string, init: RequestInit): Promise<unknown> {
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
      throw new LocalDramaImportError("transport_unavailable", {
        message: "The local-drama-import-r1 host is unreachable.",
      });
    }
    this.rejectRedirect(response);
    const bytes = await readBoundedBytes(response, this.maxJsonBytes);
    const text = new TextDecoder().decode(bytes);
    if (response.status === 200) {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new LocalDramaImportError("response_invalid", {
          message: "The local-drama-import-r1 success body is not naked JSON.",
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
      throw new LocalDramaImportError("redirect_rejected", {
        message: "The local-drama-import-r1 transport rejects redirects.",
      });
    }
  }

  private errorFromBody(status: number, text: string): LocalDramaImportError {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return new LocalDramaImportError("response_invalid", {
        message: "The local-drama-import-r1 error body is not JSON.",
        status,
      });
    }
    let body: { code: string; message: string };
    try {
      body = parseLocalDramaImportErrorBody(parsed);
    } catch {
      return new LocalDramaImportError("response_invalid", {
        message: "The local-drama-import-r1 error body is invalid.",
        status,
      });
    }
    return new LocalDramaImportError(
      isLocalDramaImportContractErrorCode(body.code)
        ? body.code
        : "response_invalid",
      { message: body.message, status },
    );
  }

  private validateUploadInput(input: LocalDramaImportCreateUploadInput): void {
    if (typeof input !== "object" || input === null) {
      throw new LocalDramaImportError("request_invalid");
    }
    requestIdSegment(input.requestId);
    boundedIdSegment(input.externalProjectId, "external project id");
    if (
      typeof input.filename !== "string" ||
      input.filename.length < 1 ||
      input.filename.length > LOCAL_DRAMA_IMPORT_LIMITS.maxFilenameLength ||
      /[/\\:\u0000]/.test(input.filename)
    ) {
      throw new LocalDramaImportError("request_invalid", {
        message: "The import upload filename is invalid.",
      });
    }
    if (
      typeof input.bytes !== "number" ||
      !Number.isSafeInteger(input.bytes) ||
      input.bytes <= 0 ||
      input.bytes > LOCAL_DRAMA_IMPORT_LIMITS.maxAssetBytes
    ) {
      throw new LocalDramaImportError("request_invalid", {
        message: "The import upload byte length is invalid.",
      });
    }
    if (
      typeof input.sha256 !== "string" ||
      !LOCAL_DRAMA_IMPORT_SHA256.test(input.sha256)
    ) {
      throw new LocalDramaImportError("request_invalid", {
        message: "The import upload SHA-256 is invalid.",
      });
    }
  }

  async createUpload(
    input: LocalDramaImportCreateUploadInput,
  ): Promise<LocalDramaImportUploadResponse> {
    this.validateUploadInput(input);
    const body = JSON.stringify({
      requestId: input.requestId,
      externalProjectId: input.externalProjectId,
      filename: input.filename,
      bytes: input.bytes,
      sha256: input.sha256,
    });
    const raw = await this.requestJson(LOCAL_DRAMA_IMPORT_PATHS.importUploads, {
      method: "POST",
      body,
    });
    return parseLocalDramaImportUploadResponse(raw);
  }

  async getUpload(uploadId: string): Promise<LocalDramaImportUploadResponse> {
    const segment = boundedIdSegment(uploadId, "upload id");
    const raw = await this.requestJson(
      `${LOCAL_DRAMA_IMPORT_PATHS.importUploads}/${segment}`,
      { method: "GET" },
    );
    return parseLocalDramaImportUploadResponse(raw);
  }

  async uploadChunk(input: {
    readonly uploadId: string;
    readonly offset: number;
    readonly bytes: Uint8Array;
  }): Promise<LocalDramaImportChunkResponse> {
    const segment = boundedIdSegment(input.uploadId, "upload id");
    if (
      !Number.isSafeInteger(input.offset) ||
      input.offset < 0 ||
      !(input.bytes instanceof Uint8Array) ||
      input.bytes.byteLength < 1 ||
      input.bytes.byteLength > this.maxChunkBytes
    ) {
      throw new LocalDramaImportError("request_invalid", {
        message: "The import chunk is invalid.",
      });
    }
    const authorization = await this.authorization();
    const url = `${this.origin}${LOCAL_DRAMA_IMPORT_PATHS.importUploads}/${segment}/chunks?offset=${input.offset}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "PUT",
        redirect: "manual",
        cache: "no-store",
        headers: {
          accept: "application/json",
          authorization,
          "content-type": "application/octet-stream",
        },
        body: input.bytes as unknown as BodyInit,
      });
    } catch {
      throw new LocalDramaImportError("transport_unavailable", {
        message: "The local-drama-import-r1 host is unreachable.",
      });
    }
    this.rejectRedirect(response);
    const bytes = await readBoundedBytes(response, this.maxJsonBytes);
    const text = new TextDecoder().decode(bytes);
    if (response.status === 200) {
      try {
        return parseLocalDramaImportChunkResponse(JSON.parse(text) as unknown);
      } catch (error) {
        if (error instanceof LocalDramaImportError) throw error;
        throw new LocalDramaImportError("response_invalid", {
          message: "The local-drama-import-r1 chunk body is not naked JSON.",
        });
      }
    }
    throw this.errorFromBody(response.status, text);
  }

  async completeUpload(uploadId: string): Promise<LocalDramaImportUploadResponse> {
    const segment = boundedIdSegment(uploadId, "upload id");
    const raw = await this.requestJson(
      `${LOCAL_DRAMA_IMPORT_PATHS.importUploads}/${segment}/complete`,
      { method: "POST", body: JSON.stringify({}) },
    );
    return parseLocalDramaImportUploadResponse(raw);
  }

  private validateCreateInput(input: LocalDramaImportCreateInput): void {
    if (typeof input !== "object" || input === null) {
      throw new LocalDramaImportError("request_invalid");
    }
    requestIdSegment(input.requestId);
    boundedIdSegment(input.externalProjectId, "external project id");
    if (typeof input.sourceRevision === "number") {
      if (
        !Number.isSafeInteger(input.sourceRevision) ||
        input.sourceRevision < 0
      ) {
        throw new LocalDramaImportError("request_invalid", {
          message: "The import source revision is invalid.",
        });
      }
    } else if (typeof input.sourceRevision === "string") {
      // Frozen sourceRevision string rule: trimmed non-empty, <=200 chars and
      // no control character.
      if (
        input.sourceRevision.trim().length === 0 ||
        input.sourceRevision.length > 200 ||
        LOCAL_DRAMA_IMPORT_CONTROL.test(input.sourceRevision)
      ) {
        throw new LocalDramaImportError("request_invalid", {
          message: "The import source revision is invalid.",
        });
      }
    } else {
      throw new LocalDramaImportError("request_invalid", {
        message: "The import source revision is invalid.",
      });
    }
    if (
      typeof input.script !== "string" ||
      input.script.length === 0 ||
      Buffer.byteLength(input.script, "utf8") >
        LOCAL_DRAMA_IMPORT_LIMITS.scriptUtf8Bytes
    ) {
      throw new LocalDramaImportError("request_invalid", {
        message: "The import script is invalid.",
      });
    }
    if (!Array.isArray(input.shotReferences) || input.shotReferences.length === 0) {
      throw new LocalDramaImportError("request_invalid", {
        message: "The import shot references are invalid.",
      });
    }
    for (const reference of input.shotReferences) {
      boundedIdSegment(reference.sourceShotId, "source shot id");
      boundedIdSegment(reference.uploadId, "upload id");
      if (
        typeof reference.sha256 !== "string" ||
        !LOCAL_DRAMA_IMPORT_SHA256.test(reference.sha256)
      ) {
        throw new LocalDramaImportError("request_invalid", {
          message: "The import shot reference SHA-256 is invalid.",
        });
      }
    }
  }

  async createImport(
    input: LocalDramaImportCreateInput,
  ): Promise<LocalDramaImportResult> {
    this.validateCreateInput(input);
    const body = JSON.stringify({
      requestId: input.requestId,
      externalProjectId: input.externalProjectId,
      sourceRevision: input.sourceRevision,
      script: input.script,
      shotReferences: input.shotReferences.map((reference) => ({
        sourceShotId: reference.sourceShotId,
        uploadId: reference.uploadId,
        sha256: reference.sha256,
      })),
    });
    if (
      Buffer.byteLength(body, "utf8") >
      LOCAL_DRAMA_IMPORT_LIMITS.jsonEnvelopeBytes
    ) {
      throw new LocalDramaImportError("request_invalid", {
        message: "The import envelope exceeds its bounded size.",
      });
    }
    const raw = await this.requestJson(LOCAL_DRAMA_IMPORT_PATHS.imports, {
      method: "POST",
      body,
    });
    return parseLocalDramaImportResult(raw);
  }

  async getImport(importId: string): Promise<LocalDramaImportResult> {
    const segment = boundedIdSegment(importId, "import id");
    const raw = await this.requestJson(
      `${LOCAL_DRAMA_IMPORT_PATHS.imports}/${segment}`,
      { method: "GET" },
    );
    return parseLocalDramaImportResult(raw);
  }

  async getSnapshot(contextId: string): Promise<LocalDramaContextSnapshot> {
    const segment = boundedIdSegment(contextId, "context id");
    const raw = await this.requestJson(
      `${LOCAL_DRAMA_IMPORT_PATHS.contextSnapshot.replace(
        "{contextId}",
        segment,
      )}`,
      { method: "GET" },
    );
    return parseLocalDramaContextSnapshot(raw);
  }
}

export function createLocalDramaImportHttpClient(
  options: LocalDramaImportHttpClientOptions,
): LocalDramaImportHttpClient {
  return new LocalDramaImportHttpClient(options);
}
