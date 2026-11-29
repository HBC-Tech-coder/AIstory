import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Session, TimelineCheckpointSnapshot } from "../lib/types";
import { refreshPendingCaseAssets } from "../lib/case-studies/refreshPendingAssets";

const base = JSON.parse(readFileSync("public/case-studies/virtual-girlfriend-20260727/story.json", "utf8")).session as Session;
const saved = structuredClone(base);
const node = saved.authoredStory!.nodes.find(n => n.nodeId === "vg11_wake_sleep")!;
const pending = "/case-studies/virtual-girlfriend-20260727/pending.svg";
const ready = "/case-studies/virtual-girlfriend-20260727/assets/new-frame.png";
node.scene.imageUrl = pending;
node.scene.media = { kind: "image", url: pending };
saved.authoredStory!.currentNodeId = node.nodeId;
saved.authoredStory!.currentBeatId = node.scene.beats[1]!.id;
saved.authoredStory!.variables.intimacy = 42;
saved.history = [{ ...saved.history[0]!, scene: structuredClone(node.scene), visitedBeatIds: [node.scene.beats[0]!.id] }];
const snapshot: TimelineCheckpointSnapshot = {
  history: structuredClone(saved.history), characters: saved.characters,
  authoredStory: structuredClone(saved.authoredStory), worldSetting: saved.worldSetting,
  styleGuide: saved.styleGuide, currentSceneId: node.scene.id,
  currentBeatId: saved.authoredStory!.currentBeatId, visitedBeatIds: [node.scene.beats[0]!.id],
};
saved.timeline = { activeBranchId: "b", branches: [{ id: "b", createdAt: 1, lastPlayedAt: 2, snapshot }],
  decisions: [{ id: "d", branchId: "b", sceneId: node.scene.id, sceneIndex: 1, beatId: node.scene.entryBeatId,
    createdAt: 1, choices: [], selectedChoiceId: "keep", restorable: true, checkpoint: structuredClone(snapshot), sceneThumbnailUrl: pending }] };
const released = structuredClone(base);
const target = released.authoredStory!.nodes.find(n => n.nodeId === node.nodeId)!;
target.scene.imageUrl = ready;
const before = JSON.stringify(saved);
const output = refreshPendingCaseAssets(saved, released);
assert.equal(JSON.stringify(saved), before, "input must not mutate");
assert.equal(output.history[0]!.scene.imageUrl, ready);
assert.equal(output.history[0]!.scene.media?.kind === "image" && output.history[0]!.scene.media.url, ready);
assert.equal(output.timeline!.branches[0]!.snapshot.history[0]!.scene.imageUrl, ready);
assert.equal(output.timeline!.decisions[0]!.checkpoint!.history[0]!.scene.imageUrl, ready);
assert.equal(output.timeline!.decisions[0]!.sceneThumbnailUrl, ready);
assert.deepEqual(output.authoredStory!.variables, saved.authoredStory!.variables);
assert.equal(output.authoredStory!.currentBeatId, saved.authoredStory!.currentBeatId);
assert.deepEqual(output.history[0]!.scene.beats, saved.history[0]!.scene.beats);
assert.equal(refreshPendingCaseAssets(output, released), output, "idempotent");
for (const value of ["https://evil.example/p.png", ready + "?x=1", ready + "#x", ready.replace("new-frame", "%2e%2e/x"), pending]) {
  const invalid = structuredClone(released); invalid.authoredStory!.nodes.find(n => n.nodeId === node.nodeId)!.scene.imageUrl = value;
  assert.equal(refreshPendingCaseAssets(saved, invalid), saved, value);
}
for (const change of [
  (s: Session) => { s.authoredStory!.version += "-other"; },
  (s: Session) => { s.authoredStory!.caseStudyId = "other"; },
  (s: Session) => { s.authoredStory!.nodes.find(n => n.nodeId === node.nodeId)!.releasePolicy = "internal"; },
  (s: Session) => { s.authoredStory!.nodes.push(structuredClone(target)); },
]) { const invalid = structuredClone(released); change(invalid); assert.equal(refreshPendingCaseAssets(saved, invalid), saved); }
const custom = structuredClone(saved);
custom.history[0]!.scene.imageUrl = "/my-own-image.png";
assert.equal(refreshPendingCaseAssets(custom, released).history[0]!.scene.imageUrl, "/my-own-image.png");
custom.history[0]!.scene.imageUrl = pending;
custom.history[0]!.scene.media = { kind: "video", url: "/api/video-assets/one", posterUrl: pending };
assert.deepEqual(refreshPendingCaseAssets(custom, released).history[0]!.scene, custom.history[0]!.scene);
console.log("PASS pending assets: resume, graph, history, checkpoints, progress, immutability, idempotence, URL and release guards, existing images and video");
