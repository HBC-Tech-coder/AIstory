/**
 * Frozen R3 fixture loopback integration test.
 *
 * - verifies the frozen ZIP and HTTP-CONTRACT-FIXTURE.json SHA-256 values
 * - extracts the ZIP into a new isolated temp directory
 * - starts the fixture's own `python fixture_server.py` on loopback
 * - drives prepare/create/query/cancel/artifact through the exact R3 routes
 *   with the fixture's synthetic test token only
 * - restarts real client processes against one durable ledger to prove
 *   ambiguous-submit recovery, query-only resubmission, changed-input
 *   collision, 503 non-admission and internal job-id binding
 * - stops only the fixture process it started and removes only its own temp dir
 *
 * It never contacts production, a GPU, a provider or artifacts.example.test.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ParkComfyError } from "../lib/park-comfy/errors";
import {
  PARK_COMFY_R3_CONTRACT_SHA256,
  PARK_COMFY_R3_FIXTURE_ZIP_SHA256,
  loadParkComfyR3ContractFile,
} from "../lib/park-comfy/r3/contract";
import {
  FileParkComfyOperationLedger,
  resolveParkComfyStateFile,
} from "../lib/park-comfy/r3/ledger";
import { createParkComfyR3ProductionClientFromEnv } from "../lib/park-comfy/r3/production";

const REGISTRATION_IDS = [
  "fixture_reg_ai_a",
  "fixture_reg_ai_b",
  "fixture_reg_ai_s",
  "fixture_reg_ai_c",
];
const REQ_MAIN = "req_ai_r3_main_1";
const REQ_503 = "req_ai_r3_503_1";
const REQ_SNAPSHOT = "req_ai_r3_snapshot_1";
const REQ_AMBIGUOUS = "req_ai_r3_ambiguous_1";
const CANCEL_MAIN = "cancel_ai_r3_main_1";
const FIXTURE_TOKEN = "Bearer fixture-synthetic-token";
const FROZEN_ZIP =
  process.env.PARK_COMFY_R3_ZIP ??
  "D:\\AIbigbang\\work\\script-drama-connect-r1\\park-drama-adapter-r1\\park-drama-adapter-registry-r3.zip";

const root = process.env.PARK_COMFY_TEST_ROOT
  ? path.resolve(process.env.PARK_COMFY_TEST_ROOT)
  : process.cwd();
const tsxCli = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");
const childRunner = process.env.PARK_COMFY_TEST_CHILD_RUNNER;
const workloadScript =
  process.env.PARK_COMFY_TEST_WORKLOAD_ENTRY ??
  path.join(root, "scripts", "test-park-comfy-r3-workload.ts");
const python = process.env.PARK_COMFY_PYTHON ?? "python";

type Call = {
  method: string;
  path: string;
  search: string;
  host: string;
  bodyKeys: string[];
  body?: Record<string, string>;
};

type PhaseResult = {
  ok: boolean;
  phase: string;
  calls: Call[];
  faults: Record<string, number>;
  recoveredSending?: string[];
  checks?: string[];
  error?: { code?: string; message?: string };
};

type FixtureState = {
  requests: Array<{
    request_id: string;
    job_id: string | null;
    dispatch_state: string;
    operation: string;
    context_id: string;
  }>;
  cancels: Array<{
    cancel_request_id: string;
    original_request_id: string;
    state: string;
    result_status: string;
  }>;
  contexts: Array<{
    context_id: string;
    registration_id: string;
    source_context_id: string;
    revoked: number;
  }>;
};

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    await waitForExit(child, 5_000);
  } catch {
    child.kill("SIGKILL");
    try {
      await waitForExit(child, 5_000);
    } catch {
      // The task-owned child is already gone or cannot be reclaimed here.
    }
  }
}

async function runPython(args: string[], cwd: string): Promise<number | null> {
  const result = spawnSync(python, args, {
    cwd,
    stdio: "ignore",
    windowsHide: true,
  });
  return result.status;
}

async function expectCode(
  fn: () => Promise<unknown> | unknown,
  code: string,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof ParkComfyError) {
      assert.equal(error.code, code, `expected ${code}, received ${error.code}`);
      return;
    }
    throw error;
  }
  throw new Error(`Expected ParkComfyError ${code}, but the call succeeded.`);
}

let testRoot = "";
let extractDir = "";
let fixtureStateDir = "";
let ledgerFile = "";
let readyPath = "";
let fixtureOut = "";
let fixtureErr = "";

let fixture: ChildProcess | undefined;
let fixtureSpawnError: Error | undefined;
const phaseResults: PhaseResult[] = [];
const checks: string[] = [];

async function dumpLogs(): Promise<void> {
  if (!testRoot) return;
  let names: string[] = [];
  try {
    names = await readdir(testRoot);
  } catch {
    return;
  }
  const targets = names.filter(
    (name) =>
      name === "fixture.out.log" ||
      name === "fixture.err.log" ||
      /^workload-.*\.(out|err)\.log$/.test(name),
  );
  for (const name of targets) {
    try {
      const text = await readFile(path.join(testRoot, name), "utf8");
      if (text.trim()) console.error(`--- ${name} ---\n${text.trim()}`);
    } catch {
      // Missing logs are not themselves a failure.
    }
  }
}

async function runPhase(phase: string): Promise<PhaseResult> {
  const resultPath = path.join(testRoot, `result-${phase}.json`);
  const out = openSync(path.join(testRoot, `workload-${phase}.out.log`), "a");
  const err = openSync(path.join(testRoot, `workload-${phase}.err.log`), "a");
  let child: ChildProcess;
  try {
    child = spawn(
      process.execPath,
      childRunner === "node" ? [workloadScript] : [tsxCli, workloadScript],
      {
        cwd: root,
        env: {
          ...process.env,
          NODE_OPTIONS:
            process.env.NODE_OPTIONS ?? "--conditions=react-server",
          PARK_COMFY_PHASE: phase,
          PARK_COMFY_R3_CONTRACT_PATH: path.join(
            extractDir,
            "HTTP-CONTRACT-FIXTURE.json",
          ),
          PARK_COMFY_R3_SERVICE_URL: ready.baseUrl,
          PARK_COMFY_R3_STATE_FILE: ledgerFile,
          PARK_COMFY_FIXTURE_AUTH: ready.authHeader,
          PARK_COMFY_RESULT_PATH: resultPath,
        },
        stdio: ["ignore", out, err],
        windowsHide: true,
      },
    );
  } finally {
    closeSync(out);
    closeSync(err);
  }
  let code: number | null;
  try {
    code = await waitForExit(child, 90_000);
  } catch (error) {
    await terminateChild(child);
    throw error;
  }
  let result: PhaseResult | undefined;
  try {
    result = JSON.parse(await readFile(resultPath, "utf8")) as PhaseResult;
  } catch {
    result = undefined;
  }
  assert.ok(result, `phase ${phase} produced no result file`);
  assert.equal(
    code,
    0,
    `phase ${phase} failed: ${JSON.stringify(result.error ?? null)}`,
  );
  assert.equal(result.ok, true, `phase ${phase} reported failure`);
  assert.equal(result.phase, phase);
  phaseResults.push(result);
  checks.push(...(result.checks ?? []));
  return result;
}

let ready: { baseUrl: string; authHeader: string; finishStatus: string; fixture: boolean };

async function main(): Promise<void> {
  testRoot = await mkdtemp(path.join(os.tmpdir(), "aistory-park-comfy-r3-"));
  extractDir = path.join(testRoot, "fixture");
  fixtureStateDir = path.join(testRoot, "fixture-state");
  ledgerFile = path.join(testRoot, "ledger", "operation-ledger.json");
  readyPath = path.join(testRoot, "ready.json");
  fixtureOut = path.join(testRoot, "fixture.out.log");
  fixtureErr = path.join(testRoot, "fixture.err.log");

  try {
  await mkdir(extractDir, { recursive: true });
  await mkdir(fixtureStateDir, { recursive: true });

  const zipBytes = await readFile(FROZEN_ZIP);
  assert.equal(
    sha256(zipBytes),
    PARK_COMFY_R3_FIXTURE_ZIP_SHA256,
    "the frozen R3 ZIP hash does not match",
  );
  checks.push("frozen-zip-sha256");

  const extracted = await runPython(
    ["-m", "zipfile", "-e", FROZEN_ZIP, extractDir],
    testRoot,
  );
  assert.equal(extracted, 0, "fixture extraction failed");
  const contractPath = path.join(extractDir, "HTTP-CONTRACT-FIXTURE.json");
  const contractText = await readFile(contractPath, "utf8");
  assert.equal(
    sha256(contractText),
    PARK_COMFY_R3_CONTRACT_SHA256,
    "the frozen HTTP contract hash does not match",
  );
  checks.push("frozen-contract-sha256");
  const frozen = await loadParkComfyR3ContractFile(contractPath);
  assert.equal(frozen.contractSha256, PARK_COMFY_R3_CONTRACT_SHA256);
  assert.equal(
    frozen.contract.canonicalSnapshotHash,
    "c12d32a5927e721de946aa42d4b73ca4a84c0dfa0485ca7c8ba9731657ef81eb",
  );
  checks.push("validated-r3-contract");

  const fixtureOutFd = openSync(fixtureOut, "a");
  const fixtureErrFd = openSync(fixtureErr, "a");
  try {
    fixture = spawn(
      python,
      [
        "fixture_server.py",
        "--fixture",
        "--state-dir",
        fixtureStateDir,
        "--ready-file",
        readyPath,
        "--port",
        "0",
        "--finish-status",
        "succeeded",
      ],
      {
        cwd: extractDir,
        env: { ...process.env },
        stdio: ["ignore", fixtureOutFd, fixtureErrFd],
        windowsHide: true,
      },
    );
    fixture.once("error", (error) => {
      fixtureSpawnError = error;
    });
  } finally {
    closeSync(fixtureOutFd);
    closeSync(fixtureErrFd);
  }

  const deadline = Date.now() + 30_000;
  let readyRaw: Record<string, unknown> | undefined;
  while (Date.now() < deadline) {
    if (fixtureSpawnError) throw fixtureSpawnError;
    if (fixture.exitCode !== null || fixture.signalCode !== null) {
      throw new Error(
        `fixture server exited before readiness (code ${fixture.exitCode ?? "signal"})`,
      );
    }
    try {
      readyRaw = JSON.parse(await readFile(readyPath, "utf8")) as Record<
        string,
        unknown
      >;
      break;
    } catch {
      await sleep(50);
    }
  }
  assert.ok(readyRaw, "fixture server did not become ready");
  assert.equal(readyRaw.fixture, true);
  assert.equal(readyRaw.finishStatus, "succeeded");
  assert.equal(readyRaw.authHeader, FIXTURE_TOKEN);
  assert.equal(typeof readyRaw.baseUrl, "string");
  const baseUrl = new URL(readyRaw.baseUrl as string);
  assert.equal(baseUrl.protocol, "http:");
  assert.equal(baseUrl.hostname, "127.0.0.1");
  ready = {
    baseUrl: (readyRaw.baseUrl as string).replace(/\/+$/, ""),
    authHeader: readyRaw.authHeader as string,
    finishStatus: readyRaw.finishStatus as string,
    fixture: true,
  };
  checks.push("fixture-ready-loopback");

  // 1. Exact R3 drive: prepare/create/query/cancel/artifact metadata.
  await runPhase("drive");

  // 2. Restart: repeat submit queries, changed context conflicts, a conflicting
  //    factory job id is rejected, and a submit 503 stays query-only.
  await runPhase("restart-repeat");

  // 3. Persisted changed-input snapshot collision across a real restart.
  await runPhase("snapshot-collision-1");
  const beforeMutation = JSON.parse(await readFile(ledgerFile, "utf8")) as {
    contexts: Record<string, { registrationId: string; snapshot: Record<string, unknown> }>;
    requests: Record<string, { fingerprint: string; jobId?: string }>;
  };
  const contextC = Object.values(beforeMutation.contexts).find(
    (entry) => entry.registrationId === "fixture_reg_ai_c",
  );
  assert.ok(contextC, "missing persisted context C");
  const baselineFingerprint = beforeMutation.requests[REQ_SNAPSHOT]?.fingerprint;
  assert.ok(baselineFingerprint, "missing persisted snapshot request");
  assert.ok(beforeMutation.requests[REQ_SNAPSHOT]?.jobId);
  const previousRevision = contextC.snapshot.shotRevision;
  contextC.snapshot.shotRevision =
    typeof previousRevision === "number" ? previousRevision + 1 : 2;
  await writeFile(ledgerFile, JSON.stringify(beforeMutation, null, 2) + "\n", "utf8");
  await runPhase("snapshot-collision-2");

  // 4. Ambiguous submit: the client persists `sending`, the real POST lands,
  //    then the process exits before the response can be persisted.
  await runPhase("ambiguous");
  const afterAmbiguous = JSON.parse(await readFile(ledgerFile, "utf8")) as {
    requests: Record<string, { state: string; jobId?: string }>;
  };
  assert.equal(
    afterAmbiguous.requests[REQ_AMBIGUOUS]?.state,
    "sending",
    "the ambiguous submit must leave a persisted `sending` binding",
  );
  assert.equal(
    afterAmbiguous.requests[REQ_AMBIGUOUS]?.jobId,
    undefined,
    "no job id may be persisted before the lost response is recovered",
  );
  checks.push("ambiguous-sending-persisted");

  // 5. Restart recovery: `sending` becomes `unknown`, repeat submit only
  //    queries the same request id, and the real fixture job is recovered.
  const recovered = await runPhase("recover-ambiguous");
  assert.deepEqual(recovered.recoveredSending, [REQ_AMBIGUOUS]);
  checks.push("sending-recovered-to-unknown");

  const allCalls = phaseResults.flatMap((result) => result.calls);
  const requestIdPattern = /^\/v1\/drama\/requests\/[A-Za-z0-9._:-]+$/;
  const requestActionPattern =
    /^\/v1\/drama\/requests\/[A-Za-z0-9._:-]+\/(cancel|artifact)$/;
  for (const call of allCalls) {
    assert.notEqual(call.host, "artifacts.example.test");
    if (call.path === "/v1/drama/contexts") {
      assert.equal(call.method, "POST");
      assert.deepEqual(call.bodyKeys, ["registrationId", "sourceContextId"]);
      continue;
    }
    if (call.path === "/v1/drama/jobs") {
      assert.equal(call.method, "POST");
      assert.deepEqual(call.bodyKeys, ["contextId", "operation", "requestId"]);
      assert.equal(call.body?.operation, "keyframe");
      continue;
    }
    if (requestIdPattern.test(call.path)) {
      assert.equal(call.method, "GET");
      assert.match(call.search, /^\?contextId=ctx_[0-9a-f]{64}$/);
      assert.deepEqual(call.bodyKeys, []);
      continue;
    }
    if (/^\/v1\/drama\/requests\/[A-Za-z0-9._:-]+\/cancel$/.test(call.path)) {
      assert.equal(call.method, "POST");
      assert.equal(call.search, "");
      assert.deepEqual(call.bodyKeys, ["contextId", "requestId"]);
      assert.match(call.body?.requestId ?? "", /^cancel_/);
      continue;
    }
    if (requestActionPattern.test(call.path)) {
      assert.equal(call.method, "GET");
      assert.match(call.search, /^\?contextId=ctx_[0-9a-f]{64}$/);
      assert.deepEqual(call.bodyKeys, []);
      continue;
    }
    assert.fail(`unexpected R3 route ${call.method} ${call.path}`);
  }
  checks.push("exact-r3-routes-and-bodies");

  const createPosts = (requestId: string) =>
    allCalls.filter(
      (call) =>
        call.method === "POST" &&
        call.path === "/v1/drama/jobs" &&
        call.body?.requestId === requestId,
    ).length;
  assert.equal(createPosts(REQ_MAIN), 1, "exactly one submit POST for the main request");
  assert.equal(createPosts(REQ_503), 1, "exactly one submit POST for the 503 request");
  assert.equal(createPosts(REQ_SNAPSHOT), 1);
  assert.equal(createPosts(REQ_AMBIGUOUS), 1);
  const queryGets = (requestId: string) =>
    allCalls.filter(
      (call) =>
        call.method === "GET" &&
        call.path === `/v1/drama/requests/${requestId}`,
    ).length;
  assert.ok(queryGets(REQ_MAIN) >= 2, "restart repeat submit must query");
  assert.equal(queryGets(REQ_503), 1, "503 recovery must be query-only");
  assert.equal(queryGets(REQ_AMBIGUOUS), 1, "ambiguous recovery must query");
  assert.equal(
    allCalls.filter((call) => call.path.endsWith("/cancel")).length,
    1,
    "cancel intents must not be replayed",
  );
  checks.push("one-submit-per-stable-request");

  // Stop only the fixture process this test started before reading its SQLite
  // evidence.
  await terminateChild(fixture);
  fixture = undefined;
  await sleep(100);

  const inspectPath = path.join(testRoot, "fixture-inspection.json");
  const inspectStatus = await runPython(
    [
      "-c",
      [
        "import json, sqlite3, sys",
        "state = sys.argv[1]",
        "output = sys.argv[2]",
        "def rows(path, sql):",
        "    conn = sqlite3.connect(path)",
        "    conn.row_factory = sqlite3.Row",
        "    try:",
        "        return [dict(row) for row in conn.execute(sql).fetchall()]",
        "    finally:",
        "        conn.close()",
        "payload = {",
        "  'requests': rows(state + '/adapter.sqlite3', 'SELECT request_id, job_id, dispatch_state, operation, context_id FROM drama_requests ORDER BY request_id'),",
        "  'cancels': rows(state + '/adapter.sqlite3', 'SELECT cancel_request_id, original_request_id, state, result_status FROM drama_cancels ORDER BY cancel_request_id'),",
        "  'contexts': rows(state + '/contexts.sqlite3', 'SELECT context_id, registration_id, source_context_id, revoked FROM drama_contexts ORDER BY registration_id'),",
        "}",
        "with open(output, 'w', encoding='utf-8') as handle:",
        "    json.dump(payload, handle)",
      ].join("\n"),
      fixtureStateDir,
      inspectPath,
    ],
    testRoot,
  );
  assert.equal(inspectStatus, 0, "sqlite inspection failed");
  const fixtureState = JSON.parse(
    await readFile(inspectPath, "utf8"),
  ) as FixtureState;

  assert.equal(fixtureState.requests.length, 3, "fixture admitted exactly three jobs");
  const byRequest = new Map(
    fixtureState.requests.map((row) => [row.request_id, row]),
  );
  for (const [requestId, jobId] of [
    [REQ_MAIN, "fixture_job_0001"],
    [REQ_SNAPSHOT, "fixture_job_0002"],
    [REQ_AMBIGUOUS, "fixture_job_0003"],
  ] as const) {
    const row = byRequest.get(requestId);
    assert.ok(row, `fixture is missing admitted request ${requestId}`);
    assert.equal(row.job_id, jobId);
    assert.equal(row.operation, "keyframe");
    assert.equal(row.dispatch_state, "dispatched");
  }
  assert.equal(
    fixtureState.requests.some((row) => row.request_id === REQ_503),
    false,
    "the synthetic 503 must not admit a factory request",
  );
  assert.equal(fixtureState.cancels.length, 1);
  assert.equal(fixtureState.cancels[0]?.cancel_request_id, CANCEL_MAIN);
  assert.equal(fixtureState.cancels[0]?.original_request_id, REQ_MAIN);
  assert.equal(fixtureState.cancels[0]?.state, "terminal");
  assert.equal(fixtureState.cancels[0]?.result_status, "succeeded");
  assert.deepEqual(
    fixtureState.contexts.map((row) => row.registration_id).sort(),
    [...REGISTRATION_IDS].sort(),
  );
  for (const row of fixtureState.contexts) {
    assert.equal(row.source_context_id, "src_keyframe");
    assert.equal(row.revoked, 0);
  }
  checks.push("fixture-sqlite-evidence");

  const finalLedger = JSON.parse(await readFile(ledgerFile, "utf8")) as {
    contexts: Record<string, unknown>;
    requests: Record<
      string,
      { state: string; jobId?: string; cancels: Record<string, unknown> }
    >;
  };
  assert.equal(Object.keys(finalLedger.contexts).length, 4);
  assert.equal(finalLedger.requests[REQ_MAIN]?.jobId, "fixture_job_0001");
  assert.equal(finalLedger.requests[REQ_503]?.jobId, undefined);
  assert.equal(finalLedger.requests[REQ_SNAPSHOT]?.jobId, "fixture_job_0002");
  assert.equal(finalLedger.requests[REQ_AMBIGUOUS]?.jobId, "fixture_job_0003");
  assert.equal(finalLedger.requests[REQ_AMBIGUOUS]?.state, "terminal");
  assert.ok(finalLedger.requests[REQ_MAIN]?.cancels[CANCEL_MAIN]);
  checks.push("durable-ledger-final-state");

  // In-process production/ledger fail-closed checks. These perform no network
  // request and use only task-owned temp files.
  await expectCode(() => resolveParkComfyStateFile({}), "state_store_missing");
  await expectCode(
    () =>
      createParkComfyR3ProductionClientFromEnv(
        {},
        { authHeader: () => FIXTURE_TOKEN },
      ),
    "fixture_missing",
  );
  await expectCode(
    () =>
      createParkComfyR3ProductionClientFromEnv(
        { PARK_COMFY_R3_FIXTURE_PATH: contractPath },
        { authHeader: () => FIXTURE_TOKEN },
      ),
    "fixture_missing",
  );
  await expectCode(
    () =>
      createParkComfyR3ProductionClientFromEnv(
        {
          PARK_COMFY_R3_FIXTURE_PATH: contractPath,
          PARK_COMFY_R3_SERVICE_URL: ready.baseUrl,
        },
        { authHeader: () => FIXTURE_TOKEN },
      ),
    "state_store_missing",
  );
  const productionLedgerFile = path.join(testRoot, "production-ledger.json");
  const production = await createParkComfyR3ProductionClientFromEnv(
    {
      PARK_COMFY_R3_FIXTURE_PATH: contractPath,
      PARK_COMFY_R3_SERVICE_URL: ready.baseUrl,
      PARK_COMFY_R3_STATE_FILE: productionLedgerFile,
    },
    { authHeader: () => FIXTURE_TOKEN },
  );
  assert.ok(production);
  checks.push("production-requires-fixture-and-state-store");

  await expectCode(
    () =>
      createParkComfyR3ProductionClientFromEnv(
        {
          PARK_COMFY_R3_FIXTURE_PATH: contractPath,
          PARK_COMFY_R3_SERVICE_URL: ready.baseUrl,
          PARK_COMFY_R3_STATE_FILE: productionLedgerFile,
        },
        {} as never,
      ),
    "auth_missing",
  );
  await expectCode(
    () =>
      createParkComfyR3ProductionClientFromEnv(
        {
          PARK_COMFY_R3_FIXTURE_PATH: contractPath,
          PARK_COMFY_R3_SERVICE_URL: ready.baseUrl,
          PARK_COMFY_R3_STATE_FILE: path.join(testRoot, "public", "ledger.json"),
        },
        { authHeader: () => FIXTURE_TOKEN },
      ),
    "state_store_path_unsafe",
  );

  const corruptLedger = path.join(testRoot, "corrupt-ledger.json");
  await writeFile(corruptLedger, "{not-json", "utf8");
  await expectCode(async () => {
    const ledger = new FileParkComfyOperationLedger(corruptLedger);
    await ledger.open();
  }, "state_store_corrupt");
  const unknownVersionLedger = path.join(testRoot, "unknown-version-ledger.json");
  await writeFile(
    unknownVersionLedger,
    JSON.stringify({ version: 2, contexts: {}, requests: {} }),
    "utf8",
  );
  await expectCode(async () => {
    const ledger = new FileParkComfyOperationLedger(unknownVersionLedger);
    await ledger.open();
  }, "state_store_unsupported_version");
  checks.push("corrupt-and-unknown-version-ledger-fail-closed");

  const modifiedContract = path.join(testRoot, "modified-contract.json");
  await writeFile(modifiedContract, contractText + "\n", "utf8");
  await expectCode(
    () => loadParkComfyR3ContractFile(modifiedContract),
    "fixture_hash_mismatch",
  );
  checks.push("fixture-hash-mismatch-fails-closed");

  const uniqueChecks = [...new Set(checks)];
  console.log(
    `PASS park-comfy R3 frozen fixture loopback integration: ${phaseResults.length} restart phases, ${allCalls.length} exact route calls, 3 fake jobs, ${uniqueChecks.length} checks`,
  );
  console.log(`checks: ${uniqueChecks.join(", ")}`);
  } catch (error) {
    await dumpLogs();
    throw error;
  } finally {
    await terminateChild(fixture);
    if (testRoot) {
      await rm(testRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

void main().catch(async (error: unknown) => {
  await dumpLogs();
  console.error(error);
  process.exitCode = 1;
});
