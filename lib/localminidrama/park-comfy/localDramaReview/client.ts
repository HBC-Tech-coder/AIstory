import "server-only";

import {
  LOCAL_DRAMA_REVIEW_ACTION,
  LOCAL_DRAMA_REVIEW_CONTROL,
  LOCAL_DRAMA_REVIEW_ID,
  LOCAL_DRAMA_REVIEW_LIMITS,
  LOCAL_DRAMA_REVIEW_PATHS,
  LOCAL_DRAMA_REVIEW_SHA256,
} from "./contract";
import {
  LocalDramaReviewError,
  isLocalDramaReviewContractErrorCode,
} from "./errors";
import type {
  LocalDramaReviewPort,
  LocalDramaReviewRecord,
  LocalDramaReviewSubmitInput,
  LocalDramaReviewTarget,
} from "./types";
import {
  isReviewPlainObject,
  isReviewSourceRevision,
  parseLocalDramaReviewErrorBody,
  parseLocalDramaReviewRecord,
  parseLocalDramaReviewTarget,
} from "./validate";

const LOOPBACK_HOSTNAMES = new Set([
  "127.0.0.1",
  "::1",
  "0:0:0:0:0:0:0:1",
  "localhost",
]);

const DEFAULT_MAX_JSON_BYTES = LOCAL_DRAMA_REVIEW_LIMITS.jsonEnvelopeBytes;
const MIN_BEARER_LENGTH = 32;
const MAX_BEARER_LENGTH = 512;

export type LocalDramaReviewFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export type LocalDramaReviewHttpClientOptions = {
  /** Explicit loopback origin, e.g. `http://<loopback>:<port>`. No default. */
  readonly endpoint: string;
  /** Fresh private Bearer token per request. No default or baked token. */
  readonly auth: () => string | Promise<string>;
  readonly fetchImpl?: LocalDramaReviewFetch;
  readonly maxJsonBytes?: number;
};

type NormalizedEndpoint = {
  readonly origin: string;
  readonly protocol: "http:" | "https:";
};

function normalizeEndpoint(endpoint: unknown): NormalizedEndpoint {
  if (typeof endpoint !== "string" || !endpoint.trim()) {
    throw new LocalDramaReviewError("endpoint_invalid", {
      message: "A local-drama-review-r1 loopback endpoint is required.",
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new LocalDramaReviewError("endpoint_invalid", {
      message: "The local-drama-review-r1 endpoint is not a valid URL.",
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LocalDramaReviewError("endpoint_invalid");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new LocalDramaReviewError("endpoint_invalid");
  }
  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    throw new LocalDramaReviewError("endpoint_invalid", {
      message: "The endpoint must be an origin without a path.",
    });
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(hostname)) {
    throw new LocalDramaReviewError("endpoint_not_loopback", {
      message: "The local-drama-review-r1 endpoint must be loopback.",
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
        throw new LocalDramaReviewError("response_too_large", {
          message: "The local-drama-review-r1 response exceeded its bounded size.",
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

function boundedIdSegment(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > LOCAL_DRAMA_REVIEW_LIMITS.maxBoundedIdLength ||
    LOCAL_DRAMA_REVIEW_CONTROL.test(value)
  ) {
    throw new LocalDramaReviewError("request_invalid", {
      message: `The local-drama-review-r1 ${label} is invalid.`,
    });
  }
  return encodeURIComponent(value);
}

function reviewIdSegment(value: unknown): string {
  if (typeof value !== "string" || !LOCAL_DRAMA_REVIEW_ID.test(value)) {
    throw new LocalDramaReviewError("request_invalid", {
      message: "The local-drama-review-r1 review id is invalid.",
    });
  }
  return encodeURIComponent(value);
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (Object.keys(value).length !== keys.length) invalidSubmit();
  for (const key of keys) {
    if (!(key in value)) invalidSubmit();
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) invalidSubmit();
  }
}

function invalidSubmit(message = "The local-drama-review-r1 submit body is invalid."): never {
  throw new LocalDramaReviewError("request_invalid", { message });
}

function validateSubmitInput(input: LocalDramaReviewSubmitInput): void {
  if (!isReviewPlainObject(input)) invalidSubmit();
  exactKeys(input as unknown as Record<string, unknown>, [
    "reviewId",
    "externalProjectId",
    "sourceRevision",
    "sourceContextId",
    "sourceShotId",
    "productionId",
    "shotId",
    "referenceSha256",
    "expectedRevision",
    "action",
    "reviewedBy",
  ]);
  reviewIdSegment(input.reviewId);
  boundedIdSegment(input.externalProjectId, "external project id");
  boundedIdSegment(input.sourceContextId, "source context id");
  boundedIdSegment(input.sourceShotId, "source shot id");
  boundedIdSegment(input.productionId, "production id");
  boundedIdSegment(input.shotId, "shot id");
  if (!isReviewSourceRevision(input.sourceRevision)) {
    invalidSubmit("The local-drama-review-r1 source revision is invalid.");
  }
  if (
    typeof input.referenceSha256 !== "string" ||
    !LOCAL_DRAMA_REVIEW_SHA256.test(input.referenceSha256)
  ) {
    invalidSubmit("The local-drama-review-r1 reference hash is invalid.");
  }
  if (
    typeof input.expectedRevision !== "number" ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 1
  ) {
    invalidSubmit("The local-drama-review-r1 expected revision is invalid.");
  }
  if (input.action !== LOCAL_DRAMA_REVIEW_ACTION) {
    invalidSubmit("The local-drama-review-r1 action is invalid.");
  }
  if (!isReviewPlainObject(input.reviewedBy)) invalidSubmit();
  const reviewer = input.reviewedBy as unknown as Record<string, unknown>;
  exactKeys(reviewer, ["issuer", "subject"]);
  for (const key of ["issuer", "subject"] as const) {
    const value = reviewer[key];
    if (
      typeof value !== "string" ||
      value.length < 1 ||
      value.length > LOCAL_DRAMA_REVIEW_LIMITS.maxReviewerTextLength ||
      LOCAL_DRAMA_REVIEW_CONTROL.test(value)
    ) {
      invalidSubmit("The local-drama-review-r1 reviewer identity is invalid.");
    }
  }
}

/**
 * Typed server-only `local-drama-review-r1` HTTP client.
 *
 * There is no built-in endpoint or token, no redirect following, no Cookie or
 * Origin header, no default project and no approval/queue method beyond the
 * three frozen endpoints. Every request independently authenticates with a
 * fresh Bearer token supplied by the injected callback.
 */
export class LocalDramaReviewHttpClient implements LocalDramaReviewPort {
  private readonly origin: string;
  private readonly auth: () => string | Promise<string>;
  private readonly fetchImpl: LocalDramaReviewFetch;
  private readonly maxJsonBytes: number;

  constructor(options: LocalDramaReviewHttpClientOptions) {
    const endpoint = normalizeEndpoint(options.endpoint);
    if (typeof options.auth !== "function") {
      throw new LocalDramaReviewError("auth_invalid", {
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
      LOCAL_DRAMA_REVIEW_CONTROL.test(token) ||
      /\s/.test(token)
    ) {
      throw new LocalDramaReviewError("auth_invalid", {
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
      throw new LocalDramaReviewError("transport_unavailable", {
        message: "The local-drama-review-r1 host is unreachable.",
      });
    }
    this.rejectRedirect(response);
    const bytes = await readBoundedBytes(response, this.maxJsonBytes);
    const text = new TextDecoder().decode(bytes);
    if (response.status === 200) {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new LocalDramaReviewError("response_invalid", {
          message: "The local-drama-review-r1 success body is not naked JSON.",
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
      throw new LocalDramaReviewError("redirect_rejected", {
        message: "The local-drama-review-r1 transport rejects redirects.",
      });
    }
  }

  private errorFromBody(status: number, text: string): LocalDramaReviewError {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return new LocalDramaReviewError("response_invalid", {
        message: "The local-drama-review-r1 error body is not JSON.",
        status,
      });
    }
    let body: { code: string; message: string };
    try {
      body = parseLocalDramaReviewErrorBody(parsed);
    } catch {
      return new LocalDramaReviewError("response_invalid", {
        message: "The local-drama-review-r1 error body is invalid.",
        status,
      });
    }
    return new LocalDramaReviewError(
      isLocalDramaReviewContractErrorCode(body.code)
        ? body.code
        : "response_invalid",
      { message: body.message, status },
    );
  }

  async getTarget(input: {
    readonly sourceContextId: string;
    readonly externalProjectId: string;
  }): Promise<LocalDramaReviewTarget> {
    if (!isReviewPlainObject(input)) {
      throw new LocalDramaReviewError("request_invalid");
    }
    const context = boundedIdSegment(input.sourceContextId, "source context id");
    const external = boundedIdSegment(
      input.externalProjectId,
      "external project id",
    );
    const raw = await this.requestJson(
      `${LOCAL_DRAMA_REVIEW_PATHS.reviewTarget.replace(
        "{sourceContextId}",
        context,
      )}?externalProjectId=${external}`,
      { method: "GET" },
    );
    return parseLocalDramaReviewTarget(raw);
  }

  async submitReview(
    input: LocalDramaReviewSubmitInput,
  ): Promise<LocalDramaReviewRecord> {
    validateSubmitInput(input);
    const body = JSON.stringify({
      reviewId: input.reviewId,
      externalProjectId: input.externalProjectId,
      sourceRevision: input.sourceRevision,
      sourceContextId: input.sourceContextId,
      sourceShotId: input.sourceShotId,
      productionId: input.productionId,
      shotId: input.shotId,
      referenceSha256: input.referenceSha256,
      expectedRevision: input.expectedRevision,
      action: input.action,
      reviewedBy: {
        issuer: input.reviewedBy.issuer,
        subject: input.reviewedBy.subject,
      },
    });
    if (
      Buffer.byteLength(body, "utf8") >
      LOCAL_DRAMA_REVIEW_LIMITS.jsonEnvelopeBytes
    ) {
      throw new LocalDramaReviewError("request_invalid", {
        message: "The local-drama-review-r1 submit body exceeds its bound.",
      });
    }
    const raw = await this.requestJson(LOCAL_DRAMA_REVIEW_PATHS.reviews, {
      method: "POST",
      body,
    });
    return parseLocalDramaReviewRecord(raw);
  }

  async getReview(input: {
    readonly reviewId: string;
    readonly externalProjectId: string;
  }): Promise<LocalDramaReviewRecord> {
    if (!isReviewPlainObject(input)) {
      throw new LocalDramaReviewError("request_invalid");
    }
    const id = reviewIdSegment(input.reviewId);
    const external = boundedIdSegment(
      input.externalProjectId,
      "external project id",
    );
    const raw = await this.requestJson(
      `${LOCAL_DRAMA_REVIEW_PATHS.reviews}/${id}?externalProjectId=${external}`,
      { method: "GET" },
    );
    return parseLocalDramaReviewRecord(raw);
  }
}

export function createLocalDramaReviewHttpClient(
  options: LocalDramaReviewHttpClientOptions,
): LocalDramaReviewHttpClient {
  return new LocalDramaReviewHttpClient(options);
}
