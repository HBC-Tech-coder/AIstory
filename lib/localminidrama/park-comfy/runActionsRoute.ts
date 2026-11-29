import "server-only";

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import {
  assertLocalMiniDramaProjectOwner,
  getLocalMiniDramaOwnerRegistry,
  requireEligibleLocalMiniDramaUser,
} from "@/lib/localminidrama/owner";
import { LocalMiniDramaParkComfyError } from "@/lib/localminidrama/park-comfy/errors";
import {
  parkComfyFailureBody,
  parkComfyFailureStatus,
} from "@/lib/localminidrama/park-comfy/http";
import {
  parkComfyRouteFailure,
  resolveParkComfyController,
  type ParkComfyRouteDependencies,
} from "@/lib/localminidrama/park-comfy/routeGuard";
import { parseParkComfyActionInput } from "@/lib/localminidrama/park-comfy/trustedContext";
import { assertTrustedLoopbackMutation } from "@/lib/security/localMutation";

const NO_STORE = { "Cache-Control": "no-store" } as const;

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

/**
 * Run actions resolve the run's project server-side and require a fresh exact
 * owner match before `resume`/`cancel` can run. A wrong owner receives the same
 * `run_not_found` body as an unknown run and no action/provider call is made.
 */
export async function handleParkComfyRunActionPost(
  request: NextRequest,
  runId: string,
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
    const failure = parkComfyRouteFailure(error);
    return NextResponse.json(
      { ok: false, code: failure.code, error: failure.error },
      { status: failure.status, headers: NO_STORE },
    );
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
  let input;
  try {
    input = parseParkComfyActionInput(body);
  } catch (error) {
    if (error instanceof LocalMiniDramaParkComfyError) {
      return NextResponse.json(
        {
          ok: false,
          code: error.code,
          error: error.message,
          blockers: error.blockers,
        },
        { status: parkComfyFailureStatus(error.code), headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "动作无效。" },
      { status: 400, headers: NO_STORE },
    );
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
  const result =
    input.action === "resume"
      ? await service.resume(runId)
      : await service.cancel(runId, input);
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
