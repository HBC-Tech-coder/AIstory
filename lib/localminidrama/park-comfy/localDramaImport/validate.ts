import "server-only";

import {
  LOCAL_DRAMA_CONTEXT_SNAPSHOT_CONTRACT,
  LOCAL_DRAMA_HOST_SAFE_ID,
  LOCAL_DRAMA_IMPORT_APPROVAL,
  LOCAL_DRAMA_IMPORT_CONTRACT,
  LOCAL_DRAMA_IMPORT_CONTROL,
  LOCAL_DRAMA_IMPORT_REQUEST_ID,
  LOCAL_DRAMA_IMPORT_SHA256,
  LOCAL_DRAMA_IMPORT_UPLOAD_STATUSES,
  LOCAL_DRAMA_SNAPSHOT_OPERATIONS,
} from "./contract";
import { LocalDramaImportError, isLocalDramaImportContractErrorCode } from "./errors";
import type {
  LocalDramaContextSnapshot,
  LocalDramaContextSnapshotClip,
  LocalDramaImportChunkResponse,
  LocalDramaImportResult,
  LocalDramaImportShotResult,
  LocalDramaImportSourceRevision,
  LocalDramaImportUploadResponse,
} from "./types";

function invalid(label: string): never {
  throw new LocalDramaImportError("response_invalid", {
    message: `Invalid local-drama-import-r1 ${label}.`,
  });
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

export function isBoundedImportId(value: unknown): value is string {
  return typeof value === "string" && LOCAL_DRAMA_HOST_SAFE_ID.test(value);
}

export function isImportRequestId(value: unknown): value is string {
  return typeof value === "string" && LOCAL_DRAMA_IMPORT_REQUEST_ID.test(value);
}

export function isImportSha256(value: unknown): value is string {
  return typeof value === "string" && LOCAL_DRAMA_IMPORT_SHA256.test(value);
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  const allowed = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalid(label);
  }
  for (const key of keys) {
    if (!(key in value)) invalid(label);
  }
}

function boundedId(value: unknown, label: string): string {
  if (!isBoundedImportId(value)) invalid(label);
  return value;
}

function sha256(value: unknown, label: string): string {
  if (!isImportSha256(value)) invalid(label);
  return value;
}

function integer(
  value: unknown,
  label: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    invalid(label);
  }
  return value;
}

function parseUploadStatus(value: unknown): "uploading" | "completed" | "unknown" {
  if (
    typeof value !== "string" ||
    !(LOCAL_DRAMA_IMPORT_UPLOAD_STATUSES as readonly string[]).includes(value)
  ) {
    invalid("upload status");
  }
  return value as "uploading" | "completed" | "unknown";
}

/** Exact naked upload create/status/complete DTO. */
export function parseLocalDramaImportUploadResponse(
  raw: unknown,
): LocalDramaImportUploadResponse {
  if (!isPlainObject(raw)) invalid("upload response");
  if (raw.contract !== LOCAL_DRAMA_IMPORT_CONTRACT) {
    invalid("upload contract");
  }
  const status = parseUploadStatus(raw.status);
  const requestId = isImportRequestId(raw.requestId)
    ? raw.requestId
    : invalid("upload request id");
  const externalProjectId = boundedId(raw.externalProjectId, "external project id");
  if (status === "unknown") {
    exactKeys(
      raw,
      ["contract", "requestId", "externalProjectId", "status"],
      "unknown upload",
    );
    return Object.freeze({
      contract: LOCAL_DRAMA_IMPORT_CONTRACT,
      requestId,
      externalProjectId,
      status: "unknown" as const,
    });
  }
  const uploadId = boundedId(raw.uploadId, "upload id");
  const offset = integer(raw.offset, "upload offset", 0);
  const total = integer(raw.total, "upload total", 1);
  if (offset > total) invalid("upload offset");
  if (status === "uploading") {
    exactKeys(
      raw,
      [
        "contract",
        "requestId",
        "externalProjectId",
        "status",
        "uploadId",
        "offset",
        "total",
      ],
      "uploading upload",
    );
    return Object.freeze({
      contract: LOCAL_DRAMA_IMPORT_CONTRACT,
      requestId,
      externalProjectId,
      status: "uploading" as const,
      uploadId,
      offset,
      total,
    });
  }
  exactKeys(
    raw,
    [
      "contract",
      "requestId",
      "externalProjectId",
      "status",
      "uploadId",
      "offset",
      "total",
      "assetId",
    ],
    "completed upload",
  );
  return Object.freeze({
    contract: LOCAL_DRAMA_IMPORT_CONTRACT,
    requestId,
    externalProjectId,
    status: "completed" as const,
    uploadId,
    offset,
    total,
    assetId: boundedId(raw.assetId, "upload asset id"),
  });
}

/** Exact naked chunk acknowledgement DTO. */
export function parseLocalDramaImportChunkResponse(
  raw: unknown,
): LocalDramaImportChunkResponse {
  if (!isPlainObject(raw)) invalid("chunk response");
  exactKeys(
    raw,
    ["contract", "uploadId", "offset", "total", "status"],
    "chunk response",
  );
  if (raw.contract !== LOCAL_DRAMA_IMPORT_CONTRACT) {
    invalid("chunk contract");
  }
  if (raw.status !== "uploading") invalid("chunk status");
  const total = integer(raw.total, "chunk total", 1);
  const offset = integer(raw.offset, "chunk offset", 0);
  if (offset > total) invalid("chunk offset");
  return Object.freeze({
    contract: LOCAL_DRAMA_IMPORT_CONTRACT,
    uploadId: boundedId(raw.uploadId, "chunk upload id"),
    offset,
    total,
    status: "uploading" as const,
  });
}

function parseSourceRevision(value: unknown): LocalDramaImportSourceRevision {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      invalid("import source revision");
    }
    return value;
  }
  if (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 200 &&
    !LOCAL_DRAMA_IMPORT_CONTROL.test(value)
  ) {
    return value;
  }
  invalid("import source revision");
}

function parseImportShot(raw: unknown): LocalDramaImportShotResult {
  if (!isPlainObject(raw)) invalid("import shot");
  exactKeys(
    raw,
    [
      "sourceShotId",
      "shotId",
      "sourceContextId",
      "referenceSha256",
      "approval",
    ],
    "import shot",
  );
  if (raw.approval !== LOCAL_DRAMA_IMPORT_APPROVAL) {
    // `needs_confirmation` is never promoted to an approval here, and no other
    // approval value is a valid trusted-import result.
    invalid("import shot approval");
  }
  return Object.freeze({
    sourceShotId: boundedId(raw.sourceShotId, "source shot id"),
    shotId: boundedId(raw.shotId, "host shot id"),
    sourceContextId: boundedId(raw.sourceContextId, "source context id"),
    referenceSha256: sha256(raw.referenceSha256, "reference sha256"),
    approval: LOCAL_DRAMA_IMPORT_APPROVAL,
  });
}

/** Exact naked trusted import result DTO (POST create and GET are identical). */
export function parseLocalDramaImportResult(raw: unknown): LocalDramaImportResult {
  if (!isPlainObject(raw)) invalid("import result");
  exactKeys(
    raw,
    [
      "contract",
      "importId",
      "externalProjectId",
      "sourceRevision",
      "productionId",
      "draftId",
      "status",
      "shots",
      "composeSourceContextId",
    ],
    "import result",
  );
  if (raw.contract !== LOCAL_DRAMA_IMPORT_CONTRACT) {
    invalid("import contract");
  }
  if (
    raw.status !== "needs_confirmation" &&
    raw.status !== "unknown" &&
    raw.status !== "failed"
  ) {
    invalid("import status");
  }
  if (!Array.isArray(raw.shots) || raw.shots.length > 256) {
    invalid("import shots");
  }
  const shots = raw.shots.map(parseImportShot);
  const sourceIds = new Set(shots.map((shot) => shot.sourceShotId));
  const hostShotIds = new Set(shots.map((shot) => shot.shotId));
  const contextIds = new Set(shots.map((shot) => shot.sourceContextId));
  if (
    sourceIds.size !== shots.length ||
    hostShotIds.size !== shots.length ||
    contextIds.size !== shots.length
  ) {
    invalid("import shot identity");
  }
  const productionId =
    raw.productionId === null
      ? null
      : boundedId(raw.productionId, "import production id");
  const draftId =
    raw.draftId === null ? null : boundedId(raw.draftId, "import draft id");
  const composeSourceContextId =
    raw.composeSourceContextId === null
      ? null
      : boundedId(raw.composeSourceContextId, "compose source context id");
  if (
    composeSourceContextId !== null &&
    contextIds.has(composeSourceContextId)
  ) {
    invalid("compose source context id");
  }
  if (raw.status === "needs_confirmation") {
    if (
      productionId === null ||
      draftId === null ||
      shots.length === 0 ||
      composeSourceContextId === null
    ) {
      invalid("ready import result");
    }
  }
  return Object.freeze({
    contract: LOCAL_DRAMA_IMPORT_CONTRACT,
    importId: boundedId(raw.importId, "import id"),
    externalProjectId: boundedId(raw.externalProjectId, "import external project id"),
    sourceRevision: parseSourceRevision(raw.sourceRevision),
    productionId,
    draftId,
    status: raw.status,
    shots: Object.freeze(shots),
    composeSourceContextId,
  });
}

function parseSnapshotClip(raw: unknown): LocalDramaContextSnapshotClip {
  if (!isPlainObject(raw)) invalid("snapshot clip");
  exactKeys(raw, ["shotId", "mediaId", "sha256"], "snapshot clip");
  return Object.freeze({
    shotId: boundedId(raw.shotId, "snapshot shot id"),
    mediaId: boundedId(raw.mediaId, "snapshot media id"),
    sha256: sha256(raw.sha256, "snapshot clip sha256"),
  });
}

/** Exact naked `local-drama-context-snapshot-r2` DTO. */
export function parseLocalDramaContextSnapshot(
  raw: unknown,
): LocalDramaContextSnapshot {
  if (!isPlainObject(raw)) invalid("snapshot");
  exactKeys(
    raw,
    [
      "contract",
      "contextId",
      "snapshotHash",
      "productionId",
      "operation",
      "revision",
      "clips",
    ],
    "snapshot",
  );
  if (raw.contract !== LOCAL_DRAMA_CONTEXT_SNAPSHOT_CONTRACT) {
    invalid("snapshot contract");
  }
  if (
    typeof raw.operation !== "string" ||
    !(LOCAL_DRAMA_SNAPSHOT_OPERATIONS as readonly string[]).includes(
      raw.operation,
    )
  ) {
    invalid("snapshot operation");
  }
  const operation = raw.operation as "video" | "compose";
  if (!Array.isArray(raw.clips) || raw.clips.length > 64) {
    invalid("snapshot clips");
  }
  const clips = raw.clips.map(parseSnapshotClip);
  const shotIds = new Set(clips.map((clip) => clip.shotId));
  const mediaIds = new Set(clips.map((clip) => clip.mediaId));
  if (shotIds.size !== clips.length || mediaIds.size !== clips.length) {
    invalid("snapshot clip identity");
  }
  if (operation === "video" && clips.length !== 0) {
    invalid("video snapshot clips");
  }
  return Object.freeze({
    contract: LOCAL_DRAMA_CONTEXT_SNAPSHOT_CONTRACT,
    contextId: boundedId(raw.contextId, "snapshot context id"),
    snapshotHash: sha256(raw.snapshotHash, "snapshot hash"),
    productionId: boundedId(raw.productionId, "snapshot production id"),
    operation,
    revision: integer(raw.revision, "snapshot revision", 1),
    clips: Object.freeze(clips),
  });
}

/**
 * Exact stable error body. An unknown code fails closed as `response_invalid`
 * instead of becoming an invented contract error.
 */
export function parseLocalDramaImportErrorBody(raw: unknown): {
  readonly code: string;
  readonly message: string;
} {
  if (!isPlainObject(raw)) invalid("error body");
  exactKeys(raw, ["error"], "error body");
  if (!isPlainObject(raw.error)) invalid("error body");
  exactKeys(raw.error, ["code", "message"], "error body");
  if (!isLocalDramaImportContractErrorCode(raw.error.code)) {
    invalid("error code");
  }
  if (
    typeof raw.error.message !== "string" ||
    raw.error.message.length > 500 ||
    LOCAL_DRAMA_IMPORT_CONTROL.test(raw.error.message)
  ) {
    invalid("error message");
  }
  return Object.freeze({
    code: raw.error.code,
    message: raw.error.message,
  });
}
