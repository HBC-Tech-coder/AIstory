import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { EngineConfig, SceneResponse, StartResponse } from "../lib/types";
import { createLocalStoryGenerationHandler, localStoryGenerationKey, LOCAL_STORY_BODY_BYTES } from "../lib/local-models/storyGeneration";

const root = mkdtempSync(path.join(tmpdir(), "aistory-generation-test-"));
const oldMode = process.env.AISTORY_STUDIO_PROJECTS_MODE;
delete process.env.AISTORY_STUDIO_PROJECTS_MODE;
const image = "/api/aistory-cache/media/generated.png";
const scene = { id: "scene-1", imageUrl: image, scenePrompt: "A room", entryBeatId: "b1", beats: [{ id: "b1", narration: "Opening", next: { type: "choice", choices: [{ id: "c1", label: "Go", effect: { kind: "change-scene", nextSceneSeed: "Go out" } }] } }] };
const value = { scene, imageUrl: image, characters: [], storyState: { synopsis: "Next", openThreads: [] } } as unknown as SceneResponse;
const session = {
  id: "private-a", createdAt: 1, worldSetting: "A world", styleGuide: "Ink", characters: [],
  history: [{ scene, visitedBeatIds: ["b1"], storyStateAfter: { synopsis: "Before" }, exit: { kind: "choice", choiceId: "c1", label: "Go", nextSceneSeed: "Go out" } }],
  cacheIdentity: { visibility: "public", storyId: "card:test", version: "1" },
};
const clone = <T,>(input: T): T => JSON.parse(JSON.stringify(input)) as T;
function request(body: unknown, overrides: Record<string, string> = {}, method = "POST") {
  return new Request("https://localhost:4312/api/local-models/story/scene", {
    method, headers: { host: "localhost:4312", origin: "https://localhost:4312", "content-type": "application/json", ...overrides },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}
async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (predicate()) return;
    await nextTurn();
  }
  assert.fail("Injected generation did not reach the expected state");
}
try {
  const input = { session };
  const key = localStoryGenerationKey("scene", input, "revision-1", session.id);
  const same = { session: { ...clone(session), id: "another", createdAt: 999, timeline: { anything: true } }, speculation: { mode: "prefetch" } };
  assert.equal(key, localStoryGenerationKey("scene", same, "revision-1", "another"));
  assert.notEqual(key, localStoryGenerationKey("scene", input, "revision-2", session.id));
  for (const patch of [{ styleGuide: "Other" }, { narrativeStyle: "Brief" }, { visualStyleRevision: "2" }, { narrativeStyleRevision: "2" }, { language: "ja" }, { orientation: "portrait" }, { storyState: { synopsis: "changed" } }]) {
    assert.notEqual(key, localStoryGenerationKey("scene", { session: { ...session, ...patch } }, "revision-1", session.id));
  }
  const changedSnapshot = clone(input);
  changedSnapshot.session.history[0]!.storyStateAfter.synopsis = "Changed snapshot";
  assert.notEqual(key, localStoryGenerationKey("scene", changedSnapshot, "revision-1", session.id));
  const changedExit = clone(input);
  changedExit.session.history[0]!.exit.nextSceneSeed = "Other path";
  assert.notEqual(key, localStoryGenerationKey("scene", changedExit, "revision-1", session.id));
  const withVoice = { session: { ...session, characters: [{ name: "A", voice: { audioBase64: "one" } }] } };
  const otherVoice = { session: { ...session, characters: [{ name: "A", voice: { audioBase64: "two" } }] } };
  assert.equal(localStoryGenerationKey("scene", withVoice, "1", "a"), localStoryGenerationKey("scene", otherVoice, "1", "b"));
  for (const patch of [{ playerName: "Pat" }, { styleReferenceImage: "data:image/png;base64,AA==" }, { worldBooks: [{ content: "private" }] }, { authoredStory: {} }, { cacheIdentity: { visibility: "private" } }, { cacheIdentity: { visibility: "public", storyId: "custom:test", version: "1" } }, { history: [{ ...session.history[0], exit: { kind: "freeform", action: "private" } }] }]) {
    const privateInput = { session: { ...session, ...patch } };
    assert.notEqual(localStoryGenerationKey("scene", privateInput, "1", "a"), localStoryGenerationKey("scene", privateInput, "1", "b"));
  }
  assert.notEqual(localStoryGenerationKey("start", { worldSetting: "x", cacheIdentity: session.cacheIdentity }, "1", "a"), localStoryGenerationKey("start", { worldSetting: "x", cacheIdentity: session.cacheIdentity }, "1", "b"));

  let engines = 0;
  let calls = 0;
  let degraded = false;
  let thrown = false;
  let release!: () => void;
  let entered!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const handler = createLocalStoryGenerationHandler({
    cachePath: path.join(root, "cache.sqlite"),
    createEngine: async () => { engines++; return { config: {} as EngineConfig, revision: "1", generatedImages: new Set(degraded ? [] : [image]) }; },
    scene: async (_config, req, emit) => {
      calls++;
      assert.equal(req.session.characters.some((character) => !!character.voice), false);
      entered();
      await barrier;
      if (thrown) throw new Error("secret provider error");
      emit?.({ type: "background", imageUrl: image });
      return clone(value);
    },
    start: async () => ({ ...clone(value), sessionId: "engine-created" }) as StartResponse,
  });
  const forbiddenHeaders: Record<string, string>[] = [{ host: "example.com" }, { origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }];
  for (const headers of forbiddenHeaders) {
    assert.equal((await handler(request(input, headers), "scene")).status, 403);
  }
  process.env.AISTORY_STUDIO_PROJECTS_MODE = "supabase-v1";
  assert.equal((await handler(request(input), "scene")).status, 403);
  delete process.env.AISTORY_STUDIO_PROJECTS_MODE;
  assert.equal((await handler(request(input, {}, "GET"), "scene")).status, 405);
  assert.equal((await handler(request(input), "upload")).status, 404);
  assert.equal((await handler(request(input, { "content-length": String(LOCAL_STORY_BODY_BYTES + 1) }), "scene")).status, 413);
  assert.equal((await handler(request(input, { "content-type": "text/plain" }), "scene")).status, 415);
  assert.equal((await handler(request({ ...input, byo: {} }), "scene")).status, 400);
  assert.equal((await handler(request({ session: { ...session, worldBooks: {} } }), "scene")).status, 400);
  assert.equal((await handler(request({ session: { ...session, visualStyleRevision: 2 } }), "scene")).status, 400);
  assert.equal((await handler(request({ ...input, command: "other" }), "scene")).status, 400);
  assert.equal((await handler(request({ worldSetting: "world", styleGuide: "ink", command: "promote" }), "start")).status, 400);
  assert.equal((await handler(request({ session: { ...session, authoredStory: { authorLocked: true, visitedNodeIds: [], aiContinuationBoundary: "end" } } }), "scene")).status, 409);
  assert.equal(engines, 0);

  const prefetch = handler(request({ ...input, speculation: { mode: "prefetch" } }), "scene");
  await started;
  const foreground = handler(request({ ...same, speculation: { mode: "foreground" } }, { accept: "text/event-stream" }), "scene");
  release();
  const [prefetched, foregrounded] = await Promise.all([prefetch, foreground]);
  assert.equal(prefetched.status, 200);
  assert.equal(calls, 1);
  assert.match(await foregrounded.text(), /event: done\ndata: .*"response"/);
  const first = await prefetched.json();
  assert.equal(first.cache.status, "write");
  assert.deepEqual((await (await handler(request(input), "scene")).json()).scene, first.scene);
  assert.equal(calls, 1);
  const freshHandler = createLocalStoryGenerationHandler({ cachePath: path.join(root, "cache.sqlite"), createEngine: async () => ({ config: {} as EngineConfig, revision: "1" }), scene: async () => { throw new Error("restart must hit"); } });
  assert.equal((await (await freshHandler(request(input), "scene")).json()).cache.status, "hit");

  const privateSession = { ...session, cacheIdentity: { visibility: "private" } };
  await handler(request({ session: privateSession }), "scene");
  await handler(request({ session: { ...privateSession, id: "private-b" } }), "scene");
  assert.equal(calls, 3);
  degraded = true;
  const fallbackInput = { session: { ...privateSession, id: "degraded" } };
  assert.equal((await (await handler(request(fallbackInput), "scene")).json()).cache.status, "skip");
  assert.equal((await (await handler(request(fallbackInput), "scene")).json()).cache.status, "skip");
  assert.equal(calls, 5);
  degraded = false;
  thrown = true;
  const failed = await handler(request({ session: { ...privateSession, id: "failure" } }, { accept: "text/event-stream" }), "scene");
  const errorSse = await failed.text();
  assert.match(errorSse, /event: error\ndata: .*"message"/);
  assert(!errorSse.includes("secret provider error"));
  thrown = false;
  const startBody = { worldSetting: "world", styleGuide: "ink", sessionId: "private-start" };
  const firstStart = await (await handler(request(startBody), "start")).json();
  const secondStart = await (await handler(request(startBody), "start")).json();
  assert.equal(secondStart.cache.status, "hit");
  assert.notEqual(firstStart.sessionId, secondStart.sessionId);

  // Two running jobs hold the slots; foreground and promoted work precede prefetch.
  const order: string[] = [];
  const unblock = new Map<string, () => void>();
  let allReleased = false;
  let active = 0;
  let peak = 0;
  let prepared = 0;
  const queuedHandler = createLocalStoryGenerationHandler({
    cachePath: path.join(root, "queued.sqlite"),
    createEngine: async () => { prepared++; return { config: {} as EngineConfig, revision: "1", generatedImages: new Set([image]) }; },
    scene: async (_config, req) => {
      active++;
      peak = Math.max(peak, active);
      order.push(req.session.id);
      if (!allReleased) await new Promise<void>((resolve) => { unblock.set(req.session.id, resolve); });
      active--;
      return clone(value);
    },
  });
  const queuedInput = (id: string, mode: "prefetch" | "foreground" = "foreground") => ({ session: { ...privateSession, id }, speculation: { mode } });
  const running = [queuedHandler(request(queuedInput("running-a")), "scene"), queuedHandler(request(queuedInput("running-b")), "scene")];
  await until(() => order.length === 2);
  const backgroundA = queuedHandler(request(queuedInput("prefetch-a", "prefetch")), "scene");
  const backgroundB = queuedHandler(request(queuedInput("prefetch-b", "prefetch")), "scene");
  const interactive = queuedHandler(request(queuedInput("foreground")), "scene");
  await until(() => prepared === 5);
  await nextTurn();
  assert.equal(order.length, 2);
  unblock.get("running-a")!();
  await until(() => order.length === 3);
  assert.equal(order[2], "foreground");
  const promotion = await queuedHandler(request({ ...queuedInput("prefetch-b"), command: "promote" }), "scene");
  assert.deepEqual(await promotion.json(), { promoted: true });
  unblock.get("running-b")!();
  await until(() => order.length === 4);
  assert.equal(order[3], "prefetch-b");
  allReleased = true;
  for (const done of unblock.values()) done();
  const queuedResponses = await Promise.all([...running, backgroundA, backgroundB, interactive]);
  assert(queuedResponses.every((response) => response.status === 200));
  assert.equal(peak, 2);
  assert.equal(order.filter((id) => id === "prefetch-b").length, 1);
  assert.equal(order.at(-1), "prefetch-a");
  const noQueued = await queuedHandler(request({ ...queuedInput("missing"), command: "promote" }), "scene");
  assert.deepEqual(await noQueued.json(), { promoted: false });
  assert.equal(order.length, 5);
  const neverOpened = path.join(root, "promotion-only.sqlite");
  const promotionOnlyHandler = createLocalStoryGenerationHandler({
    cachePath: neverOpened,
    createEngine: async () => ({ config: {} as EngineConfig, revision: "1" }),
    scene: async () => { assert.fail("Promotion must never generate"); },
  });
  assert.deepEqual(await (await promotionOnlyHandler(request({ ...queuedInput("missing"), command: "promote" }), "scene")).json(), { promoted: false });
  assert.equal(existsSync(neverOpened), false);

  // Overflow is a 503 even for SSE, before any additional provider execution.
  let releaseCapacity!: () => void;
  const capacityBarrier = new Promise<void>((resolve) => { releaseCapacity = resolve; });
  let capacityPrepared = 0;
  let capacityCalls = 0;
  const capacityHandler = createLocalStoryGenerationHandler({
    cachePath: path.join(root, "capacity.sqlite"),
    createEngine: async () => { capacityPrepared++; return { config: {} as EngineConfig, revision: "1", generatedImages: new Set([image]) }; },
    scene: async () => { capacityCalls++; await capacityBarrier; return clone(value); },
  });
  const full = Array.from({ length: 66 }, (_, index) => capacityHandler(request(queuedInput(`capacity-${index}`, "prefetch")), "scene"));
  await until(() => capacityPrepared === 66);
  await nextTurn();
  assert.equal(capacityCalls, 2);
  const overflow = await capacityHandler(request(queuedInput("overflow")), "scene");
  assert.equal(overflow.status, 503);
  assert.equal((await overflow.json()).code, "generation_queue_full");
  const overflowSse = await capacityHandler(request(queuedInput("overflow-sse"), { accept: "text/event-stream" }), "scene");
  assert.equal(overflowSse.status, 503);
  assert.equal(capacityCalls, 2);
  releaseCapacity();
  assert((await Promise.all(full)).every((response) => response.status === 200));
  assert.equal(capacityCalls, 66);

  // Cancelling the SSE reader leaves the accepted generation and durable write alive.
  let finishDisconnected!: () => void;
  const disconnectBarrier = new Promise<void>((resolve) => { finishDisconnected = resolve; });
  let disconnectCalls = 0;
  const disconnectHandler = createLocalStoryGenerationHandler({
    cachePath: path.join(root, "disconnect.sqlite"),
    createEngine: async () => ({ config: {} as EngineConfig, revision: "1", generatedImages: new Set([image]) }),
    scene: async () => { disconnectCalls++; await disconnectBarrier; return clone(value); },
  });
  const disconnectInput = queuedInput("disconnected");
  const disconnected = await disconnectHandler(request(disconnectInput, { accept: "text/event-stream" }), "scene");
  await disconnected.body!.cancel();
  finishDisconnected();
  const resumed = await disconnectHandler(request(disconnectInput), "scene");
  assert.equal(resumed.status, 200);
  assert.equal(disconnectCalls, 1);
  assert.equal((await (await disconnectHandler(request(disconnectInput), "scene")).json()).cache.status, "hit");
  console.log("PASS local story generation: keys, guards, persistence, SSE, concurrency 2, foreground priority, promotion, queue cap 64 and disconnect completion");
} finally {
  if (oldMode === undefined) delete process.env.AISTORY_STUDIO_PROJECTS_MODE;
  else process.env.AISTORY_STUDIO_PROJECTS_MODE = oldMode;
  const resolved = path.resolve(root);
  assert.equal(path.dirname(resolved), path.resolve(tmpdir()));
  assert(path.basename(resolved).startsWith("aistory-generation-test-"));
  rmSync(resolved, { recursive: true, force: true });
}
