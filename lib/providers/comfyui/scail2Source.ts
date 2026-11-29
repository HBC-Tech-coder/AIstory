import "server-only";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import sharp from "sharp";

import { cacheMediaBytes } from "@/lib/engine/mediaCache";
import { readCachedMedia } from "@/lib/engine/mediaCache";
import { getProjectAsset, saveProjectAssetIfAbsentStrict } from "@/lib/project-assets/repository";
import type { ProjectAsset } from "@/lib/project-assets/types";

const execFileAsync = promisify(execFile);
const MAX_VIDEO = 128 * 1024 * 1024;
const MAX_IMAGE = 20 * 1024 * 1024;

export type Scail2SourceKind = "motion-video" | "character-image";

async function validateVideo(bytes: Buffer): Promise<{
  width: number; height: number; durationSeconds: number; hasAudio: boolean;
}> {
  if (bytes.length < 12 || bytes.toString("ascii", 4, 8) !== "ftyp") {
    throw new Error("请选择真实 MP4 视频。");
  }
  const directory = path.join(process.cwd(), ".aistory-cache", "scail2-probe");
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, `${randomUUID()}.mp4`);
  try {
    await writeFile(target, bytes, { flag: "wx" });
    const { stdout } = await execFileAsync(
      process.env.AISTORY_FFPROBE_PATH || "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_type,width,height", "-show_entries", "format=duration,format_name", "-of", "json", target],
      { timeout: 15_000, maxBuffer: 128 * 1024, windowsHide: true },
    );
    const probe = JSON.parse(stdout) as {
      streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
      format?: { duration?: string; format_name?: string };
    };
    const video = probe.streams?.find((stream) => stream.codec_type === "video");
    const duration = Number(probe.format?.duration);
    if (
      !probe.format?.format_name?.split(",").includes("mp4") ||
      !video ||
      !Number.isSafeInteger(video.width) || !Number.isSafeInteger(video.height) ||
      video.width! < 256 || video.height! < 256 ||
      video.width! > 4096 || video.height! > 4096 ||
      !Number.isFinite(duration) || duration < 2 || duration > 60
    ) {
      throw new Error("参考视频格式、画幅或时长不符合 SCAIL2 输入限制。");
    }
    return { width: video.width!, height: video.height!, durationSeconds: duration,
      hasAudio: Boolean(probe.streams?.some((stream) => stream.codec_type === "audio")) };
  } finally {
    await unlink(target).catch(() => undefined);
  }
}

async function validateImage(bytes: Buffer): Promise<{ width: number; height: number; contentType: string }> {
  const metadata = await sharp(bytes, { failOn: "error", limitInputPixels: 40_000_000 }).metadata();
  const contentType = metadata.format === "png" ? "image/png"
    : metadata.format === "jpeg" ? "image/jpeg"
    : metadata.format === "webp" ? "image/webp" : undefined;
  if (
    !contentType || !metadata.width || !metadata.height ||
    metadata.width < 256 || metadata.height < 256 ||
    metadata.width > 8192 || metadata.height > 8192
  ) {
    throw new Error("参考图必须是真实 PNG、JPEG 或 WebP，且尺寸受限。");
  }
  return { width: metadata.width, height: metadata.height, contentType };
}

/** Store verified user source bytes in the existing content cache + ProjectAsset registry. */
export async function saveScail2Source(
  projectId: number,
  kind: Scail2SourceKind,
  bytes: Uint8Array,
): Promise<ProjectAsset> {
  if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new Error("Invalid project id.");
  if (kind !== "motion-video" && kind !== "character-image") throw new Error("Invalid source kind.");
  const maxBytes = kind === "motion-video" ? MAX_VIDEO : MAX_IMAGE;
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) throw new Error("上传文件超出限制。");
  const body = Buffer.from(bytes);
  const checked = kind === "motion-video"
    ? { ...(await validateVideo(body)), contentType: "video/mp4" }
    : await validateImage(body);
  const hash = createHash("sha256").update(body).digest("hex");
  const cached = await cacheMediaBytes(body, checked.contentType);
  const now = new Date().toISOString();
  const identity = createHash("sha256")
    .update(`scail2-source:v1:${projectId}:${kind}:${hash}`).digest("hex");
  const asset: ProjectAsset = {
    id: randomUUID(), projectId, jobId: `scail2-source:${identity}`,
    provider: "comfyui", modality: kind === "motion-video" ? "video" : "image",
    status: "ready", name: kind === "motion-video" ? "SCAIL2 动作参考视频" : "SCAIL2 人物参考图",
    url: cached.url, contentHash: hash, contentType: checked.contentType,
    bytes: body.byteLength,
    orientation: checked.width === checked.height ? "square" : checked.width > checked.height ? "landscape" : "portrait",
    provenance: { source: "aistory-scail2-source", sourceHash: hash, kind },
    generatedAt: now, createdAt: now,
  };
  return (await saveProjectAssetIfAbsentStrict(asset)).asset;
}

/** Read only an already validated source in the exact owner-checked project. */
export async function readScail2Source(
  projectId: number,
  assetId: string,
  kind: Scail2SourceKind,
): Promise<{ asset: ProjectAsset; bytes: Buffer }> {
  const asset = await getProjectAsset(projectId, assetId);
  if (
    !asset || asset.provenance.source !== "aistory-scail2-source" ||
    asset.provenance.kind !== kind
  ) throw new Error("SCAIL2 source is unavailable in this project.");
  const match = /^\/api\/aistory-cache\/media\/([a-f0-9]{64}\.(?:mp4|png|jpe?g|webp))$/i.exec(asset.url);
  if (!match) throw new Error("SCAIL2 source URL is invalid.");
  const cached = await readCachedMedia(match[1]!);
  if (!cached) throw new Error("SCAIL2 source bytes are unavailable.");
  const actualHash = createHash("sha256").update(cached.body).digest("hex");
  if (
    cached.body.byteLength !== asset.bytes ||
    cached.contentType !== asset.contentType ||
    actualHash !== asset.contentHash || actualHash !== asset.provenance.sourceHash
  ) throw new Error("SCAIL2 source integrity check failed.");
  return { asset, bytes: cached.body };
}

/** Make a 24fps, letterboxed work copy with exact content and 4n+1 model frames. */
export async function prepareScail2Motion(
  bytes: Buffer,
  contentFrames: number,
  mirror: boolean,
): Promise<{ bytes: Buffer; modelFrames: number }> {
  if (!Number.isSafeInteger(contentFrames) || contentFrames < 48 || contentFrames > 543) {
    throw new Error("动作内容帧数须在 48–543 帧之间。");
  }
  const modelFrames = Math.ceil((contentFrames - 1) / 4) * 4 + 1;
  const sourceInfo = await validateVideo(bytes);
  // Allow one frame of container-duration rounding, but never silently stretch
  // a materially shorter action to the selected duration.
  if (sourceInfo.durationSeconds + 1 / 24 < contentFrames / 24) {
    throw new Error("参考视频短于选择的时长，请选择更短的时长。");
  }
  const directory = path.join(process.cwd(), ".aistory-cache", "scail2-probe");
  await mkdir(directory, { recursive: true });
  const nonce = randomUUID();
  const source = path.join(directory, `${nonce}.mp4`);
  const target = path.join(directory, `${nonce}-prepared.mp4`);
  try {
    await writeFile(source, bytes, { flag: "wx" });
    const filters = [
      "fps=24",
      "scale=832:480:force_original_aspect_ratio=decrease:force_divisible_by=2",
      "pad=832:480:(ow-iw)/2:(oh-ih)/2",
      "setsar=1",
      ...(mirror ? ["hflip"] : []),
      `trim=end_frame=${contentFrames}`,
      `tpad=stop_mode=clone:stop_duration=${(modelFrames - contentFrames) / 24}`,
      `trim=end_frame=${modelFrames}`,
      "setpts=N/(24*TB)",
    ];
    await execFileAsync(
      process.env.AISTORY_FFMPEG_PATH || "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-y", "-i", source,
        "-vf", filters.join(","), "-an", "-c:v", "libx264", "-preset", "fast",
        "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", target],
      { timeout: 180_000, maxBuffer: 128 * 1024, windowsHide: true },
    );
    const prepared = await readFile(target);
    if (prepared.byteLength > MAX_VIDEO) throw new Error("Prepared source exceeds size limit.");
    await validateVideo(prepared);
    const { stdout } = await execFileAsync(
      process.env.AISTORY_FFPROBE_PATH || "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
        "stream=nb_read_frames,width,height,avg_frame_rate", "-of", "json", target],
      { timeout: 15_000, maxBuffer: 128 * 1024, windowsHide: true },
    );
    const stream = (JSON.parse(stdout) as { streams?: Array<{
      nb_read_frames?: string; width?: number; height?: number; avg_frame_rate?: string;
    }> }).streams?.[0];
    if (Number(stream?.nb_read_frames) !== modelFrames ||
      stream?.width !== 832 || stream.height !== 480 || stream.avg_frame_rate !== "24/1") {
      throw new Error("动作工作副本帧数、尺寸或帧率验证失败。");
    }
    return { bytes: prepared, modelFrames };
  } finally {
    await unlink(source).catch(() => undefined);
    await unlink(target).catch(() => undefined);
  }
}

/** Keep the model original; make a separate 16:9 delivery with exact content frames and source audio. */
export async function finishScail2Motion(
  rawOutput: Buffer,
  originalMotion: Buffer,
  contentFrames: number,
): Promise<Buffer> {
  if (!Number.isSafeInteger(contentFrames) || contentFrames < 48 || contentFrames > 543) {
    throw new Error("Invalid SCAIL2 content frame count.");
  }
  const rawInfo = await validateVideo(rawOutput);
  const originalInfo = await validateVideo(originalMotion);
  if (rawInfo.width !== 832 || rawInfo.height !== 480 ||
    rawInfo.durationSeconds + 1 / 24 < contentFrames / 24) {
    throw new Error("SCAIL2 raw result does not cover the requested duration.");
  }
  const directory = path.join(process.cwd(), ".aistory-cache", "scail2-probe");
  await mkdir(directory, { recursive: true });
  const nonce = randomUUID();
  const source = path.join(directory, `${nonce}-raw.mp4`);
  const motion = path.join(directory, `${nonce}-source.mp4`);
  const target = path.join(directory, `${nonce}-delivery.mp4`);
  try {
    await writeFile(source, rawOutput, { flag: "wx" });
    await writeFile(motion, originalMotion, { flag: "wx" });
    await execFileAsync(
      process.env.AISTORY_FFMPEG_PATH || "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-y", "-i", source, "-i", motion,
        "-map", "0:v:0", "-map", "1:a:0?",
        "-vf", `crop=832:468:0:6,scale=1280:720:flags=lanczos,setsar=1,trim=end_frame=${contentFrames},setpts=N/(24*TB)`,
        "-r", "24", "-frames:v", String(contentFrames),
        "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
        "-c:a", "copy", "-t", String(contentFrames / 24),
        "-movflags", "+faststart", target],
      { timeout: 300_000, maxBuffer: 128 * 1024, windowsHide: true },
    );
    const delivered = await readFile(target);
    const deliveredInfo = await validateVideo(delivered);
    if (deliveredInfo.width !== 1280 || deliveredInfo.height !== 720 ||
      (originalInfo.hasAudio && !deliveredInfo.hasAudio)) {
      throw new Error("SCAIL2 delivery size or source audio check failed.");
    }
    const { stdout } = await execFileAsync(
      process.env.AISTORY_FFPROBE_PATH || "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
        "stream=nb_read_frames,avg_frame_rate", "-of", "json", target],
      { timeout: 15_000, maxBuffer: 128 * 1024, windowsHide: true },
    );
    const stream = (JSON.parse(stdout) as { streams?: Array<{
      nb_read_frames?: string; avg_frame_rate?: string;
    }> }).streams?.[0];
    if (Number(stream?.nb_read_frames) !== contentFrames || stream?.avg_frame_rate !== "24/1") {
      throw new Error("SCAIL2 delivery content-frame check failed.");
    }
    return delivered;
  } finally {
    await unlink(source).catch(() => undefined);
    await unlink(motion).catch(() => undefined);
    await unlink(target).catch(() => undefined);
  }
}

/** Feed SeedVR2 the unscaled 832×468 content frames, never the 720p delivery. */
export async function prepareSeedVR2Motion(rawOutput: Buffer, contentFrames: number): Promise<Buffer> {
  const info = await validateVideo(rawOutput);
  if (!Number.isSafeInteger(contentFrames) || contentFrames < 48 || contentFrames > 543 ||
    info.width !== 832 || info.height !== 480 ||
    info.durationSeconds + 1 / 24 < contentFrames / 24) {
    throw new Error("SeedVR2 source must be an exact SCAIL2 raw result.");
  }
  const directory = path.join(process.cwd(), ".aistory-cache", "scail2-probe");
  await mkdir(directory, { recursive: true });
  const nonce = randomUUID();
  const source = path.join(directory, `${nonce}-seedvr-raw.mp4`);
  const target = path.join(directory, `${nonce}-seedvr-input.mp4`);
  try {
    await writeFile(source, rawOutput, { flag: "wx" });
    await execFileAsync(process.env.AISTORY_FFMPEG_PATH || "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-y", "-i", source,
        "-vf", `crop=832:468:0:6,setsar=1,trim=end_frame=${contentFrames},setpts=N/(24*TB)`,
        "-an", "-r", "24", "-frames:v", String(contentFrames),
        "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
        "-movflags", "+faststart", target],
      { timeout: 180_000, maxBuffer: 128 * 1024, windowsHide: true });
    const bytes = await readFile(target);
    if (bytes.byteLength > MAX_VIDEO) throw new Error("SeedVR2 input exceeds size limit.");
    const prepared = await validateVideo(bytes);
    if (prepared.width !== 832 || prepared.height !== 468 || prepared.hasAudio) {
      throw new Error("SeedVR2 work copy dimensions or audio are invalid.");
    }
    const { stdout } = await execFileAsync(process.env.AISTORY_FFPROBE_PATH || "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
        "stream=nb_read_frames,avg_frame_rate", "-of", "json", target],
      { timeout: 15_000, maxBuffer: 128 * 1024, windowsHide: true });
    const stream = (JSON.parse(stdout) as { streams?: Array<{
      nb_read_frames?: string; avg_frame_rate?: string;
    }> }).streams?.[0];
    if (Number(stream?.nb_read_frames) !== contentFrames || stream?.avg_frame_rate !== "24/1") {
      throw new Error("SeedVR2 input frame count is invalid.");
    }
    return bytes;
  } finally {
    await unlink(source).catch(() => undefined);
    await unlink(target).catch(() => undefined);
  }
}

/** Mux unchanged source audio into the separate 2K result; keep the silent model artifact. */
export async function finishSeedVR2Motion(
  restored: Buffer, originalMotion: Buffer, contentFrames: number,
): Promise<Buffer> {
  const restoredInfo = await validateVideo(restored);
  const originalInfo = await validateVideo(originalMotion);
  if (!Number.isSafeInteger(contentFrames) || contentFrames < 48 || contentFrames > 543 ||
    restoredInfo.width !== 2048 || restoredInfo.height !== 1152 ||
    restoredInfo.durationSeconds + 1 / 24 < contentFrames / 24) {
    throw new Error("SeedVR2 output dimensions or duration are invalid.");
  }
  const directory = path.join(process.cwd(), ".aistory-cache", "scail2-probe");
  await mkdir(directory, { recursive: true });
  const nonce = randomUUID();
  const source = path.join(directory, `${nonce}-restored.mp4`);
  const motion = path.join(directory, `${nonce}-audio-source.mp4`);
  const target = path.join(directory, `${nonce}-2k-delivery.mp4`);
  try {
    await writeFile(source, restored, { flag: "wx" });
    await writeFile(motion, originalMotion, { flag: "wx" });
    await execFileAsync(process.env.AISTORY_FFMPEG_PATH || "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-y", "-i", source, "-i", motion,
        "-map", "0:v:0", "-map", "1:a:0?", "-c:v", "copy", "-c:a", "copy",
        "-frames:v", String(contentFrames), "-t", String(contentFrames / 24),
        "-movflags", "+faststart", target],
      { timeout: 180_000, maxBuffer: 128 * 1024, windowsHide: true });
    const bytes = await readFile(target);
    const delivered = await validateVideo(bytes);
    if (delivered.width !== 2048 || delivered.height !== 1152 ||
      (originalInfo.hasAudio && !delivered.hasAudio)) {
      throw new Error("SeedVR2 delivery dimensions or source audio check failed.");
    }
    const { stdout } = await execFileAsync(process.env.AISTORY_FFPROBE_PATH || "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
        "stream=nb_read_frames,avg_frame_rate", "-of", "json", target],
      { timeout: 15_000, maxBuffer: 128 * 1024, windowsHide: true });
    const stream = (JSON.parse(stdout) as { streams?: Array<{
      nb_read_frames?: string; avg_frame_rate?: string;
    }> }).streams?.[0];
    if (Number(stream?.nb_read_frames) !== contentFrames || stream?.avg_frame_rate !== "24/1") {
      throw new Error("SeedVR2 delivery frame count is invalid.");
    }
    return bytes;
  } finally {
    await unlink(source).catch(() => undefined);
    await unlink(motion).catch(() => undefined);
    await unlink(target).catch(() => undefined);
  }
}
