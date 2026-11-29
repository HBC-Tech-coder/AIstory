import "server-only";

import {
  getLocalMiniDramaOwnerRegistry,
  localMiniDramaOwnerFailure,
  requireLocalMiniDramaProjectOwner,
  type LocalMiniDramaOwnerBoundaryDependencies,
} from "@/lib/localminidrama/owner";
import {
  streamProjectAssetImage,
  streamProjectAssetVideo,
} from "@/lib/project-assets/content";
import { isSafeProjectAssetId } from "@/lib/project-assets/delivery";
import { isLoopbackReadRequest } from "@/lib/security/localMutation";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export type LocalMiniDramaProjectAssetContentRouteDependencies =
  LocalMiniDramaOwnerBoundaryDependencies &
    Readonly<{
      streamAsset?: typeof streamProjectAssetVideo;
      streamImage?: typeof streamProjectAssetImage;
    }>;

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: NO_STORE });
}

function projectIdFrom(value: string): number | null {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Owner-scoped controlled ProjectAsset content for the LocalMiniDrama path.
 *
 * It reuses the existing `streamProjectAssetVideo` integrity/range delivery for
 * videos and the same media-cache/ProjectAsset seam for controlled PNG/JPEG/
 * WebP reference images. The exact numeric-project owner check runs before any
 * asset bytes are read; a wrong owner receives 404 and zero asset bytes. Video
 * Range behavior is unchanged.
 */
export async function handleLocalMiniDramaProjectAssetContent(
  request: Request,
  rawProjectId: string,
  assetId: string,
  dependencies: LocalMiniDramaProjectAssetContentRouteDependencies = {},
): Promise<Response> {
  if (!isLoopbackReadRequest(request)) {
    return jsonError(403, "Forbidden");
  }
  const projectId = projectIdFrom(rawProjectId);
  if (projectId === null || !isSafeProjectAssetId(assetId)) {
    return jsonError(404, "Not found");
  }
  try {
    await requireLocalMiniDramaProjectOwner(request, projectId, {
      ...dependencies,
      registry: dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    });
  } catch (error) {
    const failure = localMiniDramaOwnerFailure(error);
    return jsonError(failure.status === 404 ? 404 : failure.status, failure.message);
  }
  const streamVideo = dependencies.streamAsset ?? streamProjectAssetVideo;
  const video = await streamVideo(request, projectId, assetId);
  if (video) return video;
  const streamImage = dependencies.streamImage ?? streamProjectAssetImage;
  const image = await streamImage(request, projectId, assetId);
  if (!image) return jsonError(404, "Not found");
  return image;
}
