import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { ParkComfyClient } from "../lib/park-comfy/client";
import { validateTrustedContext } from "../lib/park-comfy/context";
import {
  ParkComfyError,
  type ParkComfyErrorCode,
} from "../lib/park-comfy/errors";
import {
  createParkComfyMediaPortClientFromEnv,
  loadParkComfyFixtureFile,
} from "../lib/park-comfy/production";
import {
  PARK_COMFY_PROVIDER,
  PARK_COMFY_PROTOCOL,
  type ParkComfyCancelOutcome,
  type ParkComfyOperationOutcome,
  type ParkComfyOperationStatus,
  type ParkComfyTrustedContext,
  type ParkComfyTrustedReference,
  type ParkComfyWorkflowPin,
} from "../lib/park-comfy/types";
import { fakeParkComfyMedia, sha256Hex } from "./test-park-comfy-fake-media";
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
  TEST_ARTIFACT_BYTES,
  TEST_ARTIFACT_SHA,
  TEST_REFERENCE_BYTES,
  TEST_REFERENCE_SHA,
  TEST_UNAVAILABLE_WORKFLOW_ID,
  TEST_UNAVAILABLE_WORKFLOW_SHA,
  TEST_UNAVAILABLE_WORKFLOW_VERSION,
  TEST_WORKFLOW_ID,
  TEST_WORKFLOW_SHA,
  TEST_WORKFLOW_VERSION,
} from "./test-park-comfy-fixture";

type Failure = {
  name: string;
  error: {
    kind: string;
    code?: string;
    message?: string;
    reason?: string;
  };
};

const passed: string[] = [];
const failed: Failure[] = [];
const values: Record<string, unknown> = {};

function describeError(error: unknown): Failure["error"] {
  if (error instanceof ParkComfyError) {
    return {
      kind: "ParkComfyError",
      code: error.code,
      message: error.message,
      ...(error.reason === undefined ? {} : { reason: error.reason }),
    };
  }
  if (error instanceof Error) {
    return { kind: error.name, message: error.message };
  }
  return { kind: "unknown", message: String(error) };
}

async function runCase(
  name: string,
  fn: () => Promise<unknown> | unknown,
): Promise<void> {
  try {
    const value = await fn();
    values[name] = value ?? null;
    passed.push(name);
  } catch (error) {
    failed.push({ name, error: describeError(error) });
  }
}

async function expectCode(
  fn: () => Promise<unknown> | unknown,
  code: ParkComfyErrorCode,
): Promise<{ code: string; message: string; reason: string | null }> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof ParkComfyError) {
      assert.equal(
        error.code,
        code,
        `expected ${code}, received ${error.code}: ${error.message}`,
      );
      return {
        code: error.code,
        message: error.message,
        reason: error.reason ?? null,
      };
    }
    throw error;
  }
  throw new Error(`Expected ParkComfyError ${code}, but the call succeeded.`);
}

function defaultWorkflow(): ParkComfyWorkflowPin {
  return {
    id: TEST_WORKFLOW_ID,
    version: TEST_WORKFLOW_VERSION,
    sha256: TEST_WORKFLOW_SHA,
  };
}

function defaultReference(): ParkComfyTrustedReference {
  return {
    slot: "first_frame",
    assetId: "asset-park-first",
    sha256: TEST_REFERENCE_SHA,
    bytes: TEST_REFERENCE_BYTES.length,
    contentType: "image/png",
    reviewed: true,
  };
}

function characterReference(): ParkComfyTrustedReference {
  const bytes = fakeParkComfyMedia("park-comfy-character", 64);
  return {
    slot: "character:hero",
    assetId: "asset-park-hero",
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
    contentType: "image/png",
    reviewed: true,
  };
}

type ContextOptions = {
  projectId?: string;
  revision?: string;
  prompt?: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  fps?: number;
  frames?: number;
  audioPolicy?: "silent" | "native";
  references?: readonly ParkComfyTrustedReference[];
  workflow?: ParkComfyWorkflowPin;
};

function makeContext(options: ContextOptions = {}): ParkComfyTrustedContext {
  return {
    provider: PARK_COMFY_PROVIDER,
    protocol: PARK_COMFY_PROTOCOL,
    principalId: "principal-park-test",
    projectId: options.projectId ?? "project-park-a",
    productionRef: "production-park-1",
    shotRef: "shot-park-1",
    revision: options.revision ?? "rev-1",
    references: options.references ?? [defaultReference()],
    workflow: options.workflow ?? defaultWorkflow(),
    parameters: {
      prompt: options.prompt ?? "A park at dawn",
      ...(options.negativePrompt === undefined
        ? {}
        : { negativePrompt: options.negativePrompt }),
      seed: 40_902_000,
      width: options.width ?? 768,
      height: options.height ?? 480,
      fps: options.fps ?? 24,
      frames: options.frames ?? 81,
      audioPolicy: options.audioPolicy ?? "silent",
    },
  };
}

function operation(revision = "rev-1") {
  return { kind: "video.generate" as const, revision };
}

function assertPublicStatus(
  status: ParkComfyOperationStatus,
  requestId: string,
  baseUrl: string,
): void {
  assert.equal(status.requestId, requestId);
  for (const key of [
    "jobId",
    "requestHash",
    "projectRef",
    "context",
    "prompt",
    "trustedContext",
    "url",
    "path",
    "localPath",
  ]) {
    assert.equal(key in status, false, `public status leaked ${key}`);
  }
  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes(baseUrl), false, "public status leaked base URL");
  assert.doesNotMatch(serialized, /authorization|bearer|api[_-]?key|access[_-]?token/i);
}

function assertUnknown(
  outcome: ParkComfyOperationOutcome,
  requestId: string,
): string {
  assert.equal(outcome.outcome, "unknown");
  if (outcome.outcome !== "unknown") throw new Error("unreachable");
  assert.equal(outcome.requestId, requestId);
  assert.equal(outcome.query.allowed, true);
  assert.equal(outcome.query.requestId, requestId);
  assert.equal(outcome.resubmit.allowed, false);
  assert.equal(outcome.resubmit.reason, "unknown_requires_query");
  return outcome.reason;
}

async function main(): Promise<void> {
  const testDir = process.env.PARK_COMFY_TEST_DIR;
  const fixturePath = process.env.PARK_COMFY_FIXTURE_PATH;
  if (!testDir || !fixturePath) {
    throw new Error("Missing park-comfy test environment.");
  }
  const fixture = await loadParkComfyFixtureFile(fixturePath);
  const client = await createParkComfyMediaPortClientFromEnv({
    PARK_COMFY_FIXTURE_PATH: fixturePath,
  });

  await runCase("fixture-env-missing", () =>
    expectCode(
      () => createParkComfyMediaPortClientFromEnv({}),
      "fixture_missing",
    ),
  );
  await runCase("fixture-file-missing", () =>
    expectCode(
      () =>
        createParkComfyMediaPortClientFromEnv({
          PARK_COMFY_FIXTURE_PATH: path.join(testDir, "does-not-exist.json"),
        }),
      "fixture_missing",
    ),
  );
  await runCase("fixture-file-invalid", () =>
    expectCode(
      () =>
        createParkComfyMediaPortClientFromEnv({
          PARK_COMFY_FIXTURE_PATH: path.join(testDir, "invalid-fixture.json"),
        }),
      "fixture_invalid",
    ),
  );
  await runCase("fixture-object-missing", () =>
    expectCode(
      () => new ParkComfyClient({ fixture: undefined }),
      "fixture_missing",
    ),
  );
  await runCase("fixture-object-invalid", () =>
    expectCode(
      () =>
        new ParkComfyClient({
          fixture: {
            ...fixture,
            endpoints: { ...fixture.endpoints, query: "/no/request/id" },
          },
        }),
      "fixture_invalid",
    ),
  );

  await runCase("untrusted-drama-id", () =>
    expectCode(
      () =>
        client.prepareContext({
          ...makeContext(),
          dramaId: 7,
        } as unknown as ParkComfyTrustedContext),
      "unknown_field",
    ),
  );
  await runCase("untrusted-drama-id-snake", () =>
    expectCode(
      () =>
        client.prepareContext({
          ...makeContext(),
          drama_id: 7,
        } as unknown as ParkComfyTrustedContext),
      "unknown_field",
    ),
  );

  await runCase("trusted-context-frozen", () => {
    const context = validateTrustedContext(makeContext());
    assert.ok(Object.isFrozen(context));
    assert.ok(Object.isFrozen(context.references));
    assert.ok(Object.isFrozen(context.references[0]));
    assert.ok(Object.isFrozen(context.workflow));
    assert.ok(Object.isFrozen(context.parameters));
    assert.throws(() => {
      (context as { projectId: string }).projectId = "other-project";
    }, TypeError);
    return { frozen: true };
  });

  const ctxA = client.prepareContext(makeContext());
  const ctxB = client.prepareContext(makeContext({ projectId: "project-park-b" }));
  const ctxCollision = client.prepareContext(makeContext({ revision: "rev-2" }));
  values.contexts = { a: ctxA, b: ctxB, collision: ctxCollision };

  await runCase("success-submit", async () => {
    const outcome = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_SUCCESS,
    });
    assert.equal(outcome.outcome, "status");
    if (outcome.outcome !== "status") throw new Error("unreachable");
    assert.equal(outcome.status.status, "queued");
    assertPublicStatus(outcome.status, REQ_SUCCESS, fixture.baseUrl);
    return { status: outcome.status.status, cancelRequested: outcome.status.cancelRequested };
  });
  await runCase("success-query-running", async () => {
    const outcome = await client.query({ contextId: ctxA, requestId: REQ_SUCCESS });
    assert.equal(outcome.outcome, "status");
    if (outcome.outcome !== "status") throw new Error("unreachable");
    assert.equal(outcome.status.status, "running");
    return { status: outcome.status.status };
  });
  await runCase("success-query-succeeded", async () => {
    const outcome = await client.query({ contextId: ctxA, requestId: REQ_SUCCESS });
    assert.equal(outcome.outcome, "status");
    if (outcome.outcome !== "status") throw new Error("unreachable");
    assert.equal(outcome.status.status, "succeeded");
    assert.ok(outcome.status.artifacts.length >= 8);
    assert.ok(
      outcome.status.artifacts.some((artifact) => artifact.artifactId === ARTIFACT_GOOD),
    );
    assertPublicStatus(outcome.status, REQ_SUCCESS, fixture.baseUrl);
    return {
      status: outcome.status.status,
      artifacts: outcome.status.artifacts.map((artifact) => artifact.artifactId),
    };
  });
  await runCase("success-artifact", async () => {
    const artifact = await client.artifact({
      contextId: ctxA,
      requestId: REQ_SUCCESS,
      artifactId: ARTIFACT_GOOD,
    });
    assert.equal(artifact.artifactId, ARTIFACT_GOOD);
    assert.equal(artifact.byteLength, TEST_ARTIFACT_BYTES.length);
    assert.equal(artifact.sha256, TEST_ARTIFACT_SHA);
    assert.deepEqual(Buffer.from(artifact.bytes), Buffer.from(TEST_ARTIFACT_BYTES));
    for (const key of ["url", "path", "localPath", "baseUrl"]) {
      assert.equal(key in artifact, false, `artifact leaked ${key}`);
    }
    return {
      byteLength: artifact.byteLength,
      sha256: artifact.sha256,
      contentType: artifact.contentType,
    };
  });

  await runCase("duplicate-submit", async () => {
    const first = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_DUPLICATE,
    });
    assert.equal(first.outcome, "status");
    const second = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_DUPLICATE,
    });
    assert.equal(second.outcome, "status");
    if (second.outcome !== "status") throw new Error("unreachable");
    return {
      first: first.outcome === "status" ? first.status.status : "unknown",
      second: second.status.status,
    };
  });

  await runCase("collision-first-submit", async () => {
    const outcome = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_COLLISION,
    });
    assert.equal(outcome.outcome, "status");
    return { status: outcome.outcome === "status" ? outcome.status.status : "unknown" };
  });
  await runCase("collision-changed-context", () =>
    expectCode(
      () =>
        client.submit({
          contextId: ctxCollision,
          operation: operation("rev-2"),
          requestId: REQ_COLLISION,
        }),
      "request_conflict",
    ),
  );
  await runCase("collision-changed-operation", () =>
    expectCode(
      () =>
        client.submit({
          contextId: ctxA,
          operation: operation("rev-2"),
          requestId: "req-op-mismatch-1",
        }),
      "operation_context_mismatch",
    ),
  );

  await runCase("ambiguous-submit", async () => {
    const outcome = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_AMBIGUOUS,
    });
    const reason = assertUnknown(outcome, REQ_AMBIGUOUS);
    assert.ok(
      reason === "network_error" || reason === "timeout",
      `unexpected ambiguous reason ${reason}`,
    );
    return { reason };
  });
  await runCase("ambiguous-submit-again", async () => {
    const outcome = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_AMBIGUOUS,
    });
    const reason = assertUnknown(outcome, REQ_AMBIGUOUS);
    return { reason };
  });
  await runCase("ambiguous-query", async () => {
    const outcome = await client.query({
      contextId: ctxA,
      requestId: REQ_AMBIGUOUS,
    });
    assert.equal(outcome.outcome, "status");
    if (outcome.outcome !== "status") throw new Error("unreachable");
    assert.ok(
      outcome.status.status === "queued" || outcome.status.status === "running",
    );
    return { status: outcome.status.status };
  });

  await runCase("notfound-submit", async () => {
    const outcome = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_NOT_FOUND,
    });
    assert.equal(outcome.outcome, "status");
    return { status: outcome.outcome === "status" ? outcome.status.status : "unknown" };
  });
  await runCase("notfound-query", async () => {
    const outcome = await client.query({
      contextId: ctxA,
      requestId: REQ_NOT_FOUND,
    });
    assert.equal(assertUnknown(outcome, REQ_NOT_FOUND), "not_found");
    return { reason: "not_found" };
  });
  await runCase("notfound-query-second", async () => {
    const outcome = await client.query({
      contextId: ctxA,
      requestId: REQ_NOT_FOUND,
    });
    assert.equal(assertUnknown(outcome, REQ_NOT_FOUND), "not_found");
    return { reason: "not_found" };
  });
  await runCase("notfound-resubmit-blocked", async () => {
    const outcome = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_NOT_FOUND,
    });
    assert.equal(assertUnknown(outcome, REQ_NOT_FOUND), "not_found");
    return { reason: "not_found" };
  });

  await runCase("isolation-query", () =>
    expectCode(
      () => client.query({ contextId: ctxB, requestId: REQ_SUCCESS }),
      "request_forbidden",
    ),
  );
  await runCase("isolation-artifact", () =>
    expectCode(
      () =>
        client.artifact({
          contextId: ctxB,
          requestId: REQ_SUCCESS,
          artifactId: ARTIFACT_GOOD,
        }),
      "request_forbidden",
    ),
  );
  await runCase("isolation-cancel", () =>
    expectCode(
      () =>
        client.cancel({
          contextId: ctxB,
          requestId: REQ_SUCCESS,
          cancelRequestId: "cancel-isolation-1",
        }),
      "request_forbidden",
    ),
  );
  await runCase("isolation-submit", () =>
    expectCode(
      () =>
        client.submit({
          contextId: ctxB,
          operation: operation("rev-1"),
          requestId: REQ_SUCCESS,
        }),
      "request_conflict",
    ),
  );

  const unsupported = [
    {
      name: "unsupported-negative",
      requestId: "req-unsupported-negative-1",
      contextId: client.prepareContext(makeContext({ negativePrompt: "blurry" })),
      code: "negative_prompt_unsupported" as const,
    },
    {
      name: "unsupported-slot",
      requestId: "req-unsupported-slot-1",
      contextId: client.prepareContext(
        makeContext({
          references: [{ ...defaultReference(), slot: "last_frame" }],
        }),
      ),
      code: "reference_slot_unsupported" as const,
    },
    {
      name: "unsupported-count",
      requestId: "req-unsupported-count-1",
      contextId: client.prepareContext(
        makeContext({ references: [defaultReference(), characterReference()] }),
      ),
      code: "reference_count_unsupported" as const,
    },
    {
      name: "unsupported-width",
      requestId: "req-unsupported-width-1",
      contextId: client.prepareContext(makeContext({ width: 1024 })),
      code: "dimensions_unsupported" as const,
    },
    {
      name: "unsupported-fps",
      requestId: "req-unsupported-fps-1",
      contextId: client.prepareContext(makeContext({ fps: 30 })),
      code: "fps_unsupported" as const,
    },
    {
      name: "unsupported-frames",
      requestId: "req-unsupported-frames-1",
      contextId: client.prepareContext(makeContext({ frames: 49 })),
      code: "frames_unsupported" as const,
    },
    {
      name: "unsupported-audio",
      requestId: "req-unsupported-audio-1",
      contextId: client.prepareContext(makeContext({ audioPolicy: "native" })),
      code: "audio_policy_unsupported" as const,
    },
    {
      name: "unsupported-unavailable",
      requestId: "req-unsupported-unavailable-1",
      contextId: client.prepareContext(
        makeContext({
          references: [],
          workflow: {
            id: TEST_UNAVAILABLE_WORKFLOW_ID,
            version: TEST_UNAVAILABLE_WORKFLOW_VERSION,
            sha256: TEST_UNAVAILABLE_WORKFLOW_SHA,
          },
        }),
      ),
      code: "capability_unavailable" as const,
    },
  ];
  for (const entry of unsupported) {
    await runCase(entry.name, async () => {
      const error = await expectCode(
        () =>
          client.submit({
            contextId: entry.contextId,
            operation: operation("rev-1"),
            requestId: entry.requestId,
          }),
        entry.code,
      );
      if (entry.name === "unsupported-negative" || entry.name === "unsupported-unavailable") {
        assert.ok(error.reason, `${entry.name} must expose an honest reason`);
      }
      return error;
    });
  }

  await runCase("queued-submit", async () => {
    const outcome = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_QUEUED,
    });
    assert.equal(outcome.outcome, "status");
    if (outcome.outcome !== "status") throw new Error("unreachable");
    assert.equal(outcome.status.status, "queued");
    return { status: outcome.status.status };
  });
  let queuedCancel: ParkComfyCancelOutcome | undefined;
  await runCase("queued-cancel", async () => {
    queuedCancel = await client.cancel({
      contextId: ctxA,
      requestId: REQ_QUEUED,
      cancelRequestId: "cancel-queued-1",
    });
    assert.equal(queuedCancel.outcome, "acknowledged");
    if (queuedCancel.outcome !== "acknowledged") throw new Error("unreachable");
    assert.equal(queuedCancel.status.status, "queued");
    assert.equal(queuedCancel.status.cancelRequested, true);
    assert.equal(queuedCancel.terminal, false);
    assert.equal(queuedCancel.cancelled, false);
    return {
      status: queuedCancel.status.status,
      cancelRequested: queuedCancel.status.cancelRequested,
      terminal: queuedCancel.terminal,
      cancelled: queuedCancel.cancelled,
    };
  });
  await runCase("queued-cancel-repeat", async () => {
    assert.ok(queuedCancel);
    const repeat = await client.cancel({
      contextId: ctxA,
      requestId: REQ_QUEUED,
      cancelRequestId: "cancel-queued-1",
    });
    assert.deepEqual(repeat, queuedCancel);
    return { repeated: true };
  });
  await runCase("queued-query-after-cancel", async () => {
    const outcome = await client.query({
      contextId: ctxA,
      requestId: REQ_QUEUED,
    });
    assert.equal(outcome.outcome, "status");
    if (outcome.outcome !== "status") throw new Error("unreachable");
    assert.equal(outcome.status.status, "cancelled");
    assert.equal(outcome.status.cancelRequested, true);
    return {
      status: outcome.status.status,
      cancelRequested: outcome.status.cancelRequested,
    };
  });

  await runCase("running-submit", async () => {
    const outcome = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_RUNNING,
    });
    assert.equal(outcome.outcome, "status");
    if (outcome.outcome !== "status") throw new Error("unreachable");
    assert.equal(outcome.status.status, "running");
    return { status: outcome.status.status };
  });
  await runCase("running-cancel-unsupported", async () => {
    const error = await expectCode(
      () =>
        client.cancel({
          contextId: ctxA,
          requestId: REQ_RUNNING,
          cancelRequestId: "cancel-running-1",
        }),
      "cancel_running_unsupported",
    );
    assert.ok(error.reason);
    return error;
  });

  await runCase("race-submit", async () => {
    const outcome = await client.submit({
      contextId: ctxA,
      operation: operation("rev-1"),
      requestId: REQ_RACE,
    });
    assert.equal(outcome.outcome, "status");
    return { status: outcome.outcome === "status" ? outcome.status.status : "unknown" };
  });
  await runCase("race-cancel-completion", async () => {
    const outcome = await client.cancel({
      contextId: ctxA,
      requestId: REQ_RACE,
      cancelRequestId: "cancel-race-1",
    });
    assert.equal(outcome.outcome, "acknowledged");
    if (outcome.outcome !== "acknowledged") throw new Error("unreachable");
    assert.equal(outcome.status.status, "succeeded");
    assert.equal(outcome.status.cancelRequested, true);
    assert.equal(outcome.terminal, true);
    assert.equal(outcome.cancelled, false);
    return {
      status: outcome.status.status,
      cancelRequested: outcome.status.cancelRequested,
      terminal: outcome.terminal,
      cancelled: outcome.cancelled,
    };
  });

  const artifactFailures: Array<{
    name: string;
    artifactId: string;
    code: ParkComfyErrorCode;
  }> = [
    { name: "artifact-bad-declared-mime", artifactId: ARTIFACT_BAD_MIME, code: "artifact_content_type_unsupported" },
    { name: "artifact-bad-hash", artifactId: ARTIFACT_BAD_HASH, code: "artifact_hash_mismatch" },
    { name: "artifact-bad-bytes", artifactId: ARTIFACT_BAD_BYTES, code: "artifact_length_mismatch" },
    { name: "artifact-redirect", artifactId: ARTIFACT_REDIRECT, code: "artifact_redirect_rejected" },
    { name: "artifact-empty", artifactId: ARTIFACT_EMPTY, code: "artifact_empty" },
    { name: "artifact-oversize", artifactId: ARTIFACT_OVERSIZE, code: "artifact_too_large" },
    { name: "artifact-text-response", artifactId: ARTIFACT_TEXT, code: "artifact_content_type_unsupported" },
    { name: "artifact-missing", artifactId: ARTIFACT_MISSING, code: "artifact_not_found" },
  ];
  for (const entry of artifactFailures) {
    await runCase(entry.name, () =>
      expectCode(
        () =>
          client.artifact({
            contextId: ctxA,
            requestId: REQ_SUCCESS,
            artifactId: entry.artifactId,
          }),
        entry.code,
      ),
    );
  }

  await runCase("public-safe-output", () => {
    const serialized = JSON.stringify(values);
    assert.equal(serialized.includes(fixture.baseUrl), false);
    assert.doesNotMatch(
      serialized,
      /authorization|bearer|api[_-]?key|access[_-]?token/i,
    );
    return { checked: true };
  });
}

main()
  .then(async () => {
    const result = { ok: failed.length === 0, passed, failed, values };
    await writeFile(
      path.join(process.env.PARK_COMFY_TEST_DIR ?? ".", "client-result.json"),
      JSON.stringify(result, null, 2),
      "utf8",
    );
    if (failed.length > 0) {
      console.error(JSON.stringify(failed, null, 2));
      process.exitCode = 1;
    }
  })
  .catch(async (error: unknown) => {
    failed.push({ name: "uncaught", error: describeError(error) });
    try {
      await writeFile(
        path.join(process.env.PARK_COMFY_TEST_DIR ?? ".", "client-result.json"),
        JSON.stringify({ ok: false, passed, failed, values }, null, 2),
        "utf8",
      );
    } catch {
      // The parent reads stderr if the result file cannot be written.
    }
    console.error(JSON.stringify(failed, null, 2));
    process.exitCode = 1;
  });
