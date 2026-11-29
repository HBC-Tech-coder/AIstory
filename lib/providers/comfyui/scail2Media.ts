import "server-only";

import { listStoredGenerationJobs } from "@/lib/generation-jobs/store";
import { requireLocalMiniDramaProjectOwner } from "@/lib/localminidrama/owner";
import { scail2SourceProjectsByCacheUrl } from "@/lib/project-assets/repository";
import { parseVideoByteRange } from "@/lib/video-assets/http";

type StoredJobs = Awaited<ReturnType<typeof listStoredGenerationJobs>>;

/** A cache hash becomes private when any SCAIL2 model or delivery result owns it. */
export function scail2MediaOwnerProjects(jobs: StoredJobs, file: string): number[] {
  const url = `/api/aistory-cache/media/${file}`;
  return [...new Set(jobs.flatMap((job) => {
    if (job.provider !== "comfyui") return [];
    const projectId = job.input.scail2Restore?.projectId ?? job.input.scail2?.projectId;
    if (!projectId || (job.artifact?.url !== url && job.rawArtifact?.url !== url)) return [];
    return [projectId];
  }))];
}

/** Null means an unrelated legacy/public cache entry. */
export async function streamPrivateScail2Media(
  request: Request,
  file: string,
  body: Uint8Array,
  contentType: string,
): Promise<Response | null> {
  const url = `/api/aistory-cache/media/${file}`;
  const projects = [...new Set([
    ...scail2MediaOwnerProjects(await listStoredGenerationJobs(), file),
    ...await scail2SourceProjectsByCacheUrl(url),
  ])];
  if (projects.length === 0) return null;
  let allowed = false;
  for (const projectId of projects) {
    try { await requireLocalMiniDramaProjectOwner(request, projectId); allowed = true; break; }
    catch { /* keep a uniform not-found response */ }
  }
  if (!allowed || !["video/mp4", "image/png", "image/jpeg", "image/webp"].includes(contentType)) {
    return Response.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": "private, max-age=0, must-revalidate",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    ETag: `"cache-${file.slice(0, 64)}"`,
  });
  const size = body.byteLength;
  if (contentType !== "video/mp4") {
    headers.set("Content-Length", String(size));
    return new Response(request.method === "HEAD" ? null : new Uint8Array(body), { status: 200, headers });
  }
  headers.set("Accept-Ranges", "bytes");
  if (request.method === "HEAD") {
    headers.set("Content-Length", String(size));
    return new Response(null, { status: 200, headers });
  }
  let range: { start: number; end: number } | null;
  try { range = parseVideoByteRange(request.headers.get("range"), size); }
  catch {
    headers.set("Content-Range", `bytes */${size}`);
    headers.set("Content-Length", "0");
    headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 416, headers });
  }
  if (!range) {
    headers.set("Content-Length", String(size));
    return new Response(new Uint8Array(body), { status: 200, headers });
  }
  headers.set("Content-Length", String(range.end - range.start + 1));
  headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  return new Response(new Uint8Array(body.subarray(range.start, range.end + 1)), { status: 206, headers });
}
