import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { buildScail2V1Workflow } from "../lib/providers/comfyui/scail2.ts";
import { uploadComfyUIVideo } from "../lib/providers/comfyui/transport.ts";
import type { ComfyUIWorkflowDocument } from "../lib/providers/comfyui/types.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = JSON.parse(
  await readFile(path.join(root, "content/comfy-workflows/scail2-v1.graph.json"), "utf8"),
) as ComfyUIWorkflowDocument;
const before = JSON.stringify(source);
const id = "11111111-2222-3333-4444-555555555555";
const result = buildScail2V1Workflow(source, {
  motionVideo: `aistory-scail2/${id}.mp4`,
  characterImage: `aistory-scail2/${id}.png`,
  prompt: "两人面对镜头同步跳舞，保留脸和手的细节。",
  frames: 81,
  outputPrefix: `aistory_scail2/${id}`,
});
assert.equal(JSON.stringify(source), before);
assert.equal(result["14"]?.inputs.video, `aistory-scail2/${id}.mp4`);
assert.equal(result["16"]?.inputs.image, `aistory-scail2/${id}.png`);
assert.equal(result["8"]?.inputs.steps, 6);
assert.equal(result["2"]?.inputs.max_frames, 81);
assert.equal(result["100"]?.inputs.frame_rate, 24);
assert.match(String(result["2"]?.inputs.segment_plan), /^81 \| 1 \| 两人面对镜头/);
const padded = buildScail2V1Workflow(source, {
  motionVideo: `aistory-scail2/${id}.mp4`,
  characterImage: `aistory-scail2/${id}.png`,
  prompt: "原片动作节奏保持一致。",
  frames: 543,
  outputPrefix: `aistory_scail2/${id}`,
});
assert.equal(padded["14"]?.inputs.frame_load_cap, 545);
assert.equal(padded["2"]?.inputs.max_frames, 545);
assert.throws(() => buildScail2V1Workflow(source, {
  motionVideo: "../private.mp4", characterImage: `aistory-scail2/${id}.png`,
  prompt: "valid prompt", frames: 81, outputPrefix: `aistory_scail2/${id}`,
}));
assert.throws(() => buildScail2V1Workflow(source, {
  motionVideo: `aistory-scail2/${id}.mp4`, characterImage: `aistory-scail2/${id}.png`,
  prompt: "bad | segment", frames: 81, outputPrefix: `aistory_scail2/${id}`,
}));
const drift = structuredClone(source);
drift["8"]!.inputs.steps = 20;
assert.throws(() => buildScail2V1Workflow(drift, {
  motionVideo: `aistory-scail2/${id}.mp4`, characterImage: `aistory-scail2/${id}.png`,
  prompt: "valid prompt", frames: 81, outputPrefix: `aistory_scail2/${id}`,
}));

let posts = 0;
const mp4 = new Uint8Array(16);
mp4.set([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109]);
const config = { enabled: true, baseUrl: "http://127.0.0.1:8189" };
const uploaded = await uploadComfyUIVideo(config, {
  bytes: mp4, filename: `${id}.mp4`, subfolder: "aistory-scail2",
}, async (_url, init) => {
  posts++;
  assert.equal(init?.method, "POST");
  assert.equal((init?.body as FormData).get("type"), "input");
  return Response.json({ name: `${id}.mp4`, subfolder: "aistory-scail2", type: "input" });
});
assert.equal(posts, 1);
assert.deepEqual(uploaded, { name: `${id}.mp4`, subfolder: "aistory-scail2", type: "input" });
await assert.rejects(() => uploadComfyUIVideo(config, {
  bytes: mp4, filename: `${id}.mp4`, subfolder: "aistory-scail2",
}, async () => { posts++; throw new Error("unknown upload result"); }));
assert.equal(posts, 2, "Unknown POST is never retried");
console.log("SCAIL2 graph and upload safety checks PASS");
