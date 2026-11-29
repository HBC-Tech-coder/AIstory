import "server-only";

import { isLocalDramaProjectContractErrorCode, type LocalDramaProjectContractErrorCode } from "./contract";

export const LOCAL_DRAMA_PROJECT_CLIENT_ERROR_CODES = Object.freeze([
  "endpoint_invalid",
  "endpoint_not_loopback",
  "auth_invalid",
  "redirect_rejected",
  "response_invalid",
  "response_too_large",
  "contract_hash_mismatch",
  "transport_unavailable",
] as const);

export type LocalDramaProjectClientErrorCode =
  (typeof LOCAL_DRAMA_PROJECT_CLIENT_ERROR_CODES)[number];

export type LocalDramaProjectErrorCode =
  | LocalDramaProjectContractErrorCode
  | LocalDramaProjectClientErrorCode;

/**
 * Transport/response codes where the host may already have created the project.
 * The only safe follow-up for these is an exact GET of the original request id.
 */
const UNKNOWN_OUTCOME_CODES = new Set<string>([
  "transport_unavailable",
  "response_invalid",
  "response_too_large",
  "redirect_rejected",
  "internal_error",
]);

/** Contract denials that definitively reject the provisioning attempt. */
const DENIED_CODES = new Set<string>([
  "provisioning_disabled",
  "provisioning_denied",
  "source_mapping_static",
  "unauthenticated",
  "invalid_request",
  "not_found",
  "conflict",
]);

export class LocalDramaProjectError extends Error {
  readonly code: LocalDramaProjectErrorCode;
  readonly status: number | undefined;
  /** True when the host outcome is unknown and only an exact GET is allowed. */
  readonly unknownOutcome: boolean;
  /** True when another POST for this evidence must never be issued. */
  readonly definitive: boolean;

  constructor(
    code: LocalDramaProjectErrorCode,
    options: { message?: string; status?: number } = {},
  ) {
    super(options.message ?? code);
    this.name = "LocalDramaProjectError";
    this.code = code;
    this.status = options.status;
    const status = options.status;
    this.unknownOutcome =
      UNKNOWN_OUTCOME_CODES.has(code) || (status !== undefined && status >= 500);
    this.definitive =
      !this.unknownOutcome &&
      (DENIED_CODES.has(code) || (status !== undefined && status < 500));
  }
}

export function isLocalDramaProjectError(
  value: unknown,
): value is LocalDramaProjectError {
  return value instanceof LocalDramaProjectError;
}

export { isLocalDramaProjectContractErrorCode };
