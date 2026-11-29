/**
 * Focused second-process acceptance for the frozen `local-drama-review-r1`
 * package through AIstory's real review client, durable intent ledger,
 * remote-runtime controller, routes, owner ACL and ProjectAsset delivery.
 *
 * It launches the actual extracted `candidate/server.App` from
 * `runs/factory-review-r1-consumer` in a second Python process with an explicit
 * per-mapping `reviewRelay` and the package's CPU fixture media runtime. No GPU,
 * Comfy endpoint, paid call, deployment or production secret is used, and the
 * factory's own test suite is not re-run as product evidence.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
  "factory-review-r1-consumer",
);
const FIXTURE_SCRIPT = path.join(
  process.cwd(),
  "scripts",
  "fixtures",
  "local-drama-app-fixture-server.py",
);
const TOKEN = "svc-token-" + "r".repeat(40);
const WRONG_TOKEN = "wrong-token-" + "q".repeat(40);
const EXTERNAL_PROJECT = "ext-review-r1";
const SERVICE_MEMBER = "svc-review-consumer";
const PROJECT_TITLE = "review-consumer-project";
const AISTORY_PROJECT_ID = 7;
const ISSUER = "urn:aistory:reviewer:v1";
const SHOT_IDS = ["s1", "s2", "s3"] as const;

const testRoot = path.resolve(
  process.cwd(),
  `.test-park-comfy-review-${process.pid}-${Date.now()}`,
);
assert.equal(testRoot.startsWith(path.resolve(process.cwd()) + path.sep), true);
await mkdir(testRoot, { recursive: true });
process.env.AISTORY_CACHE_DIR = path.join(testRoot, "cache");
process.env.AISTORY_PROJECT_ASSET_DIR = path.join(testRoot, "assets");
process.env.AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION = "local_development";
process.env.AISTORY_PARK_COMFY_RUNS_DIR = path.join(testRoot, "park-state");
process.env.PARK_COMFY_REVIEW_TOKEN = TOKEN;

const reviewModule = await import(
  "../lib/localminidrama/park-comfy/localDramaReview"
);
const { LocalDramaReviewError, createLocalDramaReviewHttpClient } = reviewModule;
const { createLocalDramaImportHttpClient } = await import(
  "../lib/localminidrama/park-comfy/localDramaImport"
);
const { createLocalDramaR1HttpClient } = await import(
  "../lib/localminidrama/park-comfy/localDramaR1"
);
const {
  ParkComfyRemoteRuntimeController,
  parseParkComfyTrustedImportPlan,
  parseParkComfyRemoteOperatorConfig,
  createParkComfyReviewLedger,
  ParkComfyReviewLedgerConflictError,
} = await import("../lib/localminidrama/park-comfy");
const { saveProjectAssetIfAbsent } = await import(
  "../lib/project-assets/repository"
);
const { cacheMediaBytes } = await import("../lib/engine/mediaCache");
const reviewsRoute = await import(
  "../lib/localminidrama/park-comfy/reviewsRoute"
);
const contentRoute = await import(
  "../lib/localminidrama/projectAssetContentRoute"
);
const {
  createSyntheticOwnerFixture,
  syntheticAiUserAuth,
} = await import("./fixtures/localminidrama-owner-fixtures");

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
    // Owner-only release blobs on Windows must not mask the real result.
  }
}

// ---------------------------------------------------------------------------
// Real 1x1 PNG fixtures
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
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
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

const PNG_FIXTURES = [makePng(210, 30, 30), makePng(30, 190, 60), makePng(40, 70, 210)];
const SHAS = PNG_FIXTURES.map(sha256Bytes);

// ---------------------------------------------------------------------------
// Seed the AIstory ProjectAsset registry + media cache (existing stores only)
// ---------------------------------------------------------------------------
const STORYBOARD = JSON.stringify({
  title: "review-fixture",
  role_list: [],
  storyboard_list: SHOT_IDS.map((id, index) => ({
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

const planShots: Array<{
  sourceShotId: string;
  referenceProjectAssetId: string;
  expectedSha256: string;
}> = [];
for (let index = 0; index < SHOT_IDS.length; index += 1) {
  const bytes = PNG_FIXTURES[index]!;
  const cached = await cacheMediaBytes(bytes, "image/png", {
    nonce: `review-seed-${index}`,
  });
  const assetId = `reviewref-${index + 1}`;
  await saveProjectAssetIfAbsent({
    id: assetId,
    projectId: AISTORY_PROJECT_ID,
    jobId: `review-seed-job-${index + 1}`,
    provider: "localminidrama",
    modality: "image",
    status: "ready",
    name: `review reference ${index + 1}`,
    url: cached.url,
    contentHash: SHAS[index]!,
    contentType: "image/png",
    bytes: bytes.byteLength,
    orientation: "square",
    provenance: {
      source: "aistory-generation-job",
      requestFingerprint: sha256Bytes(Buffer.from(`seed-${index}`)),
      generationStatus: "succeeded",
    },
    generatedAt: "2026-11-21T00:00:00.000Z",
    createdAt: "2026-11-21T00:00:00.000Z",
  });
  planShots.push({
    sourceShotId: SHOT_IDS[index]!,
    referenceProjectAssetId: assetId,
    expectedSha256: SHAS[index]!,
  });
}

// ---------------------------------------------------------------------------
// Private operator config + trusted plan (explicit absolute paths only)
// ---------------------------------------------------------------------------
const configFile = path.join(testRoot, "operator-config.json");
const planFile = path.join(testRoot, "trusted-plan.json");
const importJournalFile = path.join(testRoot, "import-journal.json");
const operatorConfig = parseParkComfyRemoteOperatorConfig({
  schemaVersion: 1,
  endpoint: "http://127.0.0.1:1", // replaced after the fixture reports its port
  tokenEnv: "PARK_COMFY_REVIEW_TOKEN",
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
    hostProjectId: "placeholder",
  },
  importJournalFile,
});
void operatorConfig;
parseParkComfyTrustedImportPlan({
  schemaVersion: 1,
  projectId: AISTORY_PROJECT_ID,
  externalProjectId: EXTERNAL_PROJECT,
  requestId: "imp_review_fixture_1",
  sourceRevision: "rev-review-1",
  script: STORYBOARD,
  shots: planShots,
});

const projectContext = {
  state: "ready" as const,
  project: {
    id: AISTORY_PROJECT_ID,
    title: "AIstory review fixture",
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
const fixtureAuthority = {
  async resolve() {
    return {
      outcome: "ready" as const,
      projectContext,
      shots: SHOT_IDS.map((shotId, index) => ({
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

// ---------------------------------------------------------------------------
// Synthetic authenticated owner (not a real IdP / human click)
// ---------------------------------------------------------------------------
const ownerFile = path.join(testRoot, "owner-bindings.json");
const owner = await createSyntheticOwnerFixture({
  file: ownerFile,
  projectIds: [AISTORY_PROJECT_ID],
});
const wrongOwner = await createSyntheticOwnerFixture({
  file: path.join(testRoot, "wrong-owner-bindings.json"),
  auth: syntheticAiUserAuth("review-wrong-owner"),
  projectIds: [],
});
const deps = {
  requireUser: async () => owner.auth,
  registry: owner.registry,
} as const;
const wrongDeps = {
  requireUser: async () => wrongOwner.auth,
  registry: wrongOwner.registry,
} as const;
const REVIEWER = { issuer: ISSUER, subject: owner.identity.reviewerSubject };

// ---------------------------------------------------------------------------
// Second-process fixture App
// ---------------------------------------------------------------------------
const fixtureRoot = path.join(testRoot, "fixture-app");
await mkdir(fixtureRoot, { recursive: true });
const readyFile = path.join(testRoot, "fixture-ready.json");
const errorFile = path.join(testRoot, "fixture-error.json");
const statusFile = path.join(testRoot, "fixture-status.json");
const commandFile = path.join(testRoot, "fixture-command.json");
const commandResultFile = path.join(testRoot, "fixture-command-result.json");
const stopFile = path.join(testRoot, "fixture-stop");
const countersFile = path.join(testRoot, "fixture-counters.json");
const settingsFile = path.join(testRoot, "fixture-settings.json");

await writeJsonAtomic(settingsFile, {
  packageRoot: PACKAGE_ROOT,
  dataRoot: fixtureRoot,
  token: TOKEN,
  serviceMember: SERVICE_MEMBER,
  projectTitle: PROJECT_TITLE,
  externalProjectId: EXTERNAL_PROJECT,
  videoRecipe: { id: "minimax-h3-i2v-local", version: "1" },
  composeRecipe: { id: "ffmpeg-compose-local", version: "1" },
  videoDelaySeconds: 0.1,
  reviewRelay: { enabled: true, allowedReviewerIssuers: [ISSUER] },
  reviewIssuer: ISSUER,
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
const fixtureChild = spawn(PYTHON, ["-B", FIXTURE_SCRIPT, settingsFile], {
  cwd: process.cwd(),
  stdio: ["ignore", fixtureLogFd, fixtureLogFd],
  windowsHide: true,
  env: { ...process.env },
});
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

let commandSeq = 0;
async function fixtureCommand<T = unknown>(
  action: string,
  extra: Record<string, unknown> = {},
): Promise<T> {
  commandSeq += 1;
  const seq = commandSeq;
  await writeJsonAtomic(commandFile, { seq, action, ...extra });
  return waitFor(`fixture command ${action}`, 120_000, async () => {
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

let fixture: { port: number; origin: string; projectId: string; pid: number };
try {
  fixture = await waitFor("fixture App ready", 120_000, async () => {
    if (await fileExists(readyFile)) return readJsonFile(readyFile);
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
  childExitCode ??= -1;
  fixtureChild.kill();
  await sleep(500);
  await safeRemoveTree(testRoot);
  process.exit(1);
}

const ORIGIN = fixture.origin;
const HOST_PROJECT_ID = String(fixture.projectId);

await writeJsonAtomic(configFile, {
  schemaVersion: 1,
  endpoint: ORIGIN,
  tokenEnv: "PARK_COMFY_REVIEW_TOKEN",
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
await writeJsonAtomic(planFile, {
  schemaVersion: 1,
  projectId: AISTORY_PROJECT_ID,
  externalProjectId: EXTERNAL_PROJECT,
  requestId: "imp_review_fixture_1",
  sourceRevision: "rev-review-1",
  script: STORYBOARD,
  shots: planShots,
});
process.env.AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE = configFile;
process.env.AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE = planFile;

const auth = (): string => TOKEN;
const importClient = createLocalDramaImportHttpClient({ endpoint: ORIGIN, auth });
const r1Client = createLocalDramaR1HttpClient({ endpoint: ORIGIN, auth });
const reviewClient = createLocalDramaReviewHttpClient({ endpoint: ORIGIN, auth });

// Recording ports: review target/submit/get and r1 prepare/create counters.
const reviewStats = { target: 0, submit: 0, get: 0 };
let loseNextSubmitResponse = false;
const reviewPort = {
  async getTarget(input: { sourceContextId: string; externalProjectId: string }) {
    reviewStats.target += 1;
    return reviewClient.getTarget(input);
  },
  async submitReview(input: Parameters<typeof reviewClient.submitReview>[0]) {
    reviewStats.submit += 1;
    const record = await reviewClient.submitReview(input);
    if (loseNextSubmitResponse) {
      loseNextSubmitResponse = false;
      throw new LocalDramaReviewError("transport_unavailable", {
        message: "simulated POST response loss after the factory committed.",
      });
    }
    return record;
  },
  async getReview(input: { reviewId: string; externalProjectId: string }) {
    reviewStats.get += 1;
    return reviewClient.getReview(input);
  },
};

const r1Stats = { prepare: 0, create: 0, operations: [] as string[] };
const r1Port = {
  async capability() {
    return r1Client.capability();
  },
  async prepareContext(input: { registrationId: string; sourceContextId: string }) {
    r1Stats.prepare += 1;
    return r1Client.prepareContext(input);
  },
  async createRequest(input: {
    contextId: string;
    requestId: string;
    operation: "video" | "compose";
  }) {
    r1Stats.create += 1;
    r1Stats.operations.push(input.operation);
    return r1Client.createRequest(input);
  },
  async queryRequest(input: { contextId: string; requestId: string }) {
    return r1Client.queryRequest(input);
  },
  async getArtifact(input: { contextId: string; requestId: string }) {
    return r1Client.getArtifact(input);
  },
  async downloadContent(
    input: Parameters<typeof r1Client.downloadContent>[0],
  ) {
    return r1Client.downloadContent(input);
  },
};

const controllers: Array<InstanceType<typeof ParkComfyRemoteRuntimeController>> = [];
function createController(): InstanceType<typeof ParkComfyRemoteRuntimeController> {
  const controller = new ParkComfyRemoteRuntimeController({
    env: process.env,
    reviewPort,
    r1Port,
    createAuthority: () => fixtureAuthority,
    verifyOperatorScope: async (mapping) => {
      assert.equal(mapping.projectId, AISTORY_PROJECT_ID);
    },
  });
  controllers.push(controller);
  return controller;
}

function loopbackRequest(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Request {
  return new Request(url, {
    method: init.method ?? "GET",
    headers: {
      host: "127.0.0.1:4200",
      ...(init.method && init.method !== "GET"
        ? { origin: "http://127.0.0.1:4200" }
        : {}),
      ...(init.headers ?? {}),
    },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

function jsonMutation(url: string, body: unknown) {
  return loopbackRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function reviewGet(
  controller: InstanceType<typeof ParkComfyRemoteRuntimeController>,
  dependencies: typeof deps | typeof wrongDeps = deps,
) {
  const response = await reviewsRoute.handleParkComfyReviewsGet(
    loopbackRequest(
      `http://127.0.0.1:4200/api/localminidrama/park-comfy/reviews?projectId=${AISTORY_PROJECT_ID}`,
    ),
    { ...dependencies, controller },
  );
  return {
    status: response.status,
    body: (await response.json()) as {
      ok?: boolean;
      data?: {
        projectId: number;
        configured: boolean;
        available: boolean;
        approvalScope: string;
        currentApprovalNotAsserted: boolean;
        notice: string;
        shots: Array<{
          sourceShotId: string;
          order: number;
          state: string;
          referenceUrl: string | null;
          blockers: Array<{ code: string; message: string }>;
        }>;
        blockers: Array<{ code: string; message: string }>;
      };
      code?: string;
      error?: string;
    },
  };
}

async function reviewPost(
  controller: InstanceType<typeof ParkComfyRemoteRuntimeController>,
  body: unknown,
  dependencies: typeof deps | typeof wrongDeps = deps,
) {
  const response = await reviewsRoute.handleParkComfyReviewsPost(
    jsonMutation(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/reviews",
      body,
    ),
    { ...dependencies, controller },
  );
  return {
    status: response.status,
    body: (await response.json()) as {
      ok?: boolean;
      data?: {
        shots: Array<{ sourceShotId: string; state: string; referenceUrl: string | null }>;
      };
      code?: string;
      error?: string;
    },
  };
}

async function productionFor(productionId: string) {
  return fixtureCommand<{
    counters: { keyframe: number; video: number; compose: number };
    production: {
      revision: number;
      status: string;
      shots: Array<{ id: string; keyframeApproved: boolean; videoStatus: string }>;
    };
  }>("status", { productionId });
}

let fixtureStopped = false;
async function stopFixture(): Promise<void> {
  if (fixtureStopped) return;
  fixtureStopped = true;
  try {
    await writeFile(stopFile, "stop", "utf8");
  } catch {
    // best effort
  }
  const deadline = Date.now() + 20_000;
  while (childExitCode === null && Date.now() < deadline) {
    await sleep(50);
  }
  if (childExitCode === null) {
    fixtureChild.kill();
    await sleep(500);
  }
}

try {
  // -------------------------------------------------------------------------
  // 1. Actual import through the existing coordinator and the review wiring.
  // -------------------------------------------------------------------------
  const controller = createController();
  const imported = await controller.importSelectedProject({
    projectId: AISTORY_PROJECT_ID,
  });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  const journal = await readJsonFile<{
    entries: Record<string, { importId: string }>;
  }>(importJournalFile);
  const importId = Object.values(journal.entries)[0]?.importId;
  assert.ok(importId);
  const projection = await importClient.getImport(importId);
  assert.equal(projection.status, "needs_confirmation");
  assert.equal(projection.shots.length, 3);
  const distinctContexts = new Set(projection.shots.map((shot) => shot.sourceContextId));
  assert.equal(distinctContexts.size, 3);
  const productionId = projection.productionId;
  assert.ok(productionId);
  check("actual-3-png-import-needs-confirmation-distinct-contexts-zero-generation");

  // -------------------------------------------------------------------------
  // 2. Original page review state: three ordered images with controlled bytes.
  // -------------------------------------------------------------------------
  const initialState = await reviewGet(controller);
  assert.equal(initialState.status, 200, JSON.stringify(initialState.body));
  assert.equal(initialState.body.ok, true);
  const initial = initialState.body.data!;
  assert.equal(initial.available, true);
  assert.equal(initial.approvalScope, "historical");
  assert.equal(initial.currentApprovalNotAsserted, true);
  assert.deepEqual(
    initial.shots.map((shot) => shot.sourceShotId),
    [...SHOT_IDS],
  );
  assert.deepEqual(
    initial.shots.map((shot) => shot.order),
    [1, 2, 3],
  );
  assert.equal(initial.shots.every((shot) => shot.state === "pending"), true);
  assert.equal(
    new Set(initial.shots.map((shot) => shot.referenceUrl)).size,
    3,
  );
  for (let index = 0; index < initial.shots.length; index += 1) {
    const url = initial.shots[index]!.referenceUrl!;
    const response = await contentRoute.handleLocalMiniDramaProjectAssetContent(
      loopbackRequest(`http://127.0.0.1:4200${url}`),
      String(AISTORY_PROJECT_ID),
      url.split("/")[6]!,
      deps,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("cache-control"), "private, max-age=0, must-revalidate");
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(sha256Bytes(bytes), SHAS[index]);
    // HEAD carries identity but no body.
    const head = await contentRoute.handleLocalMiniDramaProjectAssetContent(
      loopbackRequest(`http://127.0.0.1:4200${url}`, { method: "HEAD" }),
      String(AISTORY_PROJECT_ID),
      url.split("/")[6]!,
      deps,
    );
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get("content-length")), bytes.byteLength);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    // Wrong owner receives 404 and zero bytes.
    const denied = await contentRoute.handleLocalMiniDramaProjectAssetContent(
      loopbackRequest(`http://127.0.0.1:4200${url}`),
      String(AISTORY_PROJECT_ID),
      url.split("/")[6]!,
      wrongDeps,
    );
    assert.equal(denied.status, 404);
    // A redacted JSON 404, never asset bytes.
    assert.equal(denied.headers.get("content-type"), "application/json");
    const deniedBytes = new Uint8Array(await denied.arrayBuffer());
    assert.equal(deniedBytes[0] === 0x89 && deniedBytes[1] === 0x50, false);
  }
  check("ordered-review-images-owner-scoped-png-get-head-wrong-owner-denied");

  // DTO redaction: no context/production/shot/review id, token, path, subject.
  const rawState = JSON.stringify(initialState.body);
  for (const secret of [
    ...projection.shots.map((shot) => shot.sourceContextId),
    productionId,
    ...projection.shots.map((shot) => shot.shotId),
    "lmrvw_",
    "reviewId",
    "sourceContextId",
    "productionId",
    "shotId",
    TOKEN,
    fixtureRoot,
    REVIEWER.subject,
  ]) {
    assert.equal(rawState.includes(secret), false, `leaked ${secret}`);
  }
  check("review-state-dto-redaction");

  // -------------------------------------------------------------------------
  // 3. Wrong owner and browser-supplied approval fields are rejected.
  // -------------------------------------------------------------------------
  const wrongOwnerState = await reviewGet(controller, wrongDeps);
  assert.equal(wrongOwnerState.status, 404);
  const wrongOwnerClick = await reviewPost(
    controller,
    { projectId: AISTORY_PROJECT_ID, sourceShotId: "s1" },
    wrongDeps,
  );
  assert.equal(wrongOwnerClick.status, 404);
  for (const body of [
    { projectId: AISTORY_PROJECT_ID, sourceShotId: "s1", reviewedBy: REVIEWER },
    { projectId: AISTORY_PROJECT_ID, sourceShotId: "s1", approved: true },
    { projectId: AISTORY_PROJECT_ID, sourceShotId: "s1", referenceSha256: SHAS[0] },
    { projectId: AISTORY_PROJECT_ID, sourceShotId: "s1", sourceContextId: "x" },
    { projectId: AISTORY_PROJECT_ID, sourceShotId: "s1", productionId: "x" },
    { projectId: AISTORY_PROJECT_ID, sourceShotId: "s1", shotId: "x" },
    { projectId: AISTORY_PROJECT_ID, sourceShotId: "s1", expectedRevision: 1 },
    { projectId: AISTORY_PROJECT_ID, reviewedBy: REVIEWER },
  ]) {
    const rejected = await reviewPost(controller, body);
    assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  }
  const extraQuery = await reviewsRoute.handleParkComfyReviewsGet(
    loopbackRequest(
      `http://127.0.0.1:4200/api/localminidrama/park-comfy/reviews?projectId=${AISTORY_PROJECT_ID}&approved=true`,
    ),
    { ...deps, controller },
  );
  assert.equal(extraQuery.status, 400);
  // Wrong service identity fails the factory bearer before any approval.
  const wrongClient = createLocalDramaReviewHttpClient({
    endpoint: ORIGIN,
    auth: () => WRONG_TOKEN,
  });
  await assert.rejects(
    () => wrongClient.getTarget({ sourceContextId: "ctx", externalProjectId: EXTERNAL_PROJECT }),
    (error) =>
      error instanceof LocalDramaReviewError &&
      error.code === "unauthenticated" &&
      error.status === 401,
  );
  assert.deepEqual(await readCounters(), { keyframe: 0, video: 0, compose: 0 });
  assert.equal(reviewStats.submit, 0);
  check("wrong-owner-browser-fields-extra-query-wrong-service-identity-rejected");

  // -------------------------------------------------------------------------
  // 4. Disabled / withdrawn issuer cannot approve; zero generation.
  // -------------------------------------------------------------------------
  await fixtureCommand("disable_review");
  const disabledClick = await reviewPost(controller, {
    projectId: AISTORY_PROJECT_ID,
    sourceShotId: "s1",
  });
  assert.equal(disabledClick.status, 403, JSON.stringify(disabledClick.body));
  await fixtureCommand("enable_review");
  await fixtureCommand("withdraw_issuer");
  const withdrawnClick = await reviewPost(controller, {
    projectId: AISTORY_PROJECT_ID,
    sourceShotId: "s1",
  });
  assert.equal(withdrawnClick.status, 403, JSON.stringify(withdrawnClick.body));
  await fixtureCommand("restore_issuer");
  assert.equal(reviewStats.submit, 0);
  assert.deepEqual(await readCounters(), { keyframe: 0, video: 0, compose: 0 });
  const beforeApproval = await productionFor(productionId);
  assert.equal(
    beforeApproval.production.shots.every((shot) => shot.keyframeApproved === false),
    true,
  );
  check("disabled-withdrawn-issuer-rejected-before-approval-zero-generation");

  // -------------------------------------------------------------------------
  // 5. Simulated POST response loss: intent persists and GET recovers the
  //    original receipt with no second approval.
  // -------------------------------------------------------------------------
  loseNextSubmitResponse = true;
  const lost = await reviewPost(controller, {
    projectId: AISTORY_PROJECT_ID,
    sourceShotId: "s1",
  });
  assert.equal(lost.status, 502, JSON.stringify(lost.body));
  assert.equal(reviewStats.submit, 1);
  const afterLossEffect = await productionFor(productionId);
  assert.equal(afterLossEffect.production.shots[0]!.keyframeApproved, true);
  // An explicit click before any refresh replays the exact stored POST so the
  // factory reconciles its own committed effect; no second approval happens.
  const replayBeforeRefresh = await reviewPost(controller, {
    projectId: AISTORY_PROJECT_ID,
    sourceShotId: "s1",
  });
  assert.equal(replayBeforeRefresh.status, 200, JSON.stringify(replayBeforeRefresh.body));
  assert.equal(reviewStats.submit, 2);
  const afterReplay = await productionFor(productionId);
  assert.equal(
    afterReplay.production.revision,
    afterLossEffect.production.revision,
  );
  const unknownState = await reviewGet(controller);
  assert.equal(unknownState.status, 200);
  const afterLoss = unknownState.body.data!;
  assert.equal(afterLoss.shots[0]!.state, "approved_historical");
  assert.equal(afterLoss.shots[1]!.state, "pending");
  assert.equal(reviewStats.submit, 2);
  const afterRecover = await productionFor(productionId);
  assert.equal(afterRecover.production.shots[0]!.keyframeApproved, true);
  assert.equal(afterRecover.production.shots[1]!.keyframeApproved, false);
  // A later click on the recovered shot replays the durable receipt, not a POST.
  const replayClick = await reviewPost(controller, {
    projectId: AISTORY_PROJECT_ID,
    sourceShotId: "s1",
  });
  assert.equal(replayClick.status, 200, JSON.stringify(replayClick.body));
  assert.equal(reviewStats.submit, 2);
  check("post-response-loss-intent-persists-explicit-replay-and-get-recover-no-second-approval");

  // -------------------------------------------------------------------------
  // 6. Explicit owner clicks create exactly one approval per shot; reviewedBy
  //    and actingService stay distinct; no GPU/video/compose during review.
  // -------------------------------------------------------------------------
  // A second simulated loss on s2 is recovered only by the read-only GET, which
  // queries the original review id and never resubmits.
  loseNextSubmitResponse = true;
  const s2Lost = await reviewPost(controller, {
    projectId: AISTORY_PROJECT_ID,
    sourceShotId: "s2",
  });
  assert.equal(s2Lost.status, 502, JSON.stringify(s2Lost.body));
  assert.equal(reviewStats.submit, 3);
  const recoveredS2 = (await reviewGet(controller)).body.data!;
  assert.equal(recoveredS2.shots[1]!.state, "approved_historical");
  assert.ok(reviewStats.get >= 1);
  assert.equal(reviewStats.submit, 3);
  const s3Clicked = await reviewPost(controller, {
    projectId: AISTORY_PROJECT_ID,
    sourceShotId: "s3",
  });
  assert.equal(s3Clicked.status, 200, JSON.stringify(s3Clicked.body));
  assert.equal(reviewStats.submit, 4);
  const approvedState = (await reviewGet(controller)).body.data!;
  assert.equal(
    approvedState.shots.every((shot) => shot.state === "approved_historical"),
    true,
  );
  const approvedProduction = await productionFor(productionId);
  assert.ok(approvedProduction.production.revision > beforeApproval.production.revision);
  assert.equal(
    approvedProduction.production.shots.every((shot) => shot.keyframeApproved === true),
    true,
  );
  assert.deepEqual(approvedProduction.counters, { keyframe: 0, video: 0, compose: 0 });

  const ledgerFile = path.join(testRoot, "park-state", "localminidrama-review-intents.json");
  const ledger = createParkComfyReviewLedger(ledgerFile);
  const records = await ledger.listForProject(AISTORY_PROJECT_ID);
  assert.equal(records.length, 3);
  assert.equal(records.every((record) => record.status === "approved"), true);
  for (const record of records) {
    assert.equal(record.receipt?.approvedRevision, record.expectedRevision + 1);
  }
  assert.equal(
    new Set(records.map((record) => record.expectedRevision)).size,
    3,
  );
  const firstReceipt = records[0]!.receipt!;
  assert.equal(firstReceipt.reviewedBy.subject, REVIEWER.subject);
  assert.notEqual(firstReceipt.reviewedBy.subject, firstReceipt.actingService.serviceMemberId);
  assert.equal(firstReceipt.actingService.serviceMemberId, SERVICE_MEMBER);
  assert.equal(firstReceipt.approvalScope, "historical");
  assert.equal(firstReceipt.currentApprovalNotAsserted, true);
  // Query through AIstory's real review client returns the same historical record.
  const queried = await reviewClient.getReview({
    reviewId: records[0]!.reviewId,
    externalProjectId: EXTERNAL_PROJECT,
  });
  assert.equal(queried.reviewId, records[0]!.reviewId);
  assert.equal(queried.approvedRevision, records[0]!.expectedRevision + 1);
  check("explicit-owner-click-one-approval-per-shot-reviewedBy-vs-actingService-no-gpu-during-review");

  // -------------------------------------------------------------------------
  // 7. Same-id changed payload conflict does not silently approve.
  // -------------------------------------------------------------------------
  const firstRecord = records[0]!;
  const conflictLedger = createParkComfyReviewLedger(ledgerFile);
  await assert.rejects(
    () =>
      conflictLedger.begin({
        identity: {
          projectId: firstRecord.projectId,
          externalProjectId: firstRecord.externalProjectId,
          sourceRevision: firstRecord.sourceRevision,
          sourceContextId: firstRecord.sourceContextId,
          sourceShotId: firstRecord.sourceShotId,
          productionId: firstRecord.productionId,
          hostShotId: firstRecord.hostShotId,
          referenceSha256: firstRecord.referenceSha256,
          reviewer: { issuer: firstRecord.reviewerIssuer, subject: firstRecord.reviewerSubject },
        },
        expectedRevision: firstRecord.expectedRevision + 1,
        payloadHash: "0".repeat(64),
      }),
    (error) => error instanceof ParkComfyReviewLedgerConflictError,
  );
  // The frozen factory also rejects the same id with a different payload.
  const target0 = await reviewClient.getTarget({
    sourceContextId: firstRecord.sourceContextId,
    externalProjectId: EXTERNAL_PROJECT,
  });
  const conflictPayload = {
    reviewId: firstRecord.reviewId,
    externalProjectId: EXTERNAL_PROJECT,
    sourceRevision: target0.sourceRevision,
    sourceContextId: target0.sourceContextId,
    sourceShotId: "s2", // different payload field
    productionId: target0.productionId,
    shotId: target0.shotId,
    referenceSha256: target0.referenceSha256,
    expectedRevision: target0.expectedRevision,
    action: "approve-reference" as const,
    reviewedBy: REVIEWER,
  };
  await assert.rejects(
    () => reviewClient.submitReview(conflictPayload),
    (error) =>
      error instanceof LocalDramaReviewError &&
      error.code === "review_conflict" &&
      error.status === 409,
  );
  const afterConflict = await productionFor(productionId);
  assert.equal(
    afterConflict.production.revision,
    approvedProduction.production.revision,
  );
  assert.equal(reviewStats.submit, 4);
  check("same-id-changed-payload-conflict-no-silent-approval");

  // Stale revision is a frozen 409 and never approves.
  const staleTarget = await reviewClient.getTarget({
    sourceContextId: firstRecord.sourceContextId,
    externalProjectId: EXTERNAL_PROJECT,
  });
  await assert.rejects(
    () =>
      reviewClient.submitReview({
        reviewId: "lmrvw_" + "a".repeat(48),
        externalProjectId: EXTERNAL_PROJECT,
        sourceRevision: staleTarget.sourceRevision,
        sourceContextId: staleTarget.sourceContextId,
        sourceShotId: staleTarget.sourceShotId,
        productionId: staleTarget.productionId,
        shotId: staleTarget.shotId,
        referenceSha256: staleTarget.referenceSha256,
        expectedRevision: staleTarget.expectedRevision - 1,
        action: "approve-reference",
        reviewedBy: REVIEWER,
      }),
    (error) =>
      error instanceof LocalDramaReviewError &&
      (error.code === "revision_conflict" || error.code === "reference_changed") &&
      error.status === 409,
  );
  check("stale-revision-frozen-409-no-silent-approval");

  // -------------------------------------------------------------------------
  // 8. Process restart reloads AIstory intent + factory receipt without a new
  //    id or approval.
  // -------------------------------------------------------------------------
  const restarted = createController();
  const reimported = await restarted.importSelectedProject({
    projectId: AISTORY_PROJECT_ID,
  });
  assert.equal(reimported.ok, true, JSON.stringify(reimported));
  const restartedState = (await reviewGet(restarted)).body.data!;
  assert.equal(
    restartedState.shots.every((shot) => shot.state === "approved_historical"),
    true,
  );
  for (const shot of restartedState.shots) {
    const replay = await reviewPost(restarted, {
      projectId: AISTORY_PROJECT_ID,
      sourceShotId: shot.sourceShotId,
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
  }
  assert.equal(reviewStats.submit, 4);
  const restartProduction = await productionFor(productionId);
  assert.equal(
    restartProduction.production.revision,
    approvedProduction.production.revision,
  );
  check("process-restart-reloads-intent-and-receipt-without-new-id-or-approval");

  // -------------------------------------------------------------------------
  // 9. Admission: all three historical receipts admit only a fresh prepare.
  // -------------------------------------------------------------------------
  const capability = await restarted.getCapability();
  assert.equal(capability.available, true, JSON.stringify(capability.blockers));
  assert.equal(capability.trustedImport.state, "ready");
  const beforeStart = await readCounters();
  assert.deepEqual(beforeStart, { keyframe: 0, video: 0, compose: 0 });
  const started = await restarted.getService().start({
    projectId: AISTORY_PROJECT_ID,
    idempotencyKey: "review-admission-prepare",
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.ok(r1Stats.prepare >= 3, `prepare calls: ${r1Stats.prepare}`);
  assert.ok(r1Stats.create >= 1, `create calls: ${r1Stats.create}`);
  assert.equal(r1Stats.operations.includes("compose"), false);
  const startedCounters = await readCounters();
  assert.ok(startedCounters.keyframe + startedCounters.video >= 1);
  check("all-receipts-admit-only-prepare-actual-start-attempts-per-shot-prepare-chain");

  // -------------------------------------------------------------------------
  // 10. Changed image / same SHA asset swap: target becomes reference_changed,
  //     admission stays blocked, no new approval.
  // -------------------------------------------------------------------------
  // Upload identical bytes to the factory to obtain a new asset id with the
  // same SHA, then swap the current keyframe reference (this is the real
  // factory `drama.reference` path; a no-op approve must never follow).
  const upload = await importClient.createUpload({
    requestId: `impalt_${Date.now().toString(36)}`,
    externalProjectId: EXTERNAL_PROJECT,
    filename: "alt-ref.png",
    bytes: PNG_FIXTURES[0]!.byteLength,
    sha256: SHAS[0]!,
  });
  assert.equal(upload.status, "uploading");
  await importClient.uploadChunk({
    uploadId: upload.uploadId,
    offset: 0,
    bytes: PNG_FIXTURES[0]!,
  });
  const completed = await importClient.completeUpload(upload.uploadId);
  assert.equal(completed.status, "completed");
  const altAssetId = (completed as { assetId: string }).assetId;
  const swapped = await fixtureCommand<{
    revision: number;
    shots: Array<{ id: string; keyframeAssetId: string; keyframeSha256: string }>;
  }>("reference_asset", {
    productionId,
    shotId: projection.shots[0]!.shotId,
    assetId: altAssetId,
  });
  assert.ok(swapped.revision > approvedProduction.production.revision);
  assert.equal(swapped.shots[0]!.keyframeSha256, SHAS[0]);
  assert.equal(swapped.shots[0]!.keyframeAssetId, altAssetId);
  const swapState = await reviewGet(restarted);
  // The historical receipt is never upgraded; the fresh target is rejected.
  assert.equal(swapState.body.data!.shots[0]!.state, "stale");
  const swapClick = await reviewPost(restarted, {
    projectId: AISTORY_PROJECT_ID,
    sourceShotId: "s1",
  });
  assert.equal(swapClick.status, 409, JSON.stringify(swapClick.body));
  assert.equal(swapClick.body.code, "reference_changed");
  assert.equal(reviewStats.submit, 4);
  const swappedCapability = await restarted.getCapability();
  assert.equal(swappedCapability.available, false);
  assert.equal(
    swappedCapability.trustedImport.blockers.some(
      (entry) => entry.code === "review_reference_changed" || entry.code === "review_stale",
    ),
    true,
    JSON.stringify(swappedCapability.trustedImport.blockers),
  );
  check("changed-image-same-sha-asset-swap-reference-changed-no-silent-approve");

  // -------------------------------------------------------------------------
  // 11. Mapping revoke stays honest and produces zero approvals.
  // -------------------------------------------------------------------------
  await fixtureCommand("revoke_mapping");
  const revokeClick = await reviewPost(restarted, {
    projectId: AISTORY_PROJECT_ID,
    sourceShotId: "s2",
  });
  assert.equal(revokeClick.status, 403, JSON.stringify(revokeClick.body));
  const revokedCapability = await restarted.getCapability();
  assert.equal(revokedCapability.available, false);
  assert.equal(reviewStats.submit, 4);
  await fixtureCommand("enable_mapping");
  check("mapping-revoke-blocked-zero-approval");

  // -------------------------------------------------------------------------
  // 12. Zero-warning focused test summary.
  // -------------------------------------------------------------------------
  console.log(`park-comfy review acceptance: ${checks.length} checks passed`);
  for (const name of checks) console.log(`  - ${name}`);
} finally {
  await stopFixture();
  for (const controller of controllers) void controller;
  await safeRemoveTree(testRoot);
}
