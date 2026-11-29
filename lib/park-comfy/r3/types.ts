import type { ParkComfyTransport, ParkComfyUnknownReason } from "../types";
import type { ParkComfyOperationLedger } from "./ledger";

/**
 * Server-only validated R3 projections. No `jobId` field, provider prompt id,
 * raw filesystem path, private prompt/reference snapshot or credential is
 * projected. `ParkComfyR3ArtifactMetadata` carries the contract's controlled
 * HTTPS URL as metadata; that URL may embed the fixture job id, is never
 * fetched/proxied here, and must not be sent to a browser or stored as product
 * media.
 */
export type ParkComfyR3OperationState =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unknown";

export type ParkComfyR3Status = {
  readonly requestId: string;
  readonly contextId: string;
  readonly projectId: string;
  readonly productionId: string;
  readonly shotId: string;
  readonly taskId: string;
  readonly shotRevision: number;
  readonly operation: "keyframe";
  readonly inputHash: string;
  readonly status: ParkComfyR3OperationState;
  readonly cancelRequested: boolean;
};

export type ParkComfyR3PrepareResult = {
  readonly contextId: string;
  readonly expiresAt: number;
  readonly snapshotHash: string;
  readonly allowedOperations: readonly ["keyframe"];
};

export type ParkComfyR3UnknownOutcome = {
  readonly outcome: "unknown";
  readonly requestId: string;
  readonly reason: ParkComfyUnknownReason;
  /** Only the same stable request id may ever be queried. */
  readonly query: { readonly allowed: true; readonly requestId: string };
  /** A new id, automatic resubmit or provider fallback is never authorized. */
  readonly resubmit: {
    readonly allowed: false;
    readonly reason: "unknown_requires_query";
  };
};

export type ParkComfyR3StatusOutcome = {
  readonly outcome: "status";
  readonly status: ParkComfyR3Status;
};

export type ParkComfyR3OperationOutcome =
  | ParkComfyR3StatusOutcome
  | ParkComfyR3UnknownOutcome;

export type ParkComfyR3CancelOutcome =
  | {
      readonly outcome: "acknowledged";
      readonly requestId: string;
      readonly cancelRequestId: string;
      readonly status: ParkComfyR3Status;
      readonly terminal: boolean;
      /** True only for an authoritative cancelled terminal status. */
      readonly cancelled: boolean;
      readonly cancelOutcome: string;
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

/**
 * R3 artifact metadata only. The factory supplies a synthetic `eeee...` hash,
 * 1234 bytes and a controlled HTTPS URL; it never transfers real bytes. This
 * DTO therefore marks media bytes as unverified and unadoptable.
 */
export type ParkComfyR3ArtifactMetadata = {
  readonly requestId: string;
  readonly contextId: string;
  readonly projectId: string;
  readonly status: "succeeded";
  readonly inputHash: string;
  readonly artifact: {
    readonly assetId: string;
    readonly sha256: string;
    readonly mime: string;
    readonly bytes: number;
    readonly width: number;
    readonly height: number;
    /** Controlled HTTPS URL metadata; it is never fetched or proxied here. */
    readonly controlledUrl: string;
  };
  readonly media: {
    readonly bytesVerified: false;
    readonly adoptable: false;
    readonly reason: "r3_artifact_metadata_only";
  };
};

/**
 * Trusted prepare input. Only `registrationId` and `sourceContextId` cross the
 * wire. The private snapshot is persisted in the server-only ledger for stable
 * request binding and is never sent to the factory by this client.
 */
export type ParkComfyR3PrepareInput = {
  readonly registrationId: string;
  readonly sourceContextId: string;
  readonly snapshot: Readonly<Record<string, unknown>>;
};

export type ParkComfyR3SubmitInput = {
  readonly contextId: string;
  readonly operation: "keyframe";
  readonly requestId: string;
};

export type ParkComfyR3QueryInput = {
  readonly contextId: string;
  readonly requestId: string;
};

export type ParkComfyR3CancelInput = {
  readonly contextId: string;
  readonly requestId: string;
  readonly cancelRequestId: string;
};

export type ParkComfyR3ArtifactInput = {
  readonly contextId: string;
  readonly requestId: string;
};

export type ParkComfyR3Endpoint = {
  readonly baseUrl: string;
  readonly requestTimeoutMs?: number;
  readonly maxJsonBytes?: number;
};

export type ParkComfyR3AuthHeader = () => string | Promise<string>;

export type ParkComfyR3ClientOptions = {
  /** Validated frozen `HTTP-CONTRACT-FIXTURE.json` document. */
  readonly contract: unknown;
  /** Explicit service origin. There is no built-in production origin. */
  readonly endpoint: unknown;
  readonly ledger: ParkComfyOperationLedger;
  /** Host-owned authentication proof; the fixture's synthetic token is test-only. */
  readonly authHeader: ParkComfyR3AuthHeader;
  readonly transport?: ParkComfyTransport;
  readonly now?: () => number;
};
