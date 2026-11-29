import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const caseId = "virtual-girlfriend-20260727";
const source = path.resolve("content/case-studies", caseId, "asset-completion-20261124");
const destination = path.resolve("public/case-studies", caseId);
const manifest = JSON.parse(readFileSync(path.join(source, "manifest.json"), "utf8"));
const bundlePath = path.join(destination, "story.json");
const original = readFileSync(bundlePath, "utf8");
const bundle = JSON.parse(original);
const targets = new Map([
  ["vg11_wake_sleep", "vg11-kf-wake-sleep"],
  ["vg11_breakfast_angry", "vg11-kf-breakfast-angry"],
  ["vg11_breakfast_calm", "vg11-kf-breakfast-calm"],
  ["vg11_ep1_reflection", "vg11-kf-ep1-reflection"],
]);
assert.equal(manifest.caseId, caseId);
assert.equal(manifest.items.length, targets.size);
assert.equal(bundle.session.authoredStory.caseStudyId, caseId);
const pending = `/case-studies/${caseId}/pending.svg`;
let added = 0;
for (const item of manifest.items) {
  assert.equal(targets.get(item.nodeId), item.assetId);
  assert.equal(item.file, `${item.assetId}.png`);
  assert.equal(item.review, "agent_visual_checked");
  const bytes = readFileSync(path.join(source, item.file));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), item.sha256);
  assert.equal(bytes.length, item.bytes);
  const nodes = bundle.session.authoredStory.nodes.filter((n: { nodeId: string }) => n.nodeId === item.nodeId);
  assert.equal(nodes.length, 1);
  const node = nodes[0];
  assert.equal(node.releasePolicy, "public");
  assert.notEqual(node.restricted, true);
  const url = `/case-studies/${caseId}/assets/${item.file}`;
  assert.ok(node.scene.imageUrl === pending || node.scene.imageUrl === url);
  copyFileSync(path.join(source, item.file), path.join(destination, "assets", item.file));
  if (node.scene.imageUrl === pending) added += 1;
  node.scene.imageUrl = url;
  targets.delete(item.nodeId);
}
assert.equal(targets.size, 0);
assert.equal(bundle.session.authoredStory.nodes.filter((n: { scene: { imageUrl: string } }) => n.scene.imageUrl === pending).length, 0);
bundle.assetSummary.generated += added;
const backup = path.join(source, "story.before.json");
if (!existsSync(backup)) writeFileSync(backup, original);
writeFileSync(bundlePath + ".tmp", JSON.stringify(bundle, null, 2) + "\n");
renameSync(bundlePath + ".tmp", bundlePath);
console.log(JSON.stringify({ caseId, added, publicNodes: bundle.session.authoredStory.nodes.length, pendingNodes: 0 }));
