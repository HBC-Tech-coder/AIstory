import "server-only";

import { localMiniDramaProjectAssetContentUrl } from "@/lib/localminidrama/owner/urls";

import { dedupeBlockers } from "./ports";
import type {
  ParkComfyBlocker,
  ParkComfyPersistedArtifact,
  ParkComfyPersistedArtifactMetadata,
  ParkComfyPersistedRun,
  ParkComfyPersistedShot,
  ParkComfyPublicArtifact,
  ParkComfyPublicArtifactMetadata,
  ParkComfyPublicRun,
  ParkComfyPublicShot,
  ParkComfyPublicShotState,
  ParkComfyRunStatus,
} from "./types";
import {
  LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER,
  LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER_LABEL,
} from "./types";

function derivedShotBlockers(
  shot: ParkComfyPersistedShot,
): readonly ParkComfyBlocker[] {
  const blockers: ParkComfyBlocker[] = [...shot.blockers];
  if (shot.approval === "rejected") {
    blockers.push({
      code: "shot_not_approved",
      message: "该镜头已被服务端拒绝，不能参与最终合成。",
    });
  }
  if (shot.artifact.state === "adopted" && shot.approval !== "approved") {
    blockers.push({
      code: "shot_not_approved",
      message: "该镜头视频已生成，但仍需要工厂审批后才能合成。",
    });
  }
  return dedupeBlockers(blockers);
}

export function runBlockers(run: ParkComfyPersistedRun): ParkComfyBlocker[] {
  const blockers: ParkComfyBlocker[] = [...run.blockers];
  for (const shot of run.shots) {
    blockers.push(...derivedShotBlockers(shot));
  }
  blockers.push(...run.composition.blockers);
  if (run.composition.state === "unknown") {
    blockers.push({
      code: "composition_outcome_unknown",
      message: "最终合成结果未知；只能查询，不能重试出新请求。",
    });
  }
  if (run.composition.state === "failed") {
    blockers.push({
      code: "composition_failed",
      message: "最终合成未成功，当前运行不会被报告为完成。",
    });
  }
  if (run.composition.state === "verified") {
    const adoptionBlocked = run.composition.blockers.some(
      (blocker) => blocker.code === "artifact_adoption_blocked",
    );
    if (!adoptionBlocked) {
      blockers.push({
        code: "artifact_adoption_not_configured",
        message: "最终合成字节已校验，但尚未安全写入 ProjectAsset 注册表。",
      });
    }
  }
  return dedupeBlockers(blockers);
}

function terminalRequestFailure(shot: ParkComfyPersistedShot): boolean {
  return (
    shot.context.state === "failed" ||
    shot.request.state === "failed" ||
    shot.artifact.state === "failed"
  );
}

function pendingQuery(shot: ParkComfyPersistedShot): boolean {
  return (
    shot.context.state === "unknown" ||
    shot.request.state === "unknown" ||
    shot.artifact.state === "unknown"
  );
}

function blockedShot(shot: ParkComfyPersistedShot): boolean {
  if (
    shot.context.state === "expired" ||
    shot.artifact.state === "blocked" ||
    shot.context.state === "unknown"
  ) {
    return true;
  }
  return (
    shot.artifact.state === "verified" &&
    shot.blockers.some(
      (blocker) =>
        blocker.code === "artifact_adoption_not_configured" ||
        blocker.code === "artifact_adoption_blocked",
    )
  );
}

export function recomputeRunStatus(run: ParkComfyPersistedRun): ParkComfyRunStatus {
  if (run.composition.state === "succeeded") return "succeeded";
  if (
    run.composition.state === "preparing" ||
    run.composition.state === "submitting" ||
    run.composition.state === "queued" ||
    run.composition.state === "running"
  ) {
    return "composing";
  }
  if (
    run.composition.state === "failed" ||
    run.composition.state === "unknown" ||
    run.composition.state === "blocked" ||
    run.composition.state === "verified"
  ) {
    return "blocked";
  }
  if (run.shots.some(terminalRequestFailure)) {
    return "failed";
  }
  const allAdopted = run.shots.every(
    (shot) => shot.artifact.state === "adopted",
  );
  if (allAdopted) {
    const allApproved = run.shots.every((shot) => shot.approval === "approved");
    return allApproved ? "ready_to_compose" : "awaiting_approval";
  }
  if (run.shots.some(blockedShot)) {
    return "blocked";
  }
  if (run.shots.some(pendingQuery)) {
    return "awaiting_query";
  }
  if (
    run.shots.some(
      (shot) =>
        shot.context.state === "preparing" ||
        shot.request.state === "submitting" ||
        shot.request.state === "queued" ||
        shot.request.state === "running" ||
        shot.artifact.state === "fetching",
    )
  ) {
    return "running";
  }
  return "queued";
}

export function recomputeRun(run: ParkComfyPersistedRun): ParkComfyPersistedRun {
  return Object.freeze({
    ...run,
    status: recomputeRunStatus(run),
    blockers: Object.freeze(runBlockers(run)),
  });
}

export function publicArtifactMetadata(
  metadata: ParkComfyPersistedArtifactMetadata,
  adopted: boolean,
  projectId: number,
  projectAssetId?: string,
): ParkComfyPublicArtifactMetadata {
  const controlledUrl =
    adopted && projectAssetId
      ? localMiniDramaProjectAssetContentUrl(projectId, projectAssetId)
      : undefined;
  return Object.freeze({
    sha256: metadata.sha256,
    mime: metadata.mime,
    bytes: metadata.bytes,
    width: metadata.width,
    height: metadata.height,
    fps: metadata.fps,
    frames: metadata.frames,
    durationSeconds: metadata.durationSeconds,
    hasAudio: metadata.hasAudio,
    adopted,
    ...(controlledUrl === undefined
      ? {}
      : {
          adoptedAssetId: projectAssetId,
          playbackUrl: controlledUrl,
          downloadUrl: controlledUrl,
        }),
  });
}

export function publicArtifact(
  artifact: ParkComfyPersistedArtifact,
  blockers: readonly ParkComfyBlocker[],
  projectId: number,
): ParkComfyPublicArtifact {
  return Object.freeze({
    state: artifact.state,
    adopted: artifact.state === "adopted",
    ...(artifact.metadata === undefined
      ? {}
      : {
          metadata: publicArtifactMetadata(
            artifact.metadata,
            artifact.state === "adopted",
            projectId,
            artifact.projectAssetId,
          ),
        }),
    blockers: Object.freeze([...blockers]),
  });
}

function publicShotState(
  shot: ParkComfyPersistedShot,
): ParkComfyPublicShotState {
  if (shot.context.state === "expired") return "expired";
  if (
    shot.context.state === "unknown" ||
    shot.request.state === "unknown" ||
    shot.artifact.state === "unknown"
  ) {
    return "unknown";
  }
  if (terminalRequestFailure(shot)) return "failed";
  if (shot.artifact.state === "blocked") return "blocked";
  if (shot.artifact.state === "adopted") return "adopted";
  if (shot.artifact.state === "verified") return "video_verified";
  if (shot.request.state === "queued" || shot.request.state === "running") {
    return "running";
  }
  if (shot.request.state === "submitting") return "submitting";
  if (shot.request.state === "succeeded") return "running";
  if (shot.context.state === "prepared") return "prepared";
  if (shot.context.state === "preparing") return "preparing";
  return "pending";
}

function toPublicShot(
  shot: ParkComfyPersistedShot,
  projectId: number,
): ParkComfyPublicShot {
  const blockers = derivedShotBlockers(shot);
  return Object.freeze({
    shotId: shot.shotId,
    shotRef: shot.shotRef,
    shotRevision: shot.shotRevision,
    order: shot.order,
    requestId: shot.requestId,
    state: publicShotState(shot),
    contextState: shot.context.state,
    requestState: shot.request.state,
    artifactState: shot.artifact.state,
    approval: shot.approval,
    providerJobKnown: shot.request.jobId !== undefined,
    ...(shot.artifact.metadata === undefined
      ? {}
      : {
          artifact: publicArtifactMetadata(
            shot.artifact.metadata,
            shot.artifact.state === "adopted",
            projectId,
            shot.artifact.projectAssetId,
          ),
        }),
    blockers: Object.freeze(blockers),
    updatedAt: shot.updatedAt,
  });
}

/**
 * Public projection. Prompts, snapshots, provider tokens, host context/job ids,
 * host artifact URLs/asset ids, output paths, workflow JSON, actors, ACLs and
 * credentials are omitted. After adoption only the safe ProjectAsset id and
 * controlled AIstory delivery URL are added.
 */
export function toPublicRunDto(run: ParkComfyPersistedRun): ParkComfyPublicRun {
  const recomputed = recomputeRun(run);
  return Object.freeze({
    runId: recomputed.runId,
    provider: LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER,
    providerLabel: LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER_LABEL,
    projectId: recomputed.projectId,
    projectRef: recomputed.projectRef,
    dramaRef: recomputed.dramaRef,
    productionRef: recomputed.productionRef,
    sourceRevision: recomputed.sourceRevision,
    contextRevision: recomputed.contextRevision,
    runFingerprint: recomputed.runFingerprint,
    status: recomputed.status,
    shots: Object.freeze(
      recomputed.shots.map((shot) => toPublicShot(shot, recomputed.projectId)),
    ),
    composition: Object.freeze({
      state: recomputed.composition.state,
      artifact: publicArtifact(
        recomputed.composition.artifact,
        recomputed.composition.blockers,
        recomputed.projectId,
      ),
      blockers: Object.freeze([...recomputed.composition.blockers]),
      ...(recomputed.composition.startedAt === undefined
        ? {}
        : { startedAt: recomputed.composition.startedAt }),
      ...(recomputed.composition.completedAt === undefined
        ? {}
        : { completedAt: recomputed.composition.completedAt }),
    }),
    blockers: Object.freeze([...recomputed.blockers]),
    createdAt: recomputed.createdAt,
    updatedAt: recomputed.updatedAt,
  });
}
