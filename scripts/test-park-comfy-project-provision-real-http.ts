/**
 * AIstory cross-process consumer evidence for the frozen `local-drama-project-r1`
 * provisioning contract.
 *
 * The real frozen `candidate/server.App` + `handler_for(app)` from the package
 * root below runs in a separate Python child process on `127.0.0.1:0` with one
 * synthetic service principal/member, empty static mappings, an explicit
 * `projectProvisioning` policy (issuer `urn:aistory:reviewer:v1`) and no
 * video/compose recipe. The AIstory side uses the real
 * `LocalDramaProjectHttpClient` and the production `ParkComfyProjectProvisioner`
 * over HTTP only.
 *
 * The package root is supplied by an argument or
 * `AISTORY_FACTORY_PROJECT_PROVISION_PACKAGE_ROOT`; the in-repo default is the
 * frozen extracted package. No factory suite is re-run, no factory
 * implementation is copied into AIstory, no production path/service is touched
 * and no GPU/model/asset/workflow is used: only Domain provisioning rows are
 * created by the frozen App itself.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { access, mkdir } from "node:fs/promises";
import path from "node:path";

const PYTHON =
  process.env.AISTORY_TEST_PYTHON ?? "C:\\ComfyUI-V28\\python\\python.exe";
const CWD = process.cwd();
const FIXTURE_SCRIPT = path.join(
  CWD,
  "scripts",
  "fixtures",
  "local-drama-app-fixture-server.py",
);
const PACKAGE_ROOT = path.resolve(
  process.argv[2] ??
    process.env.AISTORY_FACTORY_PROJECT_PROVISION_PACKAGE_ROOT ??
    path.join(CWD, "runs", "factory-project-provision-contract"),
);

const TOKEN = "svc-token-" + randomBytes(24).toString("hex");
const SERVICE_MEMBER = "svc-project-provision-fixture";
const NAMESPACE = "aistory.park-comfy.service.v1";
const PRINCIPAL_ID = "fixture-principal";
const CREATOR_ISSUER = "urn:aistory:reviewer:v1";
const AISTORY_PROJECT_ID = 7331;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

const testRoot = path.resolve(
  CWD,
  `.test-park-comfy-project-provision-http-${process.pid}-${Date.now()}`,
);
assert.equal(testRoot.startsWith(path.resolve(CWD) + path.sep), true);
await mkdir(testRoot, { recursive: true });

for (const required of [
  path.join(PACKAGE_ROOT, "candidate", "server.py"),
  path.join(PACKAGE_ROOT, "candidate", "local_drama_projects.py"),
  path.join(PACKAGE_ROOT, "context", "test_local_drama_host.py"),
  FIXTURE_SCRIPT,
]) {
  assert.equal(
    await fileExists(required),
    true,
    `missing frozen fixture input: ${required}`,
  );
}
assert.equal(path.isAbsolute(PACKAGE_ROOT), true);

const {
  FileParkComfyProvisionStore,
  ParkComfyProjectProvisioner,
  buildFactoryProvisionInput,
  factoryProvisionPayloadHash,
} = await import("../lib/localminidrama/park-comfy/projectProvision");
const {
  LocalDramaProjectError,
  createLocalDramaProjectHttpClient,
} = await import("../lib/localminidrama/park-comfy/localDramaProjects");
const { ParkComfyRemoteRuntimeController } = await import(
  "../lib/localminidrama/park-comfy/remoteRuntime"
);
const { parseParkComfyRemoteOperatorConfig } = await import(
  "../lib/localminidrama/park-comfy/remoteService"
);
const { createSyntheticOwnerFixture } = await import(
  "./fixtures/localminidrama-owner-fixtures"
);
const {
  LocalDramaAppFixture,
  safeRemoveTree,
  sanitizeDiagnostics,
} = await import("./fixtures/local-drama-app-fixture-client");

const checks: string[] = [];
function check(name: string): void {
  checks.push(name);
}

type ProvisionStatus = {
  counters: { keyframe: number; video: number; compose: number };
  projects: number;
  bindings: number;
  requests: number;
  records: Array<{
    externalProjectId: string;
    hostProjectId: string;
    mappingRevision: number;
    requestId: string;
  }>;
  productions: number | null;
  memberExists: boolean;
};

const owner = await createSyntheticOwnerFixture({
  file: path.join(testRoot, "owners.json"),
  projectIds: [AISTORY_PROJECT_ID],
});
const binding = await owner.registry.findByProjectId(AISTORY_PROJECT_ID);
assert.ok(binding);
const evidence = { identity: owner.identity, binding };
const input = buildFactoryProvisionInput({ evidence });
assert.equal(input.externalProjectId, `lmd-${AISTORY_PROJECT_ID}`);
assert.match(input.requestId, /^lmdp1\.[0-9a-f]{64}$/);
assert.equal(input.creator.issuer, CREATOR_ISSUER);
assert.equal(input.creator.subject, owner.identity.reviewerSubject);

const dataRoot = path.join(testRoot, "fixture-data");
const fixtureSettings = {
  packageRoot: PACKAGE_ROOT,
  dataRoot,
  token: TOKEN,
  serviceMember: SERVICE_MEMBER,
  projectProvisioning: {
    namespace: NAMESPACE,
    principalId: PRINCIPAL_ID,
    policyRevision: 1,
    allowedCreatorIssuers: [CREATOR_ISSUER],
    mappingTemplate: { characterBindings: {} },
  },
};

type FetchStats = {
  posts: number;
  gets: number;
  other: number;
  urls: string[];
  committedPostBodies: string[];
};

/**
 * Node fetch seam. It records every POST/GET and, when asked, reads the real
 * POST response completely before throwing, so the loss is simulated *after*
 * the frozen App committed and returned the response.
 */
function recordingProjectFetch(options: { losePostResponse?: boolean } = {}) {
  const stats: FetchStats = {
    posts: 0,
    gets: 0,
    other: 0,
    urls: [],
    committedPostBodies: [],
  };
  const fetchImpl = async (url: string, init: RequestInit) => {
    const method = (init.method ?? "GET").toUpperCase();
    stats.urls.push(`${method} ${url}`);
    const response = await fetch(url, init);
    if (method === "POST") {
      stats.posts += 1;
      if (options.losePostResponse !== true) return response;
      const text = await response.text();
      stats.committedPostBodies.push(text);
      throw new LocalDramaProjectError("transport_unavailable", {
        message: "simulated response loss after the real POST committed",
      });
    }
    if (method === "GET") stats.gets += 1;
    else stats.other += 1;
    return response;
  };
  return { stats, fetchImpl };
}

type ReadyProvision = Extract<
  Awaited<ReturnType<ParkComfyProjectProvisioner["ensure"]>>,
  { kind: "ready" }
>;

function assertReady(
  result: Awaited<ReturnType<ParkComfyProjectProvisioner["ensure"]>>,
): ReadyProvision {
  assert.equal(
    result.kind,
    "ready",
    `expected ready provision, got ${result.kind} ${
      result.kind === "ready" ? "" : `(${result.reason})`
    }`,
  );
  if (result.kind !== "ready") throw new Error("unreachable");
  return result;
}

function newClient(origin: string, fetchImpl: ReturnType<typeof recordingProjectFetch>["fetchImpl"]) {
  return createLocalDramaProjectHttpClient({
    endpoint: origin,
    auth: () => TOKEN,
    fetchImpl,
  });
}

let first: LocalDramaAppFixture | undefined;
let restarted: LocalDramaAppFixture | undefined;
let firstExitCode: number | null = null;
try {
  // -------------------------------------------------------------------------
  // 1. Real frozen App child: provisioning-only policy, empty static mappings.
  // -------------------------------------------------------------------------
  first = await LocalDramaAppFixture.start({
    python: PYTHON,
    fixtureScript: FIXTURE_SCRIPT,
    cwd: CWD,
    root: testRoot,
    label: "first",
    settings: fixtureSettings,
  });
  assert.match(first.origin, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
  const firstPid = first.pid;
  assert.equal(first.provisioning, true);
  assert.equal(first.projectId, null);
  assert.equal(first.pid > 0, true);
  const initialStatus = await first.command<ProvisionStatus>("provision_status");
  assert.deepEqual(initialStatus.counters, { keyframe: 0, video: 0, compose: 0 });
  assert.equal(initialStatus.projects, 0);
  assert.equal(initialStatus.bindings, 0);
  assert.equal(initialStatus.requests, 0);
  assert.equal(initialStatus.memberExists, true);
  assert.equal(initialStatus.productions, 0);
  check("real-frozen-app-provisioning-policy-empty-static-mappings");

  // -------------------------------------------------------------------------
  // 2. Real HTTP POST, real committed response, then simulated response loss.
  // -------------------------------------------------------------------------
  const provisionFile = path.join(testRoot, "provisions.json");
  const lost = recordingProjectFetch({ losePostResponse: true });
  const provisioner = new ParkComfyProjectProvisioner({
    store: new FileParkComfyProvisionStore(provisionFile),
    port: newClient(first.origin, lost.fetchImpl),
  });
  // The only POST is deliberately lost *after* the frozen App committed and
  // returned its response; the provisioner must recover through the exact GET
  // instead of submitting again.
  const firstResult = assertReady(await provisioner.ensure(evidence));
  assert.equal(firstResult.mapping.externalProjectId, input.externalProjectId);
  assert.equal(firstResult.mapping.projectId, AISTORY_PROJECT_ID);
  assert.equal(firstResult.mapping.serviceMemberId, SERVICE_MEMBER);
  assert.equal(firstResult.mapping.mappingRevision, 1);
  assert.match(firstResult.mapping.hostProjectId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
  assert.equal(firstResult.receipt.requestId, input.requestId);
  assert.equal(firstResult.receipt.externalProjectId, input.externalProjectId);
  assert.equal(firstResult.receipt.mappingRevision, 1);
  assert.equal(firstResult.receipt.status, "provisioned");

  // Exactly one POST and one GET at the Node fetch seam.
  assert.equal(lost.stats.posts, 1);
  assert.equal(lost.stats.gets, 1);
  assert.equal(lost.stats.other, 0);
  assert.deepEqual(lost.stats.urls, [
    `POST ${first.origin}/v1/drama/projects`,
    `GET ${first.origin}/v1/drama/projects/${input.externalProjectId}?requestId=${input.requestId}`,
  ]);
  // The real POST response was fully read and committed before the loss.
  assert.equal(lost.stats.committedPostBodies.length, 1);
  const committed = JSON.parse(lost.stats.committedPostBodies[0]!) as {
    contract: string;
    status: string;
    projectId: string;
    requestId: string;
    mappingRevision: number;
    externalProjectId: string;
  };
  assert.equal(committed.contract, "local-drama-project-r1");
  assert.equal(committed.status, "provisioned");
  assert.equal(committed.projectId, firstResult.mapping.hostProjectId);
  assert.equal(committed.requestId, input.requestId);
  assert.equal(committed.externalProjectId, input.externalProjectId);
  assert.equal(committed.mappingRevision, 1);
  check("one-real-post-fully-committed-then-response-loss");

  // -------------------------------------------------------------------------
  // 3. Durable pending replay performs the exact GET only (zero second POST).
  //    A `pending` record is exactly the crash-after-POST-before-pin state.
  // -------------------------------------------------------------------------
  const pendingFile = path.join(testRoot, "pending-provisions.json");
  const pendingStore = new FileParkComfyProvisionStore(pendingFile);
  const seeded = await pendingStore.begin({
    ownerKey: owner.identity.ownerKey,
    projectId: AISTORY_PROJECT_ID,
    externalProjectId: input.externalProjectId,
    factoryRequestId: input.requestId,
    payloadHash: factoryProvisionPayloadHash(input),
  });
  assert.equal(seeded.kind, "created");
  const pendingFetch = recordingProjectFetch();
  const pendingResult = assertReady(
    await new ParkComfyProjectProvisioner({
      store: pendingStore,
      port: newClient(first.origin, pendingFetch.fetchImpl),
    }).ensure(evidence),
  );
  assert.equal(pendingFetch.stats.posts, 0);
  assert.equal(pendingFetch.stats.gets, 1);
  assert.deepEqual(pendingFetch.stats.urls, [
    `GET ${first.origin}/v1/drama/projects/${input.externalProjectId}?requestId=${input.requestId}`,
  ]);
  assert.equal(pendingResult.receipt.projectId, firstResult.receipt.projectId);
  assert.equal(pendingResult.receipt.requestId, firstResult.receipt.requestId);
  assert.deepEqual(pendingResult.mapping, firstResult.mapping);
  check("pending-record-replay-exact-get-only-zero-second-post");

  // -------------------------------------------------------------------------
  // 4. Reopen the provision store: the pinned receipt replays with no request.
  // -------------------------------------------------------------------------
  const reopenFetch = recordingProjectFetch();
  const reopenedResult = assertReady(
    await new ParkComfyProjectProvisioner({
      store: new FileParkComfyProvisionStore(provisionFile),
      port: newClient(first.origin, reopenFetch.fetchImpl),
    }).ensure(evidence),
  );
  assert.equal(reopenFetch.stats.posts, 0);
  assert.equal(reopenFetch.stats.gets, 0);
  assert.equal(reopenedResult.receipt.requestId, firstResult.receipt.requestId);
  assert.equal(reopenedResult.receipt.projectId, firstResult.receipt.projectId);
  assert.deepEqual(reopenedResult.mapping, firstResult.mapping);
  check("store-reopen-pinned-replay-zero-http-same-request-mapping");

  // -------------------------------------------------------------------------
  // 5. Reopened controller/provisioner over the same durable store.
  // -------------------------------------------------------------------------
  const operatorConfig = parseParkComfyRemoteOperatorConfig({
    schemaVersion: 2,
    endpoint: first.origin,
    tokenEnv: "AISTORY_PROJECT_PROVISION_FIXTURE_TOKEN",
    projectProvisioning: { enabled: true },
  });
  const controllerFetch = recordingProjectFetch();
  const controller = new ParkComfyRemoteRuntimeController({
    env: {
      ...process.env,
      // The controller only considers an explicit private operator config
      // selector; the parsed config itself is injected below (no file read).
      AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: path.join(
        testRoot,
        "operator.json",
      ),
      AISTORY_PROJECT_PROVISION_FIXTURE_TOKEN: TOKEN,
    },
    loadOperatorConfig: async () => operatorConfig,
    provisionPort: newClient(first.origin, controllerFetch.fetchImpl),
    provisionStore: new FileParkComfyProvisionStore(provisionFile),
  });
  const publicResult = await controller.provisionSelectedProject(
    { projectId: AISTORY_PROJECT_ID },
    evidence,
  );
  assert.deepEqual(publicResult, {
    projectStatus: "ready",
    label: "本地 ComfyUI",
    message: "项目映射已注册。",
  });
  assert.equal(controllerFetch.stats.posts, 0);
  assert.equal(controllerFetch.stats.gets, 0);
  assert.equal(JSON.stringify(publicResult).includes(TOKEN), false);
  check("reopened-controller-ready-zero-http-safe-public-dto");

  // -------------------------------------------------------------------------
  // 6. Fixture counters / Domain safe status: exactly one factory project.
  // -------------------------------------------------------------------------
  const finalStatus = await first.command<ProvisionStatus>("provision_status");
  assert.deepEqual(await first.counters(), {
    keyframe: 0,
    video: 0,
    compose: 0,
  });
  assert.deepEqual(finalStatus.counters, { keyframe: 0, video: 0, compose: 0 });
  assert.equal(finalStatus.projects, 1);
  assert.equal(finalStatus.bindings, 1);
  assert.equal(finalStatus.requests, 1);
  assert.equal(finalStatus.memberExists, true);
  assert.equal(finalStatus.productions, 0);
  assert.equal(finalStatus.records.length, 1);
  assert.deepEqual(finalStatus.records[0], {
    externalProjectId: input.externalProjectId,
    hostProjectId: firstResult.mapping.hostProjectId,
    mappingRevision: 1,
    requestId: input.requestId,
  });
  check("fixture-domain-one-project-binding-request-zero-generation");

  // -------------------------------------------------------------------------
  // 7. Actual App process restart on the same data root: durable replay.
  // -------------------------------------------------------------------------
  const firstExit = await first.stop();
  firstExitCode = firstExit;
  assert.equal(firstExit, 0, "the frozen App fixture child exits cleanly");
  first = undefined;
  restarted = await LocalDramaAppFixture.start({
    python: PYTHON,
    fixtureScript: FIXTURE_SCRIPT,
    cwd: CWD,
    root: testRoot,
    label: "restart",
    settings: fixtureSettings,
  });
  assert.match(restarted.origin, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
  assert.equal(restarted.provisioning, true);
  assert.equal(restarted.projectId, null);
  const restartedStatus =
    await restarted.command<ProvisionStatus>("provision_status");
  assert.equal(restartedStatus.projects, 1);
  assert.equal(restartedStatus.bindings, 1);
  assert.equal(restartedStatus.requests, 1);
  assert.equal(restartedStatus.records.length, 1);
  assert.deepEqual(restartedStatus.records[0], finalStatus.records[0]);
  assert.deepEqual(restartedStatus.counters, {
    keyframe: 0,
    video: 0,
    compose: 0,
  });

  const restartPinnedFetch = recordingProjectFetch();
  const restartPinnedResult = assertReady(
    await new ParkComfyProjectProvisioner({
      store: new FileParkComfyProvisionStore(provisionFile),
      port: newClient(restarted.origin, restartPinnedFetch.fetchImpl),
    }).ensure(evidence),
  );
  assert.equal(restartPinnedFetch.stats.posts, 0);
  assert.equal(restartPinnedFetch.stats.gets, 0);
  assert.deepEqual(restartPinnedResult.mapping, firstResult.mapping);
  assert.equal(
    restartPinnedResult.receipt.requestId,
    firstResult.receipt.requestId,
  );

  const restartPendingFile = path.join(
    testRoot,
    "restart-pending-provisions.json",
  );
  const restartPendingStore = new FileParkComfyProvisionStore(restartPendingFile);
  const restartSeeded = await restartPendingStore.begin({
    ownerKey: owner.identity.ownerKey,
    projectId: AISTORY_PROJECT_ID,
    externalProjectId: input.externalProjectId,
    factoryRequestId: input.requestId,
    payloadHash: factoryProvisionPayloadHash(input),
  });
  assert.equal(restartSeeded.kind, "created");
  const restartGetFetch = recordingProjectFetch();
  const restartGetResult = assertReady(
    await new ParkComfyProjectProvisioner({
      store: restartPendingStore,
      port: newClient(restarted.origin, restartGetFetch.fetchImpl),
    }).ensure(evidence),
  );
  assert.equal(restartGetFetch.stats.posts, 0);
  assert.equal(restartGetFetch.stats.gets, 1);
  assert.equal(
    restartGetResult.receipt.projectId,
    firstResult.receipt.projectId,
  );
  assert.equal(
    restartGetResult.receipt.requestId,
    firstResult.receipt.requestId,
  );
  assert.deepEqual(restartGetResult.mapping, firstResult.mapping);

  const afterRestartStatus =
    await restarted.command<ProvisionStatus>("provision_status");
  assert.equal(afterRestartStatus.projects, 1);
  assert.equal(afterRestartStatus.bindings, 1);
  assert.equal(afterRestartStatus.requests, 1);
  assert.deepEqual(afterRestartStatus.records[0], finalStatus.records[0]);
  assert.deepEqual(await restarted.counters(), {
    keyframe: 0,
    video: 0,
    compose: 0,
  });
  check("app-process-restart-same-data-root-get-only-same-request-mapping");

  // -------------------------------------------------------------------------
  // 8. No token/path secret in the public results or the printed evidence.
  // -------------------------------------------------------------------------
  const publicEvidence = JSON.stringify([
    publicResult,
    firstResult.mapping,
    pendingResult.mapping,
    reopenedResult.mapping,
    restartPinnedResult.mapping,
    restartGetResult.mapping,
    finalStatus,
    restartedStatus,
  ]);
  for (const secret of [TOKEN, dataRoot, PACKAGE_ROOT, testRoot]) {
    assert.equal(
      publicEvidence.includes(secret),
      false,
      `evidence leaked a secret of length ${secret.length}`,
    );
  }
  check("no-token-or-path-in-evidence");

  const uniqueChecks = [...new Set(checks)];
  const logLines = [
    `frozen package: ${path.basename(PACKAGE_ROOT)} (argument/env selected)`,
    `python child processes: 2 (first pid=${firstPid}, restart pid=${restarted.pid})`,
    `PASS park-comfy project provision real HTTP: ${uniqueChecks.length} checks`,
    `checks: ${uniqueChecks.join(", ")}`,
  ];
  for (const line of logLines) {
    assert.equal(line.includes(TOKEN), false, "printed evidence leaked the token");
    console.log(line);
  }
} catch (error) {
  console.error(
    sanitizeDiagnostics(
      error instanceof Error ? `${error.stack ?? error.message}` : String(error),
      [TOKEN],
    ),
  );
  for (const session of [first, restarted]) {
    if (session === undefined) continue;
    const diagnostics = sanitizeDiagnostics(await session.diagnostics(), [TOKEN]);
    if (diagnostics.trim()) console.error(diagnostics);
  }
  process.exitCode = 1;
} finally {
  if (first !== undefined) firstExitCode = await first.stop();
  const restartExit =
    restarted === undefined ? "not-started" : String(await restarted.stop());
  console.log(
    `fixture child exit codes: first=${firstExitCode ?? "not-started"} restart=${restartExit}`,
  );
  await safeRemoveTree(testRoot);
  // Give the OS a brief moment to release the SQLite files before exit.
  await sleep(50);
  try {
    await access(testRoot);
    console.log("WARNING: temp root still present");
  } catch {
    // Clean as required.
  }
}
