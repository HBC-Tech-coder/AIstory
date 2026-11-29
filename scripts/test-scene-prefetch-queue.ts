import assert from "node:assert/strict";
import { createScenePrefetchQueue } from "../lib/scenePrefetchQueue";

const queue = createScenePrefetchQueue(2);
const started: number[] = [];
const complete = new Map<number, () => void>();
let active = 0;
let peak = 0;
const controllers = Array.from({ length: 8 }, () => new AbortController());
const tasks = controllers.map((controller, id) => queue.schedule(async () => {
  started.push(id);
  active++;
  peak = Math.max(peak, active);
  await new Promise<void>((resolve) => complete.set(id, resolve));
  active--;
  return id;
}, controller.signal));
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
await flush();
assert.deepEqual(started, [0, 1], "only two branches start concurrently");
tasks[7].promote();
complete.get(0)!();
await flush();
assert.deepEqual(started, [0, 1, 7], "foreground choice jumps ahead of queued predictions");
complete.get(1)!();
complete.get(7)!();
await flush();
while (started.length < 8 || active > 0) {
  for (const id of started) complete.get(id)!();
  await flush();
}
assert.deepEqual((await Promise.all(tasks.map((task) => task.promise))).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7], "a layer larger than six is fully generated");
assert.equal(peak, 2);

const serial = createScenePrefetchQueue(1);
let release!: () => void;
const blocker = serial.schedule(() => new Promise<void>((resolve) => { release = resolve; }), new AbortController().signal);
let cancelledStarted = false;
const cancel = new AbortController();
const cancelled = serial.schedule(async () => { cancelledStarted = true; }, cancel.signal);
const rejected = assert.rejects(cancelled.promise, { name: "AbortError" });
cancel.abort();
await flush();
await rejected;
release();
await blocker.promise;
await flush();
assert.equal(cancelledStarted, false, "leaving a branch removes queued provider calls");
console.log("PASS: all eight branches, concurrency two, foreground priority and queued abort");
