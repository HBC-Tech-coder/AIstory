import "server-only";

import { NextResponse } from "next/server";

import {
  assertLocalMiniDramaProjectOwner,
  getLocalMiniDramaOwnerRegistry,
  requireEligibleLocalMiniDramaUser,
} from "@/lib/localminidrama/owner";
import {
  parkComfyRouteFailure,
  resolveParkComfyController,
  type ParkComfyRouteDependencies,
} from "@/lib/localminidrama/park-comfy/routeGuard";
import {
  assertTrustedLoopbackMutation,
  isLoopbackReadRequest,
} from "@/lib/security/localMutation";

const NO_STORE = { "Cache-Control": "no-store" } as const;

function normalizedProjectId(value: string | null): number | undefined | null {
  if (value === null || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function ownerFailureResponse(error: unknown): NextResponse {
  const failure = parkComfyRouteFailure(error);
  return NextResponse.json(
    { ok: false, code: failure.code, error: failure.error },
    { status: failure.status, headers: NO_STORE },
  );
}

/**
 * Read-only trusted import state. It never imports, never reads a
 * ProjectAsset reference and never mutates the private host; a fresh
 * controller may still perform the authenticated original-ID GET needed to
 * reconcile the durable import phase. When a project is named, the caller must
 * be its exact bound owner.
 */
export async function handleParkComfyImportsGet(
  request: Request,
  dependencies: ParkComfyRouteDependencies = {},
) {
  if (!isLoopbackReadRequest(request)) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  const projectId = normalizedProjectId(
    new URL(request.url).searchParams.get("projectId"),
  );
  if (projectId === null) {
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "项目 ID 无效。" },
      { status: 400, headers: NO_STORE },
    );
  }
  let identity;
  let binding;
  let registry;
  try {
    identity = await requireEligibleLocalMiniDramaUser(dependencies, request);
    registry = dependencies.registry ?? getLocalMiniDramaOwnerRegistry();
    if (projectId !== undefined) {
      await assertLocalMiniDramaProjectOwner(identity, projectId, registry);
      binding = await registry.findByProjectId(projectId);
    }
  } catch (error) {
    return ownerFailureResponse(error);
  }
  try {
    // The fresh owner evidence lets a new controller reconcile the durable
    // phase (provision record + import journal) with original-id reads only.
    const evidence =
      projectId !== undefined &&
      binding !== undefined &&
      binding.ownerKey === identity.ownerKey
        ? { identity, binding }
        : undefined;
    const status = await resolveParkComfyController(
      dependencies,
    ).getPublicImportStatus(projectId, evidence);
    return NextResponse.json({ ok: true, data: status }, { headers: NO_STORE });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        code: "state_store_unavailable",
        error: "受信任导入状态不可用。",
      },
      { status: 503, headers: NO_STORE },
    );
  }
}

/**
 * The only trusted import mutation. It is protected by the loopback mutation
 * rule plus the exact bound-owner check, and accepts exactly `{ projectId }`.
 * A successful import ends at `needs_confirmation`; it is never an approval
 * and never starts generation.
 */
export async function handleParkComfyImportsPost(
  request: Request,
  dependencies: ParkComfyRouteDependencies = {},
) {
  try {
    assertTrustedLoopbackMutation(request);
  } catch {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  let identity;
  try {
    identity = await requireEligibleLocalMiniDramaUser(dependencies, request);
  } catch (error) {
    return ownerFailureResponse(error);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "请求体必须是 JSON。" },
      { status: 400, headers: NO_STORE },
    );
  }
  const rawProjectId =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as { projectId?: unknown }).projectId
      : undefined;
  let binding;
  try {
    await assertLocalMiniDramaProjectOwner(
      identity,
      rawProjectId,
      dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    );
    const registry = dependencies.registry ?? getLocalMiniDramaOwnerRegistry();
    binding = await registry.findByProjectId(rawProjectId as number);
  } catch (error) {
    return ownerFailureResponse(error);
  }
  if (binding === undefined || binding.ownerKey !== identity.ownerKey) {
    return NextResponse.json(
      { ok: false, code: "not_found", error: "项目不存在。" },
      { status: 404, headers: NO_STORE },
    );
  }
  // The route boundary supplies the fresh owner identity and the exact durable
  // Binding; the browser body never carries owner/creator/sourceBinding.
  const result = await resolveParkComfyController(
    dependencies,
  ).importSelectedProject(body, { identity, binding });
  if (!result.ok) {
    return NextResponse.json(
      { ok: false, code: result.code, error: result.message },
      { status: result.status, headers: NO_STORE },
    );
  }
  return NextResponse.json(
    { ok: true, data: result.data },
    { headers: NO_STORE },
  );
}
