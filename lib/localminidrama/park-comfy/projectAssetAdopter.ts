import "server-only";

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import { cacheMediaBytes, readCachedMedia } from "@/lib/engine/mediaCache";
import {
  findProjectAssetByJobId,
  ProjectAssetConflictError,
  saveProjectAssetIfAbsentStrict,
} from "@/lib/project-assets/repository";
import { isSafeProjectAssetId } from "@/lib/project-assets/delivery";
import type {
  ProjectAsset,
  ProjectAssetOrientation,
} from "@/lib/project-assets/types";

import { isBoundedId, isSha256Hex } from "./identity";
import type { LocalDramaR1VerifiedContent } from "./localDramaR1/types";
import type {
  ParkComfyArtifactAdopter,
  ParkComfyArtifactAdoptionOutcome,
} from "./ports";
import type { ParkComfyPersistedArtifactMetadata } from "./types";

const CACHED_VIDEO_URL = /^\/api\/aistory-cache\/media\/([a-f0-9]{64}\.mp4)$/;
const ADOPTION_MODE = "local_development";
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;

export type ParkComfyAdoptionIdentity = {
  readonly runId: string;
  readonly requestId: string;
  /** Provenance/conflict metadata, not part of the stable key. */
  readonly shotId?: string | null;
};

function blocked(
  code: string,
  message: string,
): ParkComfyArtifactAdoptionOutcome {
  return { outcome: "blocked", code, message };
}

function normalizeContentType(value: string): string {
  return value.split(";")[0]?.trim().toLowerCase() ?? "";
}

/**
 * Stable, opaque adoption identity for one run/request. It deliberately
 * excludes bytes and shot id: a replayed adoption maps to the same identity,
 * while a changed shot, project or content is rejected as a conflict instead
 * of minting another asset.
 */
export function parkComfyAdoptionKey(
  input: ParkComfyAdoptionIdentity,
): string {
  const digest = createHash("sha256")
    .update(input.runId)
    .update("\0")
    .update(input.requestId)
    .digest("hex");
  return `park-comfy:${digest}`;
}

function orientationOf(
  width: number,
  height: number,
): ProjectAssetOrientation {
  if (width === height) return "square";
  return width > height ? "landscape" : "portrait";
}

function hasIsoBmffHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  return (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  );
}

function verifyContent(
  metadata: ParkComfyPersistedArtifactMetadata,
  content: LocalDramaR1VerifiedContent,
): { sha256: string; bytes: Uint8Array } | ParkComfyArtifactAdoptionOutcome {
  if (
    metadata.mime !== "video/mp4" ||
    content.mime !== "video/mp4" ||
    content.status !== 200 ||
    content.partial !== false ||
    content.sha256 === null ||
    !isSha256Hex(metadata.sha256) ||
    !isSha256Hex(content.sha256) ||
    !isSha256Hex(content.etagSha256) ||
    content.sha256 !== metadata.sha256 ||
    content.etagSha256 !== metadata.sha256
  ) {
    return blocked(
      "adoption_invalid_content",
      "视频字节或 MIME 未经完整校验，未写入 ProjectAsset。",
    );
  }
  const bytes = content.bytes;
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength <= 0 ||
    bytes.byteLength > MAX_VIDEO_BYTES ||
    !Number.isSafeInteger(metadata.bytes) ||
    metadata.bytes <= 0 ||
    content.totalBytes !== metadata.bytes ||
    bytes.byteLength !== metadata.bytes
  ) {
    return blocked(
      "adoption_invalid_content",
      "视频字节长度与元数据不一致，未写入 ProjectAsset。",
    );
  }
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");
  if (actualSha256 !== metadata.sha256 || !hasIsoBmffHeader(bytes)) {
    return blocked(
      "adoption_invalid_content",
      "视频字节哈希或容器格式校验失败，未写入 ProjectAsset。",
    );
  }
  if (
    !Number.isSafeInteger(metadata.width) ||
    metadata.width <= 0 ||
    !Number.isSafeInteger(metadata.height) ||
    metadata.height <= 0 ||
    !Number.isSafeInteger(metadata.frames) ||
    metadata.frames <= 0 ||
    !Number.isFinite(metadata.fps) ||
    metadata.fps <= 0
  ) {
    return blocked(
      "adoption_invalid_content",
      "视频元数据不完整，未写入 ProjectAsset。",
    );
  }
  return { sha256: actualSha256, bytes };
}

async function reconcileExisting(input: {
  readonly existing: ProjectAsset;
  readonly projectId: number;
  readonly adoptionKey: string;
  readonly identity: ParkComfyAdoptionIdentity;
  readonly sha256: string;
  readonly bytes: number;
}): Promise<ParkComfyArtifactAdoptionOutcome> {
  const { existing } = input;
  if (
    existing.projectId !== input.projectId ||
    existing.jobId !== input.adoptionKey ||
    existing.provider !== "park-comfy" ||
    existing.modality !== "video" ||
    existing.status !== "ready" ||
    normalizeContentType(existing.contentType) !== "video/mp4" ||
    existing.contentHash !== input.sha256 ||
    existing.bytes !== input.bytes ||
    existing.provenance.source !== "aistory-park-comfy" ||
    existing.provenance.runId !== input.identity.runId ||
    existing.provenance.shotId !== input.identity.shotId ||
    existing.provenance.requestId !== input.identity.requestId
  ) {
    return blocked(
      "adoption_identity_conflict",
      "同一采用身份已绑定不同项目或不同内容；未创建第二个资产，也未覆盖原资产。",
    );
  }
  const media = CACHED_VIDEO_URL.exec(existing.url);
  if (!media || !isSafeProjectAssetId(existing.id)) {
    return blocked(
      "adoption_cache_unavailable",
      "已采用资产不再指向受控媒体缓存；不会重新写入或覆盖。",
    );
  }
  const cached = await readCachedMedia(media[1]!);
  if (!cached) {
    return blocked(
      "adoption_cache_unavailable",
      "已采用资产的本地媒体缓存缺失；不会重新写入或覆盖。",
    );
  }
  const cachedType = normalizeContentType(cached.contentType);
  const cachedHash = createHash("sha256")
    .update(cached.body)
    .digest("hex");
  if (
    cachedType !== "video/mp4" ||
    cachedHash !== existing.contentHash ||
    cached.body.byteLength !== existing.bytes
  ) {
    return blocked(
      "adoption_cache_unavailable",
      "已采用资产的媒体缓存校验失败；不会重新写入或覆盖。",
    );
  }
  return { outcome: "adopted", projectAssetId: existing.id };
}

class LocalProjectAssetAdopter implements ParkComfyArtifactAdopter {
  async adopt(input: {
    readonly projectId: number;
    readonly runId: string;
    readonly shotId: string | null;
    readonly requestId: string;
    readonly metadata: ParkComfyPersistedArtifactMetadata;
    readonly content: LocalDramaR1VerifiedContent;
  }): Promise<ParkComfyArtifactAdoptionOutcome> {
    if (
      !Number.isSafeInteger(input.projectId) ||
      input.projectId <= 0 ||
      !isBoundedId(input.runId) ||
      !isBoundedId(input.requestId) ||
      (input.shotId !== null && !isBoundedId(input.shotId))
    ) {
      return blocked(
        "adoption_invalid_identity",
        "采用身份无效，未写入 ProjectAsset。",
      );
    }
    const verified = verifyContent(input.metadata, input.content);
    if ("outcome" in verified) return verified;

    const identity: ParkComfyAdoptionIdentity = {
      runId: input.runId,
      shotId: input.shotId,
      requestId: input.requestId,
    };
    const adoptionKey = parkComfyAdoptionKey(identity);
    const existing = await findProjectAssetByJobId(adoptionKey);
    if (existing) {
      return reconcileExisting({
        existing,
        projectId: input.projectId,
        adoptionKey,
        identity,
        sha256: verified.sha256,
        bytes: verified.bytes.byteLength,
      });
    }

    let cachedUrl: string;
    let cachedFile: string;
    try {
      const cached = await cacheMediaBytes(verified.bytes, "video/mp4");
      cachedUrl = cached.url;
      cachedFile = cached.file;
    } catch {
      return blocked(
        "adoption_write_failed",
        "受控媒体缓存写入失败，未创建 ProjectAsset。",
      );
    }
    const media = CACHED_VIDEO_URL.exec(cachedUrl);
    if (!media || media[1] !== cachedFile) {
      return blocked(
        "adoption_write_failed",
        "受控媒体缓存地址无效，未创建 ProjectAsset。",
      );
    }
    const reread = await readCachedMedia(cachedFile);
    if (!reread) {
      return blocked(
        "adoption_write_failed",
        "受控媒体缓存回读失败，未创建 ProjectAsset。",
      );
    }
    const rereadHash = createHash("sha256")
      .update(reread.body)
      .digest("hex");
    if (
      normalizeContentType(reread.contentType) !== "video/mp4" ||
      rereadHash !== verified.sha256 ||
      reread.body.byteLength !== verified.bytes.byteLength
    ) {
      return blocked(
        "adoption_write_failed",
        "受控媒体缓存回读校验失败，未创建 ProjectAsset。",
      );
    }

    const now = new Date().toISOString();
    const candidate: ProjectAsset = {
      id: randomUUID(),
      projectId: input.projectId,
      jobId: adoptionKey,
      provider: "park-comfy",
      modality: "video",
      status: "ready",
      name:
        input.shotId === null
          ? `AIstory 本地合成 ${verified.sha256.slice(0, 8)}`
          : `AIstory 本地镜头 ${input.shotId} ${verified.sha256.slice(0, 8)}`,
      url: cachedUrl,
      contentHash: verified.sha256,
      contentType: "video/mp4",
      bytes: verified.bytes.byteLength,
      orientation: orientationOf(input.metadata.width, input.metadata.height),
      provenance: {
        source: "aistory-park-comfy",
        runId: input.runId,
        shotId: input.shotId,
        requestId: input.requestId,
      },
      generatedAt: now,
      createdAt: now,
    };
    try {
      const saved = await saveProjectAssetIfAbsentStrict(candidate);
      return { outcome: "adopted", projectAssetId: saved.asset.id };
    } catch (error) {
      if (error instanceof ProjectAssetConflictError) {
        return blocked(
          "adoption_identity_conflict",
          "同一采用身份已绑定不同项目或不同内容；未创建第二个资产，也未覆盖原资产。",
        );
      }
      return blocked(
        "adoption_write_failed",
        "ProjectAsset 注册表写入失败，未报告为已采用。",
      );
    }
  }
}

export function createLocalProjectAssetAdopter(): ParkComfyArtifactAdopter {
  return new LocalProjectAssetAdopter();
}

/**
 * Narrow default adopter. It stays fail-closed unless local development is
 * selected or no production runtime is active, and every configured local
 * directory must be absolute. Errors during adoption still fail closed.
 */
export function resolveParkComfyArtifactAdopterFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ParkComfyArtifactAdopter | undefined {
  const mode = env.AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION;
  if (mode === "disabled") return undefined;
  if (mode !== undefined && mode !== "" && mode !== ADOPTION_MODE) {
    return undefined;
  }
  if (mode !== ADOPTION_MODE && env.NODE_ENV === "production") {
    return undefined;
  }
  for (const dir of [
    env.AISTORY_PROJECT_ASSET_DIR,
    env.AISTORY_CACHE_DIR,
  ]) {
    if (dir !== undefined && dir !== "" && !path.isAbsolute(dir)) {
      return undefined;
    }
  }
  return createLocalProjectAssetAdopter();
}
