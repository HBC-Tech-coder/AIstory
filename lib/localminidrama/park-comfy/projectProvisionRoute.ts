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
const SELECTION_FIELDS = ["projectId"] as const;

function ownerFailureResponse(error: unknown): NextResponse {
  const failure = parkComfyRouteFailure(error);
  return NextResponse.json(
    { ok: false, code: failure.code, error: failure.error },
    { status: failure.status, headers: NO_STORE },
  );
}

function publicStatus(input: {
  projectStatus: "ready" | "pending" | "blocked";
  message: string;
}) {
  // Public-safe: product label plus registration state only. No factory
  // project/member/principal/token, no host id and no body evidence.
  return {
    label: "本地 ComfyUI",
    projectStatus: input.projectStatus,
    message: input.message,
  };
}

function parseProjectSelection(raw: unknown): number | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== SELECTION_FIELDS.length ||
    keys.some(
      (key) => !(SELECTION_FIELDS as readonly string[]).includes(key),
    )
  ) {
    return undefined;
  }
  const projectId = record.projectId;
  if (
    typeof projectId !== "number" ||
    !Number.isSafeInteger(projectId) ||
    projectId <= 0
  ) {
    return undefined;
  }
  return projectId;
}

/**
 * Read-only registration state for one exact owned project. It never contacts
 * the private host and never creates or revives anything.
 */
export async function handleParkComfyProjectsGet(
  request: Request,
  dependencies: ParkComfyRouteDependencies = {},
) {
  if (!isLoopbackReadRequest(request)) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  const raw = new URL(request.url).searchParams.get("projectId");
  const projectId =
    raw === null || raw.trim() === "" ? undefined : Number(raw);
  if (
    projectId === undefined ||
    !Number.isSafeInteger(projectId) ||
    projectId <= 0
  ) {
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "项目 ID 无效。" },
      { status: 400, headers: NO_STORE },
    );
  }
  let identity;
  let binding;
  try {
    identity = await requireEligibleLocalMiniDramaUser(dependencies, request);
    await assertLocalMiniDramaProjectOwner(
      identity,
      projectId,
      dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    );
    const registry = dependencies.registry ?? getLocalMiniDramaOwnerRegistry();
    binding = await registry.findByProjectId(projectId);
  } catch (error) {
    return ownerFailureResponse(error);
  }
  if (binding === undefined || binding.ownerKey !== identity.ownerKey) {
    return NextResponse.json(
      { ok: false, code: "not_found", error: "项目不存在。" },
      { status: 404, headers: NO_STORE },
    );
  }
  // The read-only registration projection goes through the controller so the
  // GET and POST share one provision store, resolver and static-disabled
  // precedence; the route never reads the provision store directly.
  let status: { projectStatus: "ready" | "pending" | "blocked"; message: string };
  try {
    status = await resolveParkComfyController(
      dependencies,
    ).getProjectProvisionStatus(
      { identity, binding },
      dependencies.provisionStore === undefined
        ? {}
        : { provisionStore: dependencies.provisionStore },
    );
  } catch {
    // A read failure is reported as blocked; no host call is made.
    status = {
      projectStatus: "blocked",
      message: "请先显式执行项目注册；状态仅在本机服务端记录。",
    };
  }
  return NextResponse.json(
    { ok: true, data: publicStatus(status) },
    { headers: NO_STORE },
  );
}

/**
 * The explicit registration/mapping mutation. It is loopback-only, requires a
 * fresh authenticated owner plus the exact durable Binding, and accepts exactly
 * `{ projectId }` from the browser.
 */
export async function handleParkComfyProjectsPost(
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
  const projectId = parseProjectSelection(body);
  if (projectId === undefined) {
    return NextResponse.json(
      {
        ok: false,
        code: "invalid_request",
        error: "项目注册请求必须且只能包含 projectId。",
      },
      { status: 400, headers: NO_STORE },
    );
  }
  let binding;
  try {
    await assertLocalMiniDramaProjectOwner(
      identity,
      projectId,
      dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    );
    const registry = dependencies.registry ?? getLocalMiniDramaOwnerRegistry();
    binding = await registry.findByProjectId(projectId);
  } catch (error) {
    return ownerFailureResponse(error);
  }
  if (binding === undefined || binding.ownerKey !== identity.ownerKey) {
    return NextResponse.json(
      { ok: false, code: "not_found", error: "项目不存在。" },
      { status: 404, headers: NO_STORE },
    );
  }
  const result = await resolveParkComfyController(
    dependencies,
  ).provisionSelectedProject(body, { identity, binding }, dependencies.provisionStore === undefined
    ? {}
    : { provisionStore: dependencies.provisionStore });
  return NextResponse.json(
    { ok: true, data: publicStatus(result) },
    { headers: NO_STORE },
  );
}
