import "server-only";

import {
  LOCAL_DRAMA_REVIEW_ERROR_CODES,
  type LocalDramaReviewContractErrorCode,
} from "./contract";

export type LocalDramaReviewClientErrorCode =
  | "endpoint_invalid"
  | "endpoint_not_loopback"
  | "auth_invalid"
  | "redirect_rejected"
  | "response_invalid"
  | "response_too_large"
  | "request_invalid"
  | "transport_unavailable";

export type LocalDramaReviewErrorCode =
  | LocalDramaReviewContractErrorCode
  | LocalDramaReviewClientErrorCode;

const CONTRACT_CODE_SET = new Set<string>(LOCAL_DRAMA_REVIEW_ERROR_CODES);

export function isLocalDramaReviewContractErrorCode(
  value: unknown,
): value is LocalDramaReviewContractErrorCode {
  return typeof value === "string" && CONTRACT_CODE_SET.has(value);
}

/** Transient codes may be re-queried; they never assert a failure. */
const TRANSIENT_CODES = new Set<string>([
  "transport_unavailable",
  "response_too_large",
]);

export class LocalDramaReviewError extends Error {
  readonly code: LocalDramaReviewErrorCode;
  readonly status: number | undefined;
  /**
   * `true` when the factory/transport outcome is ambiguous (no usable reply).
   * An ambiguous submit must never be treated as a definitive rejection, and a
   * definitive 4xx must never be replayed automatically.
   */
  readonly ambiguous: boolean;

  constructor(
    code: LocalDramaReviewErrorCode,
    options: { message?: string; status?: number } = {},
  ) {
    super(options.message ?? code);
    this.name = "LocalDramaReviewError";
    this.code = code;
    this.status = options.status;
    this.ambiguous =
      TRANSIENT_CODES.has(code) ||
      (options.status !== undefined && options.status >= 500);
  }
}

export function isLocalDramaReviewError(
  value: unknown,
): value is LocalDramaReviewError {
  return value instanceof LocalDramaReviewError;
}
