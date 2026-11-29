import "server-only";

/**
 * Frozen combined-App contracts consumed by this client.
 *
 * `local-drama-import-r1` and `local-drama-context-snapshot-r2` are read from
 * the frozen candidate `HTTP-IMPORT-CONTRACT.json`; this module embeds only the
 * exact immutable paths, field sets, limits and error vocabulary. It never
 * reads the extracted package at runtime.
 */
export const LOCAL_DRAMA_IMPORT_CONTRACT = "local-drama-import-r1" as const;
export const LOCAL_DRAMA_CONTEXT_SNAPSHOT_CONTRACT =
  "local-drama-context-snapshot-r2" as const;

/** The only approval state a trusted import may ever report. */
export const LOCAL_DRAMA_IMPORT_APPROVAL = "needs_confirmation" as const;

export const LOCAL_DRAMA_IMPORT_LIMITS = Object.freeze({
  /** Envelope/response JSON cap from the frozen contract. */
  jsonEnvelopeBytes: 6 * 1024 * 1024,
  scriptUtf8Bytes: 1024 * 1024,
  rawChunkBytes: 8 * 1024 * 1024,
  maxAssetBytes: 1024 * 1024 * 1024,
  maxFilenameLength: 200,
  maxBoundedIdLength: 200,
});

export const LOCAL_DRAMA_IMPORT_REQUEST_ID = /^[A-Za-z0-9_-]{8,128}$/;
export const LOCAL_DRAMA_HOST_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
export const LOCAL_DRAMA_IMPORT_SHA256 = /^[a-f0-9]{64}$/;
export const LOCAL_DRAMA_IMPORT_CONTROL = /[\u0000-\u001f\u007f]/;

export const LOCAL_DRAMA_IMPORT_UPLOAD_STATUSES = Object.freeze([
  "uploading",
  "completed",
  "unknown",
] as const);

export const LOCAL_DRAMA_IMPORT_RESULT_STATUSES = Object.freeze([
  "needs_confirmation",
  "unknown",
  "failed",
] as const);

export const LOCAL_DRAMA_SNAPSHOT_OPERATIONS = Object.freeze([
  "video",
  "compose",
] as const);

export const LOCAL_DRAMA_IMPORT_PATHS = Object.freeze({
  importUploads: "/v1/drama/import-uploads",
  importUpload: "/v1/drama/import-uploads/{uploadId}",
  importUploadChunks: "/v1/drama/import-uploads/{uploadId}/chunks",
  importUploadComplete: "/v1/drama/import-uploads/{uploadId}/complete",
  imports: "/v1/drama/imports",
  import: "/v1/drama/imports/{importId}",
  contextSnapshot: "/v2/drama/contexts/{contextId}/snapshot",
});

/**
 * Stable host/AIstory error vocabulary reachable through the import surface.
 * A code outside this set fails closed as `response_invalid` rather than being
 * surfaced as an invented contract error.
 */
export const LOCAL_DRAMA_IMPORT_ERROR_CODES = Object.freeze([
  "asset_corrupt",
  "chunk_conflict",
  "conflict",
  "context_changed",
  "context_denied",
  "context_expired",
  "context_revoked",
  "copy_conflict",
  "copy_source_changed",
  "copy_source_corrupt",
  "disk_low",
  "draft_conflict",
  "encoded_path_rejected",
  "forbidden",
  "foreign_binding",
  "foreign_reference",
  "hash_mismatch",
  "host_readonly",
  "incomplete_compose",
  "internal_error",
  "invalid_binding",
  "invalid_bindings",
  "invalid_chunk",
  "invalid_config",
  "invalid_copy",
  "invalid_dimensions",
  "invalid_draft",
  "invalid_duration",
  "invalid_filename",
  "invalid_hash",
  "invalid_image",
  "invalid_media",
  "invalid_operation",
  "invalid_reference",
  "invalid_request",
  "invalid_revision",
  "invalid_script",
  "invalid_size",
  "invalid_source_revision",
  "invalid_type",
  "mapping_changed",
  "media_missing",
  "media_tool_unavailable",
  "media_unavailable",
  "method_not_allowed",
  "not_approved",
  "not_found",
  "offset_conflict",
  "recipe_unavailable",
  "reference_not_image",
  "request_conflict",
  "request_not_found",
  "request_too_large",
  "script_too_large",
  "service_closing",
  "service_cookie_mixed",
  "service_origin_denied",
  "size_exceeded",
  "source_changed",
  "source_unavailable",
  "storage_closed",
  "unauthenticated",
  "upload_completed",
  "upload_incomplete",
  "upload_missing",
] as const);

export type LocalDramaImportContractErrorCode =
  (typeof LOCAL_DRAMA_IMPORT_ERROR_CODES)[number];

/**
 * Stable import DTO field sets. They mirror the exact naked responses so a
 * future host drift is a closed `response_invalid`, never a silent coercion.
 */
export const LOCAL_DRAMA_IMPORT_SCHEMA = Object.freeze({
  contract: LOCAL_DRAMA_IMPORT_CONTRACT,
  snapshotContract: LOCAL_DRAMA_CONTEXT_SNAPSHOT_CONTRACT,
  approval: LOCAL_DRAMA_IMPORT_APPROVAL,
  uploadCreateRequestFields: Object.freeze([
    "requestId",
    "externalProjectId",
    "filename",
    "bytes",
    "sha256",
  ]),
  importCreateRequestFields: Object.freeze([
    "requestId",
    "externalProjectId",
    "sourceRevision",
    "script",
    "shotReferences",
  ]),
  shotReferenceFields: Object.freeze(["sourceShotId", "uploadId", "sha256"]),
  uploadUploadingFields: Object.freeze([
    "contract",
    "requestId",
    "externalProjectId",
    "status",
    "uploadId",
    "offset",
    "total",
  ]),
  uploadCompletedFields: Object.freeze([
    "contract",
    "requestId",
    "externalProjectId",
    "status",
    "uploadId",
    "offset",
    "total",
    "assetId",
  ]),
  uploadUnknownFields: Object.freeze([
    "contract",
    "requestId",
    "externalProjectId",
    "status",
  ]),
  chunkResponseFields: Object.freeze([
    "contract",
    "uploadId",
    "offset",
    "total",
    "status",
  ]),
  importResultFields: Object.freeze([
    "contract",
    "importId",
    "externalProjectId",
    "sourceRevision",
    "productionId",
    "draftId",
    "status",
    "shots",
    "composeSourceContextId",
  ]),
  importShotFields: Object.freeze([
    "sourceShotId",
    "shotId",
    "sourceContextId",
    "referenceSha256",
    "approval",
  ]),
  snapshotFields: Object.freeze([
    "contract",
    "contextId",
    "snapshotHash",
    "productionId",
    "operation",
    "revision",
    "clips",
  ]),
  snapshotClipFields: Object.freeze(["shotId", "mediaId", "sha256"]),
  paths: LOCAL_DRAMA_IMPORT_PATHS,
});
