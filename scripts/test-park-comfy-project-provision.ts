/**
 * AIstory consumer proof for the frozen `local-drama-project-r1` provisioning
 * contract. No factory suite is re-run and no host/GPU/token is contacted: the
 * HTTP boundary below is an in-process fake that records every call.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

const testRoot = path.resolve(
  process.cwd(),
  `.test-park-comfy-project-provision-${process.pid}-${Date.now()}`,
);
assert.equal(testRoot.startsWith(path.resolve(process.cwd()) + path.sep), true);
await mkdir(testRoot, { recursive: true });

const {
  FileParkComfyProvisionStore,
  PARK_COMFY_PROVISION_REASONS,
  ParkComfyProjectProvisioner,
  buildFactoryProvisionInput,
  deriveFactoryProvisionRequestId,
  factoryProvisionPayloadHash,
  isParkComfyProvisionReason,
  parkComfyBlockedProvisionMessage,
  parkComfyProvisionMapping,
} = await import("../lib/localminidrama/park-comfy/projectProvision");
const {
  LocalDramaProjectError,
  canonicalExternalProjectId,
  createLocalDramaProjectHttpClient,
  parseLocalDramaProjectResponse,
  parseLocalDramaProjectSubmitInput,
} = await import("../lib/localminidrama/park-comfy/localDramaProjects");
const { parseParkComfyRemoteOperatorConfig } = await import(
  "../lib/localminidrama/park-comfy/remoteService"
);
const { ParkComfyRemoteRuntimeController } = await import(
  "../lib/localminidrama/park-comfy/remoteRuntime"
);
const projectProvisionRoute = await import(
  "../lib/localminidrama/park-comfy/projectProvisionRoute"
);
const {
  createSyntheticOwnerFixture,
  syntheticAiUserAuth,
} = await import("./fixtures/localminidrama-owner-fixtures");

const checks: string[] = [];
function check(name: string): void {
  checks.push(name);
}

const TOKEN = "svc-token-" + "p".repeat(40);
/** Raw host evidence that must never reach the store or the public projection. */
const HOST_RAW_MESSAGE =
  "requestId svc-leak-subject phone:+8613800000000 serviceMemberId svc-leak";
const PROJECT_ID = 101;
const OTHER_PROJECT_ID = 202;

function receiptFor(
  input: {
    requestId: string;
    externalProjectId: string;
    title: string;
    creator: { issuer: string; subject: string };
    sourceBinding: {
      version: 1 | 2;
      projectId: number;
      ownerKey: string;
      creationRequestId: string;
      creationFingerprint: string;
      createdAt: string;
    };
  },
  overrides: Record<string, unknown> = {},
) {
  return {
    contract: "local-drama-project-r1",
    requestId: input.requestId,
    externalProjectId: input.externalProjectId,
    projectId: "proj_fixture_1",
    mappingRevision: 1,
    creator: input.creator,
    sourceBinding: input.sourceBinding,
    actingService: {
      namespace: "aistory.park-comfy.service.v1",
      principalId: "fixture-principal",
      serviceMemberId: "svc-fixture-member",
    },
    status: "provisioned",
    ...overrides,
  };
}

type Recorded = { posts: number; gets: number };
type FakeMode =
  | "ok"
  | "lost-then-404"
  | "lost-then-ok"
  | "denied"
  | "invalid-request"
  | "unauthenticated"
  | "disabled"
  | "static-source"
  | "conflict";

/** Definitive factory rejections; each must keep its own safe category. */
const DEFINITIVE_FAILURE_MODES = [
  ["invalid-request", "invalid_request"],
  ["unauthenticated", "unauthenticated"],
  ["disabled", "provisioning_disabled"],
  ["denied", "provisioning_denied"],
  ["static-source", "source_mapping_static"],
  ["conflict", "conflict"],
] as const satisfies ReadonlyArray<readonly [FakeMode, string]>;

function fakePort(mode: FakeMode = "ok", delayMs = 0) {
  const recorded: Recorded = { posts: 0, gets: 0 };
  let lastInput: unknown = undefined;
  const port = {
    async submit(input: Record<string, unknown>) {
      recorded.posts += 1;
      lastInput = input;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (mode === "lost-then-404" || mode === "lost-then-ok") {
        throw new LocalDramaProjectError("transport_unavailable");
      }
      if (mode === "denied") {
        throw new LocalDramaProjectError("provisioning_denied", { status: 403 });
      }
      if (mode === "invalid-request") {
        // The observed production failure: HTTP 400 before any project exists.
        throw new LocalDramaProjectError("invalid_request", {
          status: 400,
          message: HOST_RAW_MESSAGE,
        });
      }
      if (mode === "unauthenticated") {
        throw new LocalDramaProjectError("unauthenticated", {
          status: 401,
          message: HOST_RAW_MESSAGE,
        });
      }
      if (mode === "disabled") {
        throw new LocalDramaProjectError("provisioning_disabled", {
          status: 403,
        });
      }
      if (mode === "static-source") {
        throw new LocalDramaProjectError("source_mapping_static", {
          status: 409,
        });
      }
      if (mode === "conflict") {
        throw new LocalDramaProjectError("conflict", { status: 409 });
      }
      return parseLocalDramaProjectResponse(receiptFor(input as never));
    },
    async query(input: { externalProjectId: string; requestId: string }) {
      recorded.gets += 1;
      if (mode === "lost-then-404") {
        throw new LocalDramaProjectError("not_found", { status: 404 });
      }
      const source = lastInput as {
        requestId: string;
        externalProjectId: string;
        title: string;
        creator: { issuer: string; subject: string };
        sourceBinding: {
          version: 1 | 2;
          projectId: number;
          ownerKey: string;
          creationRequestId: string;
          creationFingerprint: string;
          createdAt: string;
        };
      };
      assert.equal(source.requestId, input.requestId);
      assert.equal(source.externalProjectId, input.externalProjectId);
      return parseLocalDramaProjectResponse(receiptFor(source));
    },
  };
  return { port, recorded };
}

const owner = await createSyntheticOwnerFixture({
  file: path.join(testRoot, "owners.json"),
  projectIds: [PROJECT_ID],
});
const binding = await owner.registry.findByProjectId(PROJECT_ID);
assert.ok(binding);

// 1. Canonical derivation and exact DTO.
const input = buildFactoryProvisionInput({
  evidence: { identity: owner.identity, binding },
});
assert.equal(input.externalProjectId, canonicalExternalProjectId(PROJECT_ID));
assert.equal(input.externalProjectId, "lmd-101");
assert.match(input.requestId, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/);
assert.equal(input.creator.issuer, "urn:aistory:reviewer:v1");
assert.equal(input.creator.subject, owner.identity.reviewerSubject);
assert.deepEqual(input.sourceBinding, {
  version: binding.version,
  projectId: PROJECT_ID,
  ownerKey: owner.identity.ownerKey,
  creationRequestId: binding.requestId,
  creationFingerprint: binding.creationFingerprint,
  createdAt: binding.createdAt,
});
assert.equal(
  deriveFactoryProvisionRequestId({
    projectId: PROJECT_ID,
    externalProjectId: input.externalProjectId,
    ownerKey: owner.identity.ownerKey,
    binding,
  }),
  input.requestId,
);
check("canonical-external-and-stable-request-id");

// 2. Unknown browser actor/owner fields are rejected; response drift fails.
assert.throws(
  () =>
    parseLocalDramaProjectSubmitInput({
      ...input,
      actor: "browser",
      targetProjectId: PROJECT_ID,
    }),
  (error: unknown) =>
    error instanceof LocalDramaProjectError &&
    error.code === "invalid_request" &&
    error.message === "provision body fields" &&
    !error.message.includes("browser"),
);
assert.throws(
  () =>
    parseLocalDramaProjectSubmitInput({
      ...input,
      externalProjectId: "lmd-0101",
    }),
  /externalProjectId|Invalid/,
);
assert.throws(
  () => parseLocalDramaProjectResponse({ ...receiptFor(input as never), extra: 1 }),
  /Invalid local-drama-project-r1 response fields/,
);
assert.throws(
  () =>
    parseLocalDramaProjectResponse({
      ...receiptFor(input as never),
      status: "unverified",
    }),
  /response status/,
);
check("strict-dto-unknown-field-and-response-validation");

// 3. Same evidence replay persists and reuses the pinned receipt.
{
  const store = new FileParkComfyProvisionStore(
    path.join(testRoot, "replay-provisions.json"),
  );
  const { port, recorded } = fakePort("ok");
  const provisioner = new ParkComfyProjectProvisioner({ store, port });
  const first = await provisioner.ensure({ identity: owner.identity, binding });
  const second = await provisioner.ensure({ identity: owner.identity, binding });
  assert.equal(first.kind, "ready");
  assert.equal(second.kind, "ready");
  assert.equal(recorded.posts, 1);
  assert.equal(recorded.gets, 0);
  if (first.kind === "ready") {
    assert.deepEqual(first.mapping, parkComfyProvisionMapping(first.receipt, PROJECT_ID));
    assert.equal(first.mapping.hostProjectId, "proj_fixture_1");
    assert.equal(first.mapping.mappingRevision, 1);
  }
  check("same-evidence-replay-one-post");
}

// 4. Changed evidence conflicts instead of aliasing.
{
  const store = new FileParkComfyProvisionStore(
    path.join(testRoot, "replay-provisions.json"),
  );
  const { port, recorded } = fakePort("ok");
  const provisioner = new ParkComfyProjectProvisioner({ store, port });
  const changed = await provisioner.ensure({
    identity: owner.identity,
    binding: { ...binding, creationFingerprint: "f".repeat(64) },
  });
  assert.equal(changed.kind, "blocked");
  if (changed.kind === "blocked") assert.equal(changed.reason, "conflict");
  assert.equal(recorded.posts, 0);
  check("changed-evidence-conflict-no-alias");
}

// 5. 8-way concurrency produces exactly one POST.
{
  const store = new FileParkComfyProvisionStore(
    path.join(testRoot, "concurrent-provisions.json"),
  );
  const { port, recorded } = fakePort("ok", 5);
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      new ParkComfyProjectProvisioner({ store, port }).ensure({
        identity: owner.identity,
        binding,
      }),
    ),
  );
  assert.equal(recorded.posts, 1);
  assert.equal(results.every((r) => r.kind === "ready"), true);
  check("eight-way-concurrency-one-post");
}

// 6. Lost response: the durable pending record is GET-only, across reopen.
{
  const file = path.join(testRoot, "lost-provisions.json");
  const { port, recorded } = fakePort("lost-then-404");
  const store = new FileParkComfyProvisionStore(file);
  const first = await new ParkComfyProjectProvisioner({ store, port }).ensure({
    identity: owner.identity,
    binding,
  });
  assert.equal(first.kind, "blocked");
  if (first.kind === "blocked") assert.equal(first.reason, "unknown_get_404");
  const afterFirst: Recorded = { ...recorded };
  assert.equal(afterFirst.posts, 1);
  assert.equal(afterFirst.gets, 1);
  // Reopen the durable record: only the original request id GET is allowed.
  const reopenedStore = new FileParkComfyProvisionStore(file);
  const reopened = await new ParkComfyProjectProvisioner({
    store: reopenedStore,
    port,
  }).ensure({ identity: owner.identity, binding });
  assert.equal(reopened.kind, "blocked");
  assert.equal(recorded.posts, 1, "a second POST is never issued");
  assert.equal(recorded.gets, 1, "a terminal blocked record is not re-queried");
  check("lost-response-reopen-get-only-zero-second-post");
}

// 6b. Lost response but the exact GET confirms: pins without a second POST.
{
  const file = path.join(testRoot, "lost-confirmed-provisions.json");
  const { port, recorded } = fakePort("lost-then-ok");
  const store = new FileParkComfyProvisionStore(file);
  const first = await new ParkComfyProjectProvisioner({ store, port }).ensure({
    identity: owner.identity,
    binding,
  });
  assert.equal(first.kind, "ready");
  assert.equal(recorded.posts, 1);
  assert.equal(recorded.gets, 1);
  const reopened = await new ParkComfyProjectProvisioner({
    store: new FileParkComfyProvisionStore(file),
    port,
  }).ensure({ identity: owner.identity, binding });
  assert.equal(reopened.kind, "ready");
  assert.equal(recorded.posts, 1);
  assert.equal(recorded.gets, 1);
  check("lost-response-get-confirms-and-persists");
}

// 7. Definitive denial is blocked with its own safe category and zero retry.
{
  const store = new FileParkComfyProvisionStore(
    path.join(testRoot, "denied-provisions.json"),
  );
  const { port, recorded } = fakePort("denied");
  const result = await new ParkComfyProjectProvisioner({ store, port }).ensure({
    identity: owner.identity,
    binding,
  });
  assert.equal(result.kind, "blocked");
  if (result.kind === "blocked") {
    assert.equal(result.reason, "provisioning_denied");
  }
  const again = await new ParkComfyProjectProvisioner({ store, port }).ensure({
    identity: owner.identity,
    binding,
  });
  assert.equal(again.kind, "blocked");
  assert.equal(recorded.posts, 1);
  assert.equal(recorded.gets, 0);
  check("definitive-denial-blocked-no-retry");
}

// 7a. The frozen reason vocabulary keeps every definitive category distinct.
const reasonVocabulary: readonly string[] = PARK_COMFY_PROVISION_REASONS;
for (const reason of [
  "invalid_request",
  "unauthenticated",
  "conflict",
  "provisioning_disabled",
  "provisioning_denied",
  "source_mapping_static",
]) {
  assert.equal(isParkComfyProvisionReason(reason), true, `reason ${reason}`);
  assert.equal(
    reasonVocabulary.includes(reason),
    true,
    `vocabulary ${reason}`,
  );
}
assert.equal(isParkComfyProvisionReason("raw host message"), false);
check("reason-vocabulary-keeps-categories-distinct");

// 7b. A definitive HTTP 400 is a terminal input-contract failure, not an ACL
// denial: one POST, zero GET, and no extra POST/GET after replay or restart.
{
  const file = path.join(testRoot, "invalid-request-provisions.json");
  const { port, recorded } = fakePort("invalid-request");
  const first = await new ParkComfyProjectProvisioner({
    store: new FileParkComfyProvisionStore(file),
    port,
  }).ensure({ identity: owner.identity, binding });
  assert.equal(first.kind, "blocked");
  if (first.kind === "blocked") assert.equal(first.reason, "invalid_request");
  assert.equal(recorded.posts, 1);
  assert.equal(recorded.gets, 0, "a definitive 400 is never re-queried");
  const persisted = await readFile(file, "utf8");
  assert.match(persisted, /"reason":"invalid_request"/);
  assert.equal(
    persisted.includes(HOST_RAW_MESSAGE),
    false,
    "the raw host message is never persisted",
  );
  assert.equal(
    persisted.includes("svc-leak"),
    false,
    "host ids/subjects are never persisted",
  );
  assert.equal(persisted.includes("phone:"), false);
  // Replay through a reopened store (restart) stays terminal.
  const replay = await new ParkComfyProjectProvisioner({
    store: new FileParkComfyProvisionStore(file),
    port,
  }).ensure({ identity: owner.identity, binding });
  assert.equal(replay.kind, "blocked");
  if (replay.kind === "blocked") assert.equal(replay.reason, "invalid_request");
  const afterReopen = await new ParkComfyProjectProvisioner({
    store: new FileParkComfyProvisionStore(file),
    port,
  }).ensure({ identity: owner.identity, binding });
  assert.equal(afterReopen.kind, "blocked");
  assert.equal(recorded.posts, 1, "the original request is never POSTed again");
  assert.equal(recorded.gets, 0, "a terminal record is never re-queried");
  check("invalid-request-terminal-one-post-zero-get-no-retry");
}

// 7c. Every definitive failure mode keeps its own terminal safe category.
{
  for (const [mode, expected] of DEFINITIVE_FAILURE_MODES) {
    const file = path.join(testRoot, `definitive-${mode}-provisions.json`);
    const { port, recorded } = fakePort(mode);
    const first = await new ParkComfyProjectProvisioner({
      store: new FileParkComfyProvisionStore(file),
      port,
    }).ensure({ identity: owner.identity, binding });
    assert.equal(first.kind, "blocked", `${mode} is terminal`);
    if (first.kind === "blocked") {
      assert.equal(first.reason, expected, `${mode} keeps its own category`);
    }
    assert.equal(recorded.posts, 1, `${mode} posts exactly once`);
    assert.equal(recorded.gets, 0, `${mode} is never re-queried`);
    const replay = await new ParkComfyProjectProvisioner({
      store: new FileParkComfyProvisionStore(file),
      port,
    }).ensure({ identity: owner.identity, binding });
    assert.equal(replay.kind, "blocked");
    assert.equal(recorded.posts, 1, `${mode} is never POSTed again`);
    assert.equal(recorded.gets, 0, `${mode} stays terminal after restart`);
    const persisted = await readFile(file, "utf8");
    assert.match(persisted, new RegExp(`"reason":"${expected}"`));
    assert.equal(persisted.includes(HOST_RAW_MESSAGE), false);
  }
  check("definitive-categories-terminal-and-distinct");
}

// 7d. The public projection is one fixed safe product sentence per reason; a
// contract/input failure is never described as a permissions denial.
{
  const configFile = path.join(testRoot, "invalid-request-config.json");
  await writeFile(
    configFile,
    JSON.stringify({
      schemaVersion: 2,
      endpoint: "http://127.0.0.1:5679",
      tokenEnv: "FIXTURE_TOKEN",
      projectProvisioning: { enabled: true },
    }),
  );
  const store = new FileParkComfyProvisionStore(
    path.join(testRoot, "invalid-request-public.json"),
  );
  const { port, recorded } = fakePort("invalid-request");
  const controller = new ParkComfyRemoteRuntimeController({
    env: {
      ...process.env,
      AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: configFile,
    },
    provisionPort: port,
    provisionStore: store,
  });
  const evidence = { identity: owner.identity, binding };
  const posted = await controller.provisionSelectedProject(
    { projectId: PROJECT_ID },
    evidence,
  );
  assert.equal(posted.projectStatus, "blocked");
  assert.deepEqual(Object.keys(posted).sort(), [
    "label",
    "message",
    "projectStatus",
  ]);
  assert.match(posted.message, /契约不兼容/);
  assert.equal(/拒绝|权限/.test(posted.message), false);
  assert.equal(
    posted.message,
    parkComfyBlockedProvisionMessage("invalid_request"),
    "the public message is the fixed safe product sentence",
  );
  for (const forbidden of [
    HOST_RAW_MESSAGE,
    input.requestId,
    input.externalProjectId,
    owner.identity.reviewerSubject,
    owner.identity.ownerKey,
    "svc-leak",
    TOKEN,
    "phone:",
  ]) {
    assert.equal(
      posted.message.includes(forbidden),
      false,
      `public message leaked ${forbidden}`,
    );
  }
  const read = await controller.getProjectProvisionStatus(evidence);
  assert.deepEqual(read, posted, "the GET projection agrees with the POST");
  assert.equal(recorded.posts, 1);
  assert.equal(recorded.gets, 0);
  check("invalid-request-public-projection-safe-message");
}

// 8. Wrong/revoked owner never reaches the host controller.
let controllerCalls = 0;
const fakeController = {
  async provisionSelectedProject() {
    controllerCalls += 1;
    return { projectStatus: "ready", label: "本地 ComfyUI", message: "ok" };
  },
  async importSelectedProject() {
    controllerCalls += 1;
    return { ok: false, status: 500, code: "internal_error", message: "unexpected" };
  },
} as never;
const routeDeps = {
  requireUser: async () => syntheticAiUserAuth("other-owner"),
  registry: owner.registry,
  controller: fakeController,
  provisionStore: new FileParkComfyProvisionStore(
    path.join(testRoot, "route-provisions.json"),
  ),
} as never;
const wrongOwner = await projectProvisionRoute.handleParkComfyProjectsPost(
  new Request("http://127.0.0.1:4200/api/localminidrama/park-comfy/projects", {
    method: "POST",
    headers: {
      host: "127.0.0.1:4200",
      origin: "http://127.0.0.1:4200",
      "content-type": "application/json",
    },
    body: JSON.stringify({ projectId: PROJECT_ID }),
  }),
  routeDeps,
);
assert.equal(wrongOwner.status, 404);
assert.equal(controllerCalls, 0);
const revoked = await projectProvisionRoute.handleParkComfyProjectsPost(
  new Request("http://127.0.0.1:4200/api/localminidrama/park-comfy/projects", {
    method: "POST",
    headers: {
      host: "127.0.0.1:4200",
      origin: "http://127.0.0.1:4200",
      "content-type": "application/json",
    },
    body: JSON.stringify({ projectId: PROJECT_ID }),
  }),
  {
    requireUser: async () =>
      Response.json({ error: "Unauthorized" }, { status: 401 }),
    registry: owner.registry,
    controller: fakeController,
    provisionStore: new FileParkComfyProvisionStore(
      path.join(testRoot, "route-provisions.json"),
    ),
  } as never,
);
assert.equal(revoked.status, 401);
assert.equal(controllerCalls, 0);
const nonLoopback = await projectProvisionRoute.handleParkComfyProjectsPost(
  new Request("http://127.0.0.1:4200/api/localminidrama/park-comfy/projects", {
    method: "POST",
    headers: { host: "10.0.0.5:4200", "content-type": "application/json" },
    body: JSON.stringify({ projectId: PROJECT_ID }),
  }),
  routeDeps,
);
assert.equal(nonLoopback.status, 403);
const extraField = await projectProvisionRoute.handleParkComfyProjectsPost(
  new Request("http://127.0.0.1:4200/api/localminidrama/park-comfy/projects", {
    method: "POST",
    headers: {
      host: "127.0.0.1:4200",
      origin: "http://127.0.0.1:4200",
      "content-type": "application/json",
    },
    body: JSON.stringify({ projectId: PROJECT_ID, ownerKey: "a".repeat(64) }),
  }),
  {
    requireUser: async () => owner.auth,
    registry: owner.registry,
    controller: fakeController,
    provisionStore: new FileParkComfyProvisionStore(
      path.join(testRoot, "route-provisions.json"),
    ),
  } as never,
);
assert.equal(extraField.status, 400);
assert.equal(controllerCalls, 0);
check("wrong-revoked-owner-and-non-loopback-zero-host");

// 9. Static mapping (including disabled) stays authoritative.
const schema1 = parseParkComfyRemoteOperatorConfig({
  schemaVersion: 1,
  endpoint: "http://127.0.0.1:5679",
  tokenEnv: "FIXTURE_TOKEN",
  recipe: { id: "fixture-recipe", version: "1", available: false },
  projectMapping: {
    externalProjectId: "lmd-999",
    projectId: 999,
    serviceMemberId: "svc-fixture-member",
    mappingRevision: 1,
    hostProjectId: "proj_static_disabled",
  },
});
assert.equal(schema1.schemaVersion, 1);
assert.equal(schema1.projectMapping?.projectId, 999);
process.env.FIXTURE_TOKEN = TOKEN;
const controller = new ParkComfyRemoteRuntimeController({
  env: {
    ...process.env,
    AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: path.join(
      testRoot,
      "operator.json",
    ),
    AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE: path.join(
      testRoot,
      "plan.json",
    ),
  },
  loadOperatorConfig: async () => schema1,
  loadTrustedPlan: async () => {
    throw new Error("plan must not be read for a static-precedence block");
  },
  provisionPort: fakePort("ok").port,
});
const staticResult = await controller.provisionSelectedProject(
  { projectId: PROJECT_ID },
  { identity: owner.identity, binding },
);
assert.equal(staticResult.projectStatus, "blocked");
assert.match(staticResult.message, /静态/);
// The read-only GET goes through the same static-precedence rule.
const staticRead = await controller.getProjectProvisionStatus({
  identity: owner.identity,
  binding,
});
assert.deepEqual(staticRead, staticResult);
check("static-disabled-precedence");

// 10. Schema 2 without a recipe is explicit unavailable; no job is created.
const schema2 = parseParkComfyRemoteOperatorConfig({
  schemaVersion: 2,
  endpoint: "http://127.0.0.1:5679",
  tokenEnv: "FIXTURE_TOKEN",
  projectProvisioning: { enabled: true },
});
assert.equal(schema2.projectMapping, undefined);
assert.deepEqual(schema2.projectProvisioning, { enabled: true });
assert.equal(schema2.recipe.available, false);
assert.throws(() =>
  parseParkComfyRemoteOperatorConfig({
    schemaVersion: 2,
    endpoint: "http://127.0.0.1:5679",
    tokenEnv: "FIXTURE_TOKEN",
  }),
);
assert.throws(() =>
  parseParkComfyRemoteOperatorConfig({
    schemaVersion: 2,
    endpoint: "http://127.0.0.1:5679",
    tokenEnv: "FIXTURE_TOKEN",
    projectProvisioning: { enabled: false },
  }),
);
assert.throws(() =>
  parseParkComfyRemoteOperatorConfig({
    schemaVersion: 1,
    endpoint: "http://127.0.0.1:5679",
    tokenEnv: "FIXTURE_TOKEN",
    recipe: { id: "r", version: "1", available: true },
  }),
);
check("schema2-explicit-provisioning-and-unavailable-recipe");

// 11. Existing schema-1 static config is preserved byte-for-byte in shape.
{
  const staticOnly = parseParkComfyRemoteOperatorConfig({
    schemaVersion: 1,
    endpoint: "http://127.0.0.1:5679",
    tokenEnv: "FIXTURE_TOKEN",
    recipe: { id: "r", version: "1", available: true },
    projectMapping: {
      externalProjectId: "lmd-202",
      projectId: OTHER_PROJECT_ID,
      serviceMemberId: "svc-fixture-member",
      mappingRevision: 3,
      hostProjectId: "proj_static",
    },
    importJournalFile: path.join(testRoot, "journal.sqlite3"),
  });
  assert.equal(staticOnly.projectProvisioning, undefined);
  assert.equal(staticOnly.projectMapping?.mappingRevision, 3);
  check("schema1-static-behavior-preserved");
}

// 12. The typed HTTP client refuses non-loopback, redirects and bad DTOs.
await assert.rejects(
  async () =>
    createLocalDramaProjectHttpClient({
      endpoint: "http://10.0.0.5:5679",
      auth: () => TOKEN,
    }),
  (error: unknown) =>
    error instanceof LocalDramaProjectError &&
    error.code === "endpoint_not_loopback",
);
{
  const calls: string[] = [];
  const client = createLocalDramaProjectHttpClient({
    endpoint: "http://127.0.0.1:5679",
    auth: () => TOKEN,
    fetchImpl: async (url) => {
      calls.push(url);
      return new Response(
        JSON.stringify({ ...receiptFor(input as never), extra: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  await assert.rejects(
    async () => client.submit(input),
    (error: unknown) =>
      error instanceof LocalDramaProjectError &&
      error.code === "response_invalid",
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0] ?? "", /^http:\/\/127\.0\.0\.1:5679\/v1\/drama\/projects$/);
  check("client-loopback-redirect-response-validation");
}

// 13. The factory request id stays identical across a process-style reopen.
{
  const storeFile = path.join(testRoot, "stable-request-id.json");
  const first = await new FileParkComfyProvisionStore(storeFile).begin({
    ownerKey: owner.identity.ownerKey,
    projectId: PROJECT_ID,
    externalProjectId: input.externalProjectId,
    factoryRequestId: input.requestId,
    payloadHash: factoryProvisionPayloadHash(input),
  });
  assert.equal(first.kind, "created");
  const second = await new FileParkComfyProvisionStore(storeFile).begin({
    ownerKey: owner.identity.ownerKey,
    projectId: PROJECT_ID,
    externalProjectId: input.externalProjectId,
    factoryRequestId: input.requestId,
    payloadHash: factoryProvisionPayloadHash(input),
  });
  assert.equal(second.kind, "existing");
  check("request-id-stable-across-reopen");
}

// 14. Default absent config stays blocked with zero registration and zero jobs.
{
  let repositoryCalls = 0;
  const runsFile = path.join(testRoot, "absent-runs.json");
  const absentPort = fakePort("ok");
  const absentController = new ParkComfyRemoteRuntimeController({
    env: {
      ...process.env,
      AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: path.join(
        testRoot,
        "absent-operator.json",
      ),
      AISTORY_PARK_COMFY_RUNS_FILE: runsFile,
    },
    provisionPort: absentPort.port,
    provisionStore: new FileParkComfyProvisionStore(
      path.join(testRoot, "absent-provisions.json"),
    ),
    createRepository: () => {
      repositoryCalls += 1;
      throw new Error("no job repository may be opened for a blocked read");
    },
  });
  const absent = await absentController.provisionSelectedProject(
    { projectId: PROJECT_ID },
    { identity: owner.identity, binding },
  );
  assert.equal(absent.projectStatus, "blocked");
  assert.deepEqual(Object.keys(absent).sort(), [
    "label",
    "message",
    "projectStatus",
  ]);
  assert.equal(absentPort.recorded.posts, 0, "no host request without config");
  assert.equal(absentPort.recorded.gets, 0);
  assert.equal(repositoryCalls, 0, "no generation job repository is touched");
  await assert.rejects(async () => readFile(runsFile, "utf8"));
  check("default-absent-config-blocked-zero-jobs");
}

// 14b. Provision GET/POST agree through one controller, one store and one
// resolver; the route GET never reads the provision store directly.
{
  const configFile = path.join(testRoot, "dynamic-get-config.json");
  await writeFile(
    configFile,
    JSON.stringify({
      schemaVersion: 2,
      endpoint: "http://127.0.0.1:5679",
      tokenEnv: "FIXTURE_TOKEN",
      projectProvisioning: { enabled: true },
    }),
  );
  const store = new FileParkComfyProvisionStore(
    path.join(testRoot, "get-post-provisions.json"),
  );
  const port = fakePort("ok");
  const controller = new ParkComfyRemoteRuntimeController({
    env: {
      ...process.env,
      AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: configFile,
    },
    provisionPort: port.port,
    provisionStore: store,
  });
  const evidence = { identity: owner.identity, binding };
  const before = await controller.getProjectProvisionStatus(evidence);
  assert.equal(before.projectStatus, "blocked");
  assert.match(before.message, /请先显式执行项目注册/);
  assert.equal(port.recorded.posts, 0);
  assert.equal(port.recorded.gets, 0);
  const posted = await controller.provisionSelectedProject(
    { projectId: PROJECT_ID },
    evidence,
  );
  assert.equal(posted.projectStatus, "ready");
  assert.equal(port.recorded.posts, 1);
  assert.equal(port.recorded.gets, 0);
  const after = await controller.getProjectProvisionStatus(evidence);
  assert.deepEqual(after, posted, "provision GET and POST agree byte-for-byte");
  assert.equal(port.recorded.posts, 1, "the GET never submits a second request");
  assert.equal(port.recorded.gets, 0);
  const routeGetUrl = `http://127.0.0.1:4200/api/localminidrama/park-comfy/projects?projectId=${PROJECT_ID}`;
  const routeGet = await projectProvisionRoute.handleParkComfyProjectsGet(
    new Request(routeGetUrl, { headers: { host: "127.0.0.1:4200" } }),
    {
      requireUser: async () => owner.auth,
      registry: owner.registry,
      controller,
    } as never,
  );
  assert.equal(routeGet.status, 200);
  const routeGetBody = (await routeGet.json()) as {
    ok: boolean;
    data: unknown;
  };
  assert.equal(routeGetBody.ok, true);
  assert.deepEqual(routeGetBody.data, after);
  assert.equal(port.recorded.posts, 1);
  const foreignRouteGet = await projectProvisionRoute.handleParkComfyProjectsGet(
    new Request(routeGetUrl, { headers: { host: "127.0.0.1:4200" } }),
    {
      requireUser: async () => syntheticAiUserAuth("other-owner"),
      registry: owner.registry,
      controller,
    } as never,
  );
  assert.equal(foreignRouteGet.status, 404);
  assert.equal(port.recorded.posts, 1);
  check("provision-get-post-agree-one-store-through-controller");

  const routeSource = await readFile(
    path.join(
      process.cwd(),
      "lib",
      "localminidrama",
      "park-comfy",
      "projectProvisionRoute.ts",
    ),
    "utf8",
  );
  for (const forbidden of [
    "FileParkComfyProvisionStore",
    "resolveParkComfyProvisionFileFromEnv",
    "buildFactoryProvisionInput",
    "factoryProvisionPayloadHash",
  ]) {
    assert.equal(
      routeSource.includes(forbidden),
      false,
      `provision route reads the store directly: ${forbidden}`,
    );
  }
  assert.equal(routeSource.includes("getProjectProvisionStatus"), true);
  assert.equal(routeSource.includes("provisionSelectedProject"), true);
  check("provision-route-get-controller-no-direct-store-read");
}

// 15. Panel registration wiring: safe DTO, exact bodies, honest wording.
{
  const panelSource = await readFile(
    path.join(process.cwd(), "components", "ParkComfyProductionPanel.tsx"),
    "utf8",
  );
  for (const fragment of [
    "本地项目登记",
    "登记到本地 ComfyUI",
    "/api/localminidrama/park-comfy/projects?projectId=",
    '"/api/localminidrama/park-comfy/projects"',
    "JSON.stringify({ projectId })",
    'cache: "no-store"',
    "type LocalProjectRegistration = {",
    'label: "本地 ComfyUI"',
    'projectStatus: "ready" | "pending" | "blocked"',
    "只会查询原注册请求，不会再次提交",
    "不表示 recipe、视频或生成能力就绪",
  ]) {
    assert.ok(panelSource.includes(fragment), `panel missing ${fragment}`);
  }
  // The client DTO exposes exactly the three safe fields.
  const dtoMatch = panelSource.match(
    /type LocalProjectRegistration = \{([\s\S]*?)\n\};/,
  );
  assert.ok(dtoMatch, "panel must declare the local registration DTO");
  const dtoFields = [...dtoMatch![1]!.matchAll(/^\s{2}([A-Za-z]+):/gm)].map(
    (match) => match[1],
  );
  assert.deepEqual(dtoFields, ["label", "projectStatus", "message"]);
  // Registration is gated by the exact owner/access and by busy only.
  assert.match(
    panelSource,
    /disabled=\{registerBusy \|\| busy \|\| !registerAvailable\}/,
  );
  assert.match(panelSource, /const registerAvailable = projectId !== null && accessReady/);
  // No secret/provider/evidence token may appear in the browser view.
  for (const forbidden of [
    "hostProjectId",
    "factoryRequestId",
    "principalId",
    "serviceMemberId",
    "tokenEnv",
    "projectMapping",
    "externalProjectId",
    "sourceBinding",
    "ownerKey",
  ]) {
    assert.equal(
      panelSource.includes(forbidden),
      false,
      `panel leaked ${forbidden}`,
    );
  }
  assert.equal(/(^|[^A-Za-z])approved\s*:/.test(panelSource), false);
  assert.equal(panelSource.includes("Bearer "), false);
  assert.equal(/https?:\/\//.test(panelSource), false);
  // Registration and trusted import stay separate explicit actions: neither
  // handler reaches the other route.
  const registerHandler = panelSource.slice(
    panelSource.indexOf("const registerLocalProject = async () => {"),
    panelSource.indexOf("const importTrustedPlan = async () => {"),
  );
  assert.ok(registerHandler.length > 0);
  assert.equal(registerHandler.includes("/imports"), false);
  assert.equal(registerHandler.includes("/runs"), false);
  const importHandler = panelSource.slice(
    panelSource.indexOf("const importTrustedPlan = async () => {"),
    panelSource.indexOf("const confirmReference = async ("),
  );
  assert.equal(importHandler.includes("/park-comfy/projects"), false);
  check("panel-registration-safe-dto-exact-post-separate-buttons");
}

await rm(testRoot, { recursive: true, force: true });
console.log(`park-comfy project provision checks passed: ${checks.length}`);
for (const name of checks) console.log(`- ${name}`);
