import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getFeaturedTemplate } from "../lib/featuredStories";
import { buildSpeculativeSession, reachableSceneLayer, scenePrefetchContextKey } from "../lib/scenePrefetch";
import { localStoryGenerationKey } from "../lib/local-models/storyGeneration";
import { firstActCandidates, initialCardSession, planHomeLayer, readWarmResponse, type FirstAct } from "./helpers/homeStoryLayer";

const card = getFeaturedTemplate("m0")!;
const firstact = JSON.parse(readFileSync("public/home/firstact/m0.json", "utf8")) as FirstAct;
const plan = planHomeLayer([card], ["landscape"], "zh-CN", () => firstact);
assert.equal(plan.tasks.length, 2, "m0 has two local dialogue prefixes leading to the same scene exit");
assert.equal(plan.skips.length, 0);
assert.notEqual(plan.tasks[0].id, plan.tasks[1].id);
const browserInitial = initialCardSession(firstact, card.id, "landscape", "zh-CN");
browserInitial.createdAt = Date.now();
const browserSteps = reachableSceneLayer(firstact.scene, firstact.scene.entryBeatId, [firstact.scene.entryBeatId], 512);
for (const [index, task] of plan.tasks.entries()) {
  const browserSession = buildSpeculativeSession(browserInitial, [browserSteps[index]]);
  assert.equal(task.contextKey, scenePrefetchContextKey(browserSession));
  assert.equal(localStoryGenerationKey("scene", { session: task.request.session }, "test-revision", "batch"),
    localStoryGenerationKey("scene", { session: browserSession }, "test-revision", "browser"), "public cache key must match actual player context");
  assert.equal(task.request.speculation?.requestedDepth, 1);
  assert.equal(task.request.speculation?.includeAudio, false);
  assert.equal(task.request.session.history.length, 1);
}
const missing = planHomeLayer([card], ["portrait"], "zh-CN", () => undefined);
assert.equal(missing.skips[0].reason, "published_firstact_missing");
const authored = planHomeLayer([{ ...card, playPath: "/play?case=locked" }], ["landscape"], "zh-CN", () => { throw Error("must not load locked sources"); });
assert.equal(authored.tasks.length, 0);
assert.equal(authored.skips[0].reason, "authored_or_custom_play_path");
const portraitFallback = planHomeLayer([card], ["portrait"], "zh-CN", (asset) => asset === "/home/firstact/m0.json" ? firstact : undefined);
assert.equal(portraitFallback.tasks[0].orientation, "landscape");
assert.equal(portraitFallback.tasks[0].request.session.history[0].scene.orientation, "landscape");
assert.deepEqual(firstActCandidates("m0", "portrait", "en"), ["/home/firstact-portrait-en/m0.json", "/home/firstact-portrait/m0.json", "/home/firstact-en/m0.json", "/home/firstact/m0.json"]);

const response = { scene: { id: "cached-scene" }, imageUrl: "/public-image", cache: { status: "hit" } };
const streamText = `event: progress\ndata: {"type":"progress"}\n\nevent: done\ndata: ${JSON.stringify({ type: "done", response })}\n\n`;
const stream = new ReadableStream<Uint8Array>({ start(controller) {
  for (const char of streamText) controller.enqueue(new TextEncoder().encode(char));
  controller.close();
} });
assert.deepEqual(await readWarmResponse(new Response(stream, { headers: { "Content-Type": "text/event-stream" } })), response);
await assert.rejects(readWarmResponse(new Response("event: done\ndata: {}", { headers: { "Content-Type": "text/event-stream" } })), /incomplete_stream/);
assert.deepEqual(await readWarmResponse(Response.json({ code: "generation_queue_full" }, { status: 503 })), { code: "generation_queue_full" });
console.log("home story layer: real m0/browser cache parity, branching, skips, fallback and chunked SSE passed");
