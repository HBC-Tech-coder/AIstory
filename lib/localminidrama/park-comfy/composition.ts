import "server-only";

import type { ParkComfyBlocker, ParkComfyPersistedRun } from "./types";

export type ParkComfyAdoptedClip = {
  readonly shotId: string;
  readonly shotRef: string;
  readonly shotRevision: number;
  readonly requestId: string;
  readonly sha256: string;
  readonly mime: "video/mp4";
  readonly bytes: number;
  readonly frames: number;
};

export type ParkComfyCompositionGate =
  | {
      readonly ready: true;
      readonly clips: readonly ParkComfyAdoptedClip[];
    }
  | {
      readonly ready: false;
      readonly blockers: readonly ParkComfyBlocker[];
    };

/**
 * Strict composition gate. The host composes all shots in order, so AIstory
 * requests `compose` only when every authorized shot has a byte-verified,
 * adopted video. There is no first-clip fallback and no partial-success path.
 */
export function evaluateParkComfyCompositionReadiness(
  run: ParkComfyPersistedRun,
): ParkComfyCompositionGate {
  if (run.shots.length === 0) {
    return {
      ready: false,
      blockers: [
        {
          code: "shot_result_missing",
          message: "没有任何已授权镜头，不能合成。",
        },
      ],
    };
  }
  const blockers: ParkComfyBlocker[] = [];
  const clips: ParkComfyAdoptedClip[] = [];
  for (const shot of [...run.shots].sort((a, b) => a.order - b.order)) {
    if (shot.approval !== "approved") {
      blockers.push({
        code: "shot_not_approved",
        message: `镜头 ${shot.shotId} 尚未被服务端批准。`,
      });
      continue;
    }
    if (
      shot.artifact.state !== "adopted" ||
      shot.artifact.metadata === undefined ||
      shot.artifact.contentSha256 === undefined ||
      shot.artifact.contentSha256 !== shot.artifact.metadata.sha256
    ) {
      blockers.push({
        code: "shot_result_missing",
        message: `镜头 ${shot.shotId} 缺少已完成字节校验并采用的视频。`,
      });
      continue;
    }
    clips.push({
      shotId: shot.shotId,
      shotRef: shot.shotRef,
      shotRevision: shot.shotRevision,
      requestId: shot.requestId,
      sha256: shot.artifact.contentSha256,
      mime: shot.artifact.metadata.mime,
      bytes: shot.artifact.metadata.bytes,
      frames: shot.artifact.metadata.frames,
    });
  }
  if (clips.length !== run.shots.length || blockers.length > 0) {
    if (blockers.length === 0) {
      blockers.push({
        code: "shot_count_mismatch",
        message: "合成镜头数量与已授权镜头数量不一致。",
      });
    }
    return { ready: false, blockers };
  }
  return { ready: true, clips: Object.freeze(clips) };
}

/**
 * The host guarantees all-shot order/hash/probe. AIstory still rejects a
 * composed artifact that is not a positive-length MP4 or whose byte identity
 * differs from the verified download it adopted.
 */
export function validateParkComfyComposedArtifact(input: {
  readonly metadata: {
    readonly mime: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly frames: number;
  };
  readonly verifiedSha256: string | null;
  readonly expectedShotCount: number;
}): { readonly ok: true } | { readonly ok: false; readonly blocker: ParkComfyBlocker } {
  if (
    input.metadata.mime !== "video/mp4" ||
    !/^[0-9a-f]{64}$/.test(input.metadata.sha256) ||
    !Number.isSafeInteger(input.metadata.bytes) ||
    input.metadata.bytes <= 0 ||
    !Number.isSafeInteger(input.metadata.frames) ||
    input.metadata.frames <= 0 ||
    input.expectedShotCount <= 0
  ) {
    return {
      ok: false,
      blocker: {
        code: "composition_invalid_result",
        message: "最终合成产物元数据无效，不能报告为完成。",
      },
    };
  }
  if (
    input.verifiedSha256 !== null &&
    input.verifiedSha256 !== input.metadata.sha256
  ) {
    return {
      ok: false,
      blocker: {
        code: "composition_invalid_result",
        message: "最终合成产物哈希与已校验字节不一致。",
      },
    };
  }
  return { ok: true };
}
