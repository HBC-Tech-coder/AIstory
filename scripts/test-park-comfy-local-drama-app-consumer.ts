/**
 * Real cross-process consumer acceptance for the frozen combined LocalDrama App.
 *
 * It launches the actual extracted `candidate/server.App` + `handler_for(app)`
 * (from `runs/factory-local-drama-app-r1-consumer`) on `127.0.0.1:0` in a
 * second Python process with a fresh temp data root and an explicit synthetic
 * private service config, then drives it only through the AIstory-owned HTTP
 * clients and the existing park-comfy service.
 *
 * Fixture boundaries are explicit and labelled:
 * - the package's own CPU media `FixtureRuntime` produces the tiny MP4s;
 * - one server-side fixture approval (`app.drama.approve`) is performed only
 *   for the CPU media portion, after the import already proved
 *   `needs_confirmation` with zero generation;
 * - an explicit capability override is used only to bypass AIstory's own
 *   truthful "approval relay missing" start gate for the CPU media run; the
 *   production-shaped wiring is separately proven to stay blocked.
 *
 * No GPU, Comfy endpoint, public network, paid call, deployment or commit is
 * involved. The factory service is default-off outside this test.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { openSync } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";

const PYTHON = "C:\\ComfyUI-V28\\python\\python.exe";
const PACKAGE_ROOT = path.join(
  process.cwd(),
  "runs",
  "factory-local-drama-app-r1-consumer",
);
const FIXTURE_SCRIPT = path.join(
  process.cwd(),
  "scripts",
  "fixtures",
  "local-drama-app-fixture-server.py",
);
const TOKEN = "svc-token-" + "c".repeat(40);
const WRONG_TOKEN = "wrong-token-" + "z".repeat(40);
const EXTERNAL_PROJECT = "ext-project-r1";
const SERVICE_MEMBER = "svc-fixture-consumer";
const PROJECT_TITLE = "fixture-consumer-project";
const AISTORY_PROJECT_ID = 7;
const EXPECTED_SHOT_IDS = ["s1", "s2", "s3"] as const;

const testRoot = path.resolve(
  process.cwd(),
  `.test-park-comfy-app-consumer-${process.pid}-${Date.now()}`,
);
assert.equal(testRoot.startsWith(path.resolve(process.cwd()) + path.sep), true);
await mkdir(testRoot, { recursive: true });
process.env.AISTORY_CACHE_DIR = path.join(testRoot, "cache");
process.env.AISTORY_PROJECT_ASSET_DIR = path.join(testRoot, "assets");
process.env.AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION = "local_development";

const {
  createLocalDramaR1HttpClient,
} = await import("../lib/localminidrama/park-comfy/localDramaR1");
const {
  LocalDramaImportError,
  createLocalDramaImportHttpClient,
} = await import("../lib/localminidrama/park-comfy/localDramaImport");
const {
  FileParkComfyRunRepository,
  InMemoryParkComfyImportJournal,
  ParkComfyRemoteRuntimeController,
  ParkComfyTrustedImportCoordinator,
  createLocalMiniDramaParkComfyRemoteService,
  createLocalProjectAssetAdopter,
  createParkComfySnapshotComposeVerifier,
  getLocalMiniDramaParkComfyService,
  parseParkComfyRemoteOperatorConfig,
} = await import("../lib/localminidrama/park-comfy");
const {
  findProjectAssetByJobId,
  getProjectAsset,
  listProjectAssets,
  saveProjectAssetIfAbsent,
} = await import("../lib/project-assets/repository");
const { cacheMediaBytes, readCachedMedia } = await import(
  "../lib/engine/mediaCache"
);
const projectAssetContentRoute = await import(
  "../lib/localminidrama/projectAssetContentRoute"
);
const {
  createSyntheticOwnerFixture,
} = await import("./fixtures/localminidrama-owner-fixtures");
const routeOwner = await createSyntheticOwnerFixture({
  file: path.join(testRoot, "owner-bindings.json"),
  projectIds: [AISTORY_PROJECT_ID],
});
const routeDeps = {
  requireUser: async () => routeOwner.auth,
  registry: routeOwner.registry,
} as const;

const checks: string[] = [];
function check(name: string): void {
  checks.push(name);
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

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

async function readJsonFile<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`;
  await writeFile(temp, JSON.stringify(value), "utf8");
  await rename(temp, file);
}

async function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(25);
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError === undefined ? "" : `: ${String(lastError)}`}`,
  );
}

async function safeRemoveTree(target: string): Promise<void> {
  try {
    await rm(target, { recursive: true, force: true });
  } catch {
    // The package release catalog can create an owner-only blob directory on
    // Windows; task-owned temp cleanup must not mask the real test result.
  }
}

// ---------------------------------------------------------------------------
// Synthetic 1x1 PNG fixtures (real PNG bytes, distinct colors per shot)
// ---------------------------------------------------------------------------
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & (0 - (crc & 1)));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length, 0);
  output.write(type, 4, "ascii");
  Buffer.from(data).copy(output, 8);
  output.writeUInt32BE(crc32(output.subarray(4, 8 + data.length)), 8 + data.length);
  return output;
}

function makePng(red: number, green: number, blue: number): Uint8Array {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const scanline = Buffer.from([0, red, green, blue]);
  return new Uint8Array(
    Buffer.concat([
      signature,
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", deflateSync(scanline)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

const PNG_FIXTURES = [
  makePng(220, 40, 40),
  makePng(40, 200, 70),
  makePng(50, 80, 220),
];

// ---------------------------------------------------------------------------
// Second-process fixture App
// ---------------------------------------------------------------------------
const fixtureRoot = path.join(testRoot, "fixture-app");
await mkdir(fixtureRoot, { recursive: true });
const settingsFile = path.join(testRoot, "fixture-settings.json");
const readyFile = path.join(testRoot, "fixture-ready.json");
const errorFile = path.join(testRoot, "fixture-error.json");
const statusFile = path.join(testRoot, "fixture-status.json");
const commandFile = path.join(testRoot, "fixture-command.json");
const commandResultFile = path.join(testRoot, "fixture-command-result.json");
const stopFile = path.join(testRoot, "fixture-stop");
const countersFile = path.join(testRoot, "fixture-counters.json");

await writeJsonAtomic(settingsFile, {
  packageRoot: PACKAGE_ROOT,
  dataRoot: fixtureRoot,
  token: TOKEN,
  serviceMember: SERVICE_MEMBER,
  projectTitle: PROJECT_TITLE,
  externalProjectId: EXTERNAL_PROJECT,
  videoRecipe: { id: "minimax-h3-i2v-local", version: "1" },
  composeRecipe: { id: "ffmpeg-compose-local", version: "1" },
  videoDelaySeconds: 1.0,
  readyFile,
  errorFile,
  statusFile,
  commandFile,
  commandResultFile,
  stopFile,
  countersFile,
});

const fixtureLogFile = path.join(testRoot, "fixture-process.log");
const fixtureLogFd = openSync(fixtureLogFile, "a");
let childExitCode: number | null = null;
const spawnedProcesses: string[] = [];
const fixtureChild = spawn(PYTHON, ["-B", FIXTURE_SCRIPT, settingsFile], {
  cwd: process.cwd(),
  stdio: ["ignore", fixtureLogFd, fixtureLogFd],
  windowsHide: true,
  env: { ...process.env },
});
spawnedProcesses.push(`python-fixture(pid=${fixtureChild.pid ?? "unknown"})`);
fixtureChild.on("exit", (code) => {
  childExitCode = code ?? -1;
});
fixtureChild.on("error", (error) => {
  childExitCode = -1;
  void writeFile(
    errorFile,
    JSON.stringify({ error: `spawn failed: ${String(error)}` }),
    "utf8",
  ).catch(() => undefined);
});

async function readCounters(): Promise<{
  keyframe: number;
  video: number;
  compose: number;
}> {
  try {
    return await readJsonFile(countersFile);
  } catch {
    return { keyframe: 0, video: 0, compose: 0 };
  }
}

let commandSeq = 0;
async function fixtureCommand<T = unknown>(
  action: string,
  extra: Record<string, unknown> = {},
): Promise<T> {
  commandSeq += 1;
  const seq = commandSeq;
  await writeJsonAtomic(commandFile, { seq, action, ...extra });
  return waitFor(`fixture command ${action}`, 90_000, async () => {
    try {
      const payload = await readJsonFile<{
        seq: number;
        ok: boolean;
        result?: T;
        error?: string;
      }>(commandResultFile);
      if (payload.seq !== seq) return undefined;
      if (!payload.ok) throw new Error(`fixture ${action} failed: ${payload.error}`);
      return payload.result;
    } catch (error) {
      if (error instanceof Error && error.message.includes("failed")) throw error;
      return undefined;
    }
  });
}

let fixture: { port: number; origin: string; projectId: string; pid: number };

try {
  fixture = await waitFor("fixture App ready", 90_000, async () => {
    if (await fileExists(readyFile)) {
      return readJsonFile(readyFile);
    }
    if (await fileExists(errorFile)) {
      throw new Error(`fixture App failed: ${await readFile(errorFile, "utf8")}`);
    }
    if (childExitCode !== null) {
      throw new Error(`fixture App exited early with code ${childExitCode}`);
    }
    return undefined;
  });
} catch (error) {
  console.error(String(error));
  try {
    console.error(await readFile(fixtureLogFile, "utf8"));
  } catch {
    // no log
  }
  try {
    await writeFile(stopFile, "stop", "utf8");
  } catch {
    // best effort
  }
  fixtureChild.kill();
  await sleep(500);
  await safeRemoveTree(testRoot);
  process.exit(1);
}

const ORIGIN = fixture.origin;
const HOST_PROJECT_ID = String(fixture.projectId);
const auth = (): string => TOKEN;

const importClient = createLocalDramaImportHttpClient({
  endpoint: ORIGIN,
  auth,
});
const r1Client = createLocalDramaR1HttpClient({ endpoint: ORIGIN, auth });

function recordingPort(inner: typeof r1Client) {
  const stats = {
    capability: 0,
    prepare: 0,
    create: 0,
    createOperations: [] as string[],
    query: 0,
    artifact: 0,
    download: 0,
  };
  return {
    stats,
    port: {
      async capability() {
        stats.capability += 1;
        return inner.capability();
      },
      async prepareContext(input: { registrationId: string; sourceContextId: string }) {
        stats.prepare += 1;
        return inner.prepareContext(input);
      },
      async createRequest(input: {
        contextId: string;
        requestId: string;
        operation: "video" | "compose";
      }) {
        stats.create += 1;
        stats.createOperations.push(input.operation);
        return inner.createRequest(input);
      },
      async queryRequest(input: { contextId: string; requestId: string }) {
        stats.query += 1;
        return inner.queryRequest(input);
      },
      async getArtifact(input: { contextId: string; requestId: string }) {
        stats.artifact += 1;
        return inner.getArtifact(input);
      },
      async downloadContent(input: {
        contextId: string;
        requestId: string;
        metadata: Parameters<typeof inner.downloadContent>[0]["metadata"];
        range?: Parameters<typeof inner.downloadContent>[0]["range"];
      }) {
        stats.download += 1;
        return inner.downloadContent(input);
      },
    },
  };
}

const fixtureRunFile = path.join(testRoot, "fixture-runs.json");
const importJournalFile = path.join(testRoot, "fixture-imports.json");

const operatorConfig = parseParkComfyRemoteOperatorConfig({
  schemaVersion: 1,
  endpoint: ORIGIN,
  tokenEnv: "PARK_COMFY_CONSUMER_TOKEN",
  recipe: {
    id: "minimax-h3-i2v-local",
    version: "1",
    available: true,
    modelHashes: {},
  },
  projectMapping: {
    externalProjectId: EXTERNAL_PROJECT,
    projectId: AISTORY_PROJECT_ID,
    serviceMemberId: SERVICE_MEMBER,
    mappingRevision: 1,
    hostProjectId: HOST_PROJECT_ID,
  },
  importJournalFile,
});

const projectContext = {
  state: "ready" as const,
  project: {
    id: AISTORY_PROJECT_ID,
    title: "AIstory park-comfy consumer fixture",
    status: "draft",
    genre: "interactive",
    style: "cinematic",
    episodeCount: 1,
    updatedAt: "2026-11-21T00:00:00.000Z",
  },
  counts: {
    characters: 0,
    scenes: 3,
    props: 0,
    tasks: 0,
    media: 0,
    images: 0,
    videos: 0,
  },
  activeTasks: [],
  lastUpdatedAt: "2026-11-21T00:00:00.000Z",
  warnings: [],
  checkedAt: "2026-11-21T00:00:00.000Z",
};

/**
 * Explicitly labelled server-side fixture authority for the CPU media portion.
 * It does not create a Park project or member; it only names the existing test
 * project/shot identity. Production uses the server-only shot manifest.
 */
const fixtureAuthority = {
  async resolve() {
    return {
      outcome: "ready" as const,
      projectContext,
      shots: EXPECTED_SHOT_IDS.map((shotId, index) => ({
        shotId,
        shotRevision: 1,
        order: index + 1,
        approved: true,
        referenceAssetIds: [],
      })),
      references: [],
    };
  },
};

const script = JSON.stringify({
  title: "consumer-fixture",
  role_list: [],
  storyboard_list: EXPECTED_SHOT_IDS.map((id, index) => ({
    id,
    duration: 2,
    scene: ["街", "屋", "路"][index],
    action: ["走", "坐", "看"][index],
    camera: ["中景", "近景", "远景"][index],
    emotion: "静",
    dialogue: "",
    roles: [],
  })),
});

const importRequest = {
  externalProjectId: EXTERNAL_PROJECT,
  requestId: `imp_consumer_${Date.now().toString(36)}`,
  sourceRevision: "rev-1",
  script,
  references: EXPECTED_SHOT_IDS.map((sourceShotId, index) => ({
    sourceShotId,
    filename: `ref-${sourceShotId}.png`,
    bytes: PNG_FIXTURES[index]!,
  })),
};

let fixtureStopped = false;
async function stopFixture(): Promise<void> {
  if (fixtureStopped) return;
  fixtureStopped = true;
  try {
    await writeFile(stopFile, "stop", "utf8");
  } catch {
    // best effort
  }
  const deadline = Date.now() + 15_000;
  while (childExitCode === null && Date.now() < deadline) {
    await sleep(50);
  }
  if (childExitCode === null) {
    fixtureChild.kill();
    await sleep(500);
  }
}

function fixtureCapability() {
  const blockers = [
    {
      code: "trusted_import_needs_confirmation" as const,
      message:
        "受信任导入状态为 needs_confirmation：必须完成真实参考评审；浏览器 approved=true 不是人工批准。",
    },
    {
      code: "approval_relay_not_configured" as const,
      message:
        "人工批准中继端点尚未接入；导入项目在真实评审与批准中继完成前不会开始生成。",
    },
  ];
  return {
    provider: "park-comfy" as const,
    providerLabel: "Park Comfy 本地",
    providerFamily: "local_comfy" as const,
    contract: "local-drama-r1" as const,
    available: true,
    checkedAt: new Date().toISOString(),
    cancelSupported: false as const,
    operations: ["video", "compose"] as const,
    availableOperations: ["video", "compose"] as const,
    artifactMode: "authenticated-bytes" as const,
    observeAdmittedAfterExpiry: true,
    video: { state: "ready" as const, blockers: [] },
    composition: { state: "ready" as const, blockers: [] },
    trustedImport: { state: "blocked" as const, blockers },
    blockers,
  };
}

try {
  // -------------------------------------------------------------------------
  // 1. Actual 3-PNG import: needs_confirmation, distinct contexts, zero gen.
  // -------------------------------------------------------------------------
  const coordinator = new ParkComfyTrustedImportCoordinator(importRequest, {
    port: importClient,
    hostProjectId: HOST_PROJECT_ID,
    journalFile: importJournalFile,
  });
  const projection = await coordinator.ensure();
  assert.equal(projection.status, "needs_confirmation");
  assert.equal(projection.approval, "needs_confirmation");
  assert.equal(projection.externalProjectId, EXTERNAL_PROJECT);
  assert.equal(projection.shots.length, 3);
  assert.deepEqual(
    projection.shots.map((shot) => shot.sourceShotId),
    [...EXPECTED_SHOT_IDS],
  );
  assert.equal(projection.shots.every((shot) => shot.approval === "needs_confirmation"), true);
  const sourceContextIds = projection.shots.map((shot) => shot.sourceContextId);
  const hostShotIds = projection.shots.map((shot) => shot.hostShotId);
  assert.equal(new Set(sourceContextIds).size, 3);
  assert.equal(new Set(hostShotIds).size, 3);
  assert.ok(projection.composeSourceContextId);
  assert.equal(sourceContextIds.includes(projection.composeSourceContextId!), false);
  assert.ok(projection.productionId);
  const beforeApprovalCounters = await readCounters();
  assert.deepEqual(beforeApprovalCounters, {
    keyframe: 0,
    video: 0,
    compose: 0,
  });
  const fixtureStatusBefore = await fixtureCommand<{
    counters: { keyframe: number; video: number; compose: number };
    production: {
      revision: number;
      status: string;
      shots: Array<{ id: string; keyframeApproved: boolean; videoStatus: string }>;
    };
  }>("status", { productionId: projection.productionId });
  assert.deepEqual(fixtureStatusBefore.counters, beforeApprovalCounters);
  assert.equal(
    fixtureStatusBefore.production.shots.every((shot) => shot.keyframeApproved === false),
    true,
  );
  assert.equal(
    fixtureStatusBefore.production.shots.every((shot) => shot.videoStatus === "idle"),
    true,
  );
  check("actual-3-png-import-needs-confirmation-distinct-contexts-zero-generation");

  // -------------------------------------------------------------------------
  // 2. Revoked mapping and wrong token fail closed (still zero generation).
  // -------------------------------------------------------------------------
  await fixtureCommand("revoke_mapping");
  await assert.rejects(
    () => importClient.getImport(projection.importId),
    (error) =>
      error instanceof LocalDramaImportError &&
      error.code === "context_denied" &&
      error.status === 403,
  );
  await assert.rejects(
    () =>
      r1Client.prepareContext({
        registrationId: `revoked_probe_${Date.now().toString(36)}`,
        sourceContextId: projection.shots[0]!.sourceContextId,
      }),
    (error) => (error as { code?: string }).code === "context_denied",
  );
  await fixtureCommand("enable_mapping");

  const wrongImportClient = createLocalDramaImportHttpClient({
    endpoint: ORIGIN,
    auth: () => WRONG_TOKEN,
  });
  await assert.rejects(
    () => wrongImportClient.getImport(projection.importId),
    (error) =>
      error instanceof LocalDramaImportError &&
      error.code === "unauthenticated" &&
      error.status === 401,
  );
  const wrongR1Client = createLocalDramaR1HttpClient({
    endpoint: ORIGIN,
    auth: () => WRONG_TOKEN,
  });
  await assert.rejects(
    () => wrongR1Client.capability(),
    (error) => (error as { code?: string }).code === "unauthenticated",
  );
  assert.deepEqual(await readCounters(), beforeApprovalCounters);
  check("revoked-mapping-wrong-token-no-generation-no-token-leak");

  // -------------------------------------------------------------------------
  // 3. Same stable identity with changed revision/script/reference conflicts.
  // -------------------------------------------------------------------------
  const changedRevision = new ParkComfyTrustedImportCoordinator(
    { ...importRequest, sourceRevision: "rev-2" },
    {
      port: importClient,
      hostProjectId: HOST_PROJECT_ID,
      journalFile: importJournalFile,
    },
  );
  await assert.rejects(
    () => changedRevision.ensure(),
    (error) =>
      error instanceof LocalDramaImportError && error.code === "import_conflict",
  );
  const changedReference = new ParkComfyTrustedImportCoordinator(
    {
      ...importRequest,
      references: importRequest.references.map((reference, index) =>
        index === 0
          ? { ...reference, bytes: makePng(1, 2, 3) }
          : reference,
      ),
    },
    {
      port: importClient,
      hostProjectId: HOST_PROJECT_ID,
      journalFile: importJournalFile,
    },
  );
  await assert.rejects(
    () => changedReference.ensure(),
    (error) =>
      error instanceof LocalDramaImportError && error.code === "import_conflict",
  );
  // Without a durable journal entry the actual host enforces the same
  // conflict; the explicit in-memory journal is the test-only injection.
  const hostConflict = new ParkComfyTrustedImportCoordinator(
    { ...importRequest, sourceRevision: "rev-3" },
    {
      port: importClient,
      hostProjectId: HOST_PROJECT_ID,
      journal: new InMemoryParkComfyImportJournal(),
    },
  );
  await assert.rejects(
    () => hostConflict.ensure(),
    (error) => error instanceof LocalDramaImportError && error.code === "conflict",
  );
  assert.deepEqual(await readCounters(), beforeApprovalCounters);
  check("changed-source-revision-script-reference-conflicts-before-generation");

  // -------------------------------------------------------------------------
  // 4. Labelled server-side fixture approval for the CPU media portion only.
  // -------------------------------------------------------------------------
  await fixtureCommand("approve_all", { productionId: projection.productionId });
  assert.deepEqual(await readCounters(), beforeApprovalCounters);
  const approvedStatus = await fixtureCommand<{
    production: {
      shots: Array<{ keyframeApproved: boolean }>;
    };
  }>("status", { productionId: projection.productionId });
  assert.equal(
    approvedStatus.production.shots.every((shot) => shot.keyframeApproved === true),
    true,
  );

  // Production-shaped wiring stays blocked for the newly imported project.
  const productionShaped = await createLocalMiniDramaParkComfyRemoteService({
    repository: new FileParkComfyRunRepository(fixtureRunFile),
    authority: fixtureAuthority,
    config: operatorConfig,
    projection,
    importPort: importClient,
    r1Port: r1Client,
    artifactAdoption: createLocalProjectAssetAdopter(),
    verifyOperatorScope: (mapping) => {
      assert.equal(mapping.projectId, AISTORY_PROJECT_ID);
      assert.equal(mapping.serviceMemberId, SERVICE_MEMBER);
      assert.equal(mapping.hostProjectId, HOST_PROJECT_ID);
    },
  });
  const productionCapability = await productionShaped.service.getCapability();
  assert.equal(productionCapability.available, false);
  assert.equal(productionCapability.video.state, "ready");
  assert.equal(productionCapability.trustedImport.state, "blocked");
  const productionCodes = new Set(
    productionCapability.blockers.map((blocker) => blocker.code),
  );
  assert.ok(productionCodes.has("trusted_import_needs_confirmation"));
  assert.ok(productionCodes.has("approval_relay_not_configured"));
  const productionStart = await productionShaped.service.start({
    projectId: AISTORY_PROJECT_ID,
  });
  assert.equal(productionStart.ok, false);
  if (productionStart.ok) throw new Error("unreachable");
  assert.equal(productionStart.code, "provider_unavailable");
  assert.deepEqual(await readCounters(), beforeApprovalCounters);
  check("production-shaped-start-blocked-until-approval-relay-wired");

  // -------------------------------------------------------------------------
  // 4b. Explicit operator mount (env-selected private config + trusted plan).
  //     Real ProjectAsset references, a real import through the frozen App, a
  //     restart reconciliation and the actual API route surface.
  // -------------------------------------------------------------------------
  const operatorRoot = path.join(testRoot, "operator-mount");
  await mkdir(operatorRoot, { recursive: true });
  const operatorConfigFile = path.join(operatorRoot, "operator.json");
  const trustedPlanFile = path.join(operatorRoot, "trusted-plan.json");
  const operatorJournalFile = path.join(operatorRoot, "imports.json");
  const operatorRunsFile = path.join(operatorRoot, "runs.json");
  const operatorTokenEnv = "PARK_COMFY_CONSUMER_TOKEN";
  const planRequestId = `impplan_${Date.now().toString(36)}`;

  const referenceAssets: Array<{ assetId: string; sha256: string }> = [];
  for (let index = 0; index < EXPECTED_SHOT_IDS.length; index += 1) {
    const png = PNG_FIXTURES[index]!;
    const digest = sha256Bytes(png);
    const cached = await cacheMediaBytes(png, "image/png");
    const assetId = randomUUID();
    const nowIso = new Date().toISOString();
    await saveProjectAssetIfAbsent({
      id: assetId,
      projectId: AISTORY_PROJECT_ID,
      jobId: `fixture-plan-reference-${index}`,
      provider: "park-comfy",
      modality: "image",
      status: "ready",
      name: `fixture plan reference ${index + 1}`,
      url: cached.url,
      contentHash: digest,
      contentType: "image/png",
      bytes: png.length,
      orientation: "square",
      provenance: {
        source: "aistory-park-comfy",
        runId: `fixture-plan-reference-${index}`,
        shotId: null,
        requestId: planRequestId,
      },
      generatedAt: nowIso,
      createdAt: nowIso,
    });
    referenceAssets.push({ assetId, sha256: digest });
  }
  assert.equal(referenceAssets.length, 3);
  // The three seeded image references are project-scoped ProjectAssets too, so
  // later adoption-count assertions account for them explicitly.
  const planReferenceAssetCount = referenceAssets.length;

  await writeJsonAtomic(operatorConfigFile, {
    schemaVersion: 1,
    endpoint: ORIGIN,
    tokenEnv: operatorTokenEnv,
    recipe: { id: "minimax-h3-i2v-local", version: "1", available: true },
    projectMapping: {
      externalProjectId: EXTERNAL_PROJECT,
      projectId: AISTORY_PROJECT_ID,
      serviceMemberId: SERVICE_MEMBER,
      mappingRevision: 1,
      hostProjectId: HOST_PROJECT_ID,
    },
    importJournalFile: operatorJournalFile,
  });
  await writeJsonAtomic(trustedPlanFile, {
    schemaVersion: 1,
    projectId: AISTORY_PROJECT_ID,
    externalProjectId: EXTERNAL_PROJECT,
    requestId: planRequestId,
    sourceRevision: "rev-plan-1",
    script,
    shots: EXPECTED_SHOT_IDS.map((sourceShotId, index) => ({
      sourceShotId,
      referenceProjectAssetId: referenceAssets[index]!.assetId,
      expectedSha256: referenceAssets[index]!.sha256,
    })),
  });

  const operatorEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: operatorConfigFile,
    AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE: trustedPlanFile,
    AISTORY_PARK_COMFY_RUNS_FILE: operatorRunsFile,
    AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION: "local_development",
    [operatorTokenEnv]: TOKEN,
  };

  function recordingImportPort(inner: typeof importClient) {
    const stats = {
      createUpload: 0,
      uploadChunk: 0,
      completeUpload: 0,
      createImport: 0,
      getImport: 0,
    };
    return {
      stats,
      port: {
        async createUpload(input: Parameters<typeof inner.createUpload>[0]) {
          stats.createUpload += 1;
          return inner.createUpload(input);
        },
        async getUpload(uploadId: string) {
          return inner.getUpload(uploadId);
        },
        async uploadChunk(input: Parameters<typeof inner.uploadChunk>[0]) {
          stats.uploadChunk += 1;
          return inner.uploadChunk(input);
        },
        async completeUpload(uploadId: string) {
          stats.completeUpload += 1;
          return inner.completeUpload(uploadId);
        },
        async createImport(input: Parameters<typeof inner.createImport>[0]) {
          stats.createImport += 1;
          return inner.createImport(input);
        },
        async getImport(importId: string) {
          stats.getImport += 1;
          return inner.getImport(importId);
        },
        async getSnapshot(contextId: string) {
          return inner.getSnapshot(contextId);
        },
      },
    };
  }

  const mountedImports = recordingImportPort(importClient);
  const mountedR1 = recordingPort(r1Client);
  const operatorController = new ParkComfyRemoteRuntimeController({
    env: operatorEnv,
    importPort: mountedImports.port as never,
    r1Port: mountedR1.port as unknown as typeof r1Client,
    createRepository: () => new FileParkComfyRunRepository(operatorRunsFile),
    createAuthority: () => fixtureAuthority,
  });
  const assetsBeforePlanImport = (await listProjectAssets(AISTORY_PROJECT_ID)).total;
  assert.equal(assetsBeforePlanImport, 3);

  const planStatusBefore = await operatorController.getPublicImportStatus(
    AISTORY_PROJECT_ID,
  );
  assert.equal(planStatusBefore.state, "not_started");
  assert.equal(planStatusBefore.configured, true);
  assert.equal(planStatusBefore.available, true);
  assert.equal(planStatusBefore.shotCount, 3);
  assert.equal(planStatusBefore.sourceRevisionLabel, "rev-plan-1");
  assert.equal(mountedImports.stats.createUpload, 0);
  assert.equal(mountedImports.stats.createImport, 0);
  assert.equal(mountedImports.stats.getImport, 0);
  assert.deepEqual(await readCounters(), beforeApprovalCounters);

  const foreignProject = await operatorController.importSelectedProject({
    projectId: AISTORY_PROJECT_ID + 3,
  });
  assert.equal(foreignProject.ok, false);
  if (foreignProject.ok) throw new Error("unreachable");
  assert.equal(foreignProject.status, 409);
  assert.equal(mountedImports.stats.createUpload, 0);
  assert.equal(mountedImports.stats.createImport, 0);
  assert.equal(mountedImports.stats.getImport, 0);
  assert.equal(
    (await listProjectAssets(AISTORY_PROJECT_ID)).total,
    assetsBeforePlanImport,
  );
  check("explicit-plan-foreign-project-zero-import-and-no-asset-reuse");

  const planImport = await operatorController.importSelectedProject({
    projectId: AISTORY_PROJECT_ID,
  });
  assert.equal(planImport.ok, true);
  if (!planImport.ok) throw new Error("unreachable");
  assert.equal(planImport.data.state, "needs_confirmation");
  assert.equal(planImport.data.shotCount, 3);
  assert.equal(planImport.data.configured, true);
  assert.equal(mountedImports.stats.createUpload, 3);
  assert.equal(mountedImports.stats.createImport, 1);
  assert.equal(mountedImports.stats.getImport, 0);
  assert.deepEqual(await readCounters(), beforeApprovalCounters);
  const planImportDto = JSON.stringify(planImport.data);
  const planSecrets = [
    TOKEN,
    ORIGIN,
    HOST_PROJECT_ID,
    operatorRoot,
    operatorConfigFile,
    trustedPlanFile,
    operatorRunsFile,
    ...referenceAssets.map((reference) => reference.assetId),
    "importId",
    "productionId",
    "sourceContextId",
    "mediaId",
    "hostProjectId",
    "draftId",
  ].filter((secret) => secret.length >= 8);
  for (const secret of planSecrets) {
    assert.equal(
      planImportDto.includes(secret),
      false,
      `plan import DTO leaked ${secret.slice(0, 24)}`,
    );
  }
  const planReplay = await operatorController.importSelectedProject({
    projectId: AISTORY_PROJECT_ID,
  });
  assert.equal(planReplay.ok, true);
  assert.equal(mountedImports.stats.createImport, 1);
  assert.equal(mountedImports.stats.createUpload, 3);
  check("explicit-post-import-through-frozen-app-needs-confirmation-idempotent");

  // Process-restart shape: a fresh controller reloads the durable journal and
  // reconciles with GET only, so no upload/import is duplicated.
  const restartedImports = recordingImportPort(importClient);
  const restartedController = new ParkComfyRemoteRuntimeController({
    env: operatorEnv,
    importPort: restartedImports.port as never,
    r1Port: recordingPort(r1Client).port as unknown as typeof r1Client,
    createRepository: () =>
      new FileParkComfyRunRepository(path.join(operatorRoot, "restarted-runs.json")),
    createAuthority: () => fixtureAuthority,
  });
  const restartedStatusBefore = await restartedController.getPublicImportStatus(
    AISTORY_PROJECT_ID,
  );
  assert.equal(restartedStatusBefore.state, "not_started");
  assert.equal(restartedStatusBefore.available, true);
  assert.equal(restartedImports.stats.getImport, 0);
  const restartedImport = await restartedController.importSelectedProject({
    projectId: AISTORY_PROJECT_ID,
  });
  assert.equal(restartedImport.ok, true);
  if (!restartedImport.ok) throw new Error("unreachable");
  assert.equal(restartedImport.data.state, "needs_confirmation");
  assert.equal(restartedImport.data.shotCount, 3);
  assert.equal(restartedImports.stats.createImport, 0);
  assert.equal(restartedImports.stats.createUpload, 0);
  assert.equal(restartedImports.stats.getImport, 1);
  assert.deepEqual(await readCounters(), beforeApprovalCounters);
  assert.equal(
    (await listProjectAssets(AISTORY_PROJECT_ID)).total,
    assetsBeforePlanImport,
  );
  check("restart-reconciles-journal-without-duplicate-upload-import");

  // Actual API surface: GET/page load is read-only, only the explicit loopback
  // mutation imports, and the run POST stays blocked with zero generation.
  process.env.AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE = operatorConfigFile;
  process.env.AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE = trustedPlanFile;
  process.env.AISTORY_PARK_COMFY_RUNS_FILE = operatorRunsFile;
  process.env[operatorTokenEnv] = TOKEN;
  const remoteImportsRoute = await import(
    "../lib/localminidrama/park-comfy/importsRoute"
  );
  const remoteRunsRoute = await import(
    "../lib/localminidrama/park-comfy/runsRoute"
  );
  const remoteCapabilityRoute = await import(
    "../lib/localminidrama/park-comfy/capabilityRoute"
  );
  const loopbackJsonHeaders = {
    host: "127.0.0.1:4200",
    origin: "http://127.0.0.1:4200",
    "content-type": "application/json",
  };
  const importsUrl =
    "http://127.0.0.1:4200/api/localminidrama/park-comfy/imports";
  const remoteStatusResponse = await remoteImportsRoute.handleParkComfyImportsGet(
    new Request(`${importsUrl}?projectId=${AISTORY_PROJECT_ID}`, {
      headers: { host: "127.0.0.1:4200" },
    }),
    routeDeps,
  );
  assert.equal(remoteStatusResponse.status, 200);
  const remoteStatusBody = (await remoteStatusResponse.json()) as {
    ok: boolean;
    data: { state: string; available: boolean; shotCount: number };
  };
  assert.equal(remoteStatusBody.ok, true);
  assert.equal(remoteStatusBody.data.state, "not_started");
  assert.equal(remoteStatusBody.data.available, true);
  assert.equal(remoteStatusBody.data.shotCount, 3);
  assert.deepEqual(await readCounters(), beforeApprovalCounters);

  const remoteWithoutOrigin = await remoteImportsRoute.handleParkComfyImportsPost(
    new Request(importsUrl, {
      method: "POST",
      headers: { host: "127.0.0.1:4200", "content-type": "application/json" },
      body: JSON.stringify({ projectId: AISTORY_PROJECT_ID }),
    }),
    routeDeps,
  );
  assert.equal(remoteWithoutOrigin.status, 403);
  const remoteWithApproved = await remoteImportsRoute.handleParkComfyImportsPost(
    new Request(importsUrl, {
      method: "POST",
      headers: loopbackJsonHeaders,
      body: JSON.stringify({ projectId: AISTORY_PROJECT_ID, approved: true }),
    }),
    routeDeps,
  );
  assert.equal(remoteWithApproved.status, 400);
  assert.deepEqual(await readCounters(), beforeApprovalCounters);

  const remoteImportResponse = await remoteImportsRoute.handleParkComfyImportsPost(
    new Request(importsUrl, {
      method: "POST",
      headers: loopbackJsonHeaders,
      body: JSON.stringify({ projectId: AISTORY_PROJECT_ID }),
    }),
    routeDeps,
  );
  assert.equal(remoteImportResponse.status, 200);
  const remoteImportBody = (await remoteImportResponse.json()) as {
    ok: boolean;
    data: { state: string; shotCount: number; available: boolean };
  };
  assert.equal(remoteImportBody.ok, true);
  assert.equal(remoteImportBody.data.state, "needs_confirmation");
  assert.equal(remoteImportBody.data.shotCount, 3);
  assert.equal(remoteImportBody.data.available, true);

  const remoteCapabilityResponse = await remoteCapabilityRoute.handleParkComfyCapabilityGet(
    new Request("http://127.0.0.1:4200/api/localminidrama/park-comfy/capability", {
      headers: { host: "127.0.0.1:4200" },
    }),
    routeDeps,
  );
  assert.equal(remoteCapabilityResponse.status, 200);
  const remoteCapabilityBody = (await remoteCapabilityResponse.json()) as {
    ok: boolean;
    data: {
      available: boolean;
      blockers: Array<{ code: string }>;
      trustedImport: { state: string };
    };
  };
  assert.equal(remoteCapabilityBody.data.available, false);
  assert.equal(remoteCapabilityBody.data.trustedImport.state, "blocked");
  assert.equal(
    remoteCapabilityBody.data.blockers.some(
      (blocker) => blocker.code === "review_required",
    ),
    true,
  );
  const remoteStartResponse = await remoteRunsRoute.handleParkComfyRunsPost(
    new Request("http://127.0.0.1:4200/api/localminidrama/park-comfy/runs", {
      method: "POST",
      headers: loopbackJsonHeaders,
      body: JSON.stringify({ projectId: AISTORY_PROJECT_ID }),
    }),
    routeDeps,
  );
  assert.equal(remoteStartResponse.status, 503);
  const remoteStartBody = (await remoteStartResponse.json()) as {
    ok: boolean;
    code: string;
    blockers: Array<{ code: string }>;
  };
  assert.equal(remoteStartBody.ok, false);
  assert.equal(remoteStartBody.code, "provider_unavailable");
  assert.equal(
    remoteStartBody.blockers.some(
      (blocker) => blocker.code === "review_required",
    ),
    true,
  );
  assert.deepEqual(await readCounters(), beforeApprovalCounters);
  assert.equal((await readCounters()).compose, 0);
  delete process.env.AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE;
  delete process.env.AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE;
  delete process.env.AISTORY_PARK_COMFY_RUNS_FILE;
  delete process.env[operatorTokenEnv];
  check("api-get-read-only-explicit-post-needs-confirmation-start-blocked-zero-video");

  // -------------------------------------------------------------------------
  // 5. Real CPU media run through the actual AIstory service over HTTP.
  // -------------------------------------------------------------------------
  const recorded = recordingPort(r1Client);
  const wiring = await createLocalMiniDramaParkComfyRemoteService({
    repository: new FileParkComfyRunRepository(fixtureRunFile),
    authority: fixtureAuthority,
    config: operatorConfig,
    projection,
    importPort: importClient,
    r1Port: recorded.port as unknown as typeof r1Client,
    artifactAdoption: createLocalProjectAssetAdopter(),
    capability: fixtureCapability,
  });
  const started = await wiring.service.start({
    projectId: AISTORY_PROJECT_ID,
    idempotencyKey: `idem-consumer-${Date.now().toString(36)}`,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  if (!started.ok) throw new Error("unreachable");
  const runId = started.data.runId;

  const adoptedRun = await waitFor(
    "all three CPU MP4 results adopted",
    180_000,
    async () => {
      const resumed = await wiring.service.resume(runId);
      if (!resumed.ok) throw new Error(`resume failed: ${resumed.code}`);
      if (
        resumed.data.shots.length === 3 &&
        resumed.data.shots.every((shot) => shot.artifactState === "adopted")
      ) {
        return resumed.data;
      }
      return undefined;
    },
  );
  assert.equal(adoptedRun.status, "ready_to_compose");
  assert.equal(adoptedRun.shots.length, 3);
  for (const shot of adoptedRun.shots) {
    assert.equal(shot.artifactState, "adopted");
    assert.equal(shot.artifact?.adopted, true);
    assert.ok(shot.artifact?.adoptedAssetId);
    assert.equal(
      shot.artifact?.playbackUrl,
      `/api/localminidrama/projects/${AISTORY_PROJECT_ID}/assets/${shot.artifact?.adoptedAssetId}/content`,
    );
    assert.equal(
      shot.artifact?.downloadUrl,
      shot.artifact?.playbackUrl,
    );
  }
  const afterVideoCounters = await readCounters();
  assert.equal(afterVideoCounters.video, 3);
  assert.equal(afterVideoCounters.keyframe, 0);
  assert.equal(afterVideoCounters.compose, 0);
  assert.deepEqual(recorded.stats.createOperations, ["video", "video", "video"]);
  check("three-cpu-mp4-results-adopted-through-actual-service");

  // -------------------------------------------------------------------------
  // 5b. A different request project id cannot reuse this import/production,
  // even when a permissive test authority authorizes it.
  // -------------------------------------------------------------------------
  const FOREIGN_PROJECT_ID = AISTORY_PROJECT_ID + 1;
  const permissiveAuthority = {
    async resolve(input: { projectId: number }) {
      return {
        outcome: "ready" as const,
        projectContext: {
          ...projectContext,
          project: { ...projectContext.project, id: input.projectId },
        },
        shots: EXPECTED_SHOT_IDS.map((shotId, index) => ({
          shotId,
          shotRevision: 1,
          order: index + 1,
          approved: true,
          referenceAssetIds: [],
        })),
        references: [],
      };
    },
  };
  const foreignRecorded = recordingPort(r1Client);
  const foreignWiring = await createLocalMiniDramaParkComfyRemoteService({
    repository: new FileParkComfyRunRepository(
      path.join(testRoot, "foreign-project-runs.json"),
    ),
    authority: permissiveAuthority,
    config: operatorConfig,
    projection,
    importPort: importClient,
    r1Port: foreignRecorded.port as unknown as typeof r1Client,
    artifactAdoption: createLocalProjectAssetAdopter(),
    capability: fixtureCapability,
  });
  const foreignStart = await foreignWiring.service.start({
    projectId: FOREIGN_PROJECT_ID,
  });
  assert.equal(foreignStart.ok, false);
  if (foreignStart.ok) throw new Error("unreachable");
  assert.equal(foreignStart.code, "provider_unavailable");
  assert.equal(
    foreignStart.blockers.some(
      (blocker) => blocker.code === "host_identity_mismatch",
    ),
    true,
  );
  assert.equal(foreignRecorded.stats.prepare, 0);
  assert.equal(foreignRecorded.stats.create, 0);
  assert.equal(foreignRecorded.stats.query, 0);
  assert.equal(foreignRecorded.stats.artifact, 0);
  assert.equal(foreignRecorded.stats.download, 0);
  const foreignRuns = await foreignWiring.service.listRuns(FOREIGN_PROJECT_ID);
  assert.equal(foreignRuns.ok, true);
  if (!foreignRuns.ok) throw new Error("unreachable");
  assert.equal(foreignRuns.data.length, 1);
  assert.equal(foreignRuns.data[0]!.projectId, FOREIGN_PROJECT_ID);
  assert.equal(
    foreignRuns.data[0]!.shots.every(
      (shot) =>
        shot.requestState === "none" &&
        shot.artifactState === "none" &&
        shot.artifact === undefined,
    ),
    true,
  );
  assert.equal((await listProjectAssets(FOREIGN_PROJECT_ID)).total, 0);
  assert.equal(
    (await listProjectAssets(AISTORY_PROJECT_ID)).total,
    3 + planReferenceAssetCount,
  );
  assert.deepEqual(await readCounters(), afterVideoCounters);
  check("foreign-request-project-blocked-with-zero-host-requests-no-asset-reuse");

  // Persisted server-only identity (context/request/host binding) for byte reads.
  const persistedRepository = new FileParkComfyRunRepository(fixtureRunFile);
  await persistedRepository.open();
  const persisted = persistedRepository.read().runs[runId]!;
  assert.equal(persisted.shots.length, 3);
  const orderedPersisted = [...persisted.shots].sort(
    (left, right) => left.order - right.order,
  );
  const adoptedAssets = await listProjectAssets(AISTORY_PROJECT_ID);
  assert.equal(adoptedAssets.total, 3 + planReferenceAssetCount);
  const clipIdentities = [];
  for (const shot of orderedPersisted) {
    assert.ok(shot.context.contextId);
    assert.ok(shot.hostBinding);
    assert.ok(shot.artifact.projectAssetId);
    assert.ok(shot.artifact.contentSha256);
    clipIdentities.push({
      shotId: shot.shotId,
      hostShotId: shot.hostBinding!.hostShotId,
      contentSha256: shot.artifact.contentSha256!,
      projectAssetId: shot.artifact.projectAssetId!,
    });
    const asset = await getProjectAsset(
      AISTORY_PROJECT_ID,
      shot.artifact.projectAssetId!,
    );
    assert.ok(asset);
    assert.equal(asset!.provider, "park-comfy");
    assert.equal(asset!.modality, "video");
    assert.equal(asset!.status, "ready");
    assert.equal(asset!.contentType, "video/mp4");
    assert.equal(asset!.contentHash, shot.artifact.contentSha256);
    assert.equal(asset!.provenance.source, "aistory-park-comfy");
    assert.equal(
      await findProjectAssetByJobId(asset!.jobId).then((item) => item?.id),
      asset!.id,
    );
  }

  // Authenticated full bytes and Range through the actual r1 client.
  for (const shot of orderedPersisted) {
    const artifact = await r1Client.getArtifact({
      contextId: shot.context.contextId!,
      requestId: shot.request.requestId,
    });
    assert.equal(artifact.job.status, "succeeded");
    assert.equal(artifact.projectId, HOST_PROJECT_ID);
    assert.equal(artifact.productionId, projection.productionId);
    assert.equal(artifact.shotId, shot.hostBinding!.hostShotId);
    assert.equal(artifact.artifact.mime, "video/mp4");
    const full = await r1Client.downloadContent({
      contextId: shot.context.contextId!,
      requestId: shot.request.requestId,
      metadata: artifact.artifact,
    });
    assert.equal(full.status, 200);
    assert.equal(full.partial, false);
    assert.equal(full.sha256, artifact.artifact.sha256);
    assert.equal(full.sha256, shot.artifact.contentSha256);
    assert.equal(full.bytes.byteLength, artifact.artifact.bytes);
    const partial = await r1Client.downloadContent({
      contextId: shot.context.contextId!,
      requestId: shot.request.requestId,
      metadata: artifact.artifact,
      range: { start: 0, end: 9 },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.partial, true);
    assert.equal(partial.bytes.byteLength, 10);
    assert.equal(
      partial.contentRange,
      `bytes 0-9/${artifact.artifact.bytes}`,
    );
    assert.equal(partial.etagSha256, artifact.artifact.sha256);
    assert.deepEqual(
      Array.from(partial.bytes),
      Array.from(full.bytes.subarray(0, 10)),
    );
  }
  check("authenticated-full-bytes-and-range-over-real-http");

  // -------------------------------------------------------------------------
  // 6. Exact v2 frozen-snapshot compose verification (ordered host ids + SHA).
  // -------------------------------------------------------------------------
  const probeContext = await r1Client.prepareContext({
    registrationId: `fxcomposeprobe_${Date.now().toString(36)}`,
    sourceContextId: projection.composeSourceContextId!,
  });
  const frozenSnapshot = await importClient.getSnapshot(probeContext.contextId);
  assert.equal(frozenSnapshot.contract, "local-drama-context-snapshot-r2");
  assert.equal(frozenSnapshot.contextId, probeContext.contextId);
  assert.equal(frozenSnapshot.snapshotHash, probeContext.snapshotHash);
  assert.equal(frozenSnapshot.productionId, projection.productionId);
  assert.equal(frozenSnapshot.operation, "compose");
  assert.equal(frozenSnapshot.clips.length, 3);
  assert.deepEqual(
    frozenSnapshot.clips.map((clip) => clip.shotId),
    clipIdentities.map((clip) => clip.hostShotId),
  );
  assert.deepEqual(
    frozenSnapshot.clips.map((clip) => clip.sha256),
    clipIdentities.map((clip) => clip.contentSha256),
  );

  const verifier = createParkComfySnapshotComposeVerifier({
    source: { ensure: async () => projection },
    snapshots: importClient,
    projectId: AISTORY_PROJECT_ID,
    externalProjectId: EXTERNAL_PROJECT,
    hostProjectId: HOST_PROJECT_ID,
  });
  const verifyInput = {
    runId,
    projectId: AISTORY_PROJECT_ID,
    contextId: probeContext.contextId,
    snapshotHash: probeContext.snapshotHash,
    clips: clipIdentities,
  };
  assert.equal((await verifier.verify(verifyInput)).outcome, "ready");
  const diagnostics = verifier.snapshotDiagnostics(probeContext.contextId);
  assert.ok(diagnostics);
  assert.deepEqual(
    diagnostics!.clips.map((clip) => clip.mediaId),
    frozenSnapshot.clips.map((clip) => clip.mediaId),
  );

  const reordered = await verifier.verify({
    ...verifyInput,
    clips: [clipIdentities[1]!, clipIdentities[0]!, clipIdentities[2]!],
  });
  assert.equal(reordered.outcome, "blocked");
  assert.equal(
    reordered.outcome === "blocked" ? reordered.blocker.code : "",
    "compose_input_verification_failed",
  );
  const shaMismatch = await verifier.verify({
    ...verifyInput,
    clips: clipIdentities.map((clip, index) =>
      index === 1 ? { ...clip, contentSha256: "0".repeat(64) } : clip,
    ),
  });
  assert.equal(shaMismatch.outcome, "blocked");
  const missing = await verifier.verify({
    ...verifyInput,
    clips: [clipIdentities[0]!, clipIdentities[1]!],
  });
  assert.equal(missing.outcome, "blocked");
  const wrongHash = await verifier.verify({
    ...verifyInput,
    snapshotHash: "1".repeat(64),
  });
  assert.equal(wrongHash.outcome, "blocked");
  const verifierText = JSON.stringify([reordered, shaMismatch, missing, wrongHash]);
  for (const clip of frozenSnapshot.clips) {
    assert.equal(verifierText.includes(clip.mediaId), false);
  }
  assert.equal(recorded.stats.createOperations.includes("compose"), false);
  assert.equal((await readCounters()).compose, 0);
  check("v2-frozen-snapshot-reorder-sha-mismatch-zero-compose-submit");

  // -------------------------------------------------------------------------
  // 7. Positive compose, final MP4 adoption and controlled delivery.
  // -------------------------------------------------------------------------
  const composedRun = await waitFor(
    "final compose adoption",
    180_000,
    async () => {
      const result = await wiring.service.compose(runId);
      if (!result.ok) {
        if (result.code === "composition_blocked") return undefined;
        throw new Error(`compose failed: ${result.code} ${result.message}`);
      }
      return result.data.composition.state === "succeeded"
        ? result.data
        : undefined;
    },
  );
  assert.equal(composedRun.composition.state, "succeeded");
  assert.equal(composedRun.composition.artifact.adopted, true);
  const compositionAssetId =
    composedRun.composition.artifact.metadata?.adoptedAssetId;
  assert.ok(compositionAssetId);
  assert.equal(
    composedRun.composition.artifact.metadata?.playbackUrl,
    `/api/localminidrama/projects/${AISTORY_PROJECT_ID}/assets/${compositionAssetId}/content`,
  );
  const compositionAsset = await getProjectAsset(
    AISTORY_PROJECT_ID,
    compositionAssetId!,
  );
  assert.ok(compositionAsset);
  assert.equal(compositionAsset!.provider, "park-comfy");
  assert.equal(compositionAsset!.modality, "video");
  assert.equal(compositionAsset!.contentType, "video/mp4");
  assert.equal(compositionAsset!.provenance.shotId, null);
  assert.equal(
    (await listProjectAssets(AISTORY_PROJECT_ID)).total,
    4 + planReferenceAssetCount,
  );
  const composeCounters = await readCounters();
  assert.equal(composeCounters.compose, 1);
  assert.equal(composeCounters.video, 3);
  assert.equal(composeCounters.keyframe, 0);
  check("single-compose-operation-final-mp4-project-asset-adoption");

  async function controlledRoute(input: {
    projectId: number;
    assetId: string;
    method?: string;
    range?: string;
    host?: string;
  }): Promise<Response> {
    const headers: Record<string, string> = {
      host: input.host ?? new URL(ORIGIN).host,
    };
    if (input.range) headers.range = input.range;
    const request = new Request(
      `http://127.0.0.1:4200/api/localminidrama/projects/${input.projectId}/assets/${input.assetId}/content`,
      { method: input.method ?? "GET", headers },
    );
    return projectAssetContentRoute.handleLocalMiniDramaProjectAssetContent(
      request,
      String(input.projectId),
      input.assetId,
      routeDeps,
    );
  }

  async function assertControlledDelivery(assetId: string, expectedSha: string) {
    const asset = await getProjectAsset(AISTORY_PROJECT_ID, assetId);
    assert.ok(asset);
    const fileName = asset!.url.split("/").pop()!;
    const cached = await readCachedMedia(fileName);
    assert.ok(cached);
    assert.equal(sha256Bytes(cached!.body), expectedSha);
    const full = await controlledRoute({
      projectId: AISTORY_PROJECT_ID,
      assetId,
    });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "video/mp4");
    assert.equal(
      full.headers.get("content-length"),
      String(cached!.body.byteLength),
    );
    assert.equal(full.headers.get("etag"), `"sha256-${expectedSha}"`);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.deepEqual(
      Array.from(new Uint8Array(await full.arrayBuffer())),
      Array.from(cached!.body),
    );
    const range = await controlledRoute({
      projectId: AISTORY_PROJECT_ID,
      assetId,
      range: "bytes=0-15",
    });
    assert.equal(range.status, 206);
    assert.equal(
      range.headers.get("content-range"),
      `bytes 0-15/${cached!.body.byteLength}`,
    );
    assert.deepEqual(
      Array.from(new Uint8Array(await range.arrayBuffer())),
      Array.from(cached!.body.subarray(0, 16)),
    );
    const head = await controlledRoute({
      projectId: AISTORY_PROJECT_ID,
      assetId,
      method: "HEAD",
    });
    assert.equal(head.status, 200);
    assert.equal(
      head.headers.get("content-length"),
      String(cached!.body.byteLength),
    );
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const headerText = Array.from(full.headers.keys())
      .map((key) => `${key}: ${full.headers.get(key)}`)
      .join("\n");
    assert.equal(headerText.includes("aistory-cache"), false);
    assert.equal(headerText.includes(testRoot), false);
  }

  await assertControlledDelivery(
    adoptedRun.shots[0]!.artifact!.adoptedAssetId!,
    adoptedRun.shots[0]!.artifact!.sha256,
  );
  await assertControlledDelivery(
    compositionAssetId!,
    composedRun.composition.artifact.metadata!.sha256,
  );
  check("controlled-project-asset-route-200-206-head");

  // -------------------------------------------------------------------------
  // 8. Restart AIstory service/repository: stable request/asset recovery.
  // -------------------------------------------------------------------------
  const restartRecorded = recordingPort(r1Client);
  const restartedWiring = await createLocalMiniDramaParkComfyRemoteService({
    repository: new FileParkComfyRunRepository(fixtureRunFile),
    authority: fixtureAuthority,
    config: operatorConfig,
    projection,
    importPort: importClient,
    r1Port: restartRecorded.port as unknown as typeof r1Client,
    artifactAdoption: createLocalProjectAssetAdopter(),
    capability: fixtureCapability,
  });
  const restartedRun = await restartedWiring.service.getRun(runId);
  assert.equal(restartedRun.ok, true);
  if (!restartedRun.ok) throw new Error("unreachable");
  assert.equal(restartedRun.data.runId, runId);
  assert.deepEqual(
    restartedRun.data.shots.map((shot) => shot.artifact?.adoptedAssetId),
    adoptedRun.shots.map((shot) => shot.artifact?.adoptedAssetId),
  );
  assert.deepEqual(
    restartedRun.data.shots.map((shot) => shot.artifact?.playbackUrl),
    adoptedRun.shots.map((shot) => shot.artifact?.playbackUrl),
  );
  assert.equal(
    restartedRun.data.composition.artifact.metadata?.adoptedAssetId,
    compositionAssetId,
  );
  const resumedAfterRestart = await restartedWiring.service.resume(runId);
  assert.equal(resumedAfterRestart.ok, true);
  assert.equal(restartRecorded.stats.create, 0);
  assert.equal(restartRecorded.stats.prepare, 0);
  assert.equal(restartRecorded.stats.query, 0);
  assert.equal(restartRecorded.stats.download, 0);
  assert.deepEqual(await readCounters(), composeCounters);
  assert.equal(
    (await listProjectAssets(AISTORY_PROJECT_ID)).total,
    4 + planReferenceAssetCount,
  );
  check("restart-stable-request-asset-recovery-without-second-submit");

  // -------------------------------------------------------------------------
  // 9. No provider/path/token/host-id leak in public projections.
  // -------------------------------------------------------------------------
  const publicDto = JSON.stringify([adoptedRun, composedRun, restartedRun.data]);
  const capabilityDto = JSON.stringify(
    await restartedWiring.service.getCapability(),
  );
  const assetDto = JSON.stringify([
    compositionAsset,
    await getProjectAsset(AISTORY_PROJECT_ID, adoptedRun.shots[0]!.artifact!.adoptedAssetId!),
  ]);
  const secrets = [
    TOKEN,
    WRONG_TOKEN,
    ORIGIN,
    `127.0.0.1:${fixture.port}`,
    HOST_PROJECT_ID,
    projection.productionId!,
    projection.importId,
    projection.composeSourceContextId!,
    ...sourceContextIds,
    ...hostShotIds,
    ...frozenSnapshot.clips.map((clip) => clip.mediaId),
    fixtureRoot,
    PACKAGE_ROOT,
    testRoot,
    "minimax-h3-i2v-local",
    "ffmpeg-compose-local",
  ].filter((secret) => secret.length >= 8);
  for (const secret of secrets) {
    assert.equal(
      publicDto.includes(secret),
      false,
      `public run DTO leaked ${secret.slice(0, 24)}`,
    );
    assert.equal(
      capabilityDto.includes(secret),
      false,
      `public capability leaked ${secret.slice(0, 24)}`,
    );
    assert.equal(
      assetDto.includes(secret),
      false,
      `ProjectAsset leaked ${secret.slice(0, 24)}`,
    );
  }
  for (const serverOnly of [
    "hostBinding",
    "hostProjectId",
    "hostProductionId",
    "hostShotId",
    "sourceContextId",
    "registrationId",
    "mediaId",
  ]) {
    assert.equal(
      publicDto.includes(serverOnly),
      false,
      `public DTO leaked ${serverOnly}`,
    );
  }
  assert.equal(publicDto.includes("playbackUrl"), true);
  assert.equal(assetDto.includes("video/mp4"), true);
  check("no-provider-path-token-host-id-leak");

  // -------------------------------------------------------------------------
  // 10. Production default remains fail-closed (factory service default-off).
  // -------------------------------------------------------------------------
  const defaultService = getLocalMiniDramaParkComfyService({
    NODE_ENV: "test",
    AISTORY_PARK_COMFY_RUNS_FILE: path.join(testRoot, "default-runs.json"),
    AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION: "local_development",
    AISTORY_PARK_COMFY_HOST_ENDPOINT: ORIGIN,
    AISTORY_PARK_COMFY_HOST_TOKEN: TOKEN,
  });
  const defaultCapability = await defaultService.getCapability();
  assert.equal(defaultCapability.available, false);
  assert.equal(defaultCapability.video.state, "not_configured");
  assert.equal(defaultCapability.composition.state, "not_configured");
  assert.equal(defaultCapability.trustedImport.state, "not_configured");
  const defaultStart = await defaultService.start({
    projectId: AISTORY_PROJECT_ID,
  });
  assert.equal(defaultStart.ok, false);
  assert.deepEqual(await readCounters(), composeCounters);
  check("factory-service-default-off-outside-test");

  console.log(
    `processes: ${spawnedProcesses.length} spawned ${spawnedProcesses.join(", ")}; extraHttpServers=0`,
  );
  const uniqueChecks = [...new Set(checks)];
  console.log(`PASS park-comfy LocalDrama App consumer: ${uniqueChecks.length} checks`);
  console.log(`checks: ${uniqueChecks.join(", ")}`);
} finally {
  await stopFixture();
  console.log(`fixture process exit code: ${childExitCode ?? "unknown"}`);
  await safeRemoveTree(testRoot);
}
