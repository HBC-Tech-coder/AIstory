export type ParkComfyErrorCode =
  | "fixture_missing"
  | "fixture_invalid"
  | "invalid_input"
  | "unknown_field"
  | "unsupported_protocol"
  | "context_unknown"
  | "context_expired"
  | "request_unknown"
  | "request_forbidden"
  | "request_conflict"
  | "operation_context_mismatch"
  | "capabilities_unavailable"
  | "capability_not_found"
  | "capability_unavailable"
  | "negative_prompt_unsupported"
  | "reference_slot_unsupported"
  | "reference_count_unsupported"
  | "dimensions_unsupported"
  | "fps_unsupported"
  | "frames_unsupported"
  | "audio_policy_unsupported"
  | "cancel_pending_unsupported"
  | "cancel_running_unsupported"
  | "cancel_unsupported"
  | "transport_forbidden"
  | "transport_unauthorized"
  | "transport_unsupported"
  | "transport_conflict"
  | "transport_rejected"
  | "transport_unavailable"
  | "fixture_hash_mismatch"
  | "auth_missing"
  | "operation_unsupported"
  | "snapshot_invalid"
  | "request_rejected"
  | "state_store_missing"
  | "state_store_path_unsafe"
  | "state_store_unavailable"
  | "state_store_corrupt"
  | "state_store_unsupported_version"
  | "artifact_metadata_invalid"
  | "invalid_response"
  | "artifact_not_found"
  | "artifact_unavailable"
  | "artifact_content_type_unsupported"
  | "artifact_too_large"
  | "artifact_empty"
  | "artifact_length_mismatch"
  | "artifact_hash_mismatch"
  | "artifact_redirect_rejected"
  | "internal_error";

const DEFAULT_MESSAGES: Record<ParkComfyErrorCode, string> = {
  fixture_missing: "The park-comfy endpoint fixture is missing.",
  fixture_invalid: "The park-comfy endpoint fixture is invalid.",
  invalid_input: "park-comfy input is invalid.",
  unknown_field: "park-comfy input contains an unknown field.",
  unsupported_protocol: "park-comfy protocol identity is not supported.",
  context_unknown: "park-comfy context is not known to this server.",
  context_expired: "park-comfy context has expired.",
  request_unknown: "park-comfy request id is not known to this server.",
  request_forbidden: "park-comfy request is not available in this context.",
  request_conflict: "park-comfy request id is already bound to different input.",
  operation_context_mismatch:
    "park-comfy operation does not match the trusted context revision.",
  capabilities_unavailable: "park-comfy factory capabilities are unavailable.",
  capability_not_found:
    "park-comfy workflow is not declared by the factory capability set.",
  capability_unavailable: "park-comfy workflow is unavailable.",
  negative_prompt_unsupported:
    "park-comfy workflow does not support a negative prompt.",
  reference_slot_unsupported:
    "park-comfy workflow does not support the requested reference slot.",
  reference_count_unsupported:
    "park-comfy workflow does not support the requested reference count.",
  dimensions_unsupported:
    "park-comfy workflow does not support the requested dimensions.",
  fps_unsupported: "park-comfy workflow does not support the requested fps.",
  frames_unsupported:
    "park-comfy workflow does not support the requested frame count.",
  audio_policy_unsupported:
    "park-comfy workflow does not support the requested audio policy.",
  cancel_pending_unsupported:
    "park-comfy workflow cannot cancel a queued operation.",
  cancel_running_unsupported:
    "park-comfy workflow cannot cancel a running operation.",
  cancel_unsupported: "park-comfy factory did not accept the cancel intent.",
  transport_forbidden: "park-comfy factory denied this service identity.",
  transport_unauthorized:
    "park-comfy factory rejected the host authentication proof.",
  transport_unsupported:
    "park-comfy factory rejected the operation as unsupported.",
  transport_conflict:
    "park-comfy factory reported a conflicting operation identity.",
  transport_rejected: "park-comfy factory rejected the request.",
  transport_unavailable: "park-comfy factory is not ready.",
  fixture_hash_mismatch:
    "The park-comfy R3 fixture does not match the frozen package hash.",
  auth_missing: "park-comfy host authentication proof is missing.",
  operation_unsupported:
    "park-comfy R3 fixture supports the keyframe operation only.",
  snapshot_invalid: "park-comfy trusted context snapshot is invalid.",
  request_rejected:
    "park-comfy request was definitively rejected; a new request id is required.",
  state_store_missing:
    "park-comfy operation ledger path or store is missing.",
  state_store_path_unsafe:
    "park-comfy operation ledger path is not a protected server-only path.",
  state_store_unavailable:
    "park-comfy operation ledger is unavailable.",
  state_store_corrupt: "park-comfy operation ledger contents are invalid.",
  state_store_unsupported_version:
    "park-comfy operation ledger version is not supported.",
  artifact_metadata_invalid:
    "park-comfy R3 artifact metadata failed strict validation.",
  invalid_response: "park-comfy response failed strict validation.",
  artifact_not_found: "park-comfy artifact is not declared by the operation.",
  artifact_unavailable: "park-comfy artifact is not available.",
  artifact_content_type_unsupported:
    "park-comfy artifact is not an allowed video MIME type.",
  artifact_too_large: "park-comfy artifact exceeds the configured size limit.",
  artifact_empty: "park-comfy artifact is empty.",
  artifact_length_mismatch:
    "park-comfy artifact byte length does not match its declaration.",
  artifact_hash_mismatch:
    "park-comfy artifact SHA-256 does not match its declaration.",
  artifact_redirect_rejected: "park-comfy artifact download used a redirect.",
  internal_error: "park-comfy bridge failed closed.",
};

export type ParkComfyErrorOptions = {
  message?: string;
  /** Public-safe capability reason supplied by the factory fixture. */
  reason?: string;
  requestId?: string;
  remoteCode?: string;
};

export class ParkComfyError extends Error {
  readonly code: ParkComfyErrorCode;
  readonly reason?: string;
  readonly requestId?: string;
  readonly remoteCode?: string;

  constructor(code: ParkComfyErrorCode, options: ParkComfyErrorOptions = {}) {
    super(options.message ?? DEFAULT_MESSAGES[code]);
    this.name = "ParkComfyError";
    this.code = code;
    if (options.reason !== undefined) this.reason = options.reason;
    if (options.requestId !== undefined) this.requestId = options.requestId;
    if (options.remoteCode !== undefined) this.remoteCode = options.remoteCode;
  }
}

export function parkComfyErrorCode(value: unknown): ParkComfyErrorCode | undefined {
  return typeof value === "string" && value in DEFAULT_MESSAGES
    ? (value as ParkComfyErrorCode)
    : undefined;
}
