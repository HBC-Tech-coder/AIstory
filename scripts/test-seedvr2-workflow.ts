import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { buildSeedVR2V1Workflow } from "../lib/providers/comfyui/seedvr2.ts";
import { parseComfyUIWorkflowPackage } from "../lib/providers/comfyui/workflowPackage.ts";
import type { ComfyUIWorkflowDocument } from "../lib/providers/comfyui/types.ts";

const graph = JSON.parse(await readFile("content/comfy-workflows/seedvr2-v1.graph.json", "utf8")) as ComfyUIWorkflowDocument;
const before = JSON.stringify(graph);
const id = "11111111-2222-3333-4444-555555555555";
const built = buildSeedVR2V1Workflow(graph, {
  video: `aistory-seedvr2/${id}.mp4`, contentFrames: 48,
  outputPrefix: `aistory_seedvr2/${id}`,
});
assert.equal(JSON.stringify(graph), before);
assert.equal(built["1"]?.inputs.video, `aistory-seedvr2/${id}.mp4`);
assert.equal(built["1"]?.inputs.frame_load_cap, 48);
assert.equal(built["4"]?.inputs.resolution, 1152);
assert.equal(built["4"]?.inputs.max_resolution, 2048);
assert.equal(built["5"]?.inputs.filename_prefix, `aistory_seedvr2/${id}`);
assert.throws(() => buildSeedVR2V1Workflow(graph, {
  video: "../private.mp4", contentFrames: 48, outputPrefix: `aistory_seedvr2/${id}`,
}));
const drift = structuredClone(graph);
drift["4"]!.inputs.resolution = 720;
assert.throws(() => buildSeedVR2V1Workflow(drift, {
  video: `aistory-seedvr2/${id}.mp4`, contentFrames: 48,
  outputPrefix: `aistory_seedvr2/${id}`,
}));
const packaged = JSON.parse(await readFile("content/comfy-workflows/seedvr2-v1.package.json", "utf8"));
const parsed = parseComfyUIWorkflowPackage(packaged);
assert.equal(parsed.ok, true);
console.log("SeedVR2 exact graph and package PASS");
