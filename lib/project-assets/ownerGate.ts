import "server-only";

import {
  getLocalMiniDramaOwnerRegistry,
  localMiniDramaOwnerFailure,
  requireLocalMiniDramaProjectOwner,
  type LocalMiniDramaOwnerBoundaryDependencies,
  type LocalMiniDramaOwnerGrant,
} from "@/lib/localminidrama/owner";

import type { ProjectAsset } from "./types";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * Only LocalMiniDrama-owned artifacts need the exact numeric-project owner
 * boundary on the legacy/generic ProjectAsset surface. Other provenance keeps
 * the historical loopback-only contract.
 */
export function hasParkComfyProvenance(
  asset: Pick<ProjectAsset, "provenance">,
): boolean {
  return (
    asset.provenance.source === "aistory-park-comfy" ||
    asset.provenance.source === "aistory-local-user-reference" ||
    asset.provenance.source === "aistory-scail2-source"
  );
}

export function projectAssetOwnerFailureResponse(error: unknown): Response {
  const failure = localMiniDramaOwnerFailure(error);
  return Response.json(
    { error: failure.message },
    { status: failure.status, headers: NO_STORE },
  );
}

/**
 * Fresh exact LocalMiniDrama owner check for a numeric project id. It is
 * deliberately re-run per request and never trusts browser provider claims.
 */
export async function requireProjectAssetOwner(
  request: Request,
  projectId: number,
  dependencies: LocalMiniDramaOwnerBoundaryDependencies = {},
): Promise<LocalMiniDramaOwnerGrant> {
  return requireLocalMiniDramaProjectOwner(request, projectId, {
    ...dependencies,
    registry: dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
  });
}
