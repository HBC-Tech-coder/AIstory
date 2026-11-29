import "server-only";

import { createHash, randomUUID } from "node:crypto";

import { cacheMediaBytes, readCachedMedia } from "@/lib/engine/mediaCache";
import {
  LOCAL_REFERENCE_PROVENANCE_SOURCE,
  resolveLocalReferenceHead,
  type LocalReferenceProvenance,
} from "@/lib/project-assets/localReference";
import {
  findProjectAssetByJobId,
  listProjectAssets,
  ProjectAssetConflictError,
  saveProjectAssetIfAbsentStrict,
} from "@/lib/project-assets/repository";
import type { AdoptProjectAssetResult, ProjectAsset } from "@/lib/project-assets/types";

import { readParkComfyDonorShotBinding } from "./donorPlan";
import { LocalMiniDramaParkComfyError } from "./errors";
import { LOCAL_DRAMA_HOST_SAFE_ID } from "./localDramaImport/contract";
import { sha256HexValue } from "./identity";

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_FILENAME_LENGTH = 160;
const CONTROL = /[\u0000-\u001f\u007f]/;

type DetectedMime = "image/png" | "image/jpeg" | "image/webp";

const EXTENSION_BY_MIME: Record<DetectedMime, string> = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
});

export type LocalReferenceUploadDependencies = Readonly<{
  readDrama?: (projectId: number) => Promise<unknown>;
  cacheBytes?: typeof cacheMediaBytes;
  readCached?: typeof readCachedMedia;
  saveAsset?: (asset: ProjectAsset) => Promise<AdoptProjectAssetResult>;
  listAssets?: (projectId: number) => Promise<{ readonly items: readonly ProjectAsset[] }>;
  findByJobId?: (jobId: string) => Promise<ProjectAsset | undefined>;
  now?: () => number;
}>;

/** Safe browser DTO for one completed local reference upload. */
export type LocalReferenceUploadResult = Readonly<{
  sourceShotId: string;
  /** Locally uploaded user-provided file; never AI-generated or approved. */
  referenceState: "ready";
  /** The existing import still needs the authenticated review relay. */
  confirmationRequired: true;
  revisionHash: string;
  created: boolean;
}>;

function invalid(message: string): never {
  throw new LocalMiniDramaParkComfyError("invalid_request", { message });
}

function normalizeMime(value: unknown): string {
  return typeof value === "string"
    ? (value.split(";")[0]?.trim().toLowerCase() ?? "")
    : "";
}

function mimeFromMagic(bytes: Uint8Array): DetectedMime | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

type UploadFormEntry = Readonly<{
  sourceShotId: string;
  bytes: Uint8Array;
  detectedMime: DetectedMime;
  filename: string;
}>;

/**
 * Strict multipart parsing: exactly `sourceShotId` plus one PNG/JPEG/WebP file.
 * Unknown fields, a path/URL/owner/project/hash/approval field, multiple files,
 * oversize content or a declared/actual MIME mismatch all fail closed.
 */
export async function parseLocalReferenceUploadForm(
  form: FormData,
): Promise<UploadFormEntry> {
  let sourceShotId: string | undefined;
  let bytes: Uint8Array | undefined;
  let declaredMime: string | undefined;
  let filename: string | undefined;

  for (const [key, value] of form.entries()) {
    if (key === "sourceShotId") {
      if (sourceShotId !== undefined || typeof value !== "string") {
        invalid("本地参考图上传只能包含一个 sourceShotId。");
      }
      if (value.length < 1 || value.length > 128 || !LOCAL_DRAMA_HOST_SAFE_ID.test(value)) {
        invalid("本地参考图 sourceShotId 无效。");
      }
      sourceShotId = value;
      continue;
    }
    if (key === "file") {
      if (bytes !== undefined) {
        invalid("本地参考图上传只能包含一个文件。");
      }
      if (
        typeof value === "string" ||
        typeof (value as { arrayBuffer?: unknown }).arrayBuffer !== "function"
      ) {
        invalid("本地参考图上传缺少有效文件。");
      }
      const file = value as File;
      if (
        typeof file.size !== "number" ||
        file.size <= 0 ||
        file.size > MAX_UPLOAD_BYTES
      ) {
        invalid("本地参考图文件大小必须在 1 字节到 8 MiB 之间。");
      }
      const name = typeof file.name === "string" ? file.name : "";
      if (name.length > MAX_FILENAME_LENGTH || CONTROL.test(name)) {
        invalid("本地参考图文件名无效。");
      }
      filename = name;
      declaredMime = normalizeMime(file.type);
      bytes = new Uint8Array(await file.arrayBuffer());
      continue;
    }
    invalid("本地参考图上传包含不支持的字段。");
  }

  if (sourceShotId === undefined || bytes === undefined) {
    invalid("本地参考图上传必须包含 sourceShotId 与一个图片文件。");
  }
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_UPLOAD_BYTES) {
    invalid("本地参考图文件大小必须在 1 字节到 8 MiB 之间。");
  }
  const detected = mimeFromMagic(bytes);
  if (detected === null) {
    invalid("本地参考图只支持 PNG/JPEG/WebP，且必须与真实字节一致。");
  }
  if (declaredMime !== undefined && declaredMime !== "" && declaredMime !== detected) {
    invalid("本地参考图声明的 MIME 与实际图片字节不一致。");
  }
  return Object.freeze({
    sourceShotId,
    bytes,
    detectedMime: detected,
    filename: filename ?? "",
  });
}

/**
 * Owner-gated local reference upload. It reuses the existing content-addressed
 * engine media cache and the existing ProjectAsset repository, and binds the
 * exact current donor storyboard snapshot. No factory host call is made.
 */
export async function uploadLocalDramaReference(input: {
  projectId: number;
  form: FormData;
  dependencies?: LocalReferenceUploadDependencies;
}): Promise<LocalReferenceUploadResult> {
  const dependencies = input.dependencies ?? {};
  const parsed = await parseLocalReferenceUploadForm(input.form);
  const binding = await readParkComfyDonorShotBinding({
    projectId: input.projectId,
    sourceShotId: parsed.sourceShotId,
    ...(dependencies.readDrama === undefined
      ? {}
      : { readDrama: dependencies.readDrama }),
  });

  const digest = createHash("sha256").update(parsed.bytes).digest("hex");
  const cache = dependencies.cacheBytes ?? cacheMediaBytes;
  const cached = await cache(parsed.bytes, parsed.detectedMime);
  const readCached = dependencies.readCached ?? readCachedMedia;
  const verified = await readCached(cached.file);
  if (verified === null) {
    invalid("本地参考图写入缓存失败。");
  }
  const verifiedMime = normalizeMime(verified.contentType);
  const verifiedDigest = createHash("sha256").update(verified.body).digest("hex");
  if (
    verifiedMime !== parsed.detectedMime ||
    verifiedDigest !== digest ||
    verified.body.byteLength !== parsed.bytes.byteLength
  ) {
    invalid("本地参考图缓存内容与上传字节不一致。");
  }
  if (!cached.url.startsWith("/api/aistory-cache/media/")) {
    invalid("本地参考图缓存地址不受控。");
  }

  // Content-specific stable identity: identical bytes always replay the same
  // asset, while different bytes get their own identity and immutably replace
  // the unique current chain head for this project + shot + donor revision.
  const jobId = `lmref1.${sha256HexValue({
    projectId: input.projectId,
    sourceShotId: binding.sourceShotId,
    donorSnapshotRevision: binding.revision,
    contentHash: digest,
  }).slice(0, 40)}`;

  const findByJobId = dependencies.findByJobId ?? findProjectAssetByJobId;
  const existing = await findByJobId(jobId);
  if (existing !== undefined) {
    const provenance = existing.provenance as {
      source?: unknown;
      sourceShotId?: unknown;
      donorSnapshotRevision?: unknown;
    };
    if (
      existing.projectId !== input.projectId ||
      provenance.source !== LOCAL_REFERENCE_PROVENANCE_SOURCE ||
      provenance.sourceShotId !== binding.sourceShotId ||
      provenance.donorSnapshotRevision !== binding.revision ||
      existing.contentHash !== digest
    ) {
      invalid("本地参考图素材的身份与上传内容不一致。");
    }
    return Object.freeze({
      sourceShotId: binding.sourceShotId,
      referenceState: "ready" as const,
      confirmationRequired: true as const,
      revisionHash: binding.revision,
      created: false,
    });
  }

  const listAssets = dependencies.listAssets ?? listProjectAssets;
  const scopeAssets = (await listAssets(input.projectId)).items.filter((item) => {
    const provenance = item.provenance as {
      source?: unknown;
      sourceShotId?: unknown;
      donorSnapshotRevision?: unknown;
    };
    return (
      item.projectId === input.projectId &&
      provenance.source === LOCAL_REFERENCE_PROVENANCE_SOURCE &&
      provenance.sourceShotId === binding.sourceShotId &&
      provenance.donorSnapshotRevision === binding.revision
    );
  });
  let supersedesAssetId: string | null = null;
  if (scopeAssets.length > 0) {
    const chain = resolveLocalReferenceHead(scopeAssets);
    if (!chain.ok) {
      invalid("本地参考图替换链存在分叉、循环或悬空引用；未写入新素材。");
    }
    supersedesAssetId = chain.head.id;
  }

  const provenance: LocalReferenceProvenance = Object.freeze({
    source: LOCAL_REFERENCE_PROVENANCE_SOURCE,
    sourceShotId: binding.sourceShotId,
    donorSnapshotRevision: binding.revision,
    supersedesAssetId,
  });
  const nowMs = (dependencies.now ?? Date.now)();
  const now = new Date(nowMs).toISOString();
  const asset: ProjectAsset = {
    id: randomUUID(),
    projectId: input.projectId,
    jobId,
    provider: "park-comfy",
    modality: "image",
    status: "ready",
    releaseClassification: "non_publishable",
    name: `local-reference-${binding.sourceShotId}.${EXTENSION_BY_MIME[parsed.detectedMime]}`,
    url: cached.url,
    contentHash: digest,
    contentType: parsed.detectedMime,
    bytes: parsed.bytes.byteLength,
    orientation: "unknown",
    provenance,
    generatedAt: now,
    createdAt: now,
  };

  const save = dependencies.saveAsset ?? saveProjectAssetIfAbsentStrict;
  let result: AdoptProjectAssetResult;
  try {
    result = await save(asset);
  } catch (error) {
    if (error instanceof ProjectAssetConflictError) {
      invalid("同一镜头与快照修订已绑定不同的本地参考图；未覆盖原素材。");
    }
    throw error;
  }
  if (result.asset.contentHash !== digest) {
    invalid("本地参考图素材内容哈希与上传字节不一致。");
  }
  return Object.freeze({
    sourceShotId: binding.sourceShotId,
    referenceState: "ready" as const,
    confirmationRequired: true as const,
    revisionHash: binding.revision,
    created: result.created,
  });
}

export const LOCAL_REFERENCE_UPLOAD_MAX_BYTES = MAX_UPLOAD_BYTES;
