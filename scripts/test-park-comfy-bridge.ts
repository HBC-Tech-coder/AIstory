import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ARTIFACT_BAD_BYTES,
  ARTIFACT_BAD_HASH,
  ARTIFACT_BAD_MIME,
  ARTIFACT_EMPTY,
  ARTIFACT_GOOD,
  ARTIFACT_MISSING,
  ARTIFACT_OVERSIZE,
  ARTIFACT_REDIRECT,
  ARTIFACT_TEXT,
  REQ_AMBIGUOUS,
  REQ_COLLISION,
  REQ_DUPLICATE,
  REQ_NOT_FOUND,
  REQ_QUEUED,
  REQ_RACE,
  REQ_RUNNING,
  REQ_SUCCESS,
  buildParkComfyTestFixture,
} from "./test-park-comfy-fixture";

const root = process.env.PARK_COMFY_TEST_ROOT
  ? path.resolve(process.env.PARK_COMFY_TEST_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsxCli = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
const childRunner = process.env.PARK_COMFY_TEST_CHILD_RUNNER;
const serverScript =
  process.env.PARK_COMFY_TEST_SERVER_ENTRY ??
  path.join(root, "scripts", "test-park-comfy-server.ts");
const clientScript =
  process.env.PARK_COMFY_TEST_CLIENT_ENTRY ??
  path.join(root, "scripts", "test-park-comfy-client.ts");

type ClientFailure = {
  name: string;
  error: {
    kind: string;
    code?: string;
    message?: string;
    reason?: string;
  };
};

type ClientResult = {
  ok: boolean;
  passed: string[];
  failed: ClientFailure[];
  values: Record<string, unknown>;
};

type FakeJob = {
  requestId: string;
  contextId: string;
  projectId: string;
  behavior: string;
  submitPosts: number;
  duplicateSubmitReplays: number;
  queries: number;
  cancels: number;
  cancelRequested: boolean;
  status: string;
  artifactGets: Record<string, number>;
};

type ServerState = {
  capabilitiesGets: number;
  submitPosts: number;
  cancelPosts: number;
  redirectFollows: number;
  artifacts: Record<string, number>;
  jobs: FakeJob[];
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnLogged(
  script: string,
  env: Record<string, string>,
  logPrefix: string,
): ChildProcess {
  const outPath = path.join(testDir, `${logPrefix}.out.log`);
  const errPath = path.join(testDir, `${logPrefix}.err.log`);
  const out = openSync(outPath, "a");
  const err = openSync(errPath, "a");
  const args = childRunner === "node" ? [script] : [tsxCli, script];
  try {
    return spawn(process.execPath, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ["ignore", out, err],
      windowsHide: true,
    });
  } finally {
    closeSync(out);
    closeSync(err);
  }
}

function waitForExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("child process did not exit in time"));
    }, timeoutMs);
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function terminateChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  try {
    await waitForExit(child, 2_000);
  } catch {
    child.kill("SIGKILL");
    try {
      await waitForExit(child, 2_000);
    } catch {
      // The test-owned child is already gone or cannot be reclaimed here.
    }
  }
}

async function waitForReady(
  server: ChildProcess,
  readyPath: string,
  timeoutMs: number,
): Promise<string> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(
        `fake server exited before readiness (code ${server.exitCode ?? "signal"})`,
      );
    }
    try {
      return await readFile(readyPath, "utf8");
    } catch {
      await sleep(25);
    }
  }
  throw new Error("fake server did not become ready");
}

function requireJob(state: ServerState, requestId: string): FakeJob {
  const job = state.jobs.find((entry) => entry.requestId === requestId);
  assert.ok(job, `missing fake job for ${requestId}`);
  return job;
}

function assertNoJob(state: ServerState, requestId: string): void {
  assert.equal(
    state.jobs.some((entry) => entry.requestId === requestId),
    false,
    `unexpected fake job for ${requestId}`,
  );
}

function artifactHits(state: ServerState, artifactId: string): number {
  return state.artifacts[artifactId] ?? 0;
}

function assertServerState(state: ServerState, result: ClientResult): void {
  const contexts = result.values.contexts as
    | { a?: unknown; b?: unknown; collision?: unknown }
    | undefined;
  assert.ok(contexts && typeof contexts.a === "string");
  assert.ok(typeof contexts.b === "string");
  assert.ok(typeof contexts.collision === "string");

  assert.equal(state.jobs.length, 8, "exactly eight admitted fake jobs");
  assert.equal(state.submitPosts, 8, "client sent exactly eight submit POSTs");
  assert.equal(state.cancelPosts, 2, "client sent exactly two cancel POSTs");
  assert.equal(state.redirectFollows, 0, "client never followed an artifact redirect");
  assert.ok(state.capabilitiesGets >= 1, "capabilities were discovered");

  const success = requireJob(state, REQ_SUCCESS);
  assert.equal(success.contextId, contexts.a);
  assert.equal(success.submitPosts, 1);
  assert.equal(success.duplicateSubmitReplays, 0);
  assert.ok(success.queries >= 3);

  const duplicate = requireJob(state, REQ_DUPLICATE);
  assert.equal(duplicate.contextId, contexts.a);
  assert.equal(duplicate.submitPosts, 1);
  assert.equal(duplicate.duplicateSubmitReplays, 0);

  const collision = requireJob(state, REQ_COLLISION);
  assert.equal(collision.contextId, contexts.a);
  assert.equal(collision.submitPosts, 1);
  assert.equal(collision.duplicateSubmitReplays, 0);
  assertNoJob(state, "req-op-mismatch-1");

  const ambiguous = requireJob(state, REQ_AMBIGUOUS);
  assert.equal(ambiguous.submitPosts, 1);
  assert.ok(ambiguous.queries >= 1);

  const notFound = requireJob(state, REQ_NOT_FOUND);
  assert.equal(notFound.submitPosts, 1);
  assert.ok(notFound.queries >= 2);

  const queued = requireJob(state, REQ_QUEUED);
  assert.equal(queued.cancels, 1);
  assert.equal(queued.cancelRequested, true);
  assert.equal(queued.status, "cancelled");

  const running = requireJob(state, REQ_RUNNING);
  assert.equal(running.cancels, 0);
  assert.equal(running.cancelRequested, false);

  const race = requireJob(state, REQ_RACE);
  assert.equal(race.cancels, 1);
  assert.equal(race.cancelRequested, true);
  assert.equal(race.status, "succeeded");

  for (const requestId of [
    "req-unsupported-negative-1",
    "req-unsupported-slot-1",
    "req-unsupported-count-1",
    "req-unsupported-width-1",
    "req-unsupported-fps-1",
    "req-unsupported-frames-1",
    "req-unsupported-audio-1",
    "req-unsupported-unavailable-1",
  ]) {
    assertNoJob(state, requestId);
  }

  assert.equal(artifactHits(state, ARTIFACT_GOOD), 1);
  assert.equal(artifactHits(state, ARTIFACT_BAD_HASH), 1);
  assert.equal(artifactHits(state, ARTIFACT_BAD_BYTES), 1);
  assert.equal(artifactHits(state, ARTIFACT_REDIRECT), 1);
  assert.equal(artifactHits(state, ARTIFACT_TEXT), 1);
  assert.equal(artifactHits(state, ARTIFACT_BAD_MIME), 0);
  assert.equal(artifactHits(state, ARTIFACT_EMPTY), 0);
  assert.equal(artifactHits(state, ARTIFACT_OVERSIZE), 0);
  assert.equal(artifactHits(state, ARTIFACT_MISSING), 0);
}

async function dumpLogs(): Promise<void> {
  for (const name of [
    "server.out.log",
    "server.err.log",
    "client.out.log",
    "client.err.log",
  ]) {
    try {
      const text = await readFile(path.join(testDir, name), "utf8");
      if (text.trim()) console.error(`--- ${name} ---\n${text.trim()}`);
    } catch {
      // Missing logs are not themselves a failure.
    }
  }
}

const testDir = path.join(
  root,
  ".tmp",
  `park-comfy-bridge-${randomBytes(6).toString("hex")}`,
);

let server: ChildProcess | undefined;
let client: ChildProcess | undefined;
let failure: unknown;
let summary = "";

try {
  await mkdir(testDir, { recursive: true });
  const templateFixturePath = path.join(testDir, "fixture-template.json");
  const fixturePath = path.join(testDir, "fixture.json");
  const readyPath = path.join(testDir, "ready.json");
  // A full fixture shape is needed by the fake server; its base URL is unused.
  await writeFile(
    templateFixturePath,
    JSON.stringify(buildParkComfyTestFixture("http://127.0.0.1:1"), null, 2),
    "utf8",
  );
  await writeFile(
    path.join(testDir, "invalid-fixture.json"),
    JSON.stringify({ fixtureVersion: "not-park-comfy" }, null, 2),
    "utf8",
  );

  server = spawnLogged(
    serverScript,
    {
      PARK_COMFY_TEST_DIR: testDir,
      PARK_COMFY_FIXTURE_TEMPLATE: templateFixturePath,
    },
    "server",
  );
  const readyText = await waitForReady(server, readyPath, 15_000);
  const ready = JSON.parse(readyText) as { port?: unknown };
  assert.ok(
    typeof ready.port === "number" &&
      Number.isInteger(ready.port) &&
      ready.port > 0,
    "fake server did not report a loopback port",
  );

  await writeFile(
    fixturePath,
    JSON.stringify(
      buildParkComfyTestFixture(`http://127.0.0.1:${ready.port}`),
      null,
      2,
    ),
    "utf8",
  );

  client = spawnLogged(
    clientScript,
    {
      PARK_COMFY_TEST_DIR: testDir,
      PARK_COMFY_FIXTURE_PATH: fixturePath,
    },
    "client",
  );
  const clientCode = await waitForExit(client, 60_000);
  assert.equal(clientCode, 0, "client process did not exit cleanly");

  const result = JSON.parse(
    await readFile(path.join(testDir, "client-result.json"), "utf8"),
  ) as ClientResult;
  assert.equal(result.ok, true, "client reported failing cases");
  assert.deepEqual(result.failed, []);
  assert.ok(result.passed.length >= 40, "client ran the focused case set");

  const stateResponse = await fetch(
    `http://127.0.0.1:${ready.port}/__park_comfy_test_state__`,
    { redirect: "error" },
  );
  assert.equal(stateResponse.status, 200);
  const state = (await stateResponse.json()) as ServerState;
  assertServerState(state, result);

  summary = `PASS park-comfy R1.1 focused bridge: ${result.passed.length} client cases, ${state.jobs.length} fake jobs, ${state.submitPosts} submit POSTs, ${state.cancelPosts} cancel POSTs`;
} catch (error) {
  failure = error;
} finally {
  await terminateChild(client);
  await terminateChild(server);
}

if (failure) {
  await dumpLogs();
  await rm(testDir, { recursive: true, force: true }).catch(() => undefined);
  throw failure;
}

await rm(testDir, { recursive: true, force: true }).catch(() => undefined);
console.log(summary);
