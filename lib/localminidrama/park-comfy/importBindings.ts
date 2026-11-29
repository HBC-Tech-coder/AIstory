import "server-only";

import type { ParkComfyImportProjection } from "./trustedImport";
import { sha256HexValue } from "./identity";
import type {
  ParkComfyComposeClipIdentity,
  ParkComfyComposeVerificationInput,
  ParkComfyComposeVerificationOutcome,
  ParkComfyPerShotBindingResolution,
  ParkComfyBlocker,
} from "./types";
import type {
  ParkComfyComposeInputVerifier,
  ParkComfyPerShotBindingResolver,
} from "./ports";
import type { LocalDramaContextSnapshot } from "./localDramaImport/types";

export const PARK_COMFY_IMPORT_REGISTRATION_PREFIX = "lmreg" as const;
export const PARK_COMFY_COMPOSE_REGISTRATION_PREFIX = "lmcreg" as const;

export type ParkComfyImportBindingSource = {
  ensure(): Promise<ParkComfyImportProjection>;
};

export type ParkComfySnapshotSource = {
  getSnapshot(contextId: string): Promise<LocalDramaContextSnapshot>;
};

function blocked(code: ParkComfyBlocker["code"], message: string): ParkComfyBlocker {
  return { code, message };
}

function deriveBoundedId(prefix: string, value: unknown): string {
  return `${prefix}_${sha256HexValue(value).slice(0, 40)}`;
}

/** Stable per-run compose registration id; replay and restart reuse exactly. */
export function deriveParkComfyComposeRegistrationId(input: {
  readonly hostProjectId: string;
  readonly runId: string;
  readonly composeSourceContextId: string;
}): string {
  return deriveBoundedId(PARK_COMFY_COMPOSE_REGISTRATION_PREFIX, {
    hostProjectId: input.hostProjectId,
    runId: input.runId,
    composeSourceContextId: input.composeSourceContextId,
    kind: "compose-registration",
  });
}

function deriveShotRegistrationId(input: {
  readonly hostProjectId: string;
  readonly runId: string;
  readonly sourceContextId: string;
  readonly shotId: string;
  readonly contextRevision: string;
}): string {
  return deriveBoundedId(PARK_COMFY_IMPORT_REGISTRATION_PREFIX, {
    hostProjectId: input.hostProjectId,
    runId: input.runId,
    sourceContextId: input.sourceContextId,
    shotId: input.shotId,
    contextRevision: input.contextRevision,
    kind: "shot-registration",
  });
}

/**
 * Server-only per-shot resolver backed by the trusted import projection: one
 * imported host shot id maps to its distinct source context and the exact host
 * production identity.
 */
export function createParkComfyImportPerShotBindingResolver(options: {
  readonly source: ParkComfyImportBindingSource;
  /** Exact configured AIstory project id. Never browser supplied. */
  readonly projectId: number;
  /** Exact configured external (host production) project id. */
  readonly externalProjectId: string;
  /** Exact configured host Domain project id. */
  readonly hostProjectId: string;
}): ParkComfyPerShotBindingResolver {
  return {
    async resolve(input): Promise<ParkComfyPerShotBindingResolution> {
      // The browser/request project scope is checked before reading the trusted
      // import or touching the host: another AIstory project may never reuse
      // this production's import or assets.
      if (input.projectId !== options.projectId) {
        return {
          outcome: "conflict",
          blocker: blocked(
            "host_identity_mismatch",
            "请求的 AIstory 项目与已配置项目不一致；未准备或提交任何主机请求。",
          ),
        };
      }
      let projection: ParkComfyImportProjection;
      try {
        projection = await options.source.ensure();
      } catch {
        return {
          outcome: "unavailable",
          blocker: blocked(
            "per_shot_binding_missing",
            "受信任导入不可用；未准备或提交任何主机请求。",
          ),
        };
      }
      if (
        projection.hostProjectId !== options.hostProjectId ||
        projection.externalProjectId !== options.externalProjectId
      ) {
        return {
          outcome: "conflict",
          blocker: blocked(
            "host_identity_mismatch",
            "受信任导入的 host/外部项目身份与当前操作者配置不一致；未提交。",
          ),
        };
      }
      if (
        projection.status !== "needs_confirmation" ||
        projection.productionId === null
      ) {
        return {
          outcome: "unavailable",
          blocker: blocked(
            "trusted_import_not_ready",
            "受信任导入尚未处于 needs_confirmation 完成态；不会开始生成。",
          ),
        };
      }
      const shot = projection.shots.find(
        (entry) => entry.sourceShotId === input.shotId,
      );
      if (shot === undefined) {
        return {
          outcome: "missing",
          blocker: blocked(
            "per_shot_binding_missing",
            `镜头 ${input.shotId} 不属于受信任导入结果；未准备或提交。`,
          ),
        };
      }
      return {
        outcome: "ready",
        binding: Object.freeze({
          registrationId: deriveShotRegistrationId({
            hostProjectId: projection.hostProjectId,
            runId: input.runId,
            sourceContextId: shot.sourceContextId,
            shotId: shot.hostShotId,
            contextRevision: input.contextRevision,
          }),
          sourceContextId: shot.sourceContextId,
          hostProjectId: projection.hostProjectId,
          hostProductionId: projection.productionId,
          hostShotId: shot.hostShotId,
        }),
      };
    },
  };
}

/** Server-only diagnostic record; retained, never projected to a browser. */
export type ParkComfySnapshotDiagnostic = {
  readonly contextId: string;
  readonly snapshotHash: string;
  readonly productionId: string;
  readonly revision: number;
  readonly operation: "video" | "compose";
  readonly clips: readonly {
    readonly shotId: string;
    readonly mediaId: string;
    readonly sha256: string;
  }[];
};

export type ParkComfySnapshotComposeVerifier = ParkComfyComposeInputVerifier & {
  /** Server-only factory clip diagnostics keyed by context id. */
  snapshotDiagnostics(
    contextId: string,
  ): ParkComfySnapshotDiagnostic | undefined;
};

function composeFailure(message: string): ParkComfyComposeVerificationOutcome {
  return {
    outcome: "blocked",
    blocker: blocked("compose_input_verification_failed", message),
  };
}

function composeIdentityFailure(
  message: string,
): ParkComfyComposeVerificationOutcome {
  return {
    outcome: "blocked",
    blocker: blocked("host_identity_mismatch", message),
  };
}

/**
 * Exact v2 frozen-snapshot compose verifier.
 *
 * It compares the prepared context identity/hash, host production, operation,
 * the ordered host shot ids and every clip SHA against the local adopted clips.
 * Any missing, reordered or changed clip blocks before `createRequest`. The
 * factory `mediaId` is retained only in the server-only diagnostic map.
 */
export function createParkComfySnapshotComposeVerifier(options: {
  readonly source: ParkComfyImportBindingSource;
  readonly snapshots: ParkComfySnapshotSource;
  /** Exact configured AIstory project id. Never browser supplied. */
  readonly projectId: number;
  /** Exact configured external (host production) project id. */
  readonly externalProjectId: string;
  /** Exact configured host Domain project id. */
  readonly hostProjectId: string;
}): ParkComfySnapshotComposeVerifier {
  const diagnostics = new Map<string, ParkComfySnapshotDiagnostic>();

  async function verify(
    input: ParkComfyComposeVerificationInput,
  ): Promise<ParkComfyComposeVerificationOutcome> {
    // Block an out-of-scope project before reading the trusted import or the
    // host snapshot: no other AIstory project may reuse this production.
    if (input.projectId !== options.projectId) {
      return composeIdentityFailure(
        "请求的 AIstory 项目与已配置项目不一致；未提交合成请求。",
      );
    }
    let projection: ParkComfyImportProjection;
    try {
      projection = await options.source.ensure();
    } catch {
      return composeFailure("受信任导入不可用；未提交合成请求。");
    }
    if (
      projection.hostProjectId !== options.hostProjectId ||
      projection.externalProjectId !== options.externalProjectId
    ) {
      return composeIdentityFailure(
        "受信任导入的 host/外部项目身份与当前操作者配置不一致；未提交。",
      );
    }
    if (
      projection.status !== "needs_confirmation" ||
      projection.productionId === null
    ) {
      return composeFailure("受信任导入的 host 身份尚未就绪；未提交合成请求。");
    }
    let snapshot: LocalDramaContextSnapshot;
    try {
      snapshot = await options.snapshots.getSnapshot(input.contextId);
    } catch {
      return composeFailure("无法读取 v2 冻结快照；未提交合成请求。");
    }
    diagnostics.set(
      input.contextId,
      Object.freeze({
        contextId: snapshot.contextId,
        snapshotHash: snapshot.snapshotHash,
        productionId: snapshot.productionId,
        revision: snapshot.revision,
        operation: snapshot.operation,
        clips: Object.freeze(
          snapshot.clips.map((clip) =>
            Object.freeze({
              shotId: clip.shotId,
              mediaId: clip.mediaId,
              sha256: clip.sha256,
            }),
          ),
        ),
      }),
    );
    if (snapshot.contextId !== input.contextId) {
      return composeFailure("v2 快照 contextId 与已准备上下文不一致；未提交。");
    }
    if (snapshot.snapshotHash !== input.snapshotHash) {
      return composeFailure("v2 快照哈希与已准备上下文不一致；未提交。");
    }
    if (snapshot.productionId !== projection.productionId) {
      return {
        outcome: "blocked",
        blocker: blocked(
          "host_identity_mismatch",
          "v2 快照 productionId 与受信任导入制作身份不一致；未提交。",
        ),
      };
    }
    if (snapshot.operation !== "compose") {
      return composeFailure("v2 快照操作不是 compose；未提交。");
    }
    if (snapshot.clips.length === 0) {
      return composeFailure("v2 快照没有冻结剪辑；未提交合成请求。");
    }
    if (snapshot.clips.length !== input.clips.length) {
      return composeFailure(
        "v2 快照镜头数量与本地已采用剪辑数量不一致；未提交。",
      );
    }
    for (let index = 0; index < input.clips.length; index += 1) {
      const local: ParkComfyComposeClipIdentity | undefined = input.clips[index];
      const frozen = snapshot.clips[index];
      if (local === undefined || frozen === undefined) {
        return composeFailure("v2 快照镜头映射缺失；未提交。");
      }
      if (local.hostShotId !== frozen.shotId) {
        return composeFailure(
          `v2 快照第 ${index + 1} 个镜头身份/顺序不一致；未提交。`,
        );
      }
      if (local.contentSha256 !== frozen.sha256) {
        return composeFailure(
          `v2 快照第 ${index + 1} 个镜头 SHA 与已采用剪辑不一致；未提交。`,
        );
      }
    }
    return { outcome: "ready" };
  }

  return {
    verify,
    snapshotDiagnostics(contextId: string) {
      return diagnostics.get(contextId);
    },
  };
}

/**
 * Typed injection point for the later actual-user approval relay. It is not a
 * route and not an implementation: no issuer is wired, and the trusted-import
 * capability remains blocked until the real reviewedBy/actingService/revision
 * contract lands.
 */
export type ParkComfyApprovalTarget = {
  readonly projectId: number;
  readonly runId: string;
  readonly productionId: string;
  readonly productionRevision: string;
  readonly shotId: string | null;
  readonly referenceSha256: string;
};

export type ParkComfyApprovalDecision = {
  readonly approved: true;
  readonly reviewedBy: string;
  readonly actingService: string;
  readonly referenceSha256: string;
  readonly shotId: string | null;
  readonly productionRevision: string;
  readonly approvedAt: string;
};

export type ParkComfyApprovalRelayOutcome =
  | { readonly outcome: "approved"; readonly decision: ParkComfyApprovalDecision }
  | { readonly outcome: "blocked"; readonly blocker: ParkComfyBlocker };

export interface ParkComfyHumanApprovalIssuer {
  issue(target: ParkComfyApprovalTarget): Promise<ParkComfyApprovalRelayOutcome>;
}

/** Fail-closed default: no human approval can be inferred or relayed. */
export function createBlockedParkComfyHumanApprovalIssuer(): ParkComfyHumanApprovalIssuer {
  return {
    async issue(): Promise<ParkComfyApprovalRelayOutcome> {
      return {
        outcome: "blocked",
        blocker: blocked(
          "approval_relay_not_configured",
          "人工批准中继端点尚未接入；不会把浏览器 approved=true、服务身份或上传成功当作人工批准。",
        ),
      };
    },
  };
}
