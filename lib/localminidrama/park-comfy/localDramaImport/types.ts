import "server-only";

import type {
  LocalDramaImportContractErrorCode,
} from "./contract";

export type LocalDramaImportSourceRevision = string | number;

export type LocalDramaImportUploadUploading = {
  readonly contract: "local-drama-import-r1";
  readonly requestId: string;
  readonly externalProjectId: string;
  readonly status: "uploading";
  readonly uploadId: string;
  readonly offset: number;
  readonly total: number;
};

export type LocalDramaImportUploadCompleted = {
  readonly contract: "local-drama-import-r1";
  readonly requestId: string;
  readonly externalProjectId: string;
  readonly status: "completed";
  readonly uploadId: string;
  readonly offset: number;
  readonly total: number;
  readonly assetId: string;
};

export type LocalDramaImportUploadUnknown = {
  readonly contract: "local-drama-import-r1";
  readonly requestId: string;
  readonly externalProjectId: string;
  readonly status: "unknown";
};

export type LocalDramaImportUploadResponse =
  | LocalDramaImportUploadUploading
  | LocalDramaImportUploadCompleted
  | LocalDramaImportUploadUnknown;

export type LocalDramaImportChunkResponse = {
  readonly contract: "local-drama-import-r1";
  readonly uploadId: string;
  readonly offset: number;
  readonly total: number;
  readonly status: "uploading";
};

export type LocalDramaImportShotResult = {
  readonly sourceShotId: string;
  /** Exact host shot id returned by the trusted import. */
  readonly shotId: string;
  /** Distinct deterministic host source context for this shot. */
  readonly sourceContextId: string;
  readonly referenceSha256: string;
  readonly approval: "needs_confirmation";
};

export type LocalDramaImportStatus = "needs_confirmation" | "unknown" | "failed";

export type LocalDramaImportResult = {
  readonly contract: "local-drama-import-r1";
  readonly importId: string;
  readonly externalProjectId: string;
  readonly sourceRevision: LocalDramaImportSourceRevision;
  readonly productionId: string | null;
  readonly draftId: string | null;
  readonly status: LocalDramaImportStatus;
  readonly shots: readonly LocalDramaImportShotResult[];
  readonly composeSourceContextId: string | null;
};

export type LocalDramaContextSnapshotClip = {
  readonly shotId: string;
  /** Server-only factory media id. Retained for diagnostics, never projected. */
  readonly mediaId: string;
  readonly sha256: string;
};

export type LocalDramaContextSnapshot = {
  readonly contract: "local-drama-context-snapshot-r2";
  readonly contextId: string;
  readonly snapshotHash: string;
  readonly productionId: string;
  readonly operation: "video" | "compose";
  readonly revision: number;
  readonly clips: readonly LocalDramaContextSnapshotClip[];
};

export type LocalDramaImportShotReference = {
  readonly sourceShotId: string;
  readonly uploadId: string;
  readonly sha256: string;
};

export type LocalDramaImportCreateUploadInput = {
  readonly requestId: string;
  readonly externalProjectId: string;
  readonly filename: string;
  readonly bytes: number;
  readonly sha256: string;
};

export type LocalDramaImportCreateInput = {
  readonly requestId: string;
  readonly externalProjectId: string;
  readonly sourceRevision: LocalDramaImportSourceRevision;
  readonly script: string;
  readonly shotReferences: readonly LocalDramaImportShotReference[];
};

/**
 * Narrow server-only port over the actual `local-drama-import-r1` surface plus
 * the v2 frozen snapshot. It has no envelope, no alternative path and no
 * provider/generation method.
 */
export interface LocalDramaImportPort {
  createUpload(
    input: LocalDramaImportCreateUploadInput,
  ): Promise<LocalDramaImportUploadResponse>;
  getUpload(uploadId: string): Promise<LocalDramaImportUploadResponse>;
  uploadChunk(input: {
    readonly uploadId: string;
    readonly offset: number;
    readonly bytes: Uint8Array;
  }): Promise<LocalDramaImportChunkResponse>;
  completeUpload(uploadId: string): Promise<LocalDramaImportUploadResponse>;
  createImport(input: LocalDramaImportCreateInput): Promise<LocalDramaImportResult>;
  getImport(importId: string): Promise<LocalDramaImportResult>;
  getSnapshot(contextId: string): Promise<LocalDramaContextSnapshot>;
}

/** Re-exported for consumers that pin the contract error vocabulary. */
export type { LocalDramaImportContractErrorCode };
