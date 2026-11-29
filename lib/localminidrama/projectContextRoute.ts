import "server-only";

import { NextResponse } from "next/server";

import {
  getLocalMiniDramaOwnerRegistry,
  localMiniDramaOwnerFailure,
  requireLocalMiniDramaProjectOwner,
  type LocalMiniDramaOwnerBoundaryDependencies,
} from "@/lib/localminidrama/owner";
import { getLocalMiniDramaProjectContext } from "@/lib/localminidrama/server";
import { isLoopbackReadRequest } from "@/lib/security/localMutation";

const NO_STORE = { "Cache-Control": "no-store" } as const;

export type LocalMiniDramaProjectContextRouteDependencies =
  LocalMiniDramaOwnerBoundaryDependencies &
    Readonly<{
      readContext?: typeof getLocalMiniDramaProjectContext;
    }>;

function projectIdFrom(value: string): number | null {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Project context is a private LocalMiniDrama read. It requires a fresh exact
 * owner check before any donor request, and a wrong owner returns the same 404
 * as an unknown/unbound project.
 */
export async function handleLocalMiniDramaProjectContextGet(
  request: Request,
  rawProjectId: string,
  dependencies: LocalMiniDramaProjectContextRouteDependencies = {},
) {
  if (!isLoopbackReadRequest(request)) {
    return NextResponse.json({ ok: false, error: "Forbidden" }, { status: 403 });
  }
  const projectId = projectIdFrom(rawProjectId);
  if (projectId === null) {
    return NextResponse.json(
      { ok: false, code: "invalid_project_id", error: "项目 ID 无效。" },
      { status: 400, headers: NO_STORE },
    );
  }
  try {
    await requireLocalMiniDramaProjectOwner(request, projectId, {
      ...dependencies,
      registry: dependencies.registry ?? getLocalMiniDramaOwnerRegistry(),
    });
  } catch (error) {
    const failure = localMiniDramaOwnerFailure(error);
    return NextResponse.json(
      { ok: false, code: failure.code, error: failure.message },
      { status: failure.status, headers: NO_STORE },
    );
  }
  try {
    const read = dependencies.readContext ?? getLocalMiniDramaProjectContext;
    const data = await read(projectId);
    return NextResponse.json({ ok: true, data }, { headers: NO_STORE });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        code: "localminidrama_unavailable",
        error: "本地项目上下文暂不可用。",
      },
      { status: 502, headers: NO_STORE },
    );
  }
}
