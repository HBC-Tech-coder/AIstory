import "server-only";

import {
  LOCAL_DRAMA_PROJECT_CONTRACT_DOCUMENT_SHA256,
  LOCAL_DRAMA_PROJECT_PATHS,
  isLocalDramaProjectContractErrorCode,
} from "./contract";
import { LocalDramaProjectError } from "./errors";
import type {
  LocalDramaProjectPort,
  LocalDramaProjectResponse,
  LocalDramaProjectSubmitInput,
} from "./types";
import {
  isCanonicalExternalProjectId,
  isFactoryRequestId,
  parseLocalDramaProjectErrorBody,
  parseLocalDramaProjectResponse,
  parseLocalDramaProjectSubmitInput,
  verifyLocalDramaProjectResponse,
} from "./validate";

const LOOPBACK_HOSTNAMES = new Set([
  "127.0.0.1",
  "::1",
  "0:0:0:0:0:0:0:1",
  "localhost",
]);

const DEFAULT_MAX_JSON_BYTES = 64 * 1024;
const MIN_BEARER_LENGTH = 32;
const MAX_BEARER_LENGTH = 512;
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;

export type LocalDramaProjectFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export type LocalDramaProjectHttpClientOptions = {
  /** Explicit loopback origin, e.g. `http://<loopback>:<port>`. No default. */
  readonly endpoint: string;
  /** Fresh private Bearer token per request. No default or baked token. */
  readonly auth: () => string | Promise<string>;
  readonly fetchImpl?: LocalDramaProjectFetch;
  readonly maxJsonBytes?: number;
  /** Optional explicit pin; must equal the frozen document hash. */
  readonly contractDocumentSha256?: string;
};

type NormalizedEndpoint = {
  readonly origin: string;
  readonly protocol: "http:" | "https:";
};

function normalizeEndpoint(endpoint: unknown): NormalizedEndpoint {
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    throw new LocalDramaProjectError("endpoint_invalid", {
      message: "A local-drama-project-r1 loopback endpoint is required.",
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new LocalDramaProjectError("endpoint_invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LocalDramaProjectError("endpoint_invalid");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new LocalDramaProjectError("endpoint_invalid");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new LocalDramaProjectError("endpoint_invalid");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(hostname)) {
    throw new LocalDramaProjectError("endpoint_not_loopback", {
      message: "The local-drama-project-r1 endpoint must be loopback.",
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
        throw new LocalDramaProjectError("response_too_large", {
          message: "The local-drama-project-r1 response exceeded its bounded size.",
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

/**
 * Typed server-only `local-drama-project-r1` HTTP client.
 *
 * There is no built-in endpoint or token, no redirect following, no Cookie or
 * Origin header and no default project. Every request independently
 * authenticates with a fresh Bearer token supplied by the injected callback.
 * Error/token/host evidence is never placed in a browser DTO or log.
 */
export class LocalDramaProjectHttpClient implements LocalDramaProjectPort {
  readonly contractDocumentSha256 =
    LOCAL_DRAMA_PROJECT_CONTRACT_DOCUMENT_SHA256;
  private readonly origin: string;
  private readonly auth: () => string | Promise<string>;
  private readonly fetchImpl: LocalDramaProjectFetch;
  private readonly maxJsonBytes: number;

  constructor(options: LocalDramaProjectHttpClientOptions) {
    const endpoint = normalizeEndpoint(options.endpoint);
    if (options.contractDocumentSha256 !== undefined) {
      if (
        options.contractDocumentSha256 !==
        LOCAL_DRAMA_PROJECT_CONTRACT_DOCUMENT_SHA256
      ) {
        throw new LocalDramaProjectError("contract_hash_mismatch");
      }
    }
    if (typeof options.auth !== "function") {
      throw new LocalDramaProjectError("auth_invalid", {
        message: "An injected Bearer callback is required.",
      });
    }
    this.origin = endpoint.origin;
    this.auth = options.auth;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxJsonBytes = options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES;
  }

  private async authorization(): Promise<string> {
    const token = await this.auth();
    if (
      typeof token !== "string" ||
      token.length < MIN_BEARER_LENGTH ||
      token.length > MAX_BEARER_LENGTH ||
      CONTROL_OR_SPACE.test(token)
    ) {
      throw new LocalDramaProjectError("auth_invalid", {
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
      throw new LocalDramaProjectError("transport_unavailable", {
        message: "The local-drama-project-r1 host is unreachable.",
      });
    }
    this.rejectRedirect(response);
    const bytes = await readBoundedBytes(response, this.maxJsonBytes);
    const text = new TextDecoder().decode(bytes);
    if (response.status === 200) {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new LocalDramaProjectError("response_invalid", {
          message: "The local-drama-project-r1 success body is not naked JSON.",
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
      throw new LocalDramaProjectError("redirect_rejected", {
        message: "The local-drama-project-r1 transport rejects redirects.",
      });
    }
  }

  private errorFromBody(status: number, text: string): LocalDramaProjectError {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return new LocalDramaProjectError("response_invalid", {
        message: "The local-drama-project-r1 error body is not JSON.",
        status,
      });
    }
    let body: { code: string; message: string };
    try {
      body = parseLocalDramaProjectErrorBody(parsed);
    } catch {
      return new LocalDramaProjectError("response_invalid", {
        message: "The local-drama-project-r1 error body is invalid.",
        status,
      });
    }
    return new LocalDramaProjectError(
      isLocalDramaProjectContractErrorCode(body.code)
        ? body.code
        : "response_invalid",
      { message: body.message, status },
    );
  }

  async submit(
    input: LocalDramaProjectSubmitInput,
  ): Promise<LocalDramaProjectResponse> {
    const canonical = parseLocalDramaProjectSubmitInput(input);
    const body = JSON.stringify({
      requestId: canonical.requestId,
      externalProjectId: canonical.externalProjectId,
      title: canonical.title,
      creator: {
        issuer: canonical.creator.issuer,
        subject: canonical.creator.subject,
      },
      sourceBinding: {
        version: canonical.sourceBinding.version,
        projectId: canonical.sourceBinding.projectId,
        ownerKey: canonical.sourceBinding.ownerKey,
        creationRequestId: canonical.sourceBinding.creationRequestId,
        creationFingerprint: canonical.sourceBinding.creationFingerprint,
        createdAt: canonical.sourceBinding.createdAt,
      },
    });
    const raw = await this.requestJson(LOCAL_DRAMA_PROJECT_PATHS.projects, {
      method: "POST",
      body,
    });
    return verifyLocalDramaProjectResponse(
      canonical,
      parseLocalDramaProjectResponse(raw),
    );
  }

  async query(input: {
    readonly externalProjectId: string;
    readonly requestId: string;
  }): Promise<LocalDramaProjectResponse> {
    if (!isCanonicalExternalProjectId(input.externalProjectId)) {
      throw new LocalDramaProjectError("invalid_request", {
        message: "The external project id is not canonical.",
      });
    }
    if (!isFactoryRequestId(input.requestId)) {
      throw new LocalDramaProjectError("invalid_request", {
        message: "The factory request id is invalid.",
      });
    }
    const path =
      `${LOCAL_DRAMA_PROJECT_PATHS.projects}/${encodeURIComponent(
        input.externalProjectId,
      )}?requestId=${encodeURIComponent(input.requestId)}`;
    const raw = await this.requestJson(path, { method: "GET" });
    return parseLocalDramaProjectResponse(raw);
  }
}

export function createLocalDramaProjectHttpClient(
  options: LocalDramaProjectHttpClientOptions,
): LocalDramaProjectHttpClient {
  return new LocalDramaProjectHttpClient(options);
}
