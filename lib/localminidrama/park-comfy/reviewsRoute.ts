import "server-only";

import { NextResponse } from "next/server";

import { requireLocalMiniDramaReviewer } from "@/lib/localminidrama/owner";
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
const SAFE_SHOT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function ownerFailureResponse(error: unknown): NextResponse {
  const failure = parkComfyRouteFailure(error);
  return NextResponse.json(
    { ok: false, code: failure.code, error: failure.error },
    { status: failure.status, headers: NO_STORE },
  );
}

function exactProjectId(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function invalidRequest(message: string): NextResponse {
  return NextResponse.json(
    { ok: false, code: "invalid_request", error: message },
    { status: 400, headers: NO_STORE },
  );
}

/**
 * Safe reference-review state for one exact bound LocalMiniDrama owner.
 *
 * The browser receives only ordered `sourceShotId`, an owner-scoped controlled
 * ProjectAsset URL and a state such as `pending|approved_historical|unknown|
 * stale|blocked`. No review id, source context, production/shot id, revision,
 * token, path or reviewer subject is projected. A receipt is historical
 * evidence only.
 */
export async function handleParkComfyReviewsGet(
  request: Request,
  dependencies: ParkComfyRouteDependencies = {},
) {
  if (!isLoopbackReadRequest(request)) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  const url = new URL(request.url);
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== "projectId") {
    return invalidRequest("参考评审请求必须且只能包含 projectId。");
  }
  const projectId = exactProjectId(url.searchParams.get("projectId"));
  if (projectId === null) {
    return invalidRequest("项目 ID 无效。");
  }
  let reviewer;
  try {
    reviewer = await requireLocalMiniDramaReviewer(request, projectId, dependencies);
  } catch (error) {
    return ownerFailureResponse(error);
  }
  try {
    const state = await resolveParkComfyController(dependencies).getReviewState(
      projectId,
      reviewer,
    );
    return NextResponse.json({ ok: true, data: state }, { headers: NO_STORE });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        code: "state_store_unavailable",
        error: "参考评审状态不可用。",
      },
      { status: 503, headers: NO_STORE },
    );
  }
}

/**
 * The explicit user confirm click. The body is exactly `{projectId,
 * sourceShotId}`; the reviewer identity comes only from the fresh verified
 * owner session and never from the browser. A successful click persists the
 * intent, fetches a fresh target and creates at most one factory approval.
 */
export async function handleParkComfyReviewsPost(
  request: Request,
  dependencies: ParkComfyRouteDependencies = {},
) {
  try {
    assertTrustedLoopbackMutation(request);
  } catch {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return invalidRequest("请求体必须是 JSON。");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return invalidRequest("请求体必须是 JSON 对象。");
  }
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== 2 ||
    !keys.includes("projectId") ||
    !keys.includes("sourceShotId")
  ) {
    return invalidRequest("确认请求必须且只能包含 projectId 与 sourceShotId。");
  }
  const projectId = record.projectId;
  if (
    typeof projectId !== "number" ||
    !Number.isSafeInteger(projectId) ||
    projectId <= 0 ||
    projectId > 2_147_483_647
  ) {
    return invalidRequest("项目 ID 无效。");
  }
  const sourceShotId = record.sourceShotId;
  if (typeof sourceShotId !== "string" || !SAFE_SHOT_ID.test(sourceShotId)) {
    return invalidRequest("镜头 ID 无效。");
  }
  let reviewer;
  try {
    reviewer = await requireLocalMiniDramaReviewer(request, projectId, dependencies);
  } catch (error) {
    return ownerFailureResponse(error);
  }
  const result = await resolveParkComfyController(dependencies).confirmReview({
    projectId,
    sourceShotId,
    reviewer,
  });
  if (!result.ok) {
    return NextResponse.json(
      {
        ok: false,
        code: result.code,
        error: result.message,
        blockers: result.blockers,
      },
      { status: result.status, headers: NO_STORE },
    );
  }
  return NextResponse.json({ ok: true, data: result.data }, { headers: NO_STORE });
}
