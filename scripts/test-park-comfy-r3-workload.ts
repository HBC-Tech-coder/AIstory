/**
 * Isolated workload process for the frozen R3 loopback fixture test.
 *
 * Each invocation is a real separate Node process with its own client instance.
 * The durable ledger file is the only state shared between phases, which proves
 * process-restart recovery rather than in-process caching.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";

import { ParkComfyError } from "../lib/park-comfy/errors";
import { ParkComfyR3Client } from "../lib/park-comfy/r3/client";
import {
  loadParkComfyR3ContractFile,
  type ParkComfyR3Contract,
} from "../lib/park-comfy/r3/contract";
import {
  FileParkComfyOperationLedger,
  type ParkComfyLedgerState,
} from "../lib/park-comfy/r3/ledger";
import type { ParkComfyTransport } from "../lib/park-comfy/types";

const REG_A = "fixture_reg_ai_a";
const REG_B = "fixture_reg_ai_b";
const REG_S = "fixture_reg_ai_s";
const REG_C = "fixture_reg_ai_c";
const REQ_MAIN = "req_ai_r3_main_1";
const REQ_503 = "req_ai_r3_503_1";
const REQ_SNAPSHOT = "req_ai_r3_snapshot_1";
const REQ_AMBIGUOUS = "req_ai_r3_ambiguous_1";
const CANCEL_MAIN = "cancel_ai_r3_main_1";

type SanitizedBody = {
  registrationId?: string;
  sourceContextId?: string;
  contextId?: string;
  operation?: string;
  requestId?: string;
};

type Call = {
  method: string;
  path: string;
  search: string;
  host: string;
  bodyKeys: string[];
  body?: SanitizedBody;
};

type HarnessOptions = {
  ambiguousRequestId?: string;
  submit503RequestId?: string;
  rewriteJobIdRequestId?: string;
};

type Harness = {
  calls: Call[];
  faults: {
    ambiguousExit: number;
    submit503: number;
    jobIdRewrite: number;
  };
  transport: ParkComfyTransport;
};

type PhaseResult = {
  ok: boolean;
  phase: string;
  calls: Call[];
  faults: Harness["faults"];
  recoveredSending?: string[];
  checks?: string[];
  error?: { code?: string; message?: string };
};

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const phase = requireEnv("PARK_COMFY_PHASE");
const contractPath = requireEnv("PARK_COMFY_R3_CONTRACT_PATH");
const serviceUrl = requireEnv("PARK_COMFY_R3_SERVICE_URL");
const stateFile = requireEnv("PARK_COMFY_R3_STATE_FILE");
const resultPath = requireEnv("PARK_COMFY_RESULT_PATH");
const fixtureAuth = requireEnv("PARK_COMFY_FIXTURE_AUTH");

let contract: ParkComfyR3Contract;
let serviceHost = "";
function sanitizeBody(body: Record<string, unknown> | undefined): SanitizedBody | undefined {
  if (body === undefined) return undefined;
  const out: SanitizedBody = {};
  for (const key of [
    "registrationId",
    "sourceContextId",
    "contextId",
    "operation",
    "requestId",
  ] as const) {
    const value = body[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const calls: Call[] = [];
  const faults = { ambiguousExit: 0, submit503: 0, jobIdRewrite: 0 };
  let ambiguousFired = false;
  let submit503Fired = false;
  let rewriteFired = false;
  const transport: ParkComfyTransport = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.host, serviceHost, "the workload contacted an unexpected host");
    const method = (init.method ?? "GET").toUpperCase();
    const rawBody =
      typeof init.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const body = sanitizeBody(rawBody);
    const call: Call = {
      method,
      path: url.pathname,
      search: url.search,
      host: url.host,
      bodyKeys: rawBody === undefined ? [] : Object.keys(rawBody).sort(),
      ...(body === undefined ? {} : { body }),
    };
    calls.push(call);

    if (
      options.ambiguousRequestId !== undefined &&
      method === "POST" &&
      url.pathname === "/v1/drama/jobs" &&
      body?.requestId === options.ambiguousRequestId &&
      !ambiguousFired
    ) {
      ambiguousFired = true;
      faults.ambiguousExit += 1;
      const response = await fetch(input, init);
      // Drain the response so the fixture has committed its fake job, then
      // terminate before the client can persist anything beyond `sending`.
      await response.text();
      writeFileSync(
        resultPath,
        JSON.stringify({ ok: true, phase, calls, faults } satisfies PhaseResult, null, 2),
        "utf8",
      );
      process.exit(0);
    }

    if (
      options.submit503RequestId !== undefined &&
      method === "POST" &&
      url.pathname === "/v1/drama/jobs" &&
      body?.requestId === options.submit503RequestId &&
      !submit503Fired
    ) {
      submit503Fired = true;
      faults.submit503 += 1;
      return new Response(
        JSON.stringify({
          error: {
            code: "service_unavailable",
            message: "synthetic submit-side 503 for client fail-closed coverage",
          },
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    }

    const response = await fetch(input, init);
    if (
      options.rewriteJobIdRequestId !== undefined &&
      method === "GET" &&
      url.pathname === `/v1/drama/requests/${options.rewriteJobIdRequestId}` &&
      !rewriteFired
    ) {
      rewriteFired = true;
      faults.jobIdRewrite += 1;
      const payload = JSON.parse(await response.text()) as Record<string, unknown>;
      payload.jobId = "fixture_job_9999";
      return new Response(JSON.stringify(payload), {
        status: response.status,
        headers: { "content-type": "application/json" },
      });
    }
    return response;
  };
  return { calls, faults, transport };
}

function makeLedger(): FileParkComfyOperationLedger {
  return new FileParkComfyOperationLedger(stateFile);
}

function makeClient(
  ledger: FileParkComfyOperationLedger,
  transport: ParkComfyTransport,
  auth: string = fixtureAuth,
): ParkComfyR3Client {
  return new ParkComfyR3Client({
    contract,
    endpoint: { baseUrl: serviceUrl },
    ledger,
    authHeader: () => auth,
    transport,
  });
}

function findContext(state: ParkComfyLedgerState, registrationId: string) {
  const context = Object.values(state.contexts).find(
    (entry) => entry.registrationId === registrationId,
  );
  assert.ok(context, `missing persisted context for ${registrationId}`);
  return context;
}

function jobsPosts(calls: Call[]): Call[] {
  return calls.filter(
    (call) => call.method === "POST" && call.path === "/v1/drama/jobs",
  );
}

function queryGets(calls: Call[], requestId: string): Call[] {
  return calls.filter(
    (call) =>
      call.method === "GET" &&
      call.path === `/v1/drama/requests/${requestId}`,
  );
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

function assertNoJobIdKey(value: unknown, label: string): void {
  assert.equal(
    Object.prototype.hasOwnProperty.call(value as object, "jobId"),
    false,
    `${label} must not project the internal factory job id`,
  );
}

async function drive(): Promise<PhaseResult> {
  const harness = createHarness();
  const ledger = makeLedger();
  const client = makeClient(ledger, harness.transport);
  const checks: string[] = [];

  const prepared = await client.prepare({
    registrationId: REG_A,
    sourceContextId: "src_keyframe",
    snapshot: contract.canonicalSnapshot,
  });
  assert.equal(prepared.snapshotHash, contract.canonicalSnapshotHash);
  assert.equal(prepared.snapshotHash, "c12d32a5927e721de946aa42d4b73ca4a84c0dfa0485ca7c8ba9731657ef81eb");
  assert.deepEqual(prepared.allowedOperations, ["keyframe"]);
  assert.ok(prepared.expiresAt > Math.floor(Date.now() / 1000));
  checks.push("prepare-context");

  const submitted = await client.submit({
    contextId: prepared.contextId,
    operation: "keyframe",
    requestId: REQ_MAIN,
  });
  assert.equal(submitted.outcome, "status");
  if (submitted.outcome !== "status") throw new Error("unreachable");
  assert.equal(submitted.status.status, "succeeded");
  assert.equal(submitted.status.inputHash, contract.canonicalInputHash);
  assert.equal(submitted.status.operation, "keyframe");
  assertNoJobIdKey(submitted.status, "status");
  checks.push("submit-keyframe");

  let ledgerState = ledger.read();
  const mainRecord = ledgerState.requests[REQ_MAIN];
  assert.ok(mainRecord, "the submitted request must be persisted");
  assert.equal(mainRecord.state, "terminal");
  assert.equal(mainRecord.jobId, "fixture_job_0001");
  assert.equal(mainRecord.lastStatus?.inputHash, contract.canonicalInputHash);
  assert.equal(mainRecord.lastStatus?.status, "succeeded");
  checks.push("internal-job-id-bound");

  const queried = await client.query({
    contextId: prepared.contextId,
    requestId: REQ_MAIN,
  });
  assert.equal(queried.outcome, "status");
  if (queried.outcome !== "status") throw new Error("unreachable");
  assert.equal(queried.status.status, "succeeded");
  assertNoJobIdKey(queried.status, "query status");
  checks.push("query");

  const cancelled = await client.cancel({
    contextId: prepared.contextId,
    requestId: REQ_MAIN,
    cancelRequestId: CANCEL_MAIN,
  });
  assert.equal(cancelled.outcome, "acknowledged");
  if (cancelled.outcome !== "acknowledged") throw new Error("unreachable");
  assert.equal(cancelled.cancelOutcome, "terminal");
  assert.equal(cancelled.terminal, true);
  assert.equal(cancelled.cancelled, false);
  assert.equal(cancelled.requestId, REQ_MAIN);
  assert.equal(cancelled.cancelRequestId, CANCEL_MAIN);
  const repeated = await client.cancel({
    contextId: prepared.contextId,
    requestId: REQ_MAIN,
    cancelRequestId: CANCEL_MAIN,
  });
  assert.deepEqual(repeated, cancelled);
  assert.equal(
    harness.calls.filter((call) => call.path.endsWith("/cancel")).length,
    1,
    "a repeated cancel intent must not POST again",
  );
  ledgerState = ledger.read();
  const afterCancel = ledgerState.requests[REQ_MAIN];
  assert.ok(afterCancel);
  assert.equal(afterCancel.jobId, "fixture_job_0001");
  assert.equal(afterCancel.requestId, REQ_MAIN);
  assert.equal(afterCancel.cancels[CANCEL_MAIN]?.originalRequestId, REQ_MAIN);
  assert.equal(afterCancel.cancels[CANCEL_MAIN]?.cancelRequestId, CANCEL_MAIN);
  assert.equal(afterCancel.cancels[CANCEL_MAIN]?.cancelOutcome, "terminal");
  checks.push("cancel-outcome-durable");

  const artifact = await client.artifact({
    contextId: prepared.contextId,
    requestId: REQ_MAIN,
  });
  assert.equal(artifact.status, "succeeded");
  assert.equal(artifact.artifact.sha256, "e".repeat(64));
  assert.equal(artifact.artifact.bytes, 1234);
  assert.equal(artifact.artifact.mime, "image/png");
  assert.equal(artifact.artifact.width, 1024);
  assert.equal(artifact.artifact.height, 576);
  assert.equal(new URL(artifact.artifact.controlledUrl).host, "artifacts.example.test");
  assert.equal(artifact.media.bytesVerified, false);
  assert.equal(artifact.media.adoptable, false);
  assert.equal(artifact.media.reason, "r3_artifact_metadata_only");
  assert.equal(
    harness.calls.some((call) => call.host === "artifacts.example.test"),
    false,
    "the R3 metadata client must never fetch the artifact URL",
  );
  checks.push("artifact-metadata-only");

  await expectCode(
    () =>
      client.submit({
        contextId: prepared.contextId,
        operation: "video",
        requestId: "req_ai_r3_video_1",
      } as never),
    "operation_unsupported",
  );
  assert.equal(jobsPosts(harness.calls).length, 1);
  checks.push("video-operation-rejected-before-post");

  for (const forbidden of ["dramaId", "drama_id", "owner", "actor", "roles"]) {
    await expectCode(
      () =>
        client.prepare({
          registrationId: "fixture_reg_ai_forbidden",
          sourceContextId: "src_keyframe",
          snapshot: contract.canonicalSnapshot,
          [forbidden]: "browser-authority",
        } as never),
      "unknown_field",
    );
  }
  checks.push("browser-authority-rejected");

  await expectCode(
    () =>
      client.prepare({
        registrationId: "fixture_reg_ai_unknown",
        sourceContextId: "src_unknown",
        snapshot: contract.canonicalSnapshot,
      }),
    "transport_forbidden",
  );
  checks.push("authorization-403-fail-closed");

  const wrongTokenClient = makeClient(ledger, harness.transport, "Bearer wrong");
  await expectCode(
    () =>
      wrongTokenClient.prepare({
        registrationId: "fixture_reg_ai_wrong",
        sourceContextId: "src_keyframe",
        snapshot: contract.canonicalSnapshot,
      }),
    "transport_unauthorized",
  );
  checks.push("authentication-401-fail-closed");

  ledgerState = ledger.read();
  assert.equal(
    Object.values(ledgerState.contexts).filter((context) =>
      [
        "fixture_reg_ai_forbidden",
        "fixture_reg_ai_unknown",
        "fixture_reg_ai_wrong",
      ].includes(context.registrationId),
    ).length,
    0,
    "denied prepares must not persist a context",
  );

  const serialized = JSON.stringify({ submitted, queried, cancelled, artifact });
  assert.equal(serialized.includes("Bearer"), false);
  assert.equal(serialized.includes(serviceUrl), false);
  assert.equal(
    serialized.includes(
      String((contract.canonicalSnapshot as { promptZh?: unknown }).promptZh),
    ),
    false,
  );
  assert.equal(serialized.includes("trusted_recipes"), false);
  checks.push("public-projection-redaction");

  return { ok: true, phase, calls: harness.calls, faults: harness.faults, checks };
}

async function restartRepeat(): Promise<PhaseResult> {
  const harness = createHarness();
  const ledger = makeLedger();
  const client = makeClient(ledger, harness.transport);
  const checks: string[] = [];
  await ledger.open();
  const contextA = findContext(ledger.read(), REG_A);

  const repeat = await client.submit({
    contextId: contextA.contextId,
    operation: "keyframe",
    requestId: REQ_MAIN,
  });
  assert.equal(repeat.outcome, "status");
  if (repeat.outcome !== "status") throw new Error("unreachable");
  assert.equal(repeat.status.status, "succeeded");
  assert.equal(jobsPosts(harness.calls).length, 0, "repeat submit must not POST");
  assert.equal(queryGets(harness.calls, REQ_MAIN).length, 1);
  checks.push("restart-repeat-submit-query-only");

  const contextB = await client.prepare({
    registrationId: REG_B,
    sourceContextId: "src_keyframe",
    snapshot: contract.canonicalSnapshot,
  });
  await expectCode(
    () =>
      client.submit({
        contextId: contextB.contextId,
        operation: "keyframe",
        requestId: REQ_MAIN,
      }),
    "request_conflict",
  );
  assert.equal(jobsPosts(harness.calls).length, 0);
  checks.push("persisted-changed-context-conflict");

  await expectCode(
    () =>
      client.submit({
        contextId: contextA.contextId,
        operation: "video",
        requestId: REQ_MAIN,
      } as never),
    "request_conflict",
  );
  assert.equal(jobsPosts(harness.calls).length, 0);
  checks.push("persisted-changed-operation-conflict");

  const conflictHarness = createHarness({ rewriteJobIdRequestId: REQ_MAIN });
  const conflictClient = makeClient(ledger, conflictHarness.transport);
  await expectCode(
    () =>
      conflictClient.query({
        contextId: contextA.contextId,
        requestId: REQ_MAIN,
      }),
    "request_conflict",
  );
  assert.equal(conflictHarness.faults.jobIdRewrite, 1);
  const conflicting = ledger.read().requests[REQ_MAIN];
  assert.ok(conflicting);
  assert.equal(conflicting.jobId, "fixture_job_0001");
  assert.equal(conflicting.state, "conflict");
  checks.push("conflicting-job-id-rejected");

  const contextS = await client.prepare({
    registrationId: REG_S,
    sourceContextId: "src_keyframe",
    snapshot: contract.canonicalSnapshot,
  });
  const submit503Harness = createHarness({ submit503RequestId: REQ_503 });
  const submit503Client = makeClient(ledger, submit503Harness.transport);
  const first = await submit503Client.submit({
    contextId: contextS.contextId,
    operation: "keyframe",
    requestId: REQ_503,
  });
  assert.equal(first.outcome, "unknown");
  if (first.outcome !== "unknown") throw new Error("unreachable");
  assert.equal(first.reason, "server_error");
  assert.equal(submit503Harness.faults.submit503, 1);
  const after503 = ledger.read().requests[REQ_503];
  assert.ok(after503);
  assert.equal(after503.state, "unknown");
  assert.equal(after503.jobId, undefined);
  const repeat503 = await submit503Client.submit({
    contextId: contextS.contextId,
    operation: "keyframe",
    requestId: REQ_503,
  });
  assert.equal(repeat503.outcome, "unknown");
  if (repeat503.outcome !== "unknown") throw new Error("unreachable");
  assert.equal(repeat503.reason, "not_found");
  assert.equal(jobsPosts(submit503Harness.calls).length, 1);
  assert.equal(queryGets(submit503Harness.calls, REQ_503).length, 1);
  assert.equal(ledger.read().requests[REQ_503]?.jobId, undefined);
  checks.push("submit-503-unknown-query-only");

  return {
    ok: true,
    phase,
    calls: [
      ...harness.calls,
      ...conflictHarness.calls,
      ...submit503Harness.calls,
    ],
    faults: {
      ambiguousExit: 0,
      submit503: submit503Harness.faults.submit503,
      jobIdRewrite: conflictHarness.faults.jobIdRewrite,
    },
    checks,
  };
}

async function snapshotCollisionOne(): Promise<PhaseResult> {
  const harness = createHarness();
  const ledger = makeLedger();
  const client = makeClient(ledger, harness.transport);
  const contextC = await client.prepare({
    registrationId: REG_C,
    sourceContextId: "src_keyframe",
    snapshot: contract.canonicalSnapshot,
  });
  const submitted = await client.submit({
    contextId: contextC.contextId,
    operation: "keyframe",
    requestId: REQ_SNAPSHOT,
  });
  assert.equal(submitted.outcome, "status");
  if (submitted.outcome !== "status") throw new Error("unreachable");
  assert.equal(submitted.status.status, "succeeded");
  const record = ledger.read().requests[REQ_SNAPSHOT];
  assert.ok(record?.jobId);
  return {
    ok: true,
    phase,
    calls: harness.calls,
    faults: harness.faults,
    checks: ["snapshot-collision-baseline"],
  };
}

async function snapshotCollisionTwo(): Promise<PhaseResult> {
  const harness = createHarness();
  const ledger = makeLedger();
  const client = makeClient(ledger, harness.transport);
  await ledger.open();
  const contextC = findContext(ledger.read(), REG_C);
  await expectCode(
    () =>
      client.submit({
        contextId: contextC.contextId,
        operation: "keyframe",
        requestId: REQ_SNAPSHOT,
      }),
    "request_conflict",
  );
  assert.equal(jobsPosts(harness.calls).length, 0);
  return {
    ok: true,
    phase,
    calls: harness.calls,
    faults: harness.faults,
    checks: ["persisted-changed-snapshot-conflict"],
  };
}

async function ambiguous(): Promise<PhaseResult> {
  const harness = createHarness({ ambiguousRequestId: REQ_AMBIGUOUS });
  const ledger = makeLedger();
  const client = makeClient(ledger, harness.transport);
  await ledger.open();
  const contextA = findContext(ledger.read(), REG_A);
  await client.submit({
    contextId: contextA.contextId,
    operation: "keyframe",
    requestId: REQ_AMBIGUOUS,
  });
  throw new Error("the ambiguous submit should have exited after the POST");
}

async function recoverAmbiguous(): Promise<PhaseResult> {
  const harness = createHarness();
  const ledger = makeLedger();
  const client = makeClient(ledger, harness.transport);
  const openResult = await ledger.open();
  assert.ok(
    openResult.recoveredSending.includes(REQ_AMBIGUOUS),
    "the persisted sending request must recover to unknown",
  );
  const recovered = ledger.read().requests[REQ_AMBIGUOUS];
  assert.ok(recovered);
  assert.equal(recovered.state, "unknown");
  assert.equal(recovered.jobId, undefined);

  const submitted = await client.submit({
    contextId: recovered.contextId,
    operation: "keyframe",
    requestId: REQ_AMBIGUOUS,
  });
  assert.equal(submitted.outcome, "status");
  if (submitted.outcome !== "status") throw new Error("unreachable");
  assert.equal(submitted.status.status, "succeeded");
  assert.equal(submitted.status.inputHash, contract.canonicalInputHash);
  assert.equal(jobsPosts(harness.calls).length, 0, "recovery must not POST");
  assert.equal(queryGets(harness.calls, REQ_AMBIGUOUS).length, 1);

  const finalRecord = ledger.read().requests[REQ_AMBIGUOUS];
  assert.ok(finalRecord?.jobId, "recovery must bind the returned internal job id");
  assert.equal(finalRecord.state, "terminal");
  assert.equal(finalRecord.lastStatus?.status, "succeeded");
  return {
    ok: true,
    phase,
    calls: harness.calls,
    faults: harness.faults,
    recoveredSending: openResult.recoveredSending,
    checks: ["ambig-recovery-query-only"],
  };
}

async function run(): Promise<PhaseResult> {
  switch (phase) {
    case "drive":
      return drive();
    case "restart-repeat":
      return restartRepeat();
    case "snapshot-collision-1":
      return snapshotCollisionOne();
    case "snapshot-collision-2":
      return snapshotCollisionTwo();
    case "ambiguous":
      return ambiguous();
    case "recover-ambiguous":
      return recoverAmbiguous();
    default:
      throw new Error(`Unknown phase ${phase}`);
  }
}

async function main(): Promise<void> {
  const frozen = await loadParkComfyR3ContractFile(contractPath);
  contract = frozen.contract;
  serviceHost = new URL(serviceUrl).host;
  try {
    const result = await run();
    await writeFile(resultPath, JSON.stringify(result, null, 2), "utf8");
  } catch (error) {
    const failure: PhaseResult = {
      ok: false,
      phase,
      calls: [],
      faults: { ambiguousExit: 0, submit503: 0, jobIdRewrite: 0 },
      error:
        error instanceof ParkComfyError
          ? { code: error.code, message: error.message }
          : {
              code: error instanceof Error ? error.name : "unknown",
              message: error instanceof Error ? error.message : String(error),
            },
    };
    await writeFile(resultPath, JSON.stringify(failure, null, 2), "utf8");
    process.exitCode = 1;
  }
}

void main();
