import "server-only";

/**
 * Stable `local-drama-r1` error codes. The contract document defines the
 * upstream codes; the `client_*`-adjacent codes below are AIstory transport or
 * validation boundaries and can never be produced by the host itself.
 */
export const LOCAL_DRAMA_R1_CONTRACT_ERROR_CODES = Object.freeze([
  "unauthenticated",
  "context_denied",
  "context_expired",
  "context_revoked",
  "context_conflict",
  "context_changed",
  "source_unavailable",
  "source_changed",
  "request_conflict",
  "context_scope_mismatch",
  "artifact_not_ready",
  "cancel_not_supported",
  "recipe_unavailable",
  "invalid_request",
  "invalid_operation",
  "request_not_found",
  "artifact_unavailable",
  "not_found",
  "request_too_large",
  "invalid_range",
  "range_not_satisfiable",
  "invalid_artifact",
  "host_readonly",
] as const);

export type LocalDramaR1ContractErrorCode =
  (typeof LOCAL_DRAMA_R1_CONTRACT_ERROR_CODES)[number];

export const LOCAL_DRAMA_R1_CLIENT_ERROR_CODES = Object.freeze([
  "endpoint_invalid",
  "endpoint_not_loopback",
  "auth_invalid",
  "redirect_rejected",
  "response_invalid",
  "response_too_large",
  "content_integrity",
  "content_range_invalid",
  "contract_hash_mismatch",
  "transport_unavailable",
] as const);

export type LocalDramaR1ClientErrorCode =
  (typeof LOCAL_DRAMA_R1_CLIENT_ERROR_CODES)[number];

export type LocalDramaR1ErrorCode =
  | LocalDramaR1ContractErrorCode
  | LocalDramaR1ClientErrorCode;

const CONTRACT_CODE_SET = new Set<string>(LOCAL_DRAMA_R1_CONTRACT_ERROR_CODES);

export function isLocalDramaR1ContractErrorCode(
  value: unknown,
): value is LocalDramaR1ContractErrorCode {
  return typeof value === "string" && CONTRACT_CODE_SET.has(value);
}

/**
 * Marks an error as definitively rejected (no retry will change the outcome)
 * versus transport/unknown (the caller may only query the original request).
 * Redirects and contract/response corruption are definitive, never retried by
 * resubmitting.
 */
const TRANSIENT_CODES = new Set<string>([
  "transport_unavailable",
  "host_readonly",
  "artifact_not_ready",
]);

/** The only 5xx contract code that is an authoritative artifact verdict. */
const DEFINITIVE_SERVER_CODES = new Set<string>(["invalid_artifact"]);

export class LocalDramaR1Error extends Error {
  readonly code: LocalDramaR1ErrorCode;
  readonly status: number | undefined;
  readonly definitive: boolean;

  constructor(
    code: LocalDramaR1ErrorCode,
    options: {
      message?: string;
      status?: number;
    } = {},
  ) {
    super(options.message ?? code);
    this.name = "LocalDramaR1Error";
    this.code = code;
    this.status = options.status;
    const status = options.status;
    this.definitive =
      !TRANSIENT_CODES.has(code) &&
      (status === undefined ||
        status < 500 ||
        DEFINITIVE_SERVER_CODES.has(code));
  }
}

export function isLocalDramaR1Error(
  value: unknown,
): value is LocalDramaR1Error {
  return value instanceof LocalDramaR1Error;
}
