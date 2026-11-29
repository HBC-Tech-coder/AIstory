import type { LocalMiniDramaParkComfyErrorCode } from "./errors";
import type { ParkComfyServiceFailure } from "./service";

export function parkComfyFailureStatus(
  code: LocalMiniDramaParkComfyErrorCode,
): number {
  switch (code) {
    case "invalid_request":
    case "unknown_field":
      return 400;
    case "run_not_found":
    case "project_not_found":
      return 404;
    case "shot_not_authorized":
      return 403;
    case "run_identity_conflict":
    case "shot_identity_conflict":
    case "cancel_not_allowed":
    case "cancel_not_supported":
    case "composition_blocked":
      return 409;
    case "composition_failed":
    case "project_unavailable":
    case "provider_unavailable":
    case "project_authority_not_configured":
    case "composition_not_configured":
    case "state_store_missing":
    case "state_store_path_unsafe":
    case "state_store_unavailable":
    case "state_store_corrupt":
    case "state_store_unsupported_version":
      return 503;
    default:
      return 500;
  }
}

export function parkComfyFailureBody(failure: ParkComfyServiceFailure): {
  ok: false;
  code: LocalMiniDramaParkComfyErrorCode;
  error: string;
  blockers: readonly unknown[];
} {
  return {
    ok: false,
    code: failure.code,
    error: failure.message,
    blockers: failure.blockers,
  };
}
