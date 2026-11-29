import assert from "node:assert/strict";
import type { Beat, BeatChoice, Scene, Session, StoryState } from "../lib/types";
import {
  buildSpeculativeSession,
  reachableScenePrefetch,
  reachableSceneLayer,
  scenePrefetchPathKey,
  scenePrefetchContextKey,
  type ScenePathStep,
} from "../lib/scenePrefetch";

const exit: BeatChoice = { id: "exit", label: "继续", effect: { kind: "change-scene", nextSceneSeed: "next" } };
const line = (id: string, nextBeatId: string): Beat => ({ id, narration: id, next: { type: "continue", nextBeatId } });
const ending: Beat = { id: "end", narration: "完整结尾", next: { type: "choice", choices: [exit] } };
const linear: Scene = {
  id: "linear", scenePrompt: "fixture", entryBeatId: "start",
  beats: [line("start", "middle"), line("middle", "end"), ending],
};
const state: StoryState = { logline: "fixture", genreTags: "test", protagonist: "你", synopsis: "root memory" };
const base: Session = {
  id: "session", createdAt: 1, worldSetting: "world", styleGuide: "style", characters: [],
  storyState: state, history: [{ scene: linear, visitedBeatIds: ["start"], storyStateAfter: state }],
};
const step = (scene: Scene, visited: string[]): ScenePathStep => ({
  fromScene: scene, fromVisitedBeats: visited,
  exit: { choiceId: exit.id, label: exit.label, nextSceneSeed: "next" },
});

const predicted = reachableScenePrefetch(linear, "start", ["start"]);
assert.deepEqual(predicted.visitedBeatIds, ["start", "middle", "end"]);
assert.deepEqual(predicted.choices, [exit]);
const atMiddle = reachableScenePrefetch(linear, "middle", ["start", "middle"]);
const atEnd = reachableScenePrefetch(linear, "end", ["start", "middle", "end"]);
assert.deepEqual(atMiddle, predicted, "advancing along the deterministic path retains the prediction");
assert.deepEqual(atEnd, predicted, "prediction contains exactly the eventual foreground visited path");
const speculative = buildSpeculativeSession(base, [step(linear, predicted.visitedBeatIds)]);
const foreground = buildSpeculativeSession(base, [step(linear, ["start", "middle", "end"])]);
assert.equal(scenePrefetchContextKey(speculative), scenePrefetchContextKey(foreground));
assert.equal(speculative.history[0].storyStateAfter, state, "root snapshot survives speculative transport");
assert.deepEqual(base.history[0].visitedBeatIds, ["start"], "prediction never advances actual progress");

const branch: Scene = {
  id: "branch", scenePrompt: "fixture", entryBeatId: "start",
  beats: [
    line("start", "decision"),
    { id: "decision", narration: "选路", next: { type: "choice", choices: [
      { id: "left", label: "左", effect: { kind: "advance-beat", targetBeatId: "left-line" } },
      { id: "right", label: "右", effect: { kind: "advance-beat", targetBeatId: "right-line" } },
    ] } },
    line("left-line", "end"), line("right-line", "end"), ending,
  ],
};
assert.deepEqual(reachableScenePrefetch(branch, "start", ["start"]).choices, [], "never guess through an advance-beat choice");
assert.deepEqual(reachableScenePrefetch(branch, "decision", ["start", "decision"]).choices, []);
const allLocalPaths = reachableSceneLayer(branch, "start", ["start"]);
assert.equal(allLocalPaths.length, 2, "scene entry schedules both known local routes one scene ahead");
assert.notEqual(scenePrefetchPathKey([allLocalPaths[0]]), scenePrefetchPathKey([allLocalPaths[1]]), "shared exit ids cannot overwrite divergent local routes");
assert.deepEqual(allLocalPaths.map((item) => item.fromVisitedBeats), [
  ["start", "decision", "left-line", "end"],
  ["start", "decision", "right-line", "end"],
]);
assert.equal(reachableSceneLayer(branch, "start", [], 1).length, 1, "bounded budget");
assert.deepEqual(reachableSceneLayer(branch, "start", [], 0), [], "zero budget sends no work");
const eightExits: Scene = { ...linear, beats: [{ ...ending, next: {
  type: "choice", choices: Array.from({ length: 8 }, (_, index) => ({ ...exit, id: `exit-${index}` })),
} }] };
assert.equal(reachableSceneLayer(eightExits, "end", []).length, 8, "one layer must not truncate the seventh and eighth exits");
const left = reachableScenePrefetch(branch, "left-line", ["start", "decision", "left-line"]);
const right = reachableScenePrefetch(branch, "right-line", ["start", "decision", "right-line"]);
assert.deepEqual(left.visitedBeatIds, ["start", "decision", "left-line", "end"]);
assert.deepEqual(right.visitedBeatIds, ["start", "decision", "right-line", "end"]);
assert.equal(left.visitedBeatIds.includes("right-line"), false);
const leftSession = buildSpeculativeSession(base, [step(branch, left.visitedBeatIds)]);
const rightSession = buildSpeculativeSession(base, [step(branch, right.visitedBeatIds)]);
assert.notEqual(scenePrefetchContextKey(leftSession), scenePrefetchContextKey(rightSession), "same exit with a divergent visited prefix must replace a stale prediction");
assert.deepEqual(reachableScenePrefetch(branch, "end", left.visitedBeatIds), left);
assert.deepEqual(reachableScenePrefetch(branch, "end", right.visitedBeatIds), right);
assert.equal(scenePrefetchPathKey([allLocalPaths[0]]), scenePrefetchPathKey(reachableSceneLayer(branch, "left-line", ["start", "decision", "left-line"])), "chosen branch keeps the entry prediction key");

const childState = { ...state, synopsis: "child memory" };
const recursive = buildSpeculativeSession(base, [step(linear, predicted.visitedBeatIds), {
  ...step(branch, left.visitedBeatIds), storyStateAfter: childState,
}]);
assert.equal(recursive.history[0].storyStateAfter, state);
assert.equal(recursive.history[1].storyStateAfter, childState);
assert.notEqual(scenePrefetchContextKey(foreground), scenePrefetchContextKey({ ...foreground, storyState: childState }));
const rewritten = { ...linear, beats: linear.beats.map((beat) => ({ ...beat, narration: "new prose" })) };
assert.notEqual(scenePrefetchContextKey(foreground), scenePrefetchContextKey(buildSpeculativeSession(base, [step(rewritten, predicted.visitedBeatIds)])));

const mixed: Scene = { ...linear, beats: [{ ...ending, next: { type: "choice", choices: [exit, {
  id: "local", label: "local", effect: { kind: "change-scene", nextSceneSeed: "private", authoredTargetNodeId: "authored" },
}] } }] };
assert.deepEqual(reachableScenePrefetch(mixed, "end", []).choices, [exit], "authored transitions are never generated");
assert.equal(reachableSceneLayer(mixed, "end", []).length, 1, "layer planner excludes authored targets");
assert.deepEqual(reachableSceneLayer({ ...linear, beats: [line("start", "start")] }, "start", []), [], "cycles cannot schedule work");
assert.deepEqual(reachableSceneLayer(linear, "missing", []), []);
assert.deepEqual(reachableScenePrefetch(linear, "missing", []).choices, []);
assert.deepEqual(reachableScenePrefetch({ ...linear, beats: [line("start", "start")] }, "start", []).choices, []);
assert.deepEqual(reachableScenePrefetch(linear, "end", ["start", "start", "middle", "end"]).visitedBeatIds, ["start", "middle", "end"]);
console.log("PASS: deterministic scene prefetch paths, divergent branches, snapshots and context isolation");
