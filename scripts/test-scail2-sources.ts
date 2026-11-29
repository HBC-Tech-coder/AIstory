import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const temp = await mkdtemp(path.join(os.tmpdir(), "aistory-scail2-source-"));
process.env.AISTORY_CACHE_DIR = path.join(temp, "cache");
process.env.AISTORY_PROJECT_ASSET_DIR = path.join(temp, "assets");

try {
  const { saveScail2Source, readScail2Source, prepareScail2Motion, finishScail2Motion,
    prepareSeedVR2Motion, finishSeedVR2Motion } =
    await import("../lib/providers/comfyui/scail2Source.ts");
  const root = "D:/AIbigbang/work/wuxia-robot-remake-20261125";
  const original = await readFile(path.join(root, "workbench-preview-source-2s.mp4"));
  const originalHash = createHash("sha256").update(original).digest("hex");
  const motion = await saveScail2Source(101, "motion-video", original);
  const image = await saveScail2Source(101, "character-image",
    await readFile(path.join(root, "reference-courtyard.png")));
  assert.equal(motion.provenance.source, "aistory-scail2-source");
  assert.equal(image.provenance.source, "aistory-scail2-source");
  assert.equal((await readScail2Source(101, motion.id, "motion-video")).bytes.byteLength,
    original.byteLength);
  await assert.rejects(() => readScail2Source(102, motion.id, "motion-video"));
  await assert.rejects(() => readScail2Source(101, image.id, "motion-video"));

  const prepared = await prepareScail2Motion(original, 48, true);
  assert.equal(prepared.modelFrames, 49);
  assert.ok(prepared.bytes.byteLength > 0);
  const delivery = await finishScail2Motion(prepared.bytes, original, 48);
  assert.ok(delivery.byteLength > 0);
  const seedvrInput = await prepareSeedVR2Motion(prepared.bytes, 48);
  const seedvrInputPath = path.join(temp, "seedvr-input.mp4");
  const seedvrFixturePath = path.join(temp, "seedvr-fixture.mp4");
  await writeFile(seedvrInputPath, seedvrInput);
  await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", seedvrInputPath,
    "-vf", "scale=2048:1152:flags=lanczos,setsar=1", "-an", "-c:v", "libx264",
    "-preset", "ultrafast", "-crf", "30", seedvrFixturePath], { windowsHide: true });
  const restoredDelivery = await finishSeedVR2Motion(
    await readFile(seedvrFixturePath), original, 48);
  assert.ok(restoredDelivery.byteLength > 0);
  await assert.rejects(() => prepareScail2Motion(original, 80, false),
    /短于选择的时长/);
  assert.equal(createHash("sha256").update(original).digest("hex"), originalHash,
    "Source video must never be modified");
  console.log("SCAIL2 source/project and 48→49-frame preparation PASS");
} finally {
  await rm(temp, { recursive: true, force: true });
}
