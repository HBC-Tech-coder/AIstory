import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";

// Read-only reconciliation of a batch receipt against actual durable scene data.
const stem = process.argv[2];
if (!stem) throw new Error("Supply the batch report/checkpoint path stem");
const report = JSON.parse(readFileSync(`${stem}.report.json`, "utf8"));
const checkpoint = JSON.parse(readFileSync(`${stem}.checkpoint.json`, "utf8"));
if (report.planId !== checkpoint.planId) throw new Error("Plan mismatch");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type SceneAudit = { imageHash: string; issues: string[]; beats: number };
const scenes = new Map<string, SceneAudit>();
const db = new DatabaseSync(path.join(process.cwd(), ".aistory-cache/story-library.sqlite"), { readOnly: true });
try {
  for (const row of db.prepare("SELECT result_json, result_sha256 FROM story_results_v1").iterate()) {
    const json = String(row.result_json);
    const data = JSON.parse(json);
    const issues: string[] = [];
    if (hash(json) !== row.result_sha256) issues.push("stored_hash_mismatch");
    if (!data.scene || !Array.isArray(data.scene.beats)) continue;
    const beats = data.scene.beats;
    const ids = new Set(beats.map((beat: { id: string }) => beat.id));
    if (!ids.has(data.scene.entryBeatId)) issues.push("invalid_entry");
    if (ids.size !== beats.length) issues.push("duplicate_beat");
    if (!data.imageUrl || data.imageUrl !== data.scene.imageUrl) issues.push("image_mismatch");
    let exits = 0;
    for (const beat of beats) {
      if (!beat.narration?.trim() && !beat.line?.trim()) issues.push("empty_beat");
      if (beat.next?.type === "continue") {
        if (!ids.has(beat.next.nextBeatId)) issues.push("dangling_continue");
      } else if (beat.next?.type === "choice" && Array.isArray(beat.next.choices)) {
        for (const choice of beat.next.choices) {
          if (choice.effect?.kind === "change-scene") exits++;
          else if (choice.effect?.kind !== "advance-beat" || !ids.has(choice.effect.targetBeatId)) issues.push("dangling_choice");
        }
      } else issues.push("invalid_next");
    }
    if (!exits) issues.push("no_next_scene");
    scenes.set(data.scene.id, { imageHash: hash(JSON.stringify(data.imageUrl)), issues: [...new Set(issues)], beats: beats.length });
  }
} finally { db.close(); }
const tasks = report.tasks.map((task: { id: string; cardId: string; title: string; orientation: string }) => {
  const receipt = checkpoint.tasks[task.id];
  const scene = receipt?.sceneId ? scenes.get(receipt.sceneId) : undefined;
  const issues = receipt?.status === "complete"
    ? !scene ? ["missing_durable_scene"] : [...scene.issues, ...(scene.imageHash !== receipt.imageHash ? ["receipt_image_mismatch"] : [])]
    : [];
  return { id: task.id, cardId: task.cardId, title: task.title, orientation: task.orientation,
    status: receipt?.status ?? "pending", issues, beats: scene?.beats };
});
const counts = tasks.reduce((result: Record<string, number>, task: { status: string }) => {
  result[task.status] = (result[task.status] ?? 0) + 1; return result;
}, {});
const invalid = tasks.filter((task: { issues: string[] }) => task.issues.length > 0);
const output = { checkedAt: new Date().toISOString(), planId: report.planId, counts, invalid, tasks };
writeFileSync(`${stem}.audit.json`, JSON.stringify(output, null, 2));
console.log(JSON.stringify({ counts, invalid: invalid.length, auditPath: `${stem}.audit.json` }));
if (invalid.length) process.exitCode = 1;
