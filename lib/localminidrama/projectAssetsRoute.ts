import "server-only";

import { NextResponse } from "next/server";

import {
  getLocalMiniDramaOwnerRegistry,
  localMiniDramaOwnerFailure,
  requireLocalMiniDramaProjectOwner,
  type LocalMiniDramaOwnerBoundaryDependencies,
} from "@/lib/localminidrama/owner";
import { uploadLocalDramaReference } from "@/lib/localminidrama/park-comfy/referenceUpload";
import { listProjectAssets } from "@/lib/project-assets/repository";
import {
  assertTrustedLoopbackMutation,
  isLoopbackReadRequest,
} from "@/lib/security/localMutation";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export type LocalMiniDramaProjectAssetsRouteDependencies =
  LocalMiniDramaOwnerBoundaryDependencies &
    Readonly<{
      listAssets?: typeof listProjectAssets;
      uploadReference?: typeof uploadLocalDramaReference;
    }>;

function projectIdFrom(value: string): number | null {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Owner-scoped LocalMiniDrama ProjectAsset list. It delegates to the existing
 * AIstory project asset registry; it is not a second media or project store.
 */
export async function handleLocalMiniDramaProjectAssetsGet(
  request: Request,
  rawProjectId: string,
  dependencies: LocalMiniDramaProjectAssetsRouteDependencies = {},
) {
  if (!isLoopbackReadRequest(request)) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  const projectId = projectIdFrom(rawProjectId);
  if (projectId === null) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    await requireLocalMiniDramaProjectOwner(request, projectId, {
      ...dependencies,
      registry: dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    });
  } catch (error) {
    const failure = localMiniDramaOwnerFailure(error);
    return NextResponse.json(
      { error: failure.message },
      { status: failure.status, headers: NO_STORE },
    );
  }
  const list = dependencies.listAssets ?? listProjectAssets;
  return NextResponse.json(await list(projectId), { headers: NO_STORE });
}

/**
 * The smallest owner-gated local reference upload mutation. It accepts only a
 * loopback protected multipart body with exactly `sourceShotId` + one image
 * file; owner, project mapping, approval and hashes are never browser authority.
 */
export async function handleLocalMiniDramaProjectAssetsPost(
  request: Request,
  rawProjectId: string,
  dependencies: LocalMiniDramaProjectAssetsRouteDependencies = {},
) {
  try {
    assertTrustedLoopbackMutation(request);
  } catch {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  const projectId = projectIdFrom(rawProjectId);
  if (projectId === null) {
    return NextResponse.json({ ok: false, error: "Not found" }, { status: 404 });
  }
  try {
    await requireLocalMiniDramaProjectOwner(request, projectId, {
      ...dependencies,
      registry: dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    });
  } catch (error) {
    const failure = localMiniDramaOwnerFailure(error);
    return NextResponse.json(
      { ok: false, code: "not_found", error: failure.message },
      { status: failure.status, headers: NO_STORE },
    );
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "本地参考图上传必须是 multipart/form-data。" },
      { status: 400, headers: NO_STORE },
    );
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "本地参考图表单无效。" },
      { status: 400, headers: NO_STORE },
    );
  }
  const upload = dependencies.uploadReference ?? uploadLocalDramaReference;
  try {
    const result = await upload({ projectId, form });
    return NextResponse.json(
      { ok: true, data: result },
      { status: result.created ? 201 : 200, headers: NO_STORE },
    );
  } catch (error) {
    if (error instanceof Error && error.name === "LocalMiniDramaParkComfyError") {
      return NextResponse.json(
        { ok: false, code: "invalid_request", error: error.message },
        { status: 400, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "本地参考图上传失败。" },
      { status: 400, headers: NO_STORE },
    );
  }
}
