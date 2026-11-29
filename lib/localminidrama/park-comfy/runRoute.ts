import "server-only";

import { NextResponse } from "next/server";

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
import { isLoopbackReadRequest } from "@/lib/security/localMutation";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * A wrong owner must be indistinguishable from an unknown run. This response is
 * byte-identical to the service's own `run_not_found` projection.
 */
function runNotFoundResponse(): NextResponse {
  return NextResponse.json(
    parkComfyFailureBody({
      ok: false,
      code: "run_not_found",
      message: "未找到制作运行记录。",
      blockers: [],
    }),
    { status: 404, headers: NO_STORE },
  );
}

function ownerFailureResponse(error: unknown): NextResponse {
  const failure = parkComfyRouteFailure(error);
  return NextResponse.json(
    { ok: false, code: failure.code, error: failure.error },
    { status: failure.status, headers: NO_STORE },
  );
}

/**
 * A run read resolves the run's project server-side, then performs a fresh
 * exact owner check. No run projection is returned for a wrong owner.
 */
export async function handleParkComfyRunGet(
  request: Request,
  runId: string,
  dependencies: ParkComfyRouteDependencies = {},
) {
  if (!isLoopbackReadRequest(request)) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  let identity;
  try {
    identity = await requireEligibleLocalMiniDramaUser(dependencies, request);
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
  if (service === null) {
    return NextResponse.json(
      { ok: false, code: "state_store_unavailable", error: "本地制作状态不可用。" },
      { status: 503, headers: NO_STORE },
    );
  }
  const resolved = await service.getRun(runId);
  if (!resolved.ok) {
    return NextResponse.json(parkComfyFailureBody(resolved), {
      status: parkComfyFailureStatus(resolved.code),
      headers: NO_STORE,
    });
  }
  try {
    await assertLocalMiniDramaProjectOwner(
      identity,
      resolved.data.projectId,
      dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    );
  } catch {
    return runNotFoundResponse();
  }
  return NextResponse.json(
    { ok: true, data: resolved.data },
    { headers: NO_STORE },
  );
}
