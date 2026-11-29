import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createStoryCacheKey, LocalStoryCache, StoryCacheError } from "../lib/local-models/storyCache";

const root = mkdtempSync(path.join(tmpdir(), "aistory-story-cache-test-"));
const handles: LocalStoryCache[] = [];
function open(name = "results.sqlite", maxResultBytes?: number) {
  const cache = new LocalStoryCache({ path: path.join(root, name), maxResultBytes });
  handles.push(cache);
  return cache;
}
function errorCode(code: StoryCacheError["code"]) {
  return (error: unknown) => error instanceof StoryCacheError && error.code === code;
}

try {
  const key = createStoryCacheKey({ version: 1, prompt: "故事", nested: { b: 2, a: 1 } });
  assert.equal(key, createStoryCacheKey({ nested: { a: 1, b: 2 }, prompt: "故事", version: 1 }));
  assert.notEqual(key, createStoryCacheKey({ version: 2, prompt: "故事", nested: { a: 1, b: 2 } }));
  assert.notEqual(createStoryCacheKey([1, 2]), createStoryCacheKey([2, 1]));
  for (const invalid of [undefined, NaN, new Date(), { value: undefined }, [undefined], Array(1), 1n]) {
    assert.throws(() => createStoryCacheKey(invalid), errorCode("invalid_json"));
  }
  const cycle: { self?: unknown } = {};
  cycle.self = cycle;
  assert.throws(() => createStoryCacheKey(cycle), errorCode("invalid_json"));

  const first = open();
  const second = open();
  let calls = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const source = { story: { lines: ["开场"] } };
  const generated = first.run(key, async () => { calls++; await barrier; return source; });
  const shared = Array.from({ length: 12 }, () => second.run(key, () => { calls++; return source; }));
  assert.throws(() => first.close(), errorCode("busy"));
  release();
  const results = await Promise.all([generated, ...shared]);
  assert.equal(calls, 1);
  assert.equal(results[0]?.status, "miss");
  assert(results.slice(1).every((result) => result.status === "shared"));
  results[0]!.value.story.lines[0] = "caller mutation";
  source.story.lines[0] = "factory mutation";
  assert.equal(results[1]!.value.story.lines[0], "开场");
  first.close();
  second.close();
  const reopened = open();
  const restored = await reopened.run(key, () => { throw new Error("must not regenerate"); });
  assert.equal(restored.status, "hit");
  assert.deepEqual(restored.value, { story: { lines: ["开场"] } });
  const changed = await reopened.run(createStoryCacheKey({ version: 2 }), () => ({ version: 2 }));
  assert.equal(changed.status, "miss");

  const retryKey = createStoryCacheKey("retry");
  const failure = new Error("provider rejected");
  await assert.rejects(reopened.run(retryKey, () => { throw failure; }), (error) => error === failure);
  assert.equal((await reopened.run(retryKey, () => ({ ok: true }))).status, "miss");
  await assert.rejects(reopened.run(createStoryCacheKey("bad-result"), () => undefined), errorCode("invalid_json"));
  assert.equal((await reopened.run(createStoryCacheKey("bad-result"), () => null)).status, "miss");
  await assert.rejects(reopened.run("bad-key", () => null), errorCode("invalid_key"));

  const bounded = open("bounded.sqlite", 16);
  const boundKey = createStoryCacheKey("bound");
  await assert.rejects(bounded.run(boundKey, () => "界".repeat(6)), errorCode("result_too_large"));
  assert.equal((await bounded.run(boundKey, () => "ok")).status, "miss");

  // Simulate another process committing while our factory is still running.
  const winnerKey = createStoryCacheKey("first-commit-wins");
  const winnerJson = '{"winner":"other-process"}';
  const winner = await reopened.run(winnerKey, () => {
    const competing = new DatabaseSync(path.join(root, "results.sqlite"));
    try {
      competing.prepare("INSERT INTO story_results_v1 VALUES (?, ?, ?)").run(
        winnerKey, winnerJson, createHash("sha256").update(winnerJson).digest("hex"),
      );
    } finally { competing.close(); }
    return { winner: "late-factory" };
  });
  assert.deepEqual(winner.value, { winner: "other-process" });
  assert.deepEqual((await reopened.run(winnerKey, () => null)).value, { winner: "other-process" });

  // Independently mutate SQLite bytes: corruption must error before invoking the factory.
  const db = new DatabaseSync(path.join(root, "results.sqlite"));
  db.prepare("UPDATE story_results_v1 SET result_json = ? WHERE request_key = ?").run('{"changed":true}', key);
  db.close();
  let replayed = false;
  await assert.rejects(reopened.run(key, () => { replayed = true; return null; }), errorCode("corrupt_entry"));
  assert.equal(replayed, false);
  writeFileSync(path.join(root, "broken.sqlite"), "not a sqlite database");
  assert.throws(() => open("broken.sqlite"), errorCode("storage_unavailable"));
  reopened.close();
  await assert.rejects(reopened.run(key, () => null), errorCode("closed"));
  console.log("PASS local story cache: canonical keys, singleflight, reopen, isolation, failure retry, bounds and corruption");
} finally {
  for (const handle of handles) handle.close();
  const resolved = path.resolve(root);
  assert.equal(path.dirname(resolved), path.resolve(tmpdir()));
  assert(path.basename(resolved).startsWith("aistory-story-cache-test-"));
  rmSync(resolved, { recursive: true, force: true });
}
