import "server-only";

import type { LocalDramaR1JobStatus, LocalDramaR1Operation } from "./contract";

export type LocalDramaR1Capability = {
  readonly contract: "local-drama-r1";
  readonly operations: readonly LocalDramaR1Operation[];
  readonly availableOperations: readonly LocalDramaR1Operation[];
  readonly cancelSupported: false;
  readonly artifactMode: "authenticated-bytes";
  readonly observeAdmittedAfterExpiry: true;
};

export type LocalDramaR1PreparedContext = {
  readonly contextId: string;
  /** Unix seconds, integer. */
  readonly expiresAt: number;
  readonly snapshotHash: string;
  readonly allowedOperations: readonly LocalDramaR1Operation[];
};

export type LocalDramaR1Job = {
  readonly contextId: string;
  readonly requestId: string;
  readonly operation: LocalDramaR1Operation;
  readonly status: LocalDramaR1JobStatus;
  readonly inputHash: string;
  readonly jobId?: string;
  readonly cancelRequested: false;
};

export type LocalDramaR1ArtifactMetadata = {
  readonly assetId: string;
  readonly mime: "video/mp4";
  readonly bytes: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: number;
  readonly durationSeconds: number;
  readonly hasAudio: boolean;
  /** Same-origin authenticated content URL. Never projected to a browser. */
  readonly url: string;
};

export type LocalDramaR1ArtifactResponse = {
  readonly job: LocalDramaR1Job;
  readonly projectId: string;
  readonly productionId: string;
  readonly shotId: string | null;
  readonly artifact: LocalDramaR1ArtifactMetadata;
};

export type LocalDramaR1Range = {
  /** Inclusive start byte; omit for a suffix range. */
  readonly start?: number;
  /** Inclusive end byte; omit for an open-ended range. */
  readonly end?: number;
  /** Suffix length in bytes; use instead of start/end. */
  readonly suffix?: number;
};

export type LocalDramaR1VerifiedContent = {
  readonly bytes: Uint8Array;
  /** Full-file SHA-256 only when the response covered the whole artifact. */
  readonly sha256: string | null;
  readonly etagSha256: string;
  readonly mime: "video/mp4";
  readonly totalBytes: number;
  readonly partial: boolean;
  readonly status: 200 | 206;
  readonly contentRange?: string;
};

/**
 * Strict server-only port consumed by the production seam. The object owns
 * `video` and `compose`; it has no historical correlation operation and no
 * cancel.
 */
export interface LocalDramaR1Port {
  capability(): Promise<LocalDramaR1Capability>;
  prepareContext(input: {
    readonly registrationId: string;
    readonly sourceContextId: string;
  }): Promise<LocalDramaR1PreparedContext>;
  createRequest(input: {
    readonly contextId: string;
    readonly requestId: string;
    readonly operation: LocalDramaR1Operation;
  }): Promise<LocalDramaR1Job>;
  queryRequest(input: {
    readonly contextId: string;
    readonly requestId: string;
  }): Promise<LocalDramaR1Job>;
  getArtifact(input: {
    readonly contextId: string;
    readonly requestId: string;
  }): Promise<LocalDramaR1ArtifactResponse>;
  downloadContent(input: {
    readonly contextId: string;
    readonly requestId: string;
    readonly metadata: LocalDramaR1ArtifactMetadata;
    readonly range?: LocalDramaR1Range;
  }): Promise<LocalDramaR1VerifiedContent>;
}
