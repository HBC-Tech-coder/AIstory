import "server-only";

import { createHash } from "node:crypto";

import { readCachedMedia } from "@/lib/engine/mediaCache";
import { parseVideoByteRange } from "@/lib/video-assets/http";

import { isSafeProjectAssetId, isSafeProjectId } from "./delivery";
import { getProjectAsset } from "./repository";

const CACHED_VIDEO_URL =
  /^\/api\/aistory-cache\/media\/([a-f0-9]{64}\.mp4)$/;
const CACHED_IMAGE_URL =
  /^\/api\/aistory-cache\/media\/([a-f0-9]{64}\.(png|jpe?g|webp))$/;
const CACHE_CONTROL = "private, max-age=0, must-revalidate";

const IMAGE_MIME_BY_EXTENSION = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
} as const);

type ImageMime =
  (typeof IMAGE_MIME_BY_EXTENSION)[keyof typeof IMAGE_MIME_BY_EXTENSION];

function normalizeContentType(value: string): string {
  return value.split(";")[0]?.trim().toLowerCase() ?? "";
}

function headersFor(contentHash: string, cacheControl: string): Headers {
  return new Headers({
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl,
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    ETag: `"sha256-${contentHash}"`,
  });
}

function imageHeadersFor(contentHash: string, mime: string): Headers {
  return new Headers({
    "Content-Type": mime,
    "Cache-Control": CACHE_CONTROL,
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    ETag: `"sha256-${contentHash}"`,
  });
}

function imageExtension(file: string): "png" | "jpg" | "jpeg" | "webp" | null {
  const extension = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  if (extension === "png" || extension === "jpg" || extension === "jpeg" || extension === "webp") {
    return extension;
  }
  return null;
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

/**
 * Controlled owner-scoped image delivery (PNG/JPEG/WebP only).
 *
 * It resolves `projectId + assetId` through the existing ProjectAsset registry,
 * rereads the content-addressed media cache and rechecks exact cache URL,
 * SHA-256, bytes, MIME and magic bytes on every request. It never proxies a
 * provider/factory URL and never changes the video Range path.
 */
export async function streamProjectAssetImage(
  request: Request,
  projectId: number,
  assetId: string,
): Promise<Response | null> {
  if (!isSafeProjectId(projectId) || !isSafeProjectAssetId(assetId)) {
    return null;
  }
  const asset = await getProjectAsset(projectId, assetId);
  if (
    !asset ||
    asset.status !== "ready" ||
    asset.modality !== "image" ||
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes <= 0
  ) {
    return null;
  }
  const mime = normalizeContentType(asset.contentType);
  if (
    !(Object.values(IMAGE_MIME_BY_EXTENSION) as readonly string[]).includes(mime)
  ) {
    return null;
  }
  const media = CACHED_IMAGE_URL.exec(asset.url);
  if (!media || media[1] === undefined) return null;
  const extension = imageExtension(media[1]);
  if (extension === null) return null;
  if (IMAGE_MIME_BY_EXTENSION[extension] !== mime) return null;

  const cached = await readCachedMedia(media[1]);
  if (!cached) return null;
  const bytes = cached.body;
  if (
    normalizeContentType(cached.contentType) !== mime ||
    bytes.byteLength !== asset.bytes
  ) {
    return null;
  }
  const contentHash = createHash("sha256").update(bytes).digest("hex");
  if (contentHash !== asset.contentHash) return null;
  if (!hasImageMagic(mime as ImageMime, bytes)) return null;

  const headers = imageHeadersFor(contentHash, mime);
  headers.set("Content-Length", String(bytes.byteLength));
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(new Uint8Array(bytes), { status: 200, headers });
}

/**
 * Resolve one adopted project asset back to its content-addressed media cache
 * and stream it with 200/206/416/HEAD semantics. A provider URL is never
 * proxied: only the AIstory-owned cache entry referenced by the registry is
 * read, and SHA-256/bytes/MIME are rechecked on every request.
 *
 * Returns `null` for an unknown, non-video or integrity-failed asset. The
 * caller must enforce loopback read access before invoking this function.
 */
export async function streamProjectAssetVideo(
  request: Request,
  projectId: number,
  assetId: string,
): Promise<Response | null> {
  if (!isSafeProjectId(projectId) || !isSafeProjectAssetId(assetId)) {
    return null;
  }
  const asset = await getProjectAsset(projectId, assetId);
  if (
    !asset ||
    asset.status !== "ready" ||
    asset.modality !== "video" ||
    normalizeContentType(asset.contentType) !== "video/mp4"
  ) {
    return null;
  }
  const media = CACHED_VIDEO_URL.exec(asset.url);
  if (!media) return null;

  const cached = await readCachedMedia(media[1]!);
  if (!cached) return null;
  const bytes = cached.body;
  const contentType = normalizeContentType(cached.contentType);
  const contentHash = createHash("sha256").update(bytes).digest("hex");
  if (
    contentType !== "video/mp4" ||
    contentHash !== asset.contentHash ||
    bytes.byteLength !== asset.bytes ||
    bytes.byteLength <= 0
  ) {
    return null;
  }

  const size = bytes.byteLength;
  const headers = headersFor(contentHash, CACHE_CONTROL);
  if (request.method === "HEAD") {
    headers.set("Content-Length", String(size));
    return new Response(null, { status: 200, headers });
  }

  let range: { start: number; end: number } | null;
  try {
    range = parseVideoByteRange(request.headers.get("range"), size);
  } catch {
    headers.set("Content-Range", `bytes */${size}`);
    headers.set("Content-Length", "0");
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 416, headers });
  }
  if (!range) {
    headers.set("Content-Length", String(size));
    return new Response(new Uint8Array(bytes), { status: 200, headers });
  }

  const length = range.end - range.start + 1;
  headers.set("Content-Length", String(length));
  headers.set(
    "Content-Range",
    `bytes ${range.start}-${range.end}/${size}`,
  );
  return new Response(new Uint8Array(bytes.subarray(range.start, range.end + 1)), {
    status: 206,
    headers,
  });
}
