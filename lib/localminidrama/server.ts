import "server-only";

import type {
  DreamFrameMiniDramaDraft,
  LocalMiniDramaCapabilityStatus,
  LocalMiniDramaCreateResult,
  LocalMiniDramaDrama,
  LocalMiniDramaListResult,
  LocalMiniDramaProjectContext,
  LocalMiniDramaStatus,
  LocalMiniDramaTaskSummary,
} from "./types";
import {
  CREATOR_STUDIO_MODULES,
  isLoopbackServiceUrl,
} from "@/lib/creator-studio/capabilities";

import { LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS } from "./owner/registry";
import { normalizeExplicitStoryboardDrafts } from "./storyboardDrafts";

type LocalMiniDramaEnvelope<T> = {
  success?: boolean;
  data?: T;
  error?: { code?: string; message?: string; details?: unknown };
  timestamp?: string;
};

const DEFAULT_BACKEND_URL = "http://127.0.0.1:5679";
const DEFAULT_FRONTEND_URL = "http://127.0.0.1:4107";

export function getLocalMiniDramaConfig() {
  const backendUrl =
    process.env.LOCAL_MINIDRAMA_BACKEND_URL?.replace(/\/+$/, "") ||
    DEFAULT_BACKEND_URL;
  const frontendUrl =
    process.env.LOCAL_MINIDRAMA_FRONTEND_URL?.replace(/\/+$/, "") ||
    DEFAULT_FRONTEND_URL;
  return { backendUrl, frontendUrl };
}

function jsonHeaders(init?: RequestInit): Headers {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return headers;
}

async function readResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let payload: LocalMiniDramaEnvelope<T> | T | null = null;
  if (text.trim()) {
    try {
      payload = JSON.parse(text) as LocalMiniDramaEnvelope<T> | T;
    } catch {
      payload = null;
    }
  }

  const envelope = payload as LocalMiniDramaEnvelope<T> | null;
  if (!response.ok || envelope?.success === false) {
    const message =
      envelope?.error?.message ||
      (text ? text.slice(0, 240) : `HTTP ${response.status}`);
    throw new Error(message);
  }

  if (envelope && "data" in envelope) return envelope.data as T;
  return payload as T;
}

async function callLocalMiniDrama<T>(
  path: string,
  init: RequestInit = {},
  fetcher: typeof fetch = fetch,
): Promise<T> {
  const { backendUrl, frontendUrl } = getLocalMiniDramaConfig();
  if (!isLoopbackServiceUrl(backendUrl) || !isLoopbackServiceUrl(frontendUrl)) {
    throw new Error(
      "LocalMiniDrama calls are restricted to configured loopback services.",
    );
  }
  const apiPath = path.startsWith("/") ? path : `/${path}`;
  const response = await fetcher(`${backendUrl}/api/v1${apiPath}`, {
    ...init,
    headers: jsonHeaders(init),
    cache: "no-store",
  });
  return readResponse<T>(response);
}

type LocalMiniDramaPaged<T> = {
  items?: T[];
  pagination?: { total?: number };
};

type LocalMiniDramaRawTask = {
  id?: string;
  type?: string;
  status?: string;
  progress?: number;
  updated_at?: string;
};

function normalizeTaskStatus(status: string | undefined): LocalMiniDramaTaskSummary["status"] {
  const value = String(status || "").toLowerCase();
  if (value === "pending" || value === "queued") return "queued";
  if (value === "processing" || value === "running") return "running";
  if (value === "completed" || value === "succeeded" || value === "success") {
    return "succeeded";
  }
  if (value === "failed" || value === "error") return "failed";
  if (value === "cancelled" || value === "canceled") return "cancelled";
  return "unknown";
}

function totalFromPage<T>(value: LocalMiniDramaPaged<T> | undefined): number {
  const total = Number(value?.pagination?.total);
  return Number.isFinite(total) && total >= 0
    ? Math.floor(total)
    : value?.items?.length ?? 0;
}

function latestIso(values: Array<string | undefined>): string | undefined {
  let latest: { value: string; time: number } | undefined;
  for (const value of values) {
    if (!value) continue;
    const time = Date.parse(value);
    if (!Number.isFinite(time)) continue;
    if (!latest || time > latest.time) latest = { value, time };
  }
  return latest?.value;
}

function toSafeTags(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))].slice(0, 12);
}

function toLocalMiniDramaStyle(style: string): string {
  const s = style.toLowerCase();
  if (s.includes("赛博") || s.includes("cyber")) return "cyberpunk";
  if (s.includes("真实") || s.includes("real")) return "realistic";
  if (s.includes("水墨") || s.includes("ink")) return "ink";
  if (s.includes("水彩") || s.includes("watercolor")) return "watercolor";
  if (s.includes("动画") || s.includes("anime")) return "2d animation";
  return "cinematic";
}

function normalizeDraft(draft: DreamFrameMiniDramaDraft): DreamFrameMiniDramaDraft {
  const title = draft.title?.trim() || "DreamFrame 短剧草稿";
  const summary = draft.summary?.trim() || draft.sourceText?.slice(0, 500) || title;
  const targetEpisodes = Math.max(
    1,
    Math.min(999, Number(draft.continuation?.targetEpisodes) || draft.episodes.length || 1),
  );
  const firstBatchEpisodes = Math.max(
    1,
    Math.min(60, Number(draft.continuation?.firstBatchEpisodes) || draft.episodes.length || 1),
  );
  const episodes = draft.episodes
    .slice(0, firstBatchEpisodes)
    .map((episode, index) => ({
      episode_number: Number(episode.episode_number) || index + 1,
      title: episode.title?.trim() || `第 ${index + 1} 集`,
      script_content: episode.script_content?.trim() || episode.description || "",
      description: episode.description?.trim() || episode.script_content?.slice(0, 160) || "",
      duration: Number(episode.duration) || 0,
      storyboards: normalizeExplicitStoryboardDrafts(episode.storyboards),
    }));

  return {
    ...draft,
    title,
    summary,
    genre: draft.genre?.trim() || "interactive-drama",
    style: toLocalMiniDramaStyle(draft.style || draft.continuation?.artStyle || ""),
    tags: toSafeTags(draft.tags || []),
    characters: (draft.characters || [])
      .filter((character) => character.name?.trim())
      .slice(0, 80)
      .map((character, index) => ({
        ...character,
        name: character.name.trim(),
        role: character.role || (index === 0 ? "主角" : "角色"),
        sort_order: index,
      })),
    episodes:
      episodes.length > 0
        ? episodes
        : [
            {
              episode_number: 1,
              title: "第 1 集",
              script_content: summary,
              description: summary.slice(0, 160),
              duration: 0,
            },
          ],
    continuation: {
      ...draft.continuation,
      targetEpisodes,
      firstBatchEpisodes,
      branchMode: draft.continuation?.branchMode || "branch-overlay",
    },
  };
}

export async function getLocalMiniDramaStatus(): Promise<LocalMiniDramaStatus> {
  const { backendUrl, frontendUrl } = getLocalMiniDramaConfig();
  if (!isLoopbackServiceUrl(backendUrl) || !isLoopbackServiceUrl(frontendUrl)) {
    return {
      ok: false,
      backendUrl,
      frontendUrl,
      message: "LocalMiniDrama status is restricted to loopback services.",
    };
  }
  try {
    const response = await fetch(`${backendUrl}/health`, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(4_000),
    });
    const health = await readResponse<unknown>(response);
    return { ok: true, backendUrl, frontendUrl, health };
  } catch (error) {
    return {
      ok: false,
      backendUrl,
      frontendUrl,
      message: error instanceof Error ? error.message : "LocalMiniDrama 不可用",
    };
  }
}

export async function discoverLocalMiniDramaCapabilities(): Promise<LocalMiniDramaCapabilityStatus> {
  const { backendUrl, frontendUrl } = getLocalMiniDramaConfig();
  const localBoundary =
    isLoopbackServiceUrl(backendUrl) && isLoopbackServiceUrl(frontendUrl);
  const checkedAt = new Date().toISOString();
  if (!localBoundary) {
    return {
      ok: false,
      failClosed: true,
      backend: "blocked",
      frontend: "blocked",
      backendUrl,
      frontendUrl,
      modules: CREATOR_STUDIO_MODULES.map((module) => ({
        id: module.id,
        available: module.source === "aistory",
        source: module.source,
      })),
      message: "P1 仅允许连接本机 LocalMiniDrama，非 loopback 地址已阻止。",
      checkedAt,
    };
  }

  const [backendStatus, frontendReady] = await Promise.all([
    getLocalMiniDramaStatus(),
    fetch(frontendUrl, {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(4_000),
    })
      .then((response) => response.ok)
      .catch(() => false),
  ]);
  const ok = backendStatus.ok && frontendReady;
  return {
    ok,
    failClosed: !ok,
    backend: backendStatus.ok ? "ready" : "offline",
    frontend: frontendReady ? "ready" : "offline",
    backendUrl,
    frontendUrl,
    modules: CREATOR_STUDIO_MODULES.map((module) => ({
      id: module.id,
      available: module.source === "aistory" || ok,
      source: module.source,
    })),
    message: ok
      ? "AIstory 本地制作能力已连接。"
      : "LocalMiniDrama 未完整连接；嵌入式制作功能已 fail-closed。",
    checkedAt,
  };
}

export async function getLocalMiniDramaProjectContext(
  projectId: number,
  fetcher: typeof fetch = fetch,
): Promise<LocalMiniDramaProjectContext> {
  const id = Number(projectId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error("LocalMiniDrama project id must be a positive integer.");
  }
  const { backendUrl, frontendUrl } = getLocalMiniDramaConfig();
  if (!isLoopbackServiceUrl(backendUrl) || !isLoopbackServiceUrl(frontendUrl)) {
    throw new Error("LocalMiniDrama project context is restricted to loopback services.");
  }

  const read = <T>(path: string) =>
    callLocalMiniDrama<T>(
      path,
      {
        method: "GET",
        signal: AbortSignal.timeout(5_000),
      },
      fetcher,
    );
  const drama = await read<LocalMiniDramaDrama & { scenes?: unknown[] }>(
    `/dramas/${id}`,
  );
  const [charactersResult, propsResult, tasksResult, assetsResult, imagesResult, videosResult] =
    await Promise.allSettled([
      read<unknown[]>(`/dramas/${id}/characters`),
      read<unknown[]>(`/dramas/${id}/props`),
      read<LocalMiniDramaRawTask[]>(`/tasks?resource_id=${id}`),
      read<LocalMiniDramaPaged<{ updated_at?: string }>>(
        `/assets?drama_id=${id}&page=1&page_size=1`,
      ),
      read<LocalMiniDramaPaged<{ updated_at?: string }>>(
        `/images?drama_id=${id}&page=1&page_size=1`,
      ),
      read<LocalMiniDramaPaged<{ updated_at?: string }>>(
        `/videos?drama_id=${id}&page=1&page_size=1`,
      ),
    ]);

  const warnings: string[] = [];
  const unavailable = (name: string, result: PromiseSettledResult<unknown>) => {
    if (result.status === "rejected") warnings.push(`${name}-unavailable`);
  };
  unavailable("characters", charactersResult);
  unavailable("props", propsResult);
  unavailable("tasks", tasksResult);
  unavailable("assets", assetsResult);
  unavailable("images", imagesResult);
  unavailable("videos", videosResult);

  const characters =
    charactersResult.status === "fulfilled" && Array.isArray(charactersResult.value)
      ? charactersResult.value
      : drama.characters ?? [];
  const props =
    propsResult.status === "fulfilled" && Array.isArray(propsResult.value)
      ? propsResult.value
      : [];
  const rawTasks =
    tasksResult.status === "fulfilled" && Array.isArray(tasksResult.value)
      ? tasksResult.value
      : [];
  const assets = assetsResult.status === "fulfilled" ? assetsResult.value : undefined;
  const images = imagesResult.status === "fulfilled" ? imagesResult.value : undefined;
  const videos = videosResult.status === "fulfilled" ? videosResult.value : undefined;
  const activeTasks = rawTasks.slice(0, 8).map((task): LocalMiniDramaTaskSummary => ({
    id: String(task.id || "unknown"),
    type: String(task.type || "unknown"),
    status: normalizeTaskStatus(task.status),
    progress: Math.max(0, Math.min(100, Number(task.progress) || 0)),
    updatedAt: task.updated_at,
  }));
  const imageCount = totalFromPage(images);
  const videoCount = totalFromPage(videos);
  const assetCount = totalFromPage(assets);
  const lastUpdatedAt = latestIso([
    drama.updated_at,
    ...rawTasks.map((task) => task.updated_at),
    assets?.items?.[0]?.updated_at,
    images?.items?.[0]?.updated_at,
    videos?.items?.[0]?.updated_at,
  ]);

  return {
    state: warnings.length > 0 ? "partial" : "ready",
    project: {
      id: drama.id,
      title: String(drama.title || `Project ${id}`).slice(0, 160),
      status: String(drama.status || "unknown"),
      genre: drama.genre || undefined,
      style: drama.style || undefined,
      episodeCount: Array.isArray(drama.episodes)
        ? drama.episodes.length
        : Math.max(0, Number(drama.total_episodes) || 0),
      updatedAt: drama.updated_at,
    },
    counts: {
      characters: characters.length,
      scenes: Array.isArray(drama.scenes) ? drama.scenes.length : 0,
      props: props.length,
      tasks: rawTasks.length,
      media: assetCount + imageCount + videoCount,
      images: imageCount,
      videos: videoCount,
    },
    activeTasks,
    lastUpdatedAt,
    warnings,
    checkedAt: new Date().toISOString(),
  };
}

const LIST_DEFAULT_PAGE_SIZE = 8;
const LIST_MAX_PAGE_SIZE = 100;
const LIST_READ_CONCURRENCY = 8;

/** Browser-safe list projection. It never adds donor-only or owner fields. */
export function toLocalMiniDramaListSummary(
  drama: LocalMiniDramaDrama,
): LocalMiniDramaDrama {
  return {
    id: drama.id,
    title: drama.title,
    description: drama.description,
    genre: drama.genre,
    style: drama.style,
    total_episodes: drama.total_episodes ?? drama.episodes?.length ?? 0,
    status: drama.status,
    thumbnail: drama.thumbnail,
    tags: drama.tags,
    metadata: {
      source: drama.metadata?.source,
      thumbnail_name: drama.metadata?.thumbnail_name,
      platform_variants: drama.metadata?.platform_variants,
      aistory_branch_mode: drama.metadata?.aistory_branch_mode,
      aistory_continuation: drama.metadata?.aistory_continuation,
    },
    created_at: drama.created_at,
    updated_at: drama.updated_at,
  };
}

function normalizeListPage(value: unknown): number {
  const page = Number(value);
  return Number.isSafeInteger(page) && page > 0 ? page : 1;
}

function normalizeListPageSize(value: unknown): number {
  const pageSize = Number(value);
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) {
    return LIST_DEFAULT_PAGE_SIZE;
  }
  return Math.min(LIST_MAX_PAGE_SIZE, pageSize);
}

function isPositiveProjectId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/**
 * Read only the explicitly selected numeric project ids with a bounded worker
 * pool. A single unavailable project is omitted rather than exposing or
 * failing the whole owned set.
 */
async function readOwnedDramas(
  projectIds: readonly number[],
  readDrama: (projectId: number) => Promise<LocalMiniDramaDrama>,
): Promise<LocalMiniDramaDrama[]> {
  const results: Array<LocalMiniDramaDrama | undefined> = new Array(
    projectIds.length,
  );
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(LIST_READ_CONCURRENCY, projectIds.length) },
    async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= projectIds.length) return;
        try {
          results[index] = await readDrama(projectIds[index]!);
        } catch {
          results[index] = undefined;
        }
      }
    },
  );
  await Promise.all(workers);
  return results.filter(
    (item): item is LocalMiniDramaDrama => item !== undefined,
  );
}

/**
 * Owner-scoped list over already-bound numeric project ids.
 *
 * This is the only list used by the ordinary user route. It never asks the
 * donor for a global page, so an unbound/wrong-owner title, count or metadata
 * is never fetched for the response. Pagination and the safe browser DTO are
 * preserved within the owned set and work is capped by the owner registry
 * binding limit.
 */
export async function listOwnedLocalMiniDramaDramas(params: {
  projectIds: readonly number[];
  page?: number;
  pageSize?: number;
  keyword?: string;
  readDrama?: (projectId: number) => Promise<LocalMiniDramaDrama>;
}): Promise<LocalMiniDramaListResult> {
  const page = normalizeListPage(params.page);
  const pageSize = normalizeListPageSize(params.pageSize);
  const start = (page - 1) * pageSize;
  const keyword = (params.keyword ?? "").trim().toLowerCase();
  const projectIds = [
    ...new Set(
      params.projectIds.filter((projectId): projectId is number =>
        isPositiveProjectId(projectId),
      ),
    ),
  ]
    .sort((left, right) => left - right)
    .slice(0, LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS);
  const readDrama = params.readDrama ?? getLocalMiniDramaDrama;

  if (keyword) {
    const dramas = await readOwnedDramas(projectIds, readDrama);
    const matched = dramas.filter((drama) =>
      `${String(drama.title ?? "")}\n${String(drama.description ?? "")}`
        .toLowerCase()
        .includes(keyword),
    );
    return {
      items: matched
        .slice(start, start + pageSize)
        .map(toLocalMiniDramaListSummary),
      pagination: {
        page,
        page_size: pageSize,
        total: matched.length,
        total_pages: Math.ceil(matched.length / pageSize),
      },
    };
  }

  const dramas = await readOwnedDramas(
    projectIds.slice(start, start + pageSize),
    readDrama,
  );
  return {
    items: dramas.map(toLocalMiniDramaListSummary),
    pagination: {
      page,
      page_size: pageSize,
      total: projectIds.length,
      total_pages: Math.ceil(projectIds.length / pageSize),
    },
  };
}

/**
 * Legacy operator/maintenance read of the donor's global page. It must never
 * back the ordinary user route: it includes unbound titles. Owner-scoped
 * callers use `listOwnedLocalMiniDramaDramas`.
 */
export async function listLocalMiniDramaDramas(
  params: { page?: number; pageSize?: number; keyword?: string } = {},
): Promise<LocalMiniDramaListResult> {
  const search = new URLSearchParams();
  search.set("page", String(params.page || 1));
  search.set("page_size", String(params.pageSize || 8));
  if (params.keyword?.trim()) search.set("keyword", params.keyword.trim());
  const data = await callLocalMiniDrama<{
    items: LocalMiniDramaDrama[];
    pagination: LocalMiniDramaListResult["pagination"];
  }>(`/dramas?${search.toString()}`, { method: "GET" });
  return {
    items: (data.items || []).map(toLocalMiniDramaListSummary),
    pagination: data.pagination,
  };
}

function assertCreatedDramaId(
  drama: LocalMiniDramaDrama,
): LocalMiniDramaDrama {
  if (!Number.isSafeInteger(drama.id) || drama.id <= 0) {
    throw new Error("LocalMiniDrama returned an invalid numeric project id.");
  }
  return drama;
}

export function toLocalMiniDramaCreateResult(
  rawDrama: LocalMiniDramaDrama,
): LocalMiniDramaCreateResult {
  const drama = assertCreatedDramaId(rawDrama);
  const { frontendUrl } = getLocalMiniDramaConfig();
  return {
    drama,
    frontendUrl,
    detailUrl: `${frontendUrl}/drama/${drama.id}`,
    filmUrl: `${frontendUrl}/film/${drama.id}`,
  };
}

/** Read one donor drama by its numeric id; used only for bound replay. */
export async function getLocalMiniDramaDrama(
  projectId: number,
  fetcher: typeof fetch = fetch,
): Promise<LocalMiniDramaDrama> {
  if (!Number.isSafeInteger(projectId) || projectId <= 0) {
    throw new Error("LocalMiniDrama project id must be a positive integer.");
  }
  const { backendUrl, frontendUrl } = getLocalMiniDramaConfig();
  if (!isLoopbackServiceUrl(backendUrl) || !isLoopbackServiceUrl(frontendUrl)) {
    throw new Error("LocalMiniDrama reads are restricted to loopback services.");
  }
  return callLocalMiniDrama<LocalMiniDramaDrama>(
    `/dramas/${projectId}`,
    {
      method: "GET",
      signal: AbortSignal.timeout(5_000),
    },
    fetcher,
  );
}

export async function createLocalMiniDramaDraft(
  rawDraft: DreamFrameMiniDramaDraft,
  fetcher: typeof fetch = fetch,
): Promise<LocalMiniDramaCreateResult> {
  const draft = normalizeDraft(rawDraft);
  const created = await callLocalMiniDrama<LocalMiniDramaDrama>("/dramas", {
    method: "POST",
    body: JSON.stringify({
      title: draft.title,
      description: draft.summary,
      genre: draft.genre,
      style: draft.style,
      thumbnail: draft.thumbnail || undefined,
      metadata: {
        source: "aistory-dreamframe",
        source_version: "localminidrama-bridge-v1",
        imported_at: new Date().toISOString(),
        thumbnail_name: draft.thumbnailName,
        platform_variants: draft.platformVariants,
        source_text_excerpt: draft.sourceText.slice(0, 1600),
        aistory_branch_mode: draft.continuation.branchMode,
        aistory_branches: draft.branches,
        aistory_continuation: draft.continuation,
      },
    }),
  }, fetcher);
  assertCreatedDramaId(created);

  await callLocalMiniDrama(`/dramas/${created.id}/outline`, {
    method: "PUT",
    body: JSON.stringify({
      title: draft.title,
      summary: draft.summary,
      genre: draft.genre,
      tags: draft.tags,
      style: draft.style,
      thumbnail: draft.thumbnail || undefined,
      metadata: {
        aistory_tags: draft.tags,
        thumbnail_name: draft.thumbnailName,
        platform_variants: draft.platformVariants,
        aistory_branch_mode: draft.continuation.branchMode,
        aistory_branches: draft.branches,
        aistory_continuation: draft.continuation,
      },
    }),
  }, fetcher);

  if (draft.characters.length > 0) {
    await callLocalMiniDrama(`/dramas/${created.id}/characters`, {
      method: "PUT",
      body: JSON.stringify({ characters: draft.characters }),
    }, fetcher);
  }

  if (draft.episodes.length > 0) {
    await callLocalMiniDrama(`/dramas/${created.id}/episodes`, {
      method: "PUT",
      body: JSON.stringify({
        episodes: draft.episodes.map(({ storyboards: _storyboards, ...episode }) => episode),
      }),
    }, fetcher);
  }

  let drama = await callLocalMiniDrama<LocalMiniDramaDrama>(`/dramas/${created.id}`, {
    method: "GET",
  }, fetcher);
  if (drama.id !== created.id) {
    throw new Error("LocalMiniDrama project identity changed during create.");
  }

  const explicitStoryboardCount = draft.episodes.reduce(
    (total, episode) => total + (episode.storyboards?.length || 0),
    0,
  );
  if (explicitStoryboardCount > 0) {
    const donorEpisodeIds = new Map<number, number>();
    for (const episode of drama.episodes || []) {
      const episodeNumber = Number(episode.episode_number);
      const episodeId = Number(episode.id);
      if (
        Number.isSafeInteger(episodeNumber) &&
        episodeNumber > 0 &&
        Number.isSafeInteger(episodeId) &&
        episodeId > 0 &&
        !donorEpisodeIds.has(episodeNumber)
      ) {
        donorEpisodeIds.set(episodeNumber, episodeId);
      }
    }

    for (const episode of draft.episodes) {
      if (!episode.storyboards?.length) continue;
      const donorEpisodeId = donorEpisodeIds.get(episode.episode_number);
      if (!donorEpisodeId) {
        throw new Error(
          "LocalMiniDrama did not return the created episode binding for storyboards.",
        );
      }
      for (const storyboard of episode.storyboards) {
        await callLocalMiniDrama("/storyboards", {
          method: "POST",
          body: JSON.stringify({ ...storyboard, episode_id: donorEpisodeId }),
        }, fetcher);
      }
    }

    drama = await callLocalMiniDrama<LocalMiniDramaDrama>(`/dramas/${created.id}`, {
      method: "GET",
    }, fetcher);
    if (drama.id !== created.id) {
      throw new Error("LocalMiniDrama project identity changed after storyboard create.");
    }
  }

  return toLocalMiniDramaCreateResult(drama);
}

export async function requestLocalMiniDramaStoryGeneration(input: {
  premise: string;
  style?: string;
  type?: string;
  episode_count?: number;
  model?: string;
}) {
  const episodeCount = Math.max(1, Math.min(20, Number(input.episode_count) || 1));
  return callLocalMiniDrama<{ episodes: Array<{ episode: number; title: string; content: string }> }>(
    "/generation/story",
    {
      method: "POST",
      body: JSON.stringify({ ...input, episode_count: episodeCount }),
    },
  );
}
