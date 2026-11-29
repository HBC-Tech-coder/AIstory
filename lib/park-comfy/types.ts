// Candidate park-comfy R1.1 bridge domain types.
//
// The factory has not frozen the exact HTTP paths, response envelope or
// canonical request-hash fixture yet. These types describe the AIstory-side
// fail-closed seam only; wire paths and envelope keys always come from an
// injected, validated endpoint fixture.

export const PARK_COMFY_PROVIDER = "park-comfy" as const;
export const PARK_COMFY_PROTOCOL = "park-comfy-v1.1" as const;
export const PARK_COMFY_FIXTURE_VERSION = "park-comfy-fixture-v1" as const;
export const PARK_COMFY_OPERATION_KIND = "video.generate" as const;

export type ParkComfyProvider = typeof PARK_COMFY_PROVIDER;
export type ParkComfyProtocol = typeof PARK_COMFY_PROTOCOL;
export type ParkComfyAudioPolicy = "silent" | "native";
export type ParkComfyOperationState =
  | "accepted"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unknown";

export type ParkComfyTrustedReference = {
  /** Capability-declared slot such as first_frame or character:hero. */
  readonly slot: string;
  /** AIstory-owned, server-validated asset identity; never a filesystem path. */
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly contentType: string;
  /** Only reviewed references may enter a trusted context. */
  readonly reviewed: true;
};

export type ParkComfyWorkflowPin = {
  readonly id: string;
  readonly version: string;
  readonly sha256: string;
};

export type ParkComfyGenerationParameters = {
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly seed: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: number;
  readonly audioPolicy: ParkComfyAudioPolicy;
};

/**
 * Frozen server-side authority for one video operation. It is created only by
 * an authenticated AIstory server context; a browser-supplied drama id is not
 * accepted anywhere in this shape.
 */
export type ParkComfyTrustedContext = {
  readonly provider: ParkComfyProvider;
  readonly protocol: ParkComfyProtocol;
  readonly principalId: string;
  /** Authenticated AIstory project id. */
  readonly projectId: string;
  readonly productionRef: string;
  readonly shotRef: string;
  readonly revision: string;
  readonly references: readonly ParkComfyTrustedReference[];
  readonly workflow: ParkComfyWorkflowPin;
  readonly parameters: ParkComfyGenerationParameters;
};

export type ParkComfyOperation = {
  readonly kind: typeof PARK_COMFY_OPERATION_KIND;
  /** Echo of the trusted shot revision; a stale browser cannot act on it. */
  readonly revision: string;
};

export type ParkComfySubmitInput = {
  readonly contextId: string;
  readonly operation: ParkComfyOperation;
  readonly requestId: string;
};

export type ParkComfyQueryInput = {
  readonly contextId: string;
  readonly requestId: string;
};

export type ParkComfyCancelInput = {
  readonly contextId: string;
  readonly requestId: string;
  readonly cancelRequestId: string;
};

export type ParkComfyArtifactInput = {
  readonly contextId: string;
  readonly requestId: string;
  readonly artifactId: string;
};

/**
 * Honest model/workflow capability declaration. Every false capability carries
 * a non-empty public-safe reason; unavailable workflows cannot silently accept
 * parameters they do not execute.
 */
export type ParkComfyCapability = {
  readonly workflowId: string;
  readonly workflowVersion: string;
  readonly workflowSha256: string;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly supportsNegativePrompt: boolean;
  readonly negativePromptUnavailableReason: string | null;
  readonly referenceSlots: readonly string[];
  readonly maxReferences: number;
  readonly referencesUnavailableReason: string | null;
  readonly widths: readonly number[];
  readonly heights: readonly number[];
  readonly fps: readonly number[];
  readonly frameCounts: readonly number[];
  readonly audioPolicies: readonly ParkComfyAudioPolicy[];
  readonly cancelPending: boolean;
  readonly cancelPendingUnavailableReason: string | null;
  readonly cancelRunning: boolean;
  readonly cancelRunningUnavailableReason: string | null;
};

export type ParkComfyArtifactMetadata = {
  readonly artifactId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly contentType: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: number;
  readonly durationSeconds: number;
  readonly hasAudio: boolean;
};

/** Public-safe status. Factory job ids, request hashes and paths are not exposed. */
export type ParkComfyOperationStatus = {
  readonly requestId: string;
  readonly status: ParkComfyOperationState;
  readonly cancelRequested: boolean;
  readonly artifacts: readonly ParkComfyArtifactMetadata[];
  readonly error?: { readonly code: string; readonly message: string };
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type ParkComfyUnknownReason =
  | "network_error"
  | "timeout"
  | "in_flight"
  | "not_found"
  | "invalid_response"
  | "remote_unknown"
  | "server_error";

export type ParkComfyUnknownOutcome = {
  readonly outcome: "unknown";
  readonly requestId: string;
  readonly reason: ParkComfyUnknownReason;
  /** Only the same request id may be queried. */
  readonly query: { readonly allowed: true; readonly requestId: string };
  /** A new id, auto-resubmit or provider fallback is never authorized. */
  readonly resubmit: {
    readonly allowed: false;
    readonly reason: "unknown_requires_query";
  };
};

export type ParkComfyStatusOutcome = {
  readonly outcome: "status";
  readonly status: ParkComfyOperationStatus;
};

export type ParkComfyOperationOutcome =
  | ParkComfyStatusOutcome
  | ParkComfyUnknownOutcome;

export type ParkComfyCancelOutcome =
  | {
      readonly outcome: "acknowledged";
      readonly requestId: string;
      readonly cancelRequestId: string;
      readonly status: ParkComfyOperationStatus;
      readonly terminal: boolean;
      /** True only when the factory returned a terminal cancelled status. */
      readonly cancelled: boolean;
    }
  | {
      readonly outcome: "unknown";
      readonly requestId: string;
      readonly cancelRequestId: string;
      readonly reason: ParkComfyUnknownReason;
      readonly query: { readonly allowed: true; readonly requestId: string };
      readonly resubmit: {
        readonly allowed: false;
        readonly reason: "unknown_requires_query";
      };
    };

export type ParkComfyArtifact = Omit<ParkComfyArtifactMetadata, "bytes"> & {
  readonly byteLength: number;
  readonly bytes: Uint8Array;
};

export type ParkComfyEndpointKey =
  | "capabilities"
  | "submit"
  | "query"
  | "cancel"
  | "artifact";

export type ParkComfyEndpointPaths = {
  readonly capabilities: string;
  readonly submit: string;
  readonly query: string;
  readonly cancel: string;
  readonly artifact: string;
};

export type ParkComfyEnvelopeKeys = {
  readonly dataKey: string;
  readonly errorKey: string;
  readonly codeKey: string;
  readonly messageKey: string;
  readonly retryableKey: string;
};

/**
 * Explicit factory fixture. It is injected, never hard-coded in production
 * code, and must be supplied before any park-comfy request is possible.
 */
export type ParkComfyEndpointFixture = {
  readonly fixtureVersion: typeof PARK_COMFY_FIXTURE_VERSION;
  readonly provider: ParkComfyProvider;
  readonly protocol: ParkComfyProtocol;
  readonly baseUrl: string;
  readonly endpoints: ParkComfyEndpointPaths;
  readonly envelope: ParkComfyEnvelopeKeys;
  readonly requestTimeoutMs: number;
  readonly contextTtlMs: number;
  readonly limits: {
    readonly maxArtifactBytes: number;
    readonly maxJsonBytes: number;
  };
};

export type ParkComfyTransport = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export type ParkComfyClientOptions = {
  /** Deliberately unknown so a missing or malformed fixture fails closed here. */
  readonly fixture: unknown;
  readonly transport?: ParkComfyTransport;
  readonly now?: () => number;
};
