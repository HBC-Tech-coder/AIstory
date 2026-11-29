import "server-only";

import type { LocalDramaReviewContractErrorCode } from "./contract";

export type LocalDramaReviewSourceRevision = string | number;

export type LocalDramaReviewTarget = {
  readonly contract: "local-drama-review-target-r1";
  readonly externalProjectId: string;
  readonly sourceRevision: LocalDramaReviewSourceRevision;
  readonly sourceContextId: string;
  readonly sourceShotId: string;
  readonly productionId: string;
  readonly shotId: string;
  /** Server-only factory asset id. Never projected to a browser. */
  readonly referenceAssetId: string;
  readonly referenceSha256: string;
  /** Current production revision read under the factory's drama lock. */
  readonly expectedRevision: number;
};

export type LocalDramaReviewReviewedBy = {
  readonly issuer: string;
  readonly subject: string;
};

export type LocalDramaReviewActingService = {
  readonly namespace: string;
  readonly principalId: string;
  readonly serviceMemberId: string;
};

export type LocalDramaReviewRecord = {
  readonly contract: "local-drama-review-r1";
  readonly reviewId: string;
  readonly externalProjectId: string;
  readonly status: "approved" | "unknown";
  readonly productionId: string;
  readonly shotId: string;
  readonly sourceShotId: string;
  readonly sourceContextId: string;
  readonly sourceRevision: LocalDramaReviewSourceRevision;
  readonly approvedRevision: number | null;
  readonly referenceSha256: string;
  readonly reviewedBy: LocalDramaReviewReviewedBy;
  readonly actingService: LocalDramaReviewActingService;
  readonly approvalScope: "historical";
  readonly currentApprovalNotAsserted: true;
};

export type LocalDramaReviewSubmitInput = {
  readonly reviewId: string;
  readonly externalProjectId: string;
  readonly sourceRevision: LocalDramaReviewSourceRevision;
  readonly sourceContextId: string;
  readonly sourceShotId: string;
  readonly productionId: string;
  readonly shotId: string;
  readonly referenceSha256: string;
  readonly expectedRevision: number;
  readonly action: "approve-reference";
  readonly reviewedBy: LocalDramaReviewReviewedBy;
};

/**
 * Narrow server-only port over the three implemented factory review endpoints.
 * It has no envelope, no alternative path and no approval/queue method.
 */
export interface LocalDramaReviewPort {
  getTarget(input: {
    readonly sourceContextId: string;
    readonly externalProjectId: string;
  }): Promise<LocalDramaReviewTarget>;
  submitReview(input: LocalDramaReviewSubmitInput): Promise<LocalDramaReviewRecord>;
  getReview(input: {
    readonly reviewId: string;
    readonly externalProjectId: string;
  }): Promise<LocalDramaReviewRecord>;
}

/** Re-exported for consumers that pin the contract error vocabulary. */
export type { LocalDramaReviewContractErrorCode };
