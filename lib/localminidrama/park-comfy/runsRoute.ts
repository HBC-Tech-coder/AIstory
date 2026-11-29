import "server-only";

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import {
  assertLocalMiniDramaProjectOwner,
  getLocalMiniDramaOwnerRegistry,
  requireEligibleLocalMiniDramaUser,
} from "@/lib/localminidrama/owner";
import {
  parkComfyFailureBody,
  parkComfyFailureStatus,
} from "@/lib/localminidrama/park-comfy/http";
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

function stateUnavailable(): NextResponse {
  return NextResponse.json(
    { ok: false, code: "state_store_unavailable", error: "本地制作状态不可用。" },
    { status: 503, headers: NO_STORE },
  );
}

/**
 * Run list for one exact bound LocalMiniDrama owner. A project id is required so
 * no caller can enumerate another owner's runs; a wrong owner and an unknown
 * project return the same 404 before any run projection is produced.
 */
export async function handleParkComfyRunsGet(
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
  if (projectId === undefined) {
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "必须指定项目 ID。" },
      { status: 400, headers: NO_STORE },
    );
  }
  try {
    await assertLocalMiniDramaProjectOwner(
      await requireEligibleLocalMiniDramaUser(dependencies, request),
      projectId,
      dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    );
  } catch (error) {
    return ownerFailureResponse(error);
  }
  const service = (() => {
    try {
      return resolveParkComfyController(dependencies).getService();
    } catch {
      return null;
    }
  })();
  if (service === null) return stateUnavailable();
  const result = await service.listRuns(projectId);
  if (!result.ok) {
    return NextResponse.json(parkComfyFailureBody(result), {
      status: parkComfyFailureStatus(result.code),
      headers: NO_STORE,
    });
  }
  return NextResponse.json(
    { ok: true, data: { items: result.data } },
    { headers: NO_STORE },
  );
}

export async function handleParkComfyRunsPost(
  request: NextRequest,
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
  try {
    await assertLocalMiniDramaProjectOwner(
      identity,
      rawProjectId,
      dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    );
  } catch (error) {
    return ownerFailureResponse(error);
  }
  const service = (() => {
    try {
      return resolveParkComfyController(dependencies).getService();
    } catch {
      return null;
    }
  })();
  if (service === null) return stateUnavailable();
  const result = await service.start(body);
  if (!result.ok) {
    return NextResponse.json(parkComfyFailureBody(result), {
      status: parkComfyFailureStatus(result.code),
      headers: NO_STORE,
    });
  }
  return NextResponse.json(
    { ok: true, data: result.data },
    { headers: NO_STORE },
  );
}
