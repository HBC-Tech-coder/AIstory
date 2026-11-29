import { createHash } from "node:crypto";
import type { FeaturedStoryTemplate } from "../../lib/featuredStories";
import type { Session, StartResponse, SceneRequest, SceneResponse, Orientation } from "../../lib/types";
import { buildSpeculativeSession, reachableSceneLayer, scenePrefetchContextKey } from "../../lib/scenePrefetch";

export type FirstAct = StartResponse & { worldSetting: string; styleGuide: string; styleReferenceImage?: string };
export type WarmTask = {
  id: string; cardId: string; title: string; requestedOrientation: Orientation;
  orientation: Orientation; assetPath: string; choiceId: string; visitedBeatIds: string[];
  contextKey: string; request: SceneRequest;
};
export type WarmSkip = { cardId: string; orientation: Orientation; reason: string };
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Consume the existing route's SSE contract without exposing prompts or response bodies. */
export async function readWarmResponse(response: Response): Promise<SceneResponse & { code?: string }> {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return response.json();
  if (!response.body) throw new Error("missing_stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "", bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("incomplete_stream");
      bytes += chunk.value.byteLength;
      if (bytes > 64 * 1024 * 1024) throw new Error("response_too_large");
      pending += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary: number;
      while ((boundary = pending.indexOf("\n\n")) >= 0) {
        const event = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
        const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const value = JSON.parse(data);
        if (value.type === "done") return value.response;
        if (value.type === "error") return { code: value.code } as SceneResponse & { code?: string };
      }
    }
  } finally { await reader.cancel(); }
}

/** Matches the player's firstact fallback order; requested portrait can resolve landscape. */
export function firstActCandidates(cardId: string, orientation: Orientation, locale: string): string[] {
  const base = orientation === "portrait" ? "firstact-portrait" : "firstact";
  const suffix = locale === "zh-CN" ? "" : `-${locale}`;
  return [...new Set([
    `/home/${base}${suffix}/${cardId}.json`,
    ...(suffix ? [`/home/${base}/${cardId}.json`] : []),
    ...(orientation === "portrait" ? [`/home/firstact${suffix}/${cardId}.json`,
      ...(suffix ? [`/home/firstact/${cardId}.json`] : [])] : []),
  ])];
}

export function initialCardSession(data: FirstAct, cardId: string, orientation: Orientation, locale: string): Session {
  return {
    id: data.sessionId, createdAt: 0,
    worldSetting: data.worldSetting, styleGuide: data.styleGuide,
    history: [{ scene: data.scene, visitedBeatIds: [data.scene.entryBeatId], storyStateAfter: data.storyState }],
    characters: data.characters, storyState: data.storyState,
    styleReferenceImage: data.styleReferenceImage,
    orientation: data.scene.orientation ?? orientation,
    playerName: undefined, language: locale,
    cacheIdentity: { visibility: "public", storyId: `card:${cardId}`, templateId: cardId, version: "firstact-v1" },
  };
}

/** Enumerate paths inside the published first scene, never recurse into generated scenes. */
export function firstSceneTasks(base: Session, card: FeaturedStoryTemplate, requestedOrientation: Orientation, assetPath: string): WarmTask[] {
  if (base.authoredStory || base.history[0].scene.media?.kind === "video") return [];
  const scene = base.history[0].scene;
  const steps = reachableSceneLayer(scene, scene.entryBeatId, [scene.entryBeatId], 512);
  if (steps.length >= 512) throw new Error("first_scene_path_limit");
  const tasks: WarmTask[] = [];
  for (const step of steps) {
    const session = buildSpeculativeSession(base, [step]);
    const contextKey = scenePrefetchContextKey(session);
    const request: SceneRequest = { session, clientTts: true,
      speculation: { mode: "prefetch", requestedDepth: 1, branchOrdinal: tasks.length, includeAudio: false } };
    tasks.push({ id: digest({ cardId: card.id, contextKey, choiceId: step.exit.choiceId }), cardId: card.id,
      title: card.title, requestedOrientation, orientation: base.orientation ?? "landscape", assetPath,
      choiceId: step.exit.choiceId, visitedBeatIds: step.fromVisitedBeats, contextKey, request });
  }
  return tasks;
}

export function planHomeLayer(cards: FeaturedStoryTemplate[], orientations: Orientation[], locale: string,
  load: (assetPath: string) => FirstAct | undefined,
): { tasks: WarmTask[]; skips: WarmSkip[] } {
  const tasks: WarmTask[] = [], skips: WarmSkip[] = [];
  const seen = new Set<string>();
  for (const card of cards) for (const orientation of orientations) {
    const skip = (reason: string) => skips.push({ cardId: card.id, orientation, reason });
    if (card.active === false) { skip("inactive"); continue; }
    if (card.playPath) { skip(card.playPath.includes("video") ? "published_video_graph" : "authored_or_custom_play_path"); continue; }
    if (!/^[a-zA-Z0-9_-]+$/.test(card.id)) { skip("unsupported_card_id"); continue; }
    try {
      let selected: { path: string; data: FirstAct } | undefined;
      for (const candidate of firstActCandidates(card.id, orientation, locale)) {
        const data = load(candidate);
        if (data) { selected = { path: candidate, data }; break; }
      }
      if (!selected) { skip("published_firstact_missing"); continue; }
      const { data, path } = selected;
      if (data.scene?.media?.kind === "video") { skip("published_video_graph"); continue; }
      if ("authoredStory" in data) { skip("authored_graph"); continue; }
      if (!data.sessionId || !data.scene?.entryBeatId || !Array.isArray(data.scene.beats)
        || !Array.isArray(data.characters) || !data.worldSetting || !data.styleGuide) { skip("invalid_firstact"); continue; }
      // The player sets scene.orientation when portrait falls back to landscape.
      const resolved = orientation === "portrait" && !path.includes("firstact-portrait")
        ? { ...data, scene: { ...data.scene, orientation: "landscape" as const } } : data;
      const planned = firstSceneTasks(initialCardSession(resolved, card.id, orientation, locale), card, orientation, path);
      if (!planned.length) skip("no_ai_change_scene_exit");
      for (const task of planned) {
        if (seen.has(task.id)) { skip("duplicate_resolved_context"); continue; }
        seen.add(task.id); tasks.push(task);
      }
    } catch (error) { skip(error instanceof Error && /^first_scene_/.test(error.message) ? error.message : "invalid_firstact"); }
  }
  return { tasks, skips };
}
