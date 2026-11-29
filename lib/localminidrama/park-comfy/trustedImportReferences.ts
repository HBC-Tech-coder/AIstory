import "server-only";

import { createHash } from "node:crypto";

import { readCachedMedia } from "@/lib/engine/mediaCache";
import { getProjectAsset } from "@/lib/project-assets/repository";
import type { ProjectAsset } from "@/lib/project-assets/types";

import { LocalMiniDramaParkComfyError } from "./errors";
import { isSha256Hex } from "./identity";
import { LOCAL_DRAMA_IMPORT_LIMITS } from "./localDramaImport/contract";
import {
  parseParkComfyTrustedImportRequest,
  type ParkComfyTrustedImportReference,
  type ParkComfyTrustedImportRequest,
} from "./trustedImport";
import type { ParkComfyTrustedImportPlan } from "./trustedImportPlan";

/** The only controlled media URL form an AIstory ProjectAsset may reference. */
const CONTROLLED_IMAGE_URL =
  /^\/api\/aistory-cache\/media\/([a-f0-9]{64}\.(png|jpe?g|webp))$/;

const IMAGE_MIME_BY_EXTENSION = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
} as const);

type ImageMime = (typeof IMAGE_MIME_BY_EXTENSION)[keyof typeof IMAGE_MIME_BY_EXTENSION];
const ACCEPTED_IMAGE_MIME = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export type ParkComfyProjectAssetLoader = (
  projectId: number,
  assetId: string,
) => Promise<ProjectAsset | undefined>;

export type ParkComfyCachedMediaReader = (
  file: string,
) => Promise<{ readonly body: Uint8Array; readonly contentType: string } | null>;

export type ParkComfyTrustedImportRequestBuildOptions = {
  readonly plan: ParkComfyTrustedImportPlan;
  /** Exact selected AIstory project; the plan must target it. */
  readonly projectId: number;
  readonly loadProjectAsset?: ParkComfyProjectAssetLoader;
  readonly readCachedMediaFile?: ParkComfyCachedMediaReader;
};

function invalidReference(message: string): never {
  throw new LocalMiniDramaParkComfyError("invalid_request", { message });
}

function normalizeContentType(value: string): string {
  return value.split(";")[0]?.trim().toLowerCase() ?? "";
}

function extensionOf(file: string): keyof typeof IMAGE_MIME_BY_EXTENSION {
  const extension = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  if (extension === "jpeg") return "jpeg";
  if (extension === "jpg") return "jpg";
  if (extension === "webp") return "webp";
  return "png";
}

function hasImageMagic(mime: ImageMime, bytes: Uint8Array): boolean {
  if (mime === "image/png") {
    return (
      bytes.byteLength >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mime === "image/jpeg") {
    return (
      bytes.byteLength >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    );
  }
  if (mime === "image/webp") {
    return (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

function referenceFilename(
  shotId: string,
  index: number,
  extension: keyof typeof IMAGE_MIME_BY_EXTENSION,
): string {
  const safeShot = shotId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return `ref-${index + 1}-${safeShot}.${extension}`;
}

async function loadTrustedReference(input: {
  readonly plan: ParkComfyTrustedImportPlan;
  readonly index: number;
  readonly loadProjectAsset: ParkComfyProjectAssetLoader;
  readonly readMedia: ParkComfyCachedMediaReader;
}): Promise<ParkComfyTrustedImportReference> {
  const shot = input.plan.shots[input.index];
  if (shot === undefined) invalidReference("受信任导入计划的镜头缺失。");

  const asset = await input.loadProjectAsset(
    input.plan.projectId,
    shot.referenceProjectAssetId,
  );
  if (asset === undefined) {
    invalidReference("受信任导入参考图不属于该 AIstory 项目或不存在。");
  }
  if (asset.projectId !== input.plan.projectId) {
    invalidReference("受信任导入参考图不属于该 AIstory 项目。");
  }
  if (asset.status !== "ready" || asset.modality !== "image") {
    invalidReference("受信任导入参考图不是就绪图片素材。");
  }
  const mime = normalizeContentType(asset.contentType);
  if (!ACCEPTED_IMAGE_MIME.has(mime) || !isSha256Hex(asset.contentHash)) {
    invalidReference("受信任导入参考图 MIME 或内容哈希无效。");
  }
  if (asset.contentHash !== shot.expectedSha256) {
    invalidReference("受信任导入参考图哈希与计划不一致。");
  }
  if (
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes <= 0 ||
    asset.bytes > LOCAL_DRAMA_IMPORT_LIMITS.maxAssetBytes
  ) {
    invalidReference("受信任导入参考图字节数无效。");
  }
  const controlled = CONTROLLED_IMAGE_URL.exec(asset.url);
  if (!controlled) {
    invalidReference("受信任导入参考图必须指向受控媒体缓存。");
  }
  const file = controlled[1];
  if (file === undefined) {
    invalidReference("受信任导入参考图缓存地址无效。");
  }
  const extension = extensionOf(file);
  const extensionMime = IMAGE_MIME_BY_EXTENSION[extension];
  if (extensionMime !== mime) {
    invalidReference("受信任导入参考图缓存 MIME 与素材记录不一致。");
  }
  const cached = await input.readMedia(file);
  if (cached === null) {
    invalidReference("受信任导入参考图缓存缺失。");
  }
  const cachedMime = normalizeContentType(cached.contentType);
  const bytes = cached.body;
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength !== asset.bytes ||
    bytes.byteLength <= 0 ||
    bytes.byteLength > LOCAL_DRAMA_IMPORT_LIMITS.maxAssetBytes
  ) {
    invalidReference("受信任导入参考图缓存长度与素材记录不一致。");
  }
  if (cachedMime !== mime) {
    invalidReference("受信任导入参考图缓存 MIME 与素材记录不一致。");
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== asset.contentHash || digest !== shot.expectedSha256) {
    invalidReference("受信任导入参考图缓存哈希与素材记录不一致。");
  }
  if (!hasImageMagic(mime as ImageMime, bytes)) {
    invalidReference("受信任导入参考图字节内容不是受支持的图片格式。");
  }
  return {
    sourceShotId: shot.sourceShotId,
    filename: referenceFilename(shot.sourceShotId, input.index, extension),
    bytes,
    sha256: digest,
  };
}

/**
 * Build the existing in-memory `ParkComfyTrustedImportRequest` from a trusted
 * plan by reading each reference through the project-scoped ProjectAsset
 * repository and the content-addressed media cache.
 *
 * No new asset store or downloader is created, and no host request happens
 * here: every check is local and fails closed.
 */
export async function buildParkComfyTrustedImportRequest(
  options: ParkComfyTrustedImportRequestBuildOptions,
): Promise<ParkComfyTrustedImportRequest> {
  if (options.plan.projectId !== options.projectId) {
    invalidReference("所选项目与受信任导入计划不一致；未读取任何素材。");
  }
  const loadProjectAsset = options.loadProjectAsset ?? getProjectAsset;
  const readMedia = options.readCachedMediaFile ?? readCachedMedia;
  const references: ParkComfyTrustedImportReference[] = [];
  for (let index = 0; index < options.plan.shots.length; index += 1) {
    references.push(
      await loadTrustedReference({
        plan: options.plan,
        index,
        loadProjectAsset,
        readMedia,
      }),
    );
  }
  return parseParkComfyTrustedImportRequest({
    externalProjectId: options.plan.externalProjectId,
    requestId: options.plan.requestId,
    sourceRevision: options.plan.sourceRevision,
    script: options.plan.script,
    references,
  });
}
