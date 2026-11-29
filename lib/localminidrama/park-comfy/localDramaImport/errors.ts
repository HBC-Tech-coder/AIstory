import "server-only";

import {
  LOCAL_DRAMA_IMPORT_ERROR_CODES,
  type LocalDramaImportContractErrorCode,
} from "./contract";

export type LocalDramaImportClientErrorCode =
  | "endpoint_invalid"
  | "endpoint_not_loopback"
  | "auth_invalid"
  | "redirect_rejected"
  | "response_invalid"
  | "response_too_large"
  | "request_invalid"
  | "transport_unavailable"
  | "import_conflict"
  | "import_not_ready"
  | "import_unknown"
  | "import_failed"
  | "import_upload_unknown"
  | "import_journal_unavailable";

export type LocalDramaImportErrorCode =
  | LocalDramaImportContractErrorCode
  | LocalDramaImportClientErrorCode;

const CONTRACT_CODE_SET = new Set<string>(LOCAL_DRAMA_IMPORT_ERROR_CODES);

export function isLocalDramaImportContractErrorCode(
  value: unknown,
): value is LocalDramaImportContractErrorCode {
  return typeof value === "string" && CONTRACT_CODE_SET.has(value);
}

/** Transient codes may be retried by query/replay; nothing is resubmitted. */
const TRANSIENT_CODES = new Set<string>([
  "transport_unavailable",
  "host_readonly",
  "storage_closed",
]);

const DEFINITIVE_SERVER_CODES = new Set<string>(["invalid_artifact"]);

export class LocalDramaImportError extends Error {
  readonly code: LocalDramaImportErrorCode;
  readonly status: number | undefined;
  readonly definitive: boolean;

  constructor(
    code: LocalDramaImportErrorCode,
    options: { message?: string; status?: number } = {},
  ) {
    super(options.message ?? code);
    this.name = "LocalDramaImportError";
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

export function isLocalDramaImportError(
  value: unknown,
): value is LocalDramaImportError {
  return value instanceof LocalDramaImportError;
}
