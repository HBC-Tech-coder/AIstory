import type { LocalMiniDramaProjectContext } from "../types";

/**
 * Explicit AIstory-owned production provider for the local park-comfy seam.
 *
 * It consumes the frozen host contract `local-drama-r1`, which owns `video`
 * and `compose`. The historical R3 correlation seam is not part of this path.
 */
export const LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER = "park-comfy" as const;
export const LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER_LABEL = "Park Comfy 本地" as const;
export const LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE =
  "aistory.localminidrama.park-comfy.v1" as const;
export const LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_VERSION = 1 as const;
export const LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_FILENAME =
  "localminidrama-production-runs.json" as const;
export const LOCAL_MINIDRAMA_PARK_COMFY_MAX_SHOTS = 32 as const;
export const LOCAL_MINIDRAMA_LOCAL_DRAMA_R1_CONTRACT =
  "local-drama-r1" as const;

export type LocalMiniDramaParkComfyProvider =
  typeof LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER;

/**
 * Existing LocalMiniDrama image generation keeps its own provider id. The
 * production seam is additive and never replaces an existing entry point.
 */
export type LocalMiniDramaProviderId =
  | "localminidrama"
  | LocalMiniDramaParkComfyProvider;

export type LocalMiniDramaProductionProvider = LocalMiniDramaProviderId;

/** Existing LocalMiniDrama image provider plus the explicit production seam. */
export const LOCAL_MINIDRAMA_PRODUCTION_PROVIDERS: readonly LocalMiniDramaProviderId[] =
  Object.freeze(["localminidrama", LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER]);

/** The host contract owns exactly these two operations, nothing else. */
export type ParkComfyOperation = "video" | "compose";

export type ParkComfyCapabilityState =
  | "ready"
  | "not_configured"
  | "contract_unavailable"
  | "blocked";

export type ParkComfyBlockerCode =
  | "provider_not_ready"
  | "local_drama_r1_not_configured"
  | "local_drama_r1_contract_unavailable"
  | "local_drama_r1_capability_invalid"
  | "recipe_not_configured"
  | "recipe_unavailable"
  | "source_binding_not_configured"
  | "compose_source_binding_not_configured"
  | "per_shot_binding_not_configured"
  | "per_shot_binding_missing"
  | "per_shot_binding_conflict"
  | "per_shot_binding_changed"
  | "host_identity_mismatch"
  | "compose_input_verifier_not_configured"
  | "compose_input_verification_failed"
  | "artifact_adoption_not_configured"
  | "artifact_adoption_blocked"
  | "trusted_source_import_not_configured"
  | "trusted_import_not_started"
  | "trusted_import_not_ready"
  | "trusted_import_reference_required"
  | "trusted_import_needs_confirmation"
  | "trusted_import_unknown"
  | "trusted_import_failed"
  | "trusted_import_conflict"
  | "approval_relay_not_configured"
  | "review_target_unavailable"
  | "review_required"
  | "review_unknown"
  | "review_stale"
  | "review_blocked"
  | "review_reference_changed"
  | "review_issuer_withdrawn"
  | "project_not_found"
  | "project_unavailable"
  | "shot_not_authorized"
  | "shot_manifest_not_configured"
  | "shot_manifest_unavailable"
  | "reference_asset_unavailable"
  | "reference_asset_invalid"
  | "prepare_unavailable"
  | "prepare_outcome_unknown"
  | "submit_outcome_unknown"
  | "query_outcome_unknown"
  | "request_failed"
  | "context_expired"
  | "artifact_unavailable"
  | "artifact_not_ready"
  | "artifact_integrity_failed"
  | "artifact_unknown"
  | "shot_not_approved"
  | "shot_result_missing"
  | "shot_count_mismatch"
  | "composition_not_configured"
  | "composition_blocked"
  | "composition_outcome_unknown"
  | "composition_partial_rejected"
  | "composition_invalid_result"
  | "composition_failed"
  | "cancel_not_supported"
  | "run_identity_conflict"
  | "shot_identity_conflict";

export type ParkComfyBlocker = {
  readonly code: ParkComfyBlockerCode;
  readonly message: string;
};

/**
 * Redacted browser projection of one explicit trusted import.
 *
 * It never carries an import id, production/draft id, source context id, host
 * project id, provider URL, token, file path or media id.
 */
export type ParkComfyPublicImportState =
  | "not_started"
  | "needs_confirmation"
  | "unknown"
  | "failed";

export type ParkComfyPublicImportShot = {
  readonly sourceShotId: string;
  readonly order: number;
  /** Short bounded label; never donor script/prompt text. */
  readonly label: string;
  readonly referenceState: "ready" | "missing" | "stale" | "duplicate";
};

export type ParkComfyPublicImportStatus = {
  readonly state: ParkComfyPublicImportState;
  /** Explicit private operator config + trusted plan both loaded and valid. */
  readonly configured: boolean;
  /** The loaded trusted plan targets the requested AIstory project. */
  readonly available: boolean;
  /** Server-authored plan source; never a browser value. */
  readonly source: "operator_plan" | "donor_snapshot" | null;
  readonly shotCount: number;
  /** Safe typed source revision label; never a path or host identity. */
  readonly sourceRevisionLabel: string | null;
  /** Deterministic hash of the source revision for diagnostics only. */
  readonly sourceRevisionHash: string | null;
  /** Safe donor shot preview for the existing panel. */
  readonly shots: readonly ParkComfyPublicImportShot[];
  readonly blockers: readonly ParkComfyBlocker[];
};

export type ParkComfyCapabilityPart = {
  readonly state: ParkComfyCapabilityState;
  readonly blockers: readonly ParkComfyBlocker[];
};

export type LocalMiniDramaParkComfyCapability = {
  readonly provider: LocalMiniDramaParkComfyProvider;
  readonly providerLabel: string;
  /** Local ComfyUI-family production, distinct from any hosted video model. */
  readonly providerFamily: "local_comfy";
  readonly contract: typeof LOCAL_MINIDRAMA_LOCAL_DRAMA_R1_CONTRACT;
  readonly available: boolean;
  readonly checkedAt: string;
  readonly cancelSupported: false;
  readonly operations: readonly ParkComfyOperation[];
  readonly availableOperations: readonly ParkComfyOperation[];
  readonly artifactMode: "authenticated-bytes" | null;
  readonly observeAdmittedAfterExpiry: boolean | null;
  readonly video: ParkComfyCapabilityPart;
  readonly composition: ParkComfyCapabilityPart;
  /** Trusted new-script/asset import is a separate, still-missing dependency. */
  readonly trustedImport: ParkComfyCapabilityPart;
  readonly blockers: readonly ParkComfyBlocker[];
};

/** Browser input. It may select a project and authorized shots only. */
export type ParkComfyStartInput = {
  readonly projectId: number;
  readonly shotIds?: readonly string[];
  readonly idempotencyKey?: string;
};

/** Browser input for resume/cancel. No provider or identity mapping is allowed. */
export type ParkComfyActionInput =
  | {
      readonly action: "resume";
    }
  | {
      readonly action: "cancel";
      readonly shotId?: string;
      readonly cancelRequestId?: string;
    };

export type ParkComfyTrustedReferenceAsset = {
  readonly assetId: string;
  readonly contentHash: string;
  readonly bytes: number;
  readonly contentType: string;
};

export type ParkComfyTrustedShot = {
  readonly shotId: string;
  readonly shotRevision: number;
  readonly order: number;
  readonly approved: boolean;
  readonly referenceAssetIds: readonly string[];
};

export type ParkComfyProjectAuthorityReady = {
  readonly outcome: "ready";
  readonly projectContext: LocalMiniDramaProjectContext;
  readonly shots: readonly ParkComfyTrustedShot[];
  readonly references: readonly ParkComfyTrustedReferenceAsset[];
};

export type ParkComfyProjectAuthorityFailure = {
  readonly outcome: "not_configured" | "unavailable" | "shot_not_authorized";
  readonly blockers: readonly ParkComfyBlocker[];
};

export type ParkComfyProjectAuthorityOutcome =
  | ParkComfyProjectAuthorityReady
  | ParkComfyProjectAuthorityFailure;

/** Strict server-only shot manifest. It never carries prose, prompts or paths. */
export type ParkComfyShotManifestEntry = {
  readonly shotId: string;
  readonly revision: number;
  readonly order: number;
  readonly approved: boolean;
  readonly referenceAssetIds: readonly string[];
};

export type ParkComfyShotManifest = {
  readonly schemaVersion: typeof LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_VERSION;
  readonly projects: Readonly<
    Record<string, { readonly shots: readonly ParkComfyShotManifestEntry[] }>
  >;
};

/**
 * Server-only trusted binding. `snapshot` and `references` never cross the
 * browser boundary; only the public DTO below is projected.
 */
export type ParkComfyTrustedShotMapping = {
  readonly shotId: string;
  readonly shotRef: string;
  readonly shotRevision: number;
  readonly order: number;
  readonly approved: boolean;
  readonly references: readonly ParkComfyTrustedReferenceAsset[];
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly snapshotHash: string;
  readonly requestId: string;
};

export type ParkComfyTrustedMapping = {
  readonly projectId: number;
  readonly projectRef: string;
  readonly dramaRef: string;
  readonly productionRef: string;
  readonly sourceRevision: string;
  readonly contextRevision: string;
  readonly runFingerprint: string;
  readonly shots: readonly ParkComfyTrustedShotMapping[];
};

/**
 * Exact host-side identity a response must carry for one prepared operation.
 * `hostShotId` is a precise host shot id for video and exactly `null` for the
 * single all-shot compose operation. It is server-only and never projected.
 */
export type ParkComfyExpectedHostIdentity = {
  readonly hostProjectId: string;
  readonly hostProductionId: string;
  readonly hostShotId: string | null;
};

/** Server-only host source binding for one operation. Never browser supplied. */
export type ParkComfySourceBinding = {
  readonly registrationId: string;
  readonly sourceContextId: string;
  /**
   * Trusted expected host identity used to validate artifact responses. It is
   * required for the legacy single-shot video compatibility path and for the
   * compose operation; the per-shot resolver supplies it for new runs.
   */
  readonly host?: ParkComfyExpectedHostIdentity;
};

/** Server-only exact host shot binding persisted for one AIstory shot. */
export type ParkComfyShotHostBinding = {
  readonly registrationId: string;
  readonly sourceContextId: string;
  readonly hostProjectId: string;
  readonly hostProductionId: string;
  readonly hostShotId: string;
};

/** Server-only exact host binding persisted for the single compose request. */
export type ParkComfyComposeHostBinding = {
  readonly registrationId: string;
  readonly sourceContextId: string;
  readonly hostProjectId: string;
  readonly hostProductionId: string;
};

export type ParkComfyPerShotBindingResolution =
  | {
      readonly outcome: "ready";
      readonly binding: ParkComfyShotHostBinding;
    }
  | {
      readonly outcome: "missing" | "conflict" | "unavailable";
      readonly blocker: ParkComfyBlocker;
    };

/** Ordered local adopted clip identity handed to the compose-input verifier. */
export type ParkComfyComposeClipIdentity = {
  readonly shotId: string;
  readonly hostShotId: string;
  readonly contentSha256: string;
  readonly projectAssetId: string;
};

export type ParkComfyComposeVerificationInput = {
  readonly runId: string;
  readonly projectId: number;
  readonly contextId: string;
  readonly snapshotHash: string;
  readonly clips: readonly ParkComfyComposeClipIdentity[];
};

export type ParkComfyComposeVerificationOutcome =
  | { readonly outcome: "ready" }
  | { readonly outcome: "blocked"; readonly blocker: ParkComfyBlocker };

export type ParkComfyRecipeBinding = {
  readonly id: string;
  readonly version: string;
  /** Explicit operator confirmation that a matching purchased recipe exists. */
  readonly available: boolean;
};

export type ParkComfyContextState =
  | "none"
  | "preparing"
  | "prepared"
  | "expired"
  | "unknown"
  | "failed";

export type ParkComfyRequestState =
  | "none"
  | "submitting"
  | "queued"
  | "running"
  | "succeeded"
  | "unknown"
  | "failed";

export type ParkComfyArtifactState =
  | "none"
  | "fetching"
  | "verified"
  | "adopted"
  | "unknown"
  | "failed"
  | "blocked";

export type ParkComfyApprovalState = "pending" | "approved" | "rejected";

/** Server-only artifact metadata. `url`/`assetId` never reach a browser. */
export type ParkComfyPersistedArtifactMetadata = {
  readonly assetId: string;
  readonly url: string;
  readonly sha256: string;
  readonly mime: "video/mp4";
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: number;
  readonly durationSeconds: number;
  readonly hasAudio: boolean;
};

/**
 * Public artifact projection. No host URL, host asset id, context or job id.
 * `adoptedAssetId` and controlled URLs appear only after a successful
 * ProjectAsset adoption.
 */
export type ParkComfyPublicArtifactMetadata = {
  readonly sha256: string;
  readonly mime: "video/mp4";
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: number;
  readonly durationSeconds: number;
  readonly hasAudio: boolean;
  readonly adopted: boolean;
  /** AIstory ProjectAsset id; present only after adoption. */
  readonly adoptedAssetId?: string;
  /** Controlled AIstory delivery URL; present only after adoption. */
  readonly playbackUrl?: string;
  /** Same controlled URL for an explicit download; present only after adoption. */
  readonly downloadUrl?: string;
};

export type ParkComfyPersistedContext = {
  readonly state: ParkComfyContextState;
  readonly contextId?: string;
  /** Unix seconds. */
  readonly expiresAt?: number;
  /** Host prepare snapshot hash, server-only. */
  readonly snapshotHash?: string;
  readonly unknownReason?: string;
  readonly errorCode?: string;
  readonly updatedAt: string;
};

export type ParkComfyPersistedRequest = {
  readonly requestId: string;
  readonly operation: ParkComfyOperation;
  readonly state: ParkComfyRequestState;
  readonly inputHash?: string;
  /** Optional actual host task id; server-only. */
  readonly jobId?: string;
  readonly unknownReason?: string;
  readonly errorCode?: string;
  readonly updatedAt: string;
};

export type ParkComfyPersistedArtifact = {
  readonly state: ParkComfyArtifactState;
  readonly metadata?: ParkComfyPersistedArtifactMetadata;
  /** AIstory ProjectAsset id; set only after a successful adoption. */
  readonly projectAssetId?: string;
  readonly contentSha256?: string;
  readonly contentBytes?: number;
  readonly unknownReason?: string;
  readonly errorCode?: string;
  readonly updatedAt: string;
};

export type ParkComfyPersistedShot = {
  readonly shotId: string;
  readonly shotRef: string;
  readonly shotRevision: number;
  readonly order: number;
  readonly approval: ParkComfyApprovalState;
  readonly requestId: string;
  readonly snapshotHash: string;
  /** Server-only revision snapshot. Never projected to a browser. */
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly references: readonly ParkComfyTrustedReferenceAsset[];
  /**
   * Server-only expected host shot identity resolved from trusted data. It is
   * persisted so restart/response-loss verification never trusts a fresh
   * response.
   */
  readonly hostBinding?: ParkComfyShotHostBinding;
  readonly context: ParkComfyPersistedContext;
  readonly request: ParkComfyPersistedRequest;
  readonly artifact: ParkComfyPersistedArtifact;
  readonly blockers: readonly ParkComfyBlocker[];
  readonly updatedAt: string;
};

export type ParkComfyRunStatus =
  | "queued"
  | "running"
  | "awaiting_query"
  | "awaiting_approval"
  | "ready_to_compose"
  | "composing"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "blocked";

export type ParkComfyCompositionState =
  | "not_attempted"
  | "blocked"
  | "preparing"
  | "submitting"
  | "queued"
  | "running"
  | "verified"
  | "succeeded"
  | "unknown"
  | "failed";

export type ParkComfyPersistedComposition = {
  readonly state: ParkComfyCompositionState;
  /**
   * Server-only expected host production identity for the single compose
   * operation. It is persisted so artifact responses are never trusted alone.
   */
  readonly hostBinding?: ParkComfyComposeHostBinding;
  readonly context: ParkComfyPersistedContext;
  readonly request: ParkComfyPersistedRequest;
  readonly artifact: ParkComfyPersistedArtifact;
  readonly blockers: readonly ParkComfyBlocker[];
  readonly startedAt?: string;
  readonly completedAt?: string;
};

export type ParkComfyPersistedRun = {
  readonly runId: string;
  readonly provider: LocalMiniDramaParkComfyProvider;
  readonly projectId: number;
  readonly projectRef: string;
  readonly dramaRef: string;
  readonly productionRef: string;
  readonly sourceRevision: string;
  readonly contextRevision: string;
  readonly runFingerprint: string;
  readonly idempotencyKey?: string;
  readonly shots: readonly ParkComfyPersistedShot[];
  readonly status: ParkComfyRunStatus;
  readonly blockers: readonly ParkComfyBlocker[];
  readonly composition: ParkComfyPersistedComposition;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type ParkComfyRunStoreState = {
  readonly version: typeof LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_VERSION;
  readonly runs: Readonly<Record<string, ParkComfyPersistedRun>>;
};

export type ParkComfyRunStoreOpenResult = {
  /** Context prepares that were persisted `preparing` and recovered. */
  readonly recoveredPreparing: readonly string[];
  /** Requests that were persisted `submitting` and recovered. */
  readonly recoveredSubmitting: readonly string[];
  /** Artifact downloads that were persisted `fetching` and recovered. */
  readonly recoveredArtifact: readonly string[];
  readonly recoveredComposition: readonly string[];
};

export type ParkComfyPublicShotState =
  | "pending"
  | "preparing"
  | "prepared"
  | "submitting"
  | "running"
  | "video_verified"
  | "adopted"
  | "expired"
  | "unknown"
  | "failed"
  | "blocked";

export type ParkComfyPublicShot = {
  readonly shotId: string;
  readonly shotRef: string;
  readonly shotRevision: number;
  readonly order: number;
  readonly requestId: string;
  readonly state: ParkComfyPublicShotState;
  readonly contextState: ParkComfyContextState;
  readonly requestState: ParkComfyRequestState;
  readonly artifactState: ParkComfyArtifactState;
  readonly approval: ParkComfyApprovalState;
  /** True when a host job id exists; the id itself is never projected. */
  readonly providerJobKnown: boolean;
  readonly artifact?: ParkComfyPublicArtifactMetadata;
  readonly blockers: readonly ParkComfyBlocker[];
  readonly updatedAt: string;
};

export type ParkComfyPublicArtifact = {
  readonly state: ParkComfyArtifactState;
  readonly adopted: boolean;
  readonly metadata?: ParkComfyPublicArtifactMetadata;
  readonly blockers: readonly ParkComfyBlocker[];
};

export type ParkComfyPublicComposition = {
  readonly state: ParkComfyCompositionState;
  readonly artifact: ParkComfyPublicArtifact;
  readonly blockers: readonly ParkComfyBlocker[];
  readonly startedAt?: string;
  readonly completedAt?: string;
};

export type ParkComfyPublicRun = {
  readonly runId: string;
  readonly provider: LocalMiniDramaParkComfyProvider;
  readonly providerLabel: string;
  readonly projectId: number;
  readonly projectRef: string;
  readonly dramaRef: string;
  readonly productionRef: string;
  readonly sourceRevision: string;
  readonly contextRevision: string;
  readonly runFingerprint: string;
  readonly status: ParkComfyRunStatus;
  readonly shots: readonly ParkComfyPublicShot[];
  readonly composition: ParkComfyPublicComposition;
  readonly blockers: readonly ParkComfyBlocker[];
  readonly createdAt: string;
  readonly updatedAt: string;
};

/**
 * Browser-safe reference-review state.
 *
 * A receipt is historical evidence only: `approvalScope:"historical"` and
 * `currentApprovalNotAsserted:true` are mandatory and the host re-verifies the
 * current image again at prepare/submit time. No review id, source context,
 * production/shot id, revision, token, path, provider URL or reviewer subject
 * is ever projected.
 */
export type ParkComfyPublicReviewState =
  | "pending"
  | "approved_historical"
  | "unknown"
  | "stale"
  | "blocked";

export type ParkComfyPublicReviewShot = {
  /** Safe factory source shot id; the explicit confirm click echoes it back. */
  readonly sourceShotId: string;
  readonly order: number;
  readonly state: ParkComfyPublicReviewState;
  /** Owner-scoped controlled LocalMiniDrama ProjectAsset URL, or null. */
  readonly referenceUrl: string | null;
  readonly blockers: readonly ParkComfyBlocker[];
};

export type ParkComfyPublicReviews = {
  readonly projectId: number;
  readonly configured: boolean;
  readonly available: boolean;
  readonly approvalScope: "historical";
  readonly currentApprovalNotAsserted: true;
  readonly notice: string;
  readonly shots: readonly ParkComfyPublicReviewShot[];
  readonly blockers: readonly ParkComfyBlocker[];
};

export type ParkComfyReviewAdmission =
  | { readonly outcome: "ready" }
  | {
      readonly outcome: "blocked";
      readonly blockers: readonly ParkComfyBlocker[];
    };
