/**
 * Focused coverage for the default-off explicit remote operator mount.
 *
 * It proves the trusted import plan / ProjectAsset reference / runtime
 * controller boundaries without any GPU, provider network, paid call,
 * deployment, account or commit:
 *
 * 1. no env => existing fail-closed default capability, GET/page load with zero
 *    file mutation and zero host call;
 * 2. relative/public/mismatched/unknown-field config or plan rejected before a
 *    host call;
 * 3. ProjectAsset wrong project, non-image, cache/hash/length/MIME mismatch
 *    rejected before a host call;
 * 5. a foreign browser project id causes zero import/host calls and no asset
 *    reuse;
 * 6. capability/run POST after import stays blocked by
 *    `approval_relay_not_configured` with zero video/compose, and no browser
 *    boolean can unlock;
 * 7. a restart reloads the journal/import safely without duplicate upload or
 *    import;
 * 8. the panel exposes exact wording and never renders secret/path/host ids.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";

const testRoot = path.resolve(
  process.cwd(),
  `.test-park-comfy-remote-runtime-${process.pid}-${Date.now()}`,
);
assert.equal(testRoot.startsWith(path.resolve(process.cwd()) + path.sep), true);
await mkdir(testRoot, { recursive: true });
const stateDir = path.join(testRoot, "state");
await mkdir(stateDir, { recursive: true });
process.env.AISTORY_CACHE_DIR = path.join(testRoot, "cache");
process.env.AISTORY_PROJECT_ASSET_DIR = path.join(testRoot, "assets");

const {
  InMemoryParkComfyRunRepository,
  ParkComfyRemoteRuntimeController,
  buildParkComfyTrustedImportRequest,
  createParkComfyTrustedImportCoordinator,
  getLocalMiniDramaParkComfyService,
  loadParkComfyTrustedImportPlanFile,
  parseParkComfyTrustedImportPlan,
} = await import("../lib/localminidrama/park-comfy");
const { listProjectAssets, saveProjectAssetIfAbsent } = await import(
  "../lib/project-assets/repository"
);
const { cacheMediaBytes } = await import("../lib/engine/mediaCache");
const { LocalDramaImportError } = await import(
  "../lib/localminidrama/park-comfy/localDramaImport"
);
const importsRoute = await import(
  "../lib/localminidrama/park-comfy/importsRoute"
);
const capabilityRoute = await import(
  "../lib/localminidrama/park-comfy/capabilityRoute"
);
const runsRoute = await import("../lib/localminidrama/park-comfy/runsRoute");
const {
  createSyntheticOwnerFixture,
} = await import("./fixtures/localminidrama-owner-fixtures");

const routeOwnerFile = path.join(stateDir, "route-owners.json");
const routeOwner = await createSyntheticOwnerFixture({
  file: routeOwnerFile,
  projectIds: [7],
});
const routeAuth = routeOwner.auth;
const routeDeps = {
  requireUser: async () => routeAuth,
  registry: routeOwner.registry,
} as const;

async function bindRouteProject(projectId: number): Promise<void> {
  await routeOwner.registry.bindCreatedProject({
    projectId,
    ownerKey: routeOwner.identity.ownerKey,
    requestId: `synthetic-route-${projectId}`,
    creationFingerprint: routeOwner.identity.ownerKey,
    createdAt: new Date().toISOString(),
  });
}

const TOKEN = "remote-runtime-token-" + "r".repeat(40);
const checks: string[] = [];
function check(name: string): void {
  checks.push(name);
}

function sha256Bytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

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
  output.writeUInt32BE(
    crc32(output.subarray(4, 8 + data.length)),
    8 + data.length,
  );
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

const PNG_FIXTURES = [makePng(210, 30, 30), makePng(30, 210, 60), makePng(40, 70, 210)];

async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value, null, 2), "utf8");
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function request(
  url: string,
  init: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Request {
  return new Request(url, {
    method: init.method ?? "GET",
    ...(init.headers === undefined ? {} : { headers: init.headers }),
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

function loopbackMutation(
  url: string,
  body: string,
): Request {
  return request(url, {
    method: "POST",
    headers: {
      host: "127.0.0.1:4200",
      origin: "http://127.0.0.1:4200",
      "content-type": "application/json",
    },
    body,
  });
}

// ---------------------------------------------------------------------------
// Synthetic fake host port (no network, no generation).
// ---------------------------------------------------------------------------
type FakeImportResult = {
  contract: "local-drama-import-r1";
  importId: string;
  externalProjectId: string;
  sourceRevision: string | number;
  productionId: string | null;
  draftId: string | null;
  status: "needs_confirmation" | "unknown" | "failed";
  shots: Array<{
    sourceShotId: string;
    shotId: string;
    sourceContextId: string;
    referenceSha256: string;
    approval: "needs_confirmation";
  }>;
  composeSourceContextId: string | null;
};

function createFakeHost() {
  const calls = {
    createUpload: 0,
    uploadChunk: 0,
    completeUpload: 0,
    createImport: 0,
    getImport: 0,
    getSnapshot: 0,
    capability: 0,
    prepare: 0,
    createRequest: 0,
    query: 0,
    getArtifact: 0,
    download: 0,
  };
  const imports = new Map<string, FakeImportResult>();
  const importIdByRequest = new Map<string, string>();
  let sequence = 0;
  const importPort = {
    async createUpload(input: {
      requestId: string;
      externalProjectId: string;
      bytes: number;
      sha256: string;
    }) {
      calls.createUpload += 1;
      sequence += 1;
      return {
        contract: "local-drama-import-r1" as const,
        requestId: input.requestId,
        externalProjectId: input.externalProjectId,
        status: "completed" as const,
        uploadId: `upl_${sequence}_${input.sha256.slice(0, 8)}`,
        offset: input.bytes,
        total: input.bytes,
        assetId: `asset_${sequence}_${input.sha256.slice(0, 8)}`,
      };
    },
    async getUpload(uploadId: string) {
      throw new LocalDramaImportError("upload_missing", {
        message: `unknown upload ${uploadId}`,
      });
    },
    async uploadChunk() {
      calls.uploadChunk += 1;
      throw new Error("unexpected chunk upload");
    },
    async completeUpload() {
      calls.completeUpload += 1;
      throw new Error("unexpected upload completion");
    },
    async createImport(input: {
      requestId: string;
      externalProjectId: string;
      sourceRevision: string | number;
      script: string;
      shotReferences: ReadonlyArray<{ sourceShotId: string; uploadId: string; sha256: string }>;
    }) {
      calls.createImport += 1;
      const existing = importIdByRequest.get(input.requestId);
      if (existing !== undefined) return imports.get(existing)!;
      const parsed = JSON.parse(input.script) as {
        storyboard_list: Array<{ id: string }>;
      };
      const storyboardIds = parsed.storyboard_list.map((item) => item.id);
      const importId = `imp_${sha256Bytes(Buffer.from(input.requestId)).slice(0, 32)}`;
      const result: FakeImportResult = {
        contract: "local-drama-import-r1",
        importId,
        externalProjectId: input.externalProjectId,
        sourceRevision: input.sourceRevision,
        productionId: `prod_${importId.slice(4, 20)}`,
        draftId: `draft_${importId.slice(4, 20)}`,
        status: "needs_confirmation",
        shots: storyboardIds.map((sourceShotId, index) => ({
          sourceShotId,
          shotId: `hostshot_${index + 1}`,
          sourceContextId: `srccontext_${index + 1}_${importId.slice(4, 12)}`,
          referenceSha256: input.shotReferences[index]!.sha256,
          approval: "needs_confirmation" as const,
        })),
        composeSourceContextId: `srccompose_${importId.slice(4, 12)}`,
      };
      imports.set(importId, result);
      importIdByRequest.set(input.requestId, importId);
      return result;
    },
    async getImport(importId: string) {
      calls.getImport += 1;
      const result = imports.get(importId);
      if (result === undefined) {
        throw new LocalDramaImportError("not_found", {
          message: "unknown import",
        });
      }
      return result;
    },
    async getSnapshot() {
      calls.getSnapshot += 1;
      throw new LocalDramaImportError("response_invalid", {
        message: "no snapshot in this fixture",
      });
    },
  };
  const r1Port = {
    async capability() {
      calls.capability += 1;
      return {
        contract: "local-drama-r1" as const,
        operations: ["video", "compose"] as const,
        availableOperations: ["video", "compose"] as const,
        cancelSupported: false as const,
        artifactMode: "authenticated-bytes" as const,
        observeAdmittedAfterExpiry: true,
      };
    },
    async prepareContext() {
      calls.prepare += 1;
      throw new Error("unexpected prepare");
    },
    async createRequest() {
      calls.createRequest += 1;
      throw new Error("unexpected create");
    },
    async queryRequest() {
      calls.query += 1;
      throw new Error("unexpected query");
    },
    async getArtifact() {
      calls.getArtifact += 1;
      throw new Error("unexpected artifact");
    },
    async downloadContent() {
      calls.download += 1;
      throw new Error("unexpected download");
    },
  };
  const assertNoHostCall = (): void => {
    for (const [name, count] of Object.entries(calls)) {
      assert.equal(count, 0, `unexpected host call ${name}`);
    }
  };
  return { calls, importPort, r1Port, assertNoHostCall };
}

// ---------------------------------------------------------------------------
// Scenario helpers.
// ---------------------------------------------------------------------------
let scenarioSeq = 0;
const authorityStub = {
  async resolve() {
    throw new Error("authority is never consulted by import/capability");
  },
};

async function seedImageAsset(input: {
  readonly projectId: number;
  readonly png: Uint8Array;
  readonly jobId: string;
}): Promise<{ assetId: string; sha256: string }> {
  const cached = await cacheMediaBytes(input.png, "image/png");
  const digest = sha256Bytes(input.png);
  const now = new Date().toISOString();
  const id = randomUUID();
  await saveProjectAssetIfAbsent({
    id,
    projectId: input.projectId,
    jobId: input.jobId,
    provider: "park-comfy",
    modality: "image",
    status: "ready",
    name: `fixture reference ${input.jobId}`,
    url: cached.url,
    contentHash: digest,
    contentType: "image/png",
    bytes: input.png.length,
    orientation: "square",
    provenance: {
      source: "aistory-park-comfy",
      runId: input.jobId,
      shotId: null,
      requestId: "fixturereference",
    },
    generatedAt: now,
    createdAt: now,
  });
  return { assetId: id, sha256: digest };
}

function planScript(shotIds: readonly string[]): string {
  return JSON.stringify({
    title: "remote-runtime-fixture",
    role_list: [],
    storyboard_list: shotIds.map((id, index) => ({
      id,
      duration: 2,
      scene: ["街", "屋", "路"][index] ?? "街",
      action: ["走", "坐", "看"][index] ?? "走",
      camera: ["中景", "近景", "远景"][index] ?? "中景",
      emotion: "静",
      dialogue: "",
      roles: [],
    })),
  });
}

async function writeOperatorConfig(input: {
  readonly file: string;
  readonly projectId: number;
  readonly externalProjectId: string;
  readonly hostProjectId: string;
  readonly journalFile: string;
  readonly tokenEnv: string;
}): Promise<void> {
  await writeJsonFile(input.file, {
    schemaVersion: 1,
    endpoint: "http://127.0.0.1:5799",
    tokenEnv: input.tokenEnv,
    recipe: { id: "fixture-local-video", version: "1", available: true },
    projectMapping: {
      externalProjectId: input.externalProjectId,
      projectId: input.projectId,
      serviceMemberId: "existing-member",
      mappingRevision: 1,
      hostProjectId: input.hostProjectId,
    },
    importJournalFile: input.journalFile,
  });
}

type Scenario = {
  readonly projectId: number;
  readonly externalProjectId: string;
  readonly hostProjectId: string;
  readonly configFile: string;
  readonly planFile: string;
  readonly journalFile: string;
  readonly env: NodeJS.ProcessEnv;
  readonly shots: ReadonlyArray<{ sourceShotId: string; assetId: string; sha256: string }>;
};

async function createScenario(options: {
  readonly projectId: number;
  readonly shotCount?: number;
  readonly externalProjectId?: string;
}): Promise<Scenario> {
  scenarioSeq += 1;
  const projectId = options.projectId;
  const externalProjectId =
    options.externalProjectId ?? `ext-plan-${scenarioSeq}`;
  const hostProjectId = `host-project-${scenarioSeq}`;
  const dir = path.join(testRoot, `scenario-${scenarioSeq}`);
  await mkdir(dir, { recursive: true });
  const journalFile = path.join(dir, "imports.json");
  const configFile = path.join(dir, "operator.json");
  const planFile = path.join(dir, "plan.json");
  const tokenEnv = `FAKE_PARK_REMOTE_TOKEN_${scenarioSeq}`;
  await writeOperatorConfig({
    file: configFile,
    projectId,
    externalProjectId,
    hostProjectId,
    journalFile,
    tokenEnv,
  });
  const shotCount = options.shotCount ?? 3;
  const shotIds = Array.from({ length: shotCount }, (_, index) => `s${index + 1}`);
  const shots: Array<{ sourceShotId: string; assetId: string; sha256: string }> = [];
  for (let index = 0; index < shotCount; index += 1) {
    const seeded = await seedImageAsset({
      projectId,
      png: PNG_FIXTURES[index % PNG_FIXTURES.length]!,
      jobId: `fixture-${scenarioSeq}-${index}`,
    });
    shots.push({
      sourceShotId: shotIds[index]!,
      assetId: seeded.assetId,
      sha256: seeded.sha256,
    });
  }
  await writeJsonFile(planFile, {
    schemaVersion: 1,
    projectId,
    externalProjectId,
    requestId: `impplan_${scenarioSeq}_${Date.now().toString(36)}`,
    sourceRevision: `rev-${scenarioSeq}`,
    script: planScript(shotIds),
    shots: shots.map((shot) => ({
      sourceShotId: shot.sourceShotId,
      referenceProjectAssetId: shot.assetId,
      expectedSha256: shot.sha256,
    })),
  });
  const env: NodeJS.ProcessEnv = {
    AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: configFile,
    AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE: planFile,
    AISTORY_PARK_COMFY_RUNS_FILE: path.join(dir, "runs.json"),
    AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION: "local_development",
    AISTORY_PROJECT_ASSET_DIR: process.env.AISTORY_PROJECT_ASSET_DIR,
    AISTORY_CACHE_DIR: process.env.AISTORY_CACHE_DIR,
    [tokenEnv]: TOKEN,
  };
  return {
    projectId,
    externalProjectId,
    hostProjectId,
    configFile,
    planFile,
    journalFile,
    env,
    shots,
  };
}

function controllerFor(
  scenario: Scenario,
  fake: ReturnType<typeof createFakeHost>,
): InstanceType<typeof ParkComfyRemoteRuntimeController> {
  return new ParkComfyRemoteRuntimeController({
    env: scenario.env,
    importPort: fake.importPort as never,
    r1Port: fake.r1Port as never,
    createRepository: () => new InMemoryParkComfyRunRepository(),
    createAuthority: () => authorityStub as never,
  });
}

try {
  // -------------------------------------------------------------------------
  // 1. No env/config: existing fail-closed capability, GET/page load only.
  // -------------------------------------------------------------------------
  const runsFile = path.join(stateDir, "no-config-runs.json");
  delete process.env.AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE;
  delete process.env.AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE;
  delete process.env.AISTORY_PARK_COMFY_RUNS_FILE;
  delete process.env.AISTORY_PARK_COMFY_SHOT_MANIFEST_FILE;
  const noEnvService = getLocalMiniDramaParkComfyService({
    ...process.env,
    AISTORY_PARK_COMFY_RUNS_FILE: runsFile,
  });
  const expectedCapability = await noEnvService.getCapability();
  const capabilityResponse = await capabilityRoute.handleParkComfyCapabilityGet(
    request("http://127.0.0.1:4200/api/localminidrama/park-comfy/capability", {
      headers: { host: "127.0.0.1:4200" },
    }),
    routeDeps,
  );
  assert.equal(capabilityResponse.status, 200);
  const capabilityBody = (await capabilityResponse.json()) as {
    ok: boolean;
    data: {
      available: boolean;
      video: { state: string };
      composition: { state: string };
      trustedImport: { state: string; blockers: Array<{ code: string }> };
      operations: readonly string[];
    };
  };
  assert.equal(capabilityBody.ok, true);
  assert.equal(capabilityBody.data.available, false);
  assert.equal(capabilityBody.data.video.state, "not_configured");
  assert.equal(capabilityBody.data.composition.state, "not_configured");
  assert.equal(capabilityBody.data.trustedImport.state, "not_configured");
  assert.equal(capabilityBody.data.available, expectedCapability.available);
  assert.deepEqual(
    capabilityBody.data.trustedImport.blockers.map((blocker) => blocker.code),
    expectedCapability.trustedImport.blockers.map((blocker) => blocker.code),
  );
  assert.equal(
    capabilityBody.data.trustedImport.blockers.some(
      (blocker) => blocker.code === "trusted_import_not_started",
    ),
    false,
  );

  // The no-config GET still projects an honest storyboard state, but it reads
  // only the existing LocalMiniDrama reader. Point that reader at a
  // non-loopback candidate so this zero-network test never dials a local
  // service and deterministically exercises the honest "unreadable" path.
  const previousBackendUrl = process.env.LOCAL_MINIDRAMA_BACKEND_URL;
  process.env.LOCAL_MINIDRAMA_BACKEND_URL = "https://backend.invalid:5679";
  const importStatusResponse = await importsRoute.handleParkComfyImportsGet(
    request(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/imports?projectId=7",
      { headers: { host: "127.0.0.1:4200" } },
    ),
    routeDeps,
  );
  assert.equal(importStatusResponse.status, 200);
  const importStatusBody = (await importStatusResponse.json()) as {
    ok: boolean;
    data: {
      state: string;
      configured: boolean;
      available: boolean;
      shotCount: number;
      sourceRevisionLabel: string | null;
      shots: unknown[];
      blockers: Array<{ code: string; message: string }>;
    };
  };
  assert.equal(importStatusBody.ok, true);
  assert.equal(importStatusBody.data.state, "not_started");
  assert.equal(importStatusBody.data.configured, false);
  assert.equal(importStatusBody.data.available, false);
  assert.equal(importStatusBody.data.shotCount, 0);
  assert.equal(importStatusBody.data.sourceRevisionLabel, null);
  assert.deepEqual(importStatusBody.data.shots, []);
  assert.equal(
    importStatusBody.data.blockers.some(
      (blocker) => blocker.code === "trusted_source_import_not_configured",
    ),
    true,
  );
  if (previousBackendUrl === undefined) {
    delete process.env.LOCAL_MINIDRAMA_BACKEND_URL;
  } else {
    process.env.LOCAL_MINIDRAMA_BACKEND_URL = previousBackendUrl;
  }

  const runsResponse = await runsRoute.handleParkComfyRunsGet(
    request("http://127.0.0.1:4200/api/localminidrama/park-comfy/runs?projectId=7", {
      headers: { host: "127.0.0.1:4200" },
    }),
    routeDeps,
  );
  assert.equal(runsResponse.status, 200);
  const runsBody = (await runsResponse.json()) as {
    ok: boolean;
    data: { items: unknown[] };
  };
  assert.equal(runsBody.ok, true);
  assert.deepEqual(runsBody.data.items, []);

  const startResponse = await runsRoute.handleParkComfyRunsPost(
    loopbackMutation(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/runs",
      JSON.stringify({ projectId: 7 }),
    ),
    routeDeps,
  );
  assert.equal(startResponse.status, 503);

  assert.equal(await exists(runsFile), false);
  assert.equal(await exists(path.join(testRoot, "public")), false);
  assert.equal(await exists(path.join(testRoot, "cache")), false);

  const nonLoopback = await importsRoute.handleParkComfyImportsGet(
    request("http://evil.example/api/localminidrama/park-comfy/imports?projectId=7"),
    routeDeps,
  );
  assert.equal(nonLoopback.status, 403);
  const noOrigin = await importsRoute.handleParkComfyImportsPost(
    request("http://127.0.0.1:4200/api/localminidrama/park-comfy/imports", {
      method: "POST",
      headers: { host: "127.0.0.1:4200", "content-type": "application/json" },
      body: JSON.stringify({ projectId: 7 }),
    }),
    routeDeps,
  );
  assert.equal(noOrigin.status, 403);
  const badBody = await importsRoute.handleParkComfyImportsPost(
    loopbackMutation(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/imports",
      JSON.stringify({ projectId: 7, approved: true }),
    ),
    routeDeps,
  );
  assert.equal(badBody.status, 400);

  // Default/no injected auth remains blocked at the real route wrapper.
  const anonymousCapability = await capabilityRoute.handleParkComfyCapabilityGet(
    request("http://127.0.0.1:4200/api/localminidrama/park-comfy/capability", {
      headers: { host: "127.0.0.1:4200" },
    }),
    { requireUser: async () => ({ userId: "anonymous", authType: "anonymous" }) },
  );
  assert.equal(anonymousCapability.status, 401);
  const unauthRuns = await runsRoute.handleParkComfyRunsGet(
    request("http://127.0.0.1:4200/api/localminidrama/park-comfy/runs?projectId=7", {
      headers: { host: "127.0.0.1:4200" },
    }),
    { requireUser: async () => Response.json({ error: "Unauthorized" }, { status: 401 }) },
  );
  assert.equal(unauthRuns.status, 401);
  check("no-env-existing-fail-closed-get-page-load-zero-file-host-mutation");

  // -------------------------------------------------------------------------
  // 2. Relative/public/mismatched/unknown-field selectors rejected pre-host.
  // -------------------------------------------------------------------------
  {
    const scenario = await createScenario({ projectId: 401 });
    const relative = createFakeHost();
    const relativeController = new ParkComfyRemoteRuntimeController({
      env: {
        ...scenario.env,
        AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: "relative/operator.json",
      },
      importPort: relative.importPort as never,
      r1Port: relative.r1Port as never,
      createRepository: () => new InMemoryParkComfyRunRepository(),
      createAuthority: () => authorityStub as never,
    });
    const rejected = await relativeController.importSelectedProject({
      projectId: scenario.projectId,
    });
    assert.equal(rejected.ok, false);
    if (rejected.ok) throw new Error("unreachable");
    assert.equal(rejected.status, 503);
    relative.assertNoHostCall();
    const relativeStatus = await relativeController.getPublicImportStatus(
      scenario.projectId,
    );
    assert.equal(relativeStatus.available, false);
    assert.equal(relativeStatus.configured, false);

    const publicConfig = path.join(testRoot, "public", "operator.json");
    await writeJsonFile(publicConfig, { anything: true });
    const publicConfigController = new ParkComfyRemoteRuntimeController({
      env: {
        ...scenario.env,
        AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: publicConfig,
      },
      importPort: relative.importPort as never,
      r1Port: relative.r1Port as never,
      createRepository: () => new InMemoryParkComfyRunRepository(),
      createAuthority: () => authorityStub as never,
    });
    const publicConfigRejected =
      await publicConfigController.importSelectedProject({
        projectId: scenario.projectId,
      });
    assert.equal(publicConfigRejected.ok, false);
    if (publicConfigRejected.ok) throw new Error("unreachable");
    assert.equal(publicConfigRejected.status, 503);
    relative.assertNoHostCall();

    const publicPlan = path.join(testRoot, "public", "plan.json");
    await writeJsonFile(publicPlan, { anything: true });
    const publicPlanController = new ParkComfyRemoteRuntimeController({
      env: {
        ...scenario.env,
        AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE: publicPlan,
      },
      importPort: relative.importPort as never,
      r1Port: relative.r1Port as never,
      createRepository: () => new InMemoryParkComfyRunRepository(),
      createAuthority: () => authorityStub as never,
    });
    const publicPlanRejected =
      await publicPlanController.importSelectedProject({
        projectId: scenario.projectId,
      });
    assert.equal(publicPlanRejected.ok, false);
    relative.assertNoHostCall();

    const unknownConfigFile = path.join(testRoot, "scenario-401-extra", "operator.json");
    const parsedConfig = JSON.parse(
      await readFile(scenario.configFile, "utf8"),
    ) as Record<string, unknown>;
    await writeJsonFile(unknownConfigFile, { ...parsedConfig, approved: true });
    const unknownConfigController = new ParkComfyRemoteRuntimeController({
      env: {
        ...scenario.env,
        AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: unknownConfigFile,
      },
      importPort: relative.importPort as never,
      r1Port: relative.r1Port as never,
      createRepository: () => new InMemoryParkComfyRunRepository(),
      createAuthority: () => authorityStub as never,
    });
    const unknownConfigRejected =
      await unknownConfigController.importSelectedProject({
        projectId: scenario.projectId,
      });
    assert.equal(unknownConfigRejected.ok, false);
    if (unknownConfigRejected.ok) throw new Error("unreachable");
    assert.equal(unknownConfigRejected.status, 400);
    relative.assertNoHostCall();

    const parsedPlan = JSON.parse(
      await readFile(scenario.planFile, "utf8"),
    ) as Record<string, unknown>;
    const unknownPlanFile = path.join(testRoot, "scenario-401-extra", "plan.json");
    await writeJsonFile(unknownPlanFile, { ...parsedPlan, localPath: "/tmp/ref.png" });
    const unknownPlanController = new ParkComfyRemoteRuntimeController({
      env: {
        ...scenario.env,
        AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE: unknownPlanFile,
      },
      importPort: relative.importPort as never,
      r1Port: relative.r1Port as never,
      createRepository: () => new InMemoryParkComfyRunRepository(),
      createAuthority: () => authorityStub as never,
    });
    await assert.rejects(
      () => loadParkComfyTrustedImportPlanFile(unknownPlanFile),
      /unknown|missing/i,
    );
    const unknownPlanRejected =
      await unknownPlanController.importSelectedProject({
        projectId: scenario.projectId,
      });
    assert.equal(unknownPlanRejected.ok, false);
    assert.equal(unknownPlanRejected.ok ? 0 : unknownPlanRejected.status, 400);
    relative.assertNoHostCall();

    for (const mutate of [
      (value: Record<string, unknown>) => ({ ...value, projectId: 999 }),
      (value: Record<string, unknown>) => ({
        ...value,
        externalProjectId: "ext-other-project",
      }),
      (value: Record<string, unknown>) => ({
        ...value,
        shots: [
          {
            ...(value.shots as Array<Record<string, unknown>>)[0]!,
            sourceShotId: "sx",
          },
        ],
      }),
    ]) {
      const mismatchedFile = path.join(
        testRoot,
        "scenario-401-extra",
        `plan-${Math.random().toString(16).slice(2)}.json`,
      );
      await writeJsonFile(mismatchedFile, mutate(parsedPlan));
      const mismatchedController = new ParkComfyRemoteRuntimeController({
        env: {
          ...scenario.env,
          AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE: mismatchedFile,
        },
        importPort: relative.importPort as never,
        r1Port: relative.r1Port as never,
        createRepository: () => new InMemoryParkComfyRunRepository(),
        createAuthority: () => authorityStub as never,
      });
      const mismatchResult =
        await mismatchedController.importSelectedProject({
          projectId: scenario.projectId,
        });
      assert.equal(mismatchResult.ok, false);
      relative.assertNoHostCall();
    }

    const partialController = new ParkComfyRemoteRuntimeController({
      env: {
        AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: scenario.configFile,
      },
      importPort: relative.importPort as never,
      r1Port: relative.r1Port as never,
      createRepository: () => new InMemoryParkComfyRunRepository(),
      createAuthority: () => authorityStub as never,
    });
    const partialRejected = await partialController.importSelectedProject({
      projectId: scenario.projectId,
    });
    assert.equal(partialRejected.ok, false);
    if (partialRejected.ok) throw new Error("unreachable");
    assert.equal(partialRejected.status, 400);
    relative.assertNoHostCall();

    // Route-level rejection of an unsafe explicit selector (no host, no file).
    const routeRunsFile = path.join(stateDir, "route-rejected-runs.json");
    process.env.AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE = "relative/config.json";
    process.env.AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE = scenario.planFile;
    process.env.AISTORY_PARK_COMFY_RUNS_FILE = routeRunsFile;
    const routeRejected = await importsRoute.handleParkComfyImportsPost(
      loopbackMutation(
        "http://127.0.0.1:4200/api/localminidrama/park-comfy/imports",
        JSON.stringify({ projectId: scenario.projectId }),
      ),
      routeDeps,
    );
    assert.equal(routeRejected.status >= 400, true);
    assert.equal(await exists(routeRunsFile), false);
    delete process.env.AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE;
    delete process.env.AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE;
    delete process.env.AISTORY_PARK_COMFY_RUNS_FILE;
    // parseParkComfyTrustedImportPlan is strict on its own as well.
    assert.throws(() => parseParkComfyTrustedImportPlan({ ...parsedPlan, unknown: 1 }));

    // A valid explicit selector makes the capability GET report
    // `trusted_import_not_started` with no host call and no file mutation.
    const explicitRunsFile = path.join(
      stateDir,
      "explicit-unimported-runs.json",
    );
    process.env.AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE =
      scenario.configFile;
    process.env.AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE = scenario.planFile;
    process.env.AISTORY_PARK_COMFY_RUNS_FILE = explicitRunsFile;
    const explicitCapabilityResponse = await capabilityRoute.handleParkComfyCapabilityGet(
      request("http://127.0.0.1:4200/api/localminidrama/park-comfy/capability", {
        headers: { host: "127.0.0.1:4200" },
      }),
      routeDeps,
    );
    assert.equal(explicitCapabilityResponse.status, 200);
    const explicitCapabilityBody = (await explicitCapabilityResponse.json()) as {
      ok: boolean;
      data: {
        available: boolean;
        trustedImport: { state: string; blockers: Array<{ code: string }> };
      };
    };
    assert.equal(explicitCapabilityBody.ok, true);
    assert.equal(explicitCapabilityBody.data.available, false);
    assert.equal(
      explicitCapabilityBody.data.trustedImport.state,
      "not_configured",
    );
    assert.equal(
      explicitCapabilityBody.data.trustedImport.blockers.some(
        (blocker) => blocker.code === "trusted_import_not_started",
      ),
      true,
    );
    assert.equal(await exists(explicitRunsFile), false);

    await bindRouteProject(401);
    const explicitStatusResponse = await importsRoute.handleParkComfyImportsGet(
      request(
        `http://127.0.0.1:4200/api/localminidrama/park-comfy/imports?projectId=${scenario.projectId}`,
        { headers: { host: "127.0.0.1:4200" } },
      ),
      routeDeps,
    );
    assert.equal(explicitStatusResponse.status, 200);
    const explicitStatusBody = (await explicitStatusResponse.json()) as {
      ok: boolean;
      data: {
        state: string;
        configured: boolean;
        available: boolean;
        shotCount: number;
      };
    };
    assert.equal(explicitStatusBody.data.state, "not_started");
    assert.equal(explicitStatusBody.data.configured, true);
    assert.equal(explicitStatusBody.data.available, true);
    assert.equal(explicitStatusBody.data.shotCount, 3);
    assert.equal(await exists(explicitRunsFile), false);
    delete process.env.AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE;
    delete process.env.AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE;
    delete process.env.AISTORY_PARK_COMFY_RUNS_FILE;
    check("explicit-selector-capability-not-started-no-host-no-mutation");
    check("relative-public-mismatched-unknown-field-selector-rejected-before-host");
  }

  // -------------------------------------------------------------------------
  // 3. ProjectAsset wrong project / non-image / cache mismatch rejections.
  // -------------------------------------------------------------------------
  {
    const assetCases: Array<{
      readonly name: string;
      readonly prepare: (projectId: number) => Promise<{
        plan: Record<string, unknown>;
        config: Record<string, unknown>;
      }>;
    }> = [];

    const basePlanFor = async (
      projectId: number,
      assetId: string,
      expectedSha256: string,
    ) => {
      const shotIds = ["s1"];
      return {
        schemaVersion: 1,
        projectId,
        externalProjectId: `ext-asset-${projectId}`,
        requestId: `impasset_${projectId}_${Date.now().toString(36)}`,
        sourceRevision: "rev-asset",
        script: planScript(shotIds),
        shots: [
          {
            sourceShotId: "s1",
            referenceProjectAssetId: assetId,
            expectedSha256,
          },
        ],
      };
    };
    const baseConfigFor = (projectId: number) => ({
      schemaVersion: 1,
      endpoint: "http://127.0.0.1:5799",
      tokenEnv: `FAKE_ASSET_TOKEN_${projectId}`,
      recipe: { id: "fixture-local-video", version: "1", available: true },
      projectMapping: {
        externalProjectId: `ext-asset-${projectId}`,
        projectId,
        serviceMemberId: "existing-member",
        mappingRevision: 1,
        hostProjectId: `host-asset-${projectId}`,
      },
    });

    const seedRawAsset = async (input: {
      readonly projectId: number;
      readonly url: string;
      readonly contentHash: string;
      readonly contentType: string;
      readonly bytes: number;
      readonly modality: "image" | "video";
      readonly jobId: string;
    }): Promise<string> => {
      const now = new Date().toISOString();
      const id = randomUUID();
      await saveProjectAssetIfAbsent({
        id,
        projectId: input.projectId,
        jobId: input.jobId,
        provider: "park-comfy",
        modality: input.modality,
        status: "ready",
        name: `asset ${input.jobId}`,
        url: input.url,
        contentHash: input.contentHash,
        contentType: input.contentType,
        bytes: input.bytes,
        orientation: "square",
        provenance: {
          source: "aistory-park-comfy",
          runId: input.jobId,
          shotId: null,
          requestId: "fixtureasset",
        },
        generatedAt: now,
        createdAt: now,
      });
      return id;
    };

    const pngBytes = PNG_FIXTURES[0]!;
    const pngDigest = sha256Bytes(pngBytes);
    const cachedPng = await cacheMediaBytes(pngBytes, "image/png");
    const cachedJpeg = await cacheMediaBytes(pngBytes, "image/jpeg");

    // 3a. Reference asset belongs to a different project.
    assetCases.push({
      name: "wrong-project",
      prepare: async (projectId) => {
        const foreignAssetId = await seedImageAsset({
          projectId: projectId + 1000,
          png: pngBytes,
          jobId: `foreign-${projectId}`,
        }).then((seeded) => seeded.assetId);
        return {
          plan: await basePlanFor(projectId, foreignAssetId, pngDigest),
          config: baseConfigFor(projectId),
        };
      },
    });
    // 3b. Non-image modality.
    assetCases.push({
      name: "non-image-modality",
      prepare: async (projectId) => {
        const assetId = await seedRawAsset({
          projectId,
          url: cachedPng.url,
          contentHash: pngDigest,
          contentType: "image/png",
          bytes: pngBytes.length,
          modality: "video",
          jobId: `video-modality-${projectId}`,
        });
        return {
          plan: await basePlanFor(projectId, assetId, pngDigest),
          config: baseConfigFor(projectId),
        };
      },
    });
    // 3c. Non-image MIME.
    assetCases.push({
      name: "non-image-mime",
      prepare: async (projectId) => {
        const assetId = await seedRawAsset({
          projectId,
          url: cachedPng.url,
          contentHash: pngDigest,
          contentType: "image/gif",
          bytes: pngBytes.length,
          modality: "image",
          jobId: `gif-mime-${projectId}`,
        });
        return {
          plan: await basePlanFor(projectId, assetId, pngDigest),
          config: baseConfigFor(projectId),
        };
      },
    });
    // 3d. Plan hash differs from the ProjectAsset hash.
    assetCases.push({
      name: "expected-hash-mismatch",
      prepare: async (projectId) => {
        const assetId = await seedRawAsset({
          projectId,
          url: cachedPng.url,
          contentHash: pngDigest,
          contentType: "image/png",
          bytes: pngBytes.length,
          modality: "image",
          jobId: `expected-hash-${projectId}`,
        });
        return {
          plan: await basePlanFor(projectId, assetId, "0".repeat(64)),
          config: baseConfigFor(projectId),
        };
      },
    });
    // 3e. Cached bytes do not match both hashes.
    assetCases.push({
      name: "cache-hash-mismatch",
      prepare: async (projectId) => {
        const bogus = "2".repeat(64);
        const assetId = await seedRawAsset({
          projectId,
          url: cachedPng.url,
          contentHash: bogus,
          contentType: "image/png",
          bytes: pngBytes.length,
          modality: "image",
          jobId: `cache-hash-${projectId}`,
        });
        return {
          plan: await basePlanFor(projectId, assetId, bogus),
          config: baseConfigFor(projectId),
        };
      },
    });
    // 3f. Cached byte length differs from the ProjectAsset record.
    assetCases.push({
      name: "cache-length-mismatch",
      prepare: async (projectId) => {
        const assetId = await seedRawAsset({
          projectId,
          url: cachedPng.url,
          contentHash: pngDigest,
          contentType: "image/png",
          bytes: pngBytes.length + 1,
          modality: "image",
          jobId: `cache-length-${projectId}`,
        });
        return {
          plan: await basePlanFor(projectId, assetId, pngDigest),
          config: baseConfigFor(projectId),
        };
      },
    });
    // 3g. Cached bytes are missing.
    assetCases.push({
      name: "cache-missing",
      prepare: async (projectId) => {
        const assetId = await seedRawAsset({
          projectId,
          url: `/api/aistory-cache/media/${"a".repeat(64)}.png`,
          contentHash: pngDigest,
          contentType: "image/png",
          bytes: pngBytes.length,
          modality: "image",
          jobId: `cache-missing-${projectId}`,
        });
        return {
          plan: await basePlanFor(projectId, assetId, pngDigest),
          config: baseConfigFor(projectId),
        };
      },
    });
    // 3h. Uncontrolled asset URL.
    assetCases.push({
      name: "uncontrolled-url",
      prepare: async (projectId) => {
        const assetId = await seedRawAsset({
          projectId,
          url: "https://example.com/reference.png",
          contentHash: pngDigest,
          contentType: "image/png",
          bytes: pngBytes.length,
          modality: "image",
          jobId: `uncontrolled-${projectId}`,
        });
        return {
          plan: await basePlanFor(projectId, assetId, pngDigest),
          config: baseConfigFor(projectId),
        };
      },
    });
    // 3i. Cached extension/MIME disagree with the ProjectAsset record.
    assetCases.push({
      name: "cache-mime-mismatch",
      prepare: async (projectId) => {
        const assetId = await seedRawAsset({
          projectId,
          url: cachedJpeg.url,
          contentHash: pngDigest,
          contentType: "image/png",
          bytes: pngBytes.length,
          modality: "image",
          jobId: `cache-mime-${projectId}`,
        });
        return {
          plan: await basePlanFor(projectId, assetId, pngDigest),
          config: baseConfigFor(projectId),
        };
      },
    });

    let caseProject = 500;
    for (const assetCase of assetCases) {
      caseProject += 1;
      const projectId = caseProject;
      const prepared = await assetCase.prepare(projectId);
      const dir = path.join(testRoot, `asset-case-${projectId}`);
      await mkdir(dir, { recursive: true });
      const configFile = path.join(dir, "operator.json");
      const planFile = path.join(dir, "plan.json");
      await writeJsonFile(configFile, prepared.config);
      await writeJsonFile(planFile, prepared.plan);
      const env: NodeJS.ProcessEnv = {
        AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: configFile,
        AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE: planFile,
        AISTORY_PARK_COMFY_RUNS_FILE: path.join(dir, "runs.json"),
        AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION: "local_development",
        AISTORY_PROJECT_ASSET_DIR: process.env.AISTORY_PROJECT_ASSET_DIR,
        AISTORY_CACHE_DIR: process.env.AISTORY_CACHE_DIR,
      };
      const fake = createFakeHost();
      const controller = new ParkComfyRemoteRuntimeController({
        env,
        importPort: fake.importPort as never,
        r1Port: fake.r1Port as never,
        createRepository: () => new InMemoryParkComfyRunRepository(),
        createAuthority: () => authorityStub as never,
      });
      const result = await controller.importSelectedProject({ projectId });
      assert.equal(
        result.ok,
        false,
        `asset case ${assetCase.name} must be rejected`,
      );
      if (result.ok) throw new Error("unreachable");
      assert.equal(result.status, 400, `asset case ${assetCase.name} status`);
      fake.assertNoHostCall();
      const plan = await loadParkComfyTrustedImportPlanFile(planFile);
      await assert.rejects(
        () => buildParkComfyTrustedImportRequest({ plan, projectId }),
        `asset case ${assetCase.name} build must fail closed`,
      );
      const assetsAfter = await listProjectAssets(projectId);
      assert.equal(
        assetsAfter.total,
        assetCase.name === "wrong-project" ? 0 : 1,
        "no extra asset is created",
      );
    }
    check("project-asset-wrong-project-non-image-cache-hash-length-mime-rejected");
  }

  // -------------------------------------------------------------------------
  // 5/6. Foreign browser project id, then post-import blocked capability/start.
  // -------------------------------------------------------------------------
  {
    const scenario = await createScenario({ projectId: 601 });
    const fake = createFakeHost();
    const controller = controllerFor(scenario, fake);

    const foreign = await controller.importSelectedProject({ projectId: 699 });
    assert.equal(foreign.ok, false);
    if (foreign.ok) throw new Error("unreachable");
    assert.equal(foreign.status, 409);
    fake.assertNoHostCall();
    assert.equal((await listProjectAssets(699)).total, 0);
    assert.equal((await listProjectAssets(601)).total, 3);
    const foreignStatus = await controller.getPublicImportStatus(699);
    assert.equal(foreignStatus.available, false);
    assert.equal(foreignStatus.configured, true);
    assert.equal(foreignStatus.shotCount, 0);
    fake.assertNoHostCall();
    check("wrong-browser-project-zero-import-host-calls-no-asset-reuse");

    const preImport = await controller.getPublicImportStatus(601);
    assert.equal(preImport.state, "not_started");
    assert.equal(preImport.available, true);
    assert.equal(preImport.shotCount, 3);
    fake.assertNoHostCall();

    // GET capability before any import is mutation-free and reports an honest
    // `trusted_import_not_started` part without contacting the private host.
    const preImportCapability = await controller.getCapability();
    assert.equal(preImportCapability.available, false);
    assert.equal(preImportCapability.trustedImport.state, "not_configured");
    assert.equal(
      preImportCapability.trustedImport.blockers.some(
        (blocker) => blocker.code === "trusted_import_not_started",
      ),
      true,
    );
    assert.equal(
      preImportCapability.blockers.some(
        (blocker) => blocker.code === "approval_relay_not_configured",
      ),
      false,
    );
    fake.assertNoHostCall();
    check("pre-import-capability-trusted-import-not-started-zero-host-call");

    const imported = await controller.importSelectedProject({ projectId: 601 });
    assert.equal(imported.ok, true);
    if (!imported.ok) throw new Error("unreachable");
    assert.equal(imported.data.state, "needs_confirmation");
    assert.equal(imported.data.shotCount, 3);
    assert.match(imported.data.sourceRevisionLabel ?? "", /^rev-\d+$/);
    assert.equal(typeof imported.data.sourceRevisionHash, "string");
    const importDto = JSON.stringify(imported.data);
    for (const forbidden of [
      "importId",
      "productionId",
      "draftId",
      "sourceContextId",
      "hostProjectId",
      scenario.hostProjectId,
      "http://127.0.0.1:5799",
      TOKEN,
      scenario.configFile,
      scenario.planFile,
      scenario.shots[0]!.assetId,
      "mediaId",
    ]) {
      assert.equal(importDto.includes(forbidden), false, `import DTO leaked ${forbidden}`);
    }
    assert.equal(fake.calls.createImport, 1);
    assert.equal(fake.calls.createUpload, 3);
    assert.equal(fake.calls.getImport, 0);

    const replay = await controller.importSelectedProject({ projectId: 601 });
    assert.equal(replay.ok, true);
    assert.equal(fake.calls.createImport, 1);
    assert.equal(fake.calls.createUpload, 3);

    const capability = await controller.getCapability();
    assert.equal(capability.available, false);
    assert.equal(capability.video.state, "ready");
    assert.equal(capability.trustedImport.state, "blocked");
    const capabilityCodes = new Set(
      capability.blockers.map((blocker) => blocker.code),
    );
    assert.ok(capabilityCodes.has("review_required"));
    assert.equal(capabilityCodes.has("approval_relay_not_configured"), false);

    const service = controller.getService();
    const blockedStart = await service.start({ projectId: 601 });
    assert.equal(blockedStart.ok, false);
    if (blockedStart.ok) throw new Error("unreachable");
    assert.equal(blockedStart.code, "provider_unavailable");
    assert.equal(
      blockedStart.blockers.some((blocker) => blocker.code === "review_required"),
      true,
    );
    assert.equal(fake.calls.prepare, 0);
    assert.equal(fake.calls.createRequest, 0);
    assert.equal(fake.calls.query, 0);
    assert.equal(fake.calls.getArtifact, 0);
    assert.equal(fake.calls.download, 0);

    for (const body of [
      { projectId: 601, approved: true },
      { projectId: 601, projectMapping: { hostProjectId: "x" } },
      { projectId: 601, sourceContextId: "x" },
    ]) {
      const attempt = await service.start(body);
      assert.equal(attempt.ok, false);
      if (attempt.ok) throw new Error("unreachable");
      assert.equal(attempt.code, "unknown_field");
    }
    assert.equal(fake.calls.prepare, 0);
    assert.equal(fake.calls.createRequest, 0);
    const runs = await service.listRuns(601);
    assert.equal(runs.ok, true);
    if (!runs.ok) throw new Error("unreachable");
    assert.equal(runs.data.length, 0);
    check("post-import-capability-start-blocked-approval-relay-zero-video-compose");
  }

  // -------------------------------------------------------------------------
  // 6b. A failed explicit import keeps capability blocked with only the
  //     redacted failed-import blockers (no secret/path/host identity).
  // -------------------------------------------------------------------------
  {
    const scenario = await createScenario({ projectId: 651 });
    const fake = createFakeHost();
    const failingPort = {
      ...fake.importPort,
      async createImport() {
        fake.calls.createImport += 1;
        throw new LocalDramaImportError("response_invalid", {
          message: "synthetic import failure",
        });
      },
    };
    const controller = new ParkComfyRemoteRuntimeController({
      env: scenario.env,
      importPort: failingPort as never,
      r1Port: fake.r1Port as never,
      createRepository: () => new InMemoryParkComfyRunRepository(),
      createAuthority: () => authorityStub as never,
    });
    const failedImport = await controller.importSelectedProject({
      projectId: 651,
    });
    assert.equal(failedImport.ok, false);
    if (failedImport.ok) throw new Error("unreachable");
    assert.equal(failedImport.status, 502);
    assert.equal(fake.calls.prepare, 0);
    assert.equal(fake.calls.createRequest, 0);

    const failedStatus = await controller.getPublicImportStatus(651);
    assert.equal(failedStatus.state, "failed");
    const failedCapability = await controller.getCapability();
    assert.equal(failedCapability.available, false);
    assert.equal(failedCapability.trustedImport.state, "blocked");
    assert.deepEqual(
      failedCapability.trustedImport.blockers.map((blocker) => blocker.code),
      ["trusted_import_failed"],
    );
    assert.deepEqual(
      failedCapability.trustedImport.blockers.map((blocker) => blocker.code),
      failedStatus.blockers.map((blocker) => blocker.code),
    );
    const failedCapabilityDto = JSON.stringify(failedCapability);
    for (const forbidden of [
      TOKEN,
      scenario.configFile,
      scenario.planFile,
      scenario.hostProjectId,
      "http://127.0.0.1:5799",
    ]) {
      assert.equal(
        failedCapabilityDto.includes(forbidden),
        false,
        `failed capability leaked ${forbidden}`,
      );
    }
    check("failed-import-capability-blocked-redacted-no-host-identity");
  }

  // -------------------------------------------------------------------------
  // 7. Restart reloads the journal/import without duplicate upload or import.
  // -------------------------------------------------------------------------
  {
    const scenario = await createScenario({ projectId: 701 });
    const fake = createFakeHost();
    const first = controllerFor(scenario, fake);
    // Concurrent identical imports share one in-flight mutation.
    const concurrent = await Promise.all([
      first.importSelectedProject({ projectId: 701 }),
      first.importSelectedProject({ projectId: 701 }),
    ]);
    assert.equal(concurrent[0]!.ok, true);
    assert.equal(concurrent[1]!.ok, true);
    assert.equal(fake.calls.createImport, 1);
    assert.equal(fake.calls.createUpload, 3);
    const firstImport = concurrent[0]!;
    assert.equal(firstImport.ok, true);
    const assetsAfterFirst = (await listProjectAssets(701)).total;
    assert.equal(assetsAfterFirst, 3);

    const restartedFake = createFakeHost();
    // The fake host state is shared through the journal file only; the restarted
    // coordinator must read the durable journal and never re-begin an upload.
    const restartedHost = {
      calls: fake.calls,
      importPort: fake.importPort,
      r1Port: restartedFake.r1Port,
    };
    const restarted = new ParkComfyRemoteRuntimeController({
      env: scenario.env,
      importPort: restartedHost.importPort as never,
      r1Port: restartedHost.r1Port as never,
      createRepository: () => new InMemoryParkComfyRunRepository(),
      createAuthority: () => authorityStub as never,
    });
    // A fresh controller's first authorized GET reconciles the phase from the
    // durable provision/import data with one original-id GET only: no second
    // import POST, no new upload/approval/job.
    const statusAfterRestart = await restarted.getPublicImportStatus(701);
    assert.equal(statusAfterRestart.state, "needs_confirmation");
    assert.equal(statusAfterRestart.available, true);
    assert.equal(statusAfterRestart.shotCount, 3);
    assert.equal(fake.calls.createImport, 1, "zero duplicate host import POST");
    assert.equal(fake.calls.createUpload, 3, "zero duplicate upload");
    assert.equal(fake.calls.getImport, 1, "one original-id GET reconciliation");
    assert.equal(fake.calls.prepare, 0);
    assert.equal(fake.calls.createRequest, 0);
    assert.equal(fake.calls.query, 0);
    assert.equal((await listProjectAssets(701)).total, assetsAfterFirst);

    const restartedImport = await restarted.importSelectedProject({
      projectId: 701,
    });
    assert.equal(restartedImport.ok, true);
    if (!restartedImport.ok) throw new Error("unreachable");
    assert.equal(restartedImport.data.state, "needs_confirmation");
    assert.equal(restartedImport.data.shotCount, 3);
    assert.equal(fake.calls.createImport, 1, "no duplicate host import");
    assert.equal(fake.calls.createUpload, 3, "no duplicate upload");
    assert.equal(fake.calls.getImport, 1, "the replay reuses the reconciled phase");
    assert.equal((await listProjectAssets(701)).total, assetsAfterFirst);
    const restartedCapability = await restarted.getCapability();
    assert.equal(restartedCapability.available, false);
    assert.equal(
      restartedCapability.blockers.some(
        (blocker) => blocker.code === "review_required",
      ),
      true,
    );
    check("restart-get-reconciles-durable-phase-zero-post-zero-new-id");
  }

  // -------------------------------------------------------------------------
  // 7b. A transient original-id GET failure is never cached as a permanent
  //     reconcile miss: the next authorized GET retries the same original
  //     import id and restores the real phase with zero mutation.
  // -------------------------------------------------------------------------
  {
    const scenario = await createScenario({ projectId: 751 });
    const fake = createFakeHost();
    const first = controllerFor(scenario, fake);
    const firstImport = await first.importSelectedProject({ projectId: 751 });
    assert.equal(firstImport.ok, true);
    assert.equal(fake.calls.createImport, 1);
    assert.equal(fake.calls.createUpload, 3);

    const getImportIds: string[] = [];
    let transientFailures = 0;
    const transientPort = {
      ...fake.importPort,
      async getImport(importId: string) {
        getImportIds.push(importId);
        if (transientFailures === 0) {
          transientFailures += 1;
          throw new LocalDramaImportError("response_invalid", {
            message: "synthetic transient original-id GET failure",
          });
        }
        return fake.importPort.getImport(importId);
      },
    };
    const restarted = new ParkComfyRemoteRuntimeController({
      env: scenario.env,
      importPort: transientPort as never,
      r1Port: fake.r1Port as never,
      createRepository: () => new InMemoryParkComfyRunRepository(),
      createAuthority: () => authorityStub as never,
    });
    const transientStatus = await restarted.getPublicImportStatus(751);
    assert.equal(transientStatus.state, "not_started");
    const recoveredStatus = await restarted.getPublicImportStatus(751);
    assert.equal(recoveredStatus.state, "needs_confirmation");
    assert.equal(recoveredStatus.shotCount, 3);
    assert.equal(getImportIds.length, 2, "both original-id GETs are attempted");
    assert.equal(
      getImportIds[0],
      getImportIds[1],
      "both GETs use the same original import id",
    );
    assert.equal(fake.calls.getImport, 1, "one successful original-id GET");
    assert.equal(fake.calls.createImport, 1, "zero new import POST/new id");
    assert.equal(fake.calls.createUpload, 3, "zero new upload");
    assert.equal(fake.calls.prepare, 0);
    assert.equal(fake.calls.createRequest, 0);
    assert.equal(fake.calls.query, 0);
    check("transient-original-id-get-retried-next-get-restores-phase-zero-mutation");
  }

  // -------------------------------------------------------------------------
  // 8. Panel wording and no secret/path/host ids.
  // -------------------------------------------------------------------------
  {
    const panelSource = await readFile(
      path.join(process.cwd(), "components", "ParkComfyProductionPanel.tsx"),
      "utf8",
    );
    for (const fragment of [
      "准备本地制作导入",
      "已导入，等待真实用户确认参考图",
      "/api/localminidrama/park-comfy/imports",
      "JSON.stringify({ projectId })",
      "受信任导入状态",
      // Three-stage honest labels: `ready` never claims factory receipt.
      "已上传到 AIstory（未导入、未批准）",
      "三阶段：① 已上传到 AIstory（仅是本地参考图）→ ② 已导入工厂（等待确认）→ ③ 审图批准。",
      "可先上传本地参考图到 AIstory，但尚未导入工厂、尚未审图批准，因此不能准备导入。",
      "未读取工厂令牌、未联系工厂主机、也未导入。",
    ]) {
      assert.ok(panelSource.includes(fragment), `panel missing ${fragment}`);
    }
    // The panel must never present an uploaded local reference as already
    // imported, already approved or already received by the factory.
    for (const overclaim of [
      "参考图已就绪",
      "工厂已接收",
      "已导入工厂参考图",
      "审图已通过",
      "已批准",
    ]) {
      assert.equal(
        panelSource.includes(overclaim),
        false,
        `panel overclaims ${overclaim}`,
      );
    }
    for (const forbidden of [
      "hostProjectId",
      "sourceContextId",
      "mediaId",
      "importId",
      "productionId",
      "sourceRevisionHash",
      "tokenEnv",
      "projectMapping",
    ]) {
      assert.equal(
        panelSource.includes(forbidden),
        false,
        `panel leaked ${forbidden}`,
      );
    }
    assert.equal(/(^|[^A-Za-z])approved\s*:/.test(panelSource), false);
    assert.equal(/action:\s*"approve"/.test(panelSource), false);
    assert.equal(/api\/localminidrama\/park-comfy\/approve/.test(panelSource), false);

    const importsRouteSource = await readFile(
      path.join(
        process.cwd(),
        "lib",
        "localminidrama",
        "park-comfy",
        "importsRoute.ts",
      ),
      "utf8",
    );
    const [getPart, postPart] = importsRouteSource.split(
      "export async function handleParkComfyImportsPost",
    );
    assert.ok(getPart !== undefined && postPart !== undefined);
    assert.equal(getPart!.includes("importSelectedProject"), false);
    assert.equal(getPart!.includes("getPublicImportStatus"), true);
    assert.equal(postPart!.includes("assertTrustedLoopbackMutation"), true);
    assert.equal(postPart!.includes("importSelectedProject"), true);
    assert.equal(/approved/.test(importsRouteSource), false);
    check("panel-button-status-wording-no-secret-path-host-ids");
  }

  // -------------------------------------------------------------------------
  // 9. A configured remote product operation requires a durable journal file.
  // -------------------------------------------------------------------------
  {
    const scenario = await createScenario({ projectId: 901 });
    const config = JSON.parse(await readFile(scenario.configFile, "utf8")) as {
      importJournalFile?: string;
    };
    delete config.importJournalFile;
    await writeJsonFile(scenario.configFile, config);
    const fake = createFakeHost();
    const controller = controllerFor(scenario, fake);
    const rejected = await controller.importSelectedProject({
      projectId: 901,
    });
    assert.equal(rejected.ok, false);
    if (rejected.ok) throw new Error("unreachable");
    assert.equal(rejected.code, "invalid_request");
    assert.match(rejected.message, /导入日志|journal/);
    // Zero fetch/import/upload: no host method was ever reached.
    fake.assertNoHostCall();
    // No ephemeral fallback identity was written either.
    assert.equal(await exists(scenario.journalFile), false);
    const rejectedStatus = await controller.getPublicImportStatus(901);
    assert.equal(rejectedStatus.state, "not_started");
    fake.assertNoHostCall();

    // The import coordinator itself refuses an ephemeral journal.
    const plan = await loadParkComfyTrustedImportPlanFile(scenario.planFile);
    const request = await buildParkComfyTrustedImportRequest({
      plan,
      projectId: 901,
    });
    assert.throws(
      () =>
        createParkComfyTrustedImportCoordinator(request, {
          port: fake.importPort as never,
          hostProjectId: scenario.hostProjectId,
        }),
      (error: unknown) =>
        (error as { code?: string }).code === "import_journal_unavailable",
    );
    fake.assertNoHostCall();
    check("missing-durable-journal-zero-fetch-zero-new-id");
  }

  // -------------------------------------------------------------------------
  // 10. One run repository object for the default and imported services.
  // -------------------------------------------------------------------------
  {
    const scenario = await createScenario({ projectId: 1001 });
    const fake = createFakeHost();
    let repositoryCreates = 0;
    let repository: InstanceType<typeof InMemoryParkComfyRunRepository> | undefined;
    const controller = new ParkComfyRemoteRuntimeController({
      env: scenario.env,
      importPort: fake.importPort as never,
      r1Port: fake.r1Port as never,
      createRepository: () => {
        repositoryCreates += 1;
        repository = new InMemoryParkComfyRunRepository();
        return repository;
      },
      createAuthority: () => authorityStub as never,
    });
    const repositoryOf = (service: unknown): unknown =>
      (service as { repository?: unknown }).repository;
    const defaultService = controller.getService();
    assert.equal(repositoryCreates, 1);
    assert.equal(repositoryOf(defaultService), repository);
    const preImport = await controller.getCapability();
    assert.equal(preImport.available, false);
    assert.equal(repositoryCreates, 1, "capability reuses the one repository");

    const imported = await controller.importSelectedProject({
      projectId: 1001,
    });
    assert.equal(imported.ok, true);
    assert.equal(repositoryCreates, 1, "no second repository for the remote service");
    const remoteService = controller.getService();
    assert.notEqual(remoteService, defaultService);
    assert.equal(repositoryOf(remoteService), repositoryOf(defaultService));
    check("one-run-repository-object-default-and-remote");
  }

  const uniqueChecks = [...new Set(checks)];
  console.log(
    `PASS park-comfy remote runtime: ${uniqueChecks.length} checks`,
  );
  console.log(`checks: ${uniqueChecks.join(", ")}`);
} finally {
  await rm(testRoot, { recursive: true, force: true }).catch(() => undefined);
}
