import "server-only";

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import {
  createLocalMiniDramaDraft,
  getLocalMiniDramaDrama,
  listOwnedLocalMiniDramaDramas,
  listLocalMiniDramaDramas,
  toLocalMiniDramaCreateResult,
} from "@/lib/localminidrama/server";
import type { DreamFrameMiniDramaDraft } from "@/lib/localminidrama/types";
import {
  LocalMiniDramaOwnerError,
  getLocalMiniDramaOwnerRegistry,
  localMiniDramaCreateRequestId,
  localMiniDramaCreationFingerprint,
  localMiniDramaOwnerFailure,
  requireEligibleLocalMiniDramaUser,
  type LocalMiniDramaCreateIntentBegin,
  type LocalMiniDramaOwnerBoundaryDependencies,
  type LocalMiniDramaOwnerRegistry,
} from "@/lib/localminidrama/owner";
import {
  assertTrustedLoopbackMutation,
  isLoopbackReadRequest,
} from "@/lib/security/localMutation";
import { isLocalMiniDramaWorkspaceRequest } from "./owner/localWorkspace";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export type LocalMiniDramaDramasRouteDependencies =
  LocalMiniDramaOwnerBoundaryDependencies &
    Readonly<{
      createDraft?: typeof createLocalMiniDramaDraft;
      getDrama?: typeof getLocalMiniDramaDrama;
      now?: () => Date;
    }>;

function failureResponse(
  error: unknown,
  fallbackMessage: string,
): NextResponse {
  const failure = localMiniDramaOwnerFailure(error);
  return NextResponse.json(
    {
      ok: false,
      code: failure.code,
      error:
        failure.code === "owner_registry_unavailable"
          ? fallbackMessage
          : failure.message,
    },
    { status: failure.status, headers: NO_STORE },
  );
}

function unknownBindingResponse(): NextResponse {
  const failure = localMiniDramaOwnerFailure(
    new LocalMiniDramaOwnerError("owner_binding_unknown"),
  );
  return NextResponse.json(
    { ok: false, code: "owner_binding_unknown", error: failure.message },
    { status: failure.status, headers: NO_STORE },
  );
}

/**
 * Owner-scoped ordinary project list, or the explicit loopback shared list.
 *
 * Ordinary requests require a fresh eligible session, enumerate only that
 * owner's bound numeric ids from the registry, and read only those projects.
 * The explicitly enabled loopback workspace reads the existing donor list so
 * old unbound local projects remain visible. Remote requests never use it.
 * and metadata never enter the response. Old/unbound projects stay invisible
 * and are never claimed by list/read.
 */
export async function handleLocalMiniDramaDramasGet(
  request: NextRequest,
  dependencies: LocalMiniDramaDramasRouteDependencies = {},
): Promise<NextResponse> {
  if (!isLoopbackReadRequest(request)) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  const registry: LocalMiniDramaOwnerRegistry =
    dependencies.registry ?? getLocalMiniDramaOwnerRegistry();
  const boundaryDependencies = { ...dependencies, registry };

  let identity;
  try {
    identity = await requireEligibleLocalMiniDramaUser(boundaryDependencies, request);
  } catch (error) {
    return failureResponse(error, "读取 LocalMiniDrama 项目失败");
  }

  if (identity.authType === "local_workspace" && isLocalMiniDramaWorkspaceRequest(request)) {
    const search = new URL(request.url).searchParams;
    try {
      const data = await listLocalMiniDramaDramas({
        page: Number(search.get("page") || "1"),
        pageSize: Number(search.get("page_size") || "8"),
        keyword: search.get("keyword") || undefined,
      });
      return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
    } catch {
      return NextResponse.json({ ok: false, error: "读取本地项目失败" }, { status: 502, headers: NO_STORE });
    }
  }

  let projectIds: number[];
  try {
    await registry.ensureReady();
    projectIds = await registry.listOwnedProjectIds(identity.ownerKey);
  } catch (error) {
    return failureResponse(error, "读取 LocalMiniDrama 项目失败");
  }

  const search = new URL(request.url).searchParams;
  const page = Number(search.get("page") || "1");
  const pageSize = Number(search.get("page_size") || "8");
  const keyword = search.get("keyword") || undefined;
  try {
    const data = await listOwnedLocalMiniDramaDramas({
      projectIds,
      page,
      pageSize,
      keyword,
      readDrama: dependencies.getDrama ?? getLocalMiniDramaDrama,
    });
    return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error ? error.message : "读取 LocalMiniDrama 项目失败",
      },
      { status: 502, headers: NO_STORE },
    );
  }
}

/**
 * Authenticated create + owner binding with a durable pre-donor intent.
 *
 * The donor create is not transactional or idempotent. A stable creation
 * request id (client supplied or server generated) plus a payload fingerprint
 * are recorded as a `pending` intent *before* the donor call; only the caller
 * that newly created that intent may call the donor. The returned numeric id
 * is atomically pinned before the final binding. If the process/write fails
 * between the donor side effect and that pin, exact retries stay
 * `unknown/orphaned` and never call the donor again or claim an arbitrary id.
 * The browser body can never choose the project id or the owner.
 */
export async function handleLocalMiniDramaDramasPost(
  request: NextRequest,
  dependencies: LocalMiniDramaDramasRouteDependencies = {},
): Promise<NextResponse> {
  try {
    assertTrustedLoopbackMutation(request);
  } catch {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }

  const registry: LocalMiniDramaOwnerRegistry =
    dependencies.registry ?? getLocalMiniDramaOwnerRegistry();
  const boundaryDependencies = { ...dependencies, registry };

  let identity;
  try {
    identity = await requireEligibleLocalMiniDramaUser(boundaryDependencies, request);
  } catch (error) {
    return failureResponse(error, "创建 LocalMiniDrama 草稿失败");
  }

  let draft: DreamFrameMiniDramaDraft;
  try {
    draft = (await request.json()) as DreamFrameMiniDramaDraft;
  } catch {
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "请求体必须是 JSON。" },
      { status: 400, headers: NO_STORE },
    );
  }
  if (
    !draft ||
    typeof draft !== "object" ||
    Array.isArray(draft) ||
    !Array.isArray(draft.episodes) ||
    !Array.isArray(draft.characters) ||
    !Array.isArray(draft.tags) ||
    !Array.isArray(draft.branches) ||
    !draft.continuation ||
    typeof draft.continuation !== "object" ||
    Array.isArray(draft.continuation) ||
    !(
      (typeof draft.title === "string" && draft.title.trim() !== "") ||
      (typeof draft.summary === "string" && draft.summary.trim() !== "") ||
      (typeof draft.sourceText === "string" && draft.sourceText.trim() !== "")
    )
  ) {
    return NextResponse.json(
      { ok: false, code: "invalid_request", error: "请先导入或填写剧本内容" },
      { status: 400, headers: NO_STORE },
    );
  }

  let requestId: string;
  let creationFingerprint: string;
  try {
    requestId = localMiniDramaCreateRequestId(request);
    creationFingerprint = localMiniDramaCreationFingerprint(draft);
  } catch (error) {
    return failureResponse(error, "创建 LocalMiniDrama 草稿失败");
  }

  const now = dependencies.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const markUnknown = async (): Promise<void> => {
    try {
      await registry.markCreateIntentUnknown({
        ownerKey: identity.ownerKey,
        requestId,
        updatedAt: nowIso,
      });
    } catch {
      // The pending intent already fails closed; a failed annotation must not
      // turn an ambiguous create into a success.
    }
  };

  // Pre-flight the registry before any donor call: a corrupt/unavailable store
  // fails closed without creating an unclaimable donor project.
  let begin: LocalMiniDramaCreateIntentBegin;
  try {
    await registry.ensureReady();
    begin = await registry.beginCreateIntent({
      ownerKey: identity.ownerKey,
      requestId,
      creationFingerprint,
      createdAt: nowIso,
    });
  } catch (error) {
    return failureResponse(error, "创建 LocalMiniDrama 草稿失败");
  }

  if (begin.kind === "conflict") {
    return NextResponse.json(
      {
        ok: false,
        code: "owner_binding_conflict",
        error: "该创建请求已绑定不同内容；未创建新项目，也未改变任何绑定。",
      },
      { status: 409, headers: NO_STORE },
    );
  }
  if (begin.kind === "unknown") {
    return unknownBindingResponse();
  }

  const readDrama = dependencies.getDrama ?? getLocalMiniDramaDrama;

  const finalizePinnedProject = async (
    projectId: number,
  ): Promise<NextResponse> => {
    let drama;
    try {
      drama = await readDrama(projectId);
    } catch {
      return NextResponse.json(
        {
          ok: false,
          code: "created_project_unavailable",
          error: "已固定的 LocalMiniDrama 项目暂时无法读取；不会绑定其它项目。",
        },
        { status: 502, headers: NO_STORE },
      );
    }
    if (drama.id !== projectId) {
      return NextResponse.json(
        {
          ok: false,
          code: "owner_binding_failed",
          error:
            "创建请求固定的本地项目与返回项目不一致；不会绑定其它项目。",
        },
        { status: 502, headers: NO_STORE },
      );
    }
    try {
      await registry.finalizeCreateIntent({
        projectId,
        ownerKey: identity.ownerKey,
        requestId,
        creationFingerprint,
        createdAt: nowIso,
      });
    } catch (error) {
      return failureResponse(error, "项目已创建但未能绑定创建者");
    }
    return NextResponse.json(
      { ok: true, data: toLocalMiniDramaCreateResult(drama) },
      { headers: NO_STORE },
    );
  };

  if (begin.kind === "bound") {
    let drama;
    try {
      drama = await readDrama(begin.binding.projectId);
    } catch {
      return NextResponse.json(
        {
          ok: false,
          code: "created_project_unavailable",
          error: "已绑定的 LocalMiniDrama 项目暂时无法读取；未创建新项目。",
        },
        { status: 502, headers: NO_STORE },
      );
    }
    if (drama.id !== begin.binding.projectId) {
      return NextResponse.json(
        {
          ok: false,
          code: "created_project_unavailable",
          error: "已绑定的 LocalMiniDrama 项目身份不一致；未创建新项目。",
        },
        { status: 502, headers: NO_STORE },
      );
    }
    return NextResponse.json(
      { ok: true, data: toLocalMiniDramaCreateResult(drama) },
      { headers: NO_STORE },
    );
  }

  if (begin.kind === "pinned") {
    return finalizePinnedProject(begin.intent.projectId!);
  }

  let created;
  try {
    const createDraft = dependencies.createDraft ?? createLocalMiniDramaDraft;
    created = await createDraft(draft);
  } catch {
    // The donor side effect is ambiguous: never call it again for this exact
    // request and never claim an arbitrary existing id.
    await markUnknown();
    return unknownBindingResponse();
  }

  let pinnedProjectId: number;
  try {
    const pinned = await registry.pinCreateIntentProject({
      ownerKey: identity.ownerKey,
      requestId,
      creationFingerprint,
      projectId: created.drama.id,
      updatedAt: nowIso,
    });
    if (pinned.projectId === undefined) {
      await markUnknown();
      return unknownBindingResponse();
    }
    pinnedProjectId = pinned.projectId;
  } catch (error) {
    const failure = localMiniDramaOwnerFailure(error);
    if (failure.code === "owner_binding_conflict") {
      return NextResponse.json(
        { ok: false, code: failure.code, error: failure.message },
        { status: failure.status, headers: NO_STORE },
      );
    }
    // The returned id was not durably pinned. An exact retry must not create
    // another donor project or guess this id.
    await markUnknown();
    return unknownBindingResponse();
  }

  return finalizePinnedProject(pinnedProjectId);
}
