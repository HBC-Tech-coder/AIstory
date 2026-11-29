import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getFeaturedStoryTemplates } from "../lib/featuredStories";
import type { Orientation } from "../lib/types";
import { digest, planHomeLayer, readWarmResponse, type FirstAct } from "./helpers/homeStoryLayer";

// Default: local-file-only planning. --execute explicitly authorizes one-layer generation.
// HTTPS uses normal Node trust. Set NODE_EXTRA_CA_CERTS to the workstation CA if needed.
const args = process.argv.slice(2);
function option(name: string, fallback: string): string {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  if (!args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Missing ${name} value`);
  return args[index + 1];
}
const allowed = new Set(["--execute", "--retry-uncertain", "--concurrency", "--orientation", "--locale", "--cards", "--limit", "--base-url", "--checkpoint", "--report"]);
for (let i = 0; i < args.length; i++) {
  if (!allowed.has(args[i])) throw new Error(`Unknown option ${args[i]}`);
  if (args[i] !== "--execute" && args[i] !== "--retry-uncertain") i++;
}
const execute = args.includes("--execute");
const retryUncertain = args.includes("--retry-uncertain");
const concurrency = Number(option("--concurrency", "1"));
if (concurrency !== 1 && concurrency !== 2) throw new Error("Concurrency must be 1 or 2");
const orientation = option("--orientation", "landscape");
if (!["landscape", "portrait", "both"].includes(orientation)) throw new Error("Invalid orientation");
const orientations: Orientation[] = orientation === "both" ? ["landscape", "portrait"] : [orientation as Orientation];
const locale = option("--locale", "zh-CN");
if (!/^[a-z]{2}(?:-[A-Za-z]{2,4})?$/.test(locale)) throw new Error("Invalid locale");
const origin = new URL(option("--base-url", "https://localhost:4312"));
if (!["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) || !["http:", "https:"].includes(origin.protocol)
  || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) throw new Error("Use an exact loopback workspace origin");
const filter = option("--cards", "").split(",").filter(Boolean);
const limit = Number(option("--limit", "10000"));
if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid limit");
const cards = [...new Map(["男性向", "女性向", "X"].flatMap((gender) =>
  getFeaturedStoryTemplates(gender as "男性向" | "女性向" | "X")).map((card) => [card.id, card])).values()];
for (const id of filter) if (!cards.some((card) => card.id === id)) throw new Error(`Unknown homepage card ${id}`);
const plan = planHomeLayer(cards.filter((card) => !filter.length || filter.includes(card.id)), orientations, locale, (assetPath) => {
  const file = path.join(process.cwd(), "public", assetPath);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as FirstAct : undefined;
});
const tasks = plan.tasks.slice(0, limit);
const planId = digest({ version: 1, origin: origin.origin, locale, tasks: tasks.map((task) => task.id) });
const directory = path.join(process.cwd(), ".aistory-cache", "home-layer-warm");
const checkpointPath = path.resolve(option("--checkpoint", path.join(directory, `${planId.slice(0, 16)}.checkpoint.json`)));
const reportPath = path.resolve(option("--report", path.join(directory, `${planId.slice(0, 16)}.report.json`)));
if (checkpointPath === reportPath) throw new Error("Checkpoint and report paths must differ");
type Receipt = { status: "running" | "complete" | "failed" | "uncertain"; updatedAt: string; cache?: string; code?: string; sceneId?: string; imageHash?: string };
type Checkpoint = { version: 1; planId: string; origin: string; capabilityHash: string; tasks: Record<string, Receipt> };
async function atomicJson(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), "utf8");
  await rename(temporary, file);
}
const report = {
  version: 1, mode: execute ? "execute" : "dry-run", planId, origin: origin.origin, locale, orientations,
  summary: { cards: cards.filter((card) => !filter.length || filter.includes(card.id)).length,
    plannedTasks: plan.tasks.length, selectedTasks: tasks.length, omittedByLimit: plan.tasks.length - tasks.length,
    requestBytes: tasks.reduce((total, task) => total + Buffer.byteLength(JSON.stringify(task.request)), 0),
    requestedGenerationDepth: 1, audioGeneration: false, clientConcurrency: concurrency },
  tasks: tasks.map(({ request, ...task }) => ({ ...task, requestBytes: Buffer.byteLength(JSON.stringify(request)) })),
  skips: plan.skips,
};
await atomicJson(reportPath, report);
console.log(JSON.stringify({ ...report.summary, skips: plan.skips.length, reportPath, execute }));
if (execute) {
  await mkdir(path.dirname(checkpointPath), { recursive: true });
  const lockPath = `${checkpointPath}.lock`;
  // An interrupted run's lock is kept for operator verification; never steal a live writer.
  const lock = await open(lockPath, "wx");
  await lock.writeFile(JSON.stringify({ pid: process.pid, planId, startedAt: new Date().toISOString() }));
  try {
    const capabilityResponse = await fetch(`${origin.origin}/api/local-models/capabilities`, { signal: AbortSignal.timeout(30_000) });
    if (!capabilityResponse.ok) throw new Error("Shared models capability request failed");
    const capability = await capabilityResponse.json();
    if (capability.enabled !== true) throw new Error("Shared workspace models are disabled");
    const capabilityHash = digest(capability);
    let checkpoint: Checkpoint = { version: 1, planId, origin: origin.origin, capabilityHash, tasks: {} };
    if (existsSync(checkpointPath)) {
      checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as Checkpoint;
      if (checkpoint.version !== 1 || checkpoint.planId !== planId || checkpoint.origin !== origin.origin
        || checkpoint.capabilityHash !== capabilityHash || !checkpoint.tasks) throw new Error("Checkpoint plan/configuration mismatch; use a new checkpoint path");
    }
    let persistence = Promise.resolve();
    const persist = () => (persistence = persistence.then(() => atomicJson(checkpointPath, checkpoint)));
    let cursor = 0;
    async function worker() {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      const previous = checkpoint.tasks[task.id]?.status;
      if (previous === "complete" || (!retryUncertain && (previous === "running" || previous === "uncertain"))) continue;
      checkpoint.tasks[task.id] = { status: "running", updatedAt: new Date().toISOString() };
      await persist();
      try {
        const response = await fetch(`${origin.origin}/api/local-models/story/scene`, {
          method: "POST", redirect: "error", headers: { "Content-Type": "application/json", "Origin": origin.origin, "Accept": "text/event-stream" },
          body: JSON.stringify(task.request), signal: AbortSignal.timeout(30 * 60_000),
        });
        const result = await readWarmResponse(response);
        const complete = response.ok && ["hit", "write"].includes(result.cache?.status ?? "") && !!result.scene?.id && !!result.imageUrl;
        checkpoint.tasks[task.id] = {
          status: complete ? "complete" : "failed", updatedAt: new Date().toISOString(),
          cache: result.cache?.status,
          code: complete ? undefined : (/^[a-z_]{1,80}$/.test(result.code ?? "") ? result.code : `http_${response.status}_not_cached`),
          sceneId: complete ? result.scene.id : undefined,
          imageHash: complete ? digest(result.imageUrl) : undefined,
        };
      } catch {
        checkpoint.tasks[task.id] = { status: "uncertain", updatedAt: new Date().toISOString(), code: "transport_or_response_failed_result_uncertain" };
      }
      await persist();
      console.log(JSON.stringify({ card: task.cardId, orientation: task.orientation, task: task.id, ...checkpoint.tasks[task.id] }));
    }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    await atomicJson(reportPath, { ...report, receipts: checkpoint.tasks });
    if (Object.values(checkpoint.tasks).some((receipt) => receipt.status !== "complete")) process.exitCode = 1;
  } finally {
    await lock.close();
    await rm(lockPath);
  }
}
