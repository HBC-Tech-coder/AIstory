import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSceneTransitionGuard, waitForSceneGeneration } from "../lib/sceneTransition";

const guard = createSceneTransitionGuard();
const first = guard.begin()!;
assert.equal(guard.begin(), null, "same-turn double click cannot own another transition");
assert.equal(guard.busy(), true);
assert.equal(await waitForSceneGeneration(Promise.resolve("cached"), 100), "cached");
assert.equal(guard.finish(first), true);
assert.equal(guard.busy(), false);

let finishLate!: (value: string) => void;
const stalled = new Promise<string>((resolve) => { finishLate = resolve; });
const timed = guard.begin()!;
let commits = 0;
try {
  await waitForSceneGeneration(stalled, 5);
  commits++;
} catch (error) {
  assert.match(String(error), /超时/);
} finally {
  guard.finish(timed);
}
assert.equal(guard.busy(), false, "timeout releases busy state");
const retry = guard.begin()!;
assert.notEqual(retry, timed);
finishLate("late response");
await Promise.resolve();
assert.equal(commits, 0, "late result after timeout cannot commit a scene");
assert.equal(guard.owns(retry), true);
assert.equal(guard.finish(timed), false, "old completion cannot clear retry ownership");
await assert.rejects(waitForSceneGeneration(Promise.reject(new Error("provider failed")), 100), /provider failed/);
guard.cancel();
assert.equal(guard.owns(retry), false, "unmounted player cannot adopt an async response");
assert.equal(guard.busy(), false);

const page = readFileSync("app/[locale]/play/page.tsx", "utf8");
const transition = page.slice(page.indexOf("async function performSceneTransition("), page.indexOf("function tryRecordedSceneTransition("));
assert.ok(transition.indexOf("setError(null)") < transition.indexOf('setPhase("transitioning")'), "retry clears stale error before busy starts");
assert.match(transition, /await waitForSceneGeneration\(/);
assert.match(transition, /finally\s*\{\s*if \(guard.finish\(transitionId\)\) setPhase\("ready"\)/);
assert.match(page, /重试下一幕/);
const prefetch = page.slice(page.indexOf("// ── Prefetch on scene entry"), page.indexOf("// Stop adopting speculative results"));
assert.match(prefetch, /branchPrefetchDepth === 0/);
assert.match(prefetch, /!isAuthoredAiContinuationAllowed\(s.authoredStory\)/);
assert.match(prefetch, /recordedReplayPrefetchLocked/);
assert.match(prefetch, /reachableSceneLayer\(/);
assert.match(prefetch, /currentScene,\s*session,/);
console.log("PASS: one-layer rolling guards, error recovery, timeout, retry and stale completion ownership");
