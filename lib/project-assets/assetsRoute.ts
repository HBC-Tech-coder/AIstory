import "server-only";

import { NextResponse } from "next/server";

import {
  getLocalMiniDramaOwnerRegistry,
  type LocalMiniDramaOwnerBoundaryDependencies,
} from "@/lib/localminidrama/owner";
import {
  hasParkComfyProvenance,
  projectAssetOwnerFailureResponse,
  requireProjectAssetOwner,
} from "@/lib/project-assets/ownerGate";
import { listProjectAssets } from "@/lib/project-assets/repository";
import { adoptGenerationJobArtifact } from "@/lib/project-assets/server";
import {
  assertTrustedLoopbackMutation,
  isLoopbackReadRequest,
} from "@/lib/security/localMutation";

export type ProjectAssetsRouteDependencies =
  LocalMiniDramaOwnerBoundaryDependencies &
    Readonly<{
      listAssets?: typeof listProjectAssets;
      adoptArtifact?: typeof adoptGenerationJobArtifact;
    }>;

/**
 * Legacy/generic ComfyUI ProjectAsset surface: loopback-only. Non-LMD assets
 * keep that historical contract. When a listed project contains an
 * `aistory-park-comfy` artifact, the list is owner-gated with a fresh exact
 * LocalMiniDrama project owner before any metadata is returned.
 */
function projectIdFrom(value: unknown): number {
  const projectId = Number(value);
  if (!Number.isSafeInteger(projectId) || projectId <= 0) {
    throw new Error("Invalid project id.");
  }
  return projectId;
}

export async function handleProjectAssetsGet(
  request: Request,
  dependencies: ProjectAssetsRouteDependencies = {},
): Promise<Response> {
  if (!isLoopbackReadRequest(request)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  try {
    const projectId = projectIdFrom(
      new URL(request.url).searchParams.get("projectId"),
    );
    const list = await (dependencies.listAssets ?? listProjectAssets)(projectId);
    if (list.items.some(hasParkComfyProvenance)) {
      try {
        await requireProjectAssetOwner(request, projectId, dependencies);
      } catch (error) {
        return projectAssetOwnerFailureResponse(error);
      }
    }
    return NextResponse.json(list);
  } catch {
    return NextResponse.json({ error: "Invalid project id." }, { status: 400 });
  }
}

/**
 * Generic adoption keeps the loopback contract for unbound/non-LMD numeric
 * projects. A project already bound in the LocalMiniDrama owner registry
 * requires the exact owner before any artifact is adopted into it.
 */
export async function handleProjectAssetsPost(
  request: Request,
  dependencies: ProjectAssetsRouteDependencies = {},
): Promise<Response> {
  try {
    assertTrustedLoopbackMutation(request);
    const body = (await request.json()) as {
      projectId?: unknown;
      jobId?: unknown;
    };
    const projectId = projectIdFrom(body.projectId);
    if (typeof body.jobId !== "string") throw new Error("Invalid job id.");

    const registry = dependencies.registry ?? getLocalMiniDramaOwnerRegistry();
    let bound: boolean;
    try {
      await registry.ensureReady();
      bound = (await registry.findByProjectId(projectId)) !== undefined;
    } catch (error) {
      return projectAssetOwnerFailureResponse(error);
    }
    if (bound) {
      try {
        await requireProjectAssetOwner(request, projectId, {
          ...dependencies,
          registry,
        });
      } catch (error) {
        return projectAssetOwnerFailureResponse(error);
      }
    }

    const result = await (dependencies.adoptArtifact ??
      adoptGenerationJobArtifact)(projectId, body.jobId);
    return NextResponse.json(result, { status: result.created ? 201 : 200 });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Asset adoption failed.";
    const forbidden = message.includes("loopback");
    return NextResponse.json(
      { error: forbidden ? "Forbidden" : message },
      { status: forbidden ? 403 : 400 },
    );
  }
}
