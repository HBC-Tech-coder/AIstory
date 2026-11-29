import "server-only";

import type { LocalMiniDramaOwnerBoundaryDependencies } from "@/lib/localminidrama/owner";
import { streamProjectAssetVideo } from "@/lib/project-assets/content";
import {
  hasParkComfyProvenance,
  projectAssetOwnerFailureResponse,
  requireProjectAssetOwner,
} from "@/lib/project-assets/ownerGate";
import { getProjectAsset } from "@/lib/project-assets/repository";
import { isLoopbackReadRequest } from "@/lib/security/localMutation";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export type ProjectAssetContentRouteDependencies =
  LocalMiniDramaOwnerBoundaryDependencies &
    Readonly<{
      getAsset?: typeof getProjectAsset;
      streamVideo?: typeof streamProjectAssetVideo;
    }>;

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: NO_STORE });
}

function projectIdFrom(value: string): number | null {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const projectId = Number(value);
  return Number.isSafeInteger(projectId) && projectId > 0 ? projectId : null;
}

/**
 * Legacy/generic controlled content route.
 *
 * Non-LMD assets keep the original loopback-only contract. For an
 * `aistory-park-comfy` asset it loads metadata first, then requires a fresh
 * exact LocalMiniDrama project owner before any bytes are read; a wrong owner
 * receives the same 404 with zero asset bytes. An unavailable/corrupt owner
 * registry fails closed for such an asset.
 */
export async function handleProjectAssetContent(
  request: Request,
  rawProjectId: string,
  assetId: string,
  dependencies: ProjectAssetContentRouteDependencies = {},
): Promise<Response> {
  if (!isLoopbackReadRequest(request)) {
    return jsonError(403, "Forbidden");
  }
  const projectId = projectIdFrom(rawProjectId);
  if (projectId === null) {
    return jsonError(404, "Not found");
  }

  let asset;
  try {
    asset = await (dependencies.getAsset ?? getProjectAsset)(projectId, assetId);
  } catch {
    return jsonError(404, "Not found");
  }
  if (!asset) {
    return jsonError(404, "Not found");
  }

  if (hasParkComfyProvenance(asset)) {
    try {
      await requireProjectAssetOwner(request, projectId, dependencies);
    } catch (error) {
      return projectAssetOwnerFailureResponse(error);
    }
  }

  const response = await (dependencies.streamVideo ??
    streamProjectAssetVideo)(request, projectId, assetId);
  if (!response) {
    return jsonError(404, "Not found");
  }
  return response;
}
