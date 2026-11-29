import "server-only";

import { NextResponse } from "next/server";

import { requireEligibleLocalMiniDramaUser } from "@/lib/localminidrama/owner";
import {
  parkComfyRouteFailure,
  resolveParkComfyController,
  type ParkComfyRouteDependencies,
} from "@/lib/localminidrama/park-comfy/routeGuard";
import { isLoopbackReadRequest } from "@/lib/security/localMutation";

const NO_STORE = { "Cache-Control": "no-store" } as const;

/**
 * Mutation-free capability read. It requires an eligible verified identity but
 * performs no owner binding/claim and no donor/factory call. With an injected
 * controller it stays byte-identical to the existing capability projection.
 */
export async function handleParkComfyCapabilityGet(
  request: Request,
  dependencies: ParkComfyRouteDependencies = {},
) {
  if (!isLoopbackReadRequest(request)) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  try {
    await requireEligibleLocalMiniDramaUser(dependencies, request);
  } catch (error) {
    const failure = parkComfyRouteFailure(error);
    return NextResponse.json(
      { ok: false, code: failure.code, error: failure.error },
      { status: failure.status, headers: NO_STORE },
    );
  }
  try {
    const capability = await resolveParkComfyController(
      dependencies,
    ).getCapability();
    return NextResponse.json(
      { ok: true, data: capability },
      { headers: NO_STORE },
    );
  } catch {
    return NextResponse.json(
      { ok: false, code: "state_store_unavailable", error: "本地制作状态不可用。" },
      { status: 503, headers: NO_STORE },
    );
  }
}
