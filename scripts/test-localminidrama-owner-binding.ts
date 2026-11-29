/**
 * Focused, zero-network coverage for authenticated LocalMiniDrama owner binding.
 *
 * Fixtures are synthetic and clearly labelled: they are NOT real IdP
 * assertions, real accounts, human approval or a deployment receipt. No donor,
 * factory, GPU, DB, credits or public network is contacted.
 *
 * Proves:
 * - phone/aiuser/passport owner keys and reviewer subjects are distinct/stable,
 *   while anonymous/legacy supabase are rejected;
 * - authenticated create binds only the donor-returned numeric id, exact replay
 *   is idempotent, conflicts are explicit and persistence failure is honest;
 * - wrong owner and unknown/unbound project are indistinguishable, and first
 *   access never claims an existing id;
 * - registry reopen, concurrent writers, corruption, oversize and capacity all
 *   fail closed;
 * - context/import/run/action/asset routes require a fresh exact owner, wrong
 *   owners produce zero factory/asset work, and auth changes block next request;
 * - online Studio string ids and title/id coincidence grant nothing;
 * - default/no auth is blocked and capability/page GET mutates no binding.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  LocalMiniDramaBindableInput,
  LocalMiniDramaBindResult,
  LocalMiniDramaCreationIntent,
} from "../lib/localminidrama/owner";
import type { ProjectAsset } from "../lib/project-assets/types";

const testRoot = path.resolve(
  process.cwd(),
  `.test-localminidrama-owner-${process.pid}-${Date.now()}`,
);
assert.equal(testRoot.startsWith(path.resolve(process.cwd()) + path.sep), true);
await mkdir(testRoot, { recursive: true });

const {
  LOCAL_MINIDRAMA_OWNER_MAX_STATE_BYTES,
  LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS,
  LOCAL_MINIDRAMA_REVIEWER_ISSUER,
  FileLocalMiniDramaOwnerRegistry,
  LocalMiniDramaOwnerError,
  localMiniDramaCreationFingerprint,
  localMiniDramaOwnerFailure,
  localMiniDramaOwnerIdentity,
  requireEligibleLocalMiniDramaUser,
  requireLocalMiniDramaProjectOwner,
  requireLocalMiniDramaReviewer,
} = await import("../lib/localminidrama/owner");
const {
  createSyntheticOwnerFixture,
  syntheticAiUserAuth,
  syntheticAnonymousAuth,
  syntheticHash,
  syntheticPassportAuth,
  syntheticPhoneAuth,
  syntheticSupabaseAuth,
  SYNTHETIC_PHONE_USER_ID,
} = await import("./fixtures/localminidrama-owner-fixtures");
const {
  STUDIO_CREATE_ATTEMPT_MAX_BYTES,
  STUDIO_CREATE_ATTEMPT_STORAGE_ERROR,
  STUDIO_CREATE_ATTEMPT_STORAGE_KEY,
  finalizeStudioCreateAttempt,
  prepareStudioCreateAttempt,
  readStudioCreateAttempt,
} = await import("../lib/localminidrama/studioCreateAttempt");
const dramasRoute = await import("../lib/localminidrama/dramasRoute");
const { isLocalMiniDramaWorkspaceRequest } = await import(
  "../lib/localminidrama/owner/localWorkspace"
);
const contextRoute = await import(
  "../lib/localminidrama/projectContextRoute"
);
const assetsRoute = await import(
  "../lib/localminidrama/projectAssetsRoute"
);
const assetContentRoute = await import(
  "../lib/localminidrama/projectAssetContentRoute"
);
const capabilityRoute = await import(
  "../lib/localminidrama/park-comfy/capabilityRoute"
);
const importsRoute = await import(
  "../lib/localminidrama/park-comfy/importsRoute"
);
const runsRoute = await import("../lib/localminidrama/park-comfy/runsRoute");
const runRoute = await import(
  "../lib/localminidrama/park-comfy/runRoute"
);
const runActionsRoute = await import(
  "../lib/localminidrama/park-comfy/runActionsRoute"
);
const projectAssetsRoute = await import("../lib/project-assets/assetsRoute");
const genericAssetContentRoute = await import(
  "../lib/project-assets/contentRoute"
);

const checks: string[] = [];
function check(name: string): void {
  checks.push(name);
}

function loopbackRequest(
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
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

function jsonMutation(url: string, body: unknown, headers: Record<string, string> = {}) {
  return loopbackRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function json<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function fileText(file: string): Promise<string> {
  return readFile(file, "utf8");
}

/* ------------------------------------------------------------------ *
 * 1. Identity namespace: distinct, stable, and eligibility-closed.
 * ------------------------------------------------------------------ */
{
  const phone = localMiniDramaOwnerIdentity(syntheticPhoneAuth());
  const aiuser = localMiniDramaOwnerIdentity(syntheticAiUserAuth("owner-aiuser"));
  const passport = localMiniDramaOwnerIdentity(
    syntheticPassportAuth("owner-passport"),
  );
  assert.ok(phone && aiuser && passport);
  assert.equal(phone!.authType, "phone");
  assert.equal(phone!.reviewerSubject, `phone:${SYNTHETIC_PHONE_USER_ID}`);
  assert.match(aiuser!.reviewerSubject, /^aiuser:[0-9a-f]{64}$/);
  assert.match(passport!.reviewerSubject, /^passport_v4:[0-9a-f]{64}$/);
  assert.notEqual(phone!.ownerKey, aiuser!.ownerKey);
  assert.notEqual(phone!.ownerKey, passport!.ownerKey);
  assert.notEqual(aiuser!.ownerKey, passport!.ownerKey);
  assert.notEqual(phone!.reviewerSubject, aiuser!.reviewerSubject);
  assert.equal(
    localMiniDramaOwnerIdentity(syntheticPhoneAuth())!.ownerKey,
    phone!.ownerKey,
  );
  assert.equal(
    localMiniDramaOwnerIdentity(syntheticAiUserAuth("owner-aiuser"))!.ownerKey,
    aiuser!.ownerKey,
  );
  // Same raw userId under different auth contracts must not alias.
  const sameIdPhone = localMiniDramaOwnerIdentity({
    userId: syntheticHash("same-raw"),
    authType: "phone",
  });
  const sameIdAiUser = localMiniDramaOwnerIdentity({
    userId: `aiuser:${syntheticHash("same-raw")}`,
    authType: "aiuser",
    aiuser: { principalKey: syntheticHash("same-raw") } as never,
  });
  assert.ok(sameIdPhone && sameIdAiUser);
  assert.notEqual(sameIdPhone!.ownerKey, sameIdAiUser!.ownerKey);

  assert.equal(localMiniDramaOwnerIdentity(syntheticAnonymousAuth()), null);
  assert.equal(localMiniDramaOwnerIdentity(syntheticSupabaseAuth()), null);
  assert.equal(
    localMiniDramaOwnerIdentity({
      userId: `aiuser:${syntheticHash("mismatch")}`,
      authType: "aiuser",
      aiuser: { principalKey: syntheticHash("other") } as never,
    }),
    null,
  );
  assert.equal(
    localMiniDramaOwnerIdentity({
      userId: "passport_v4:" + syntheticHash("mismatch"),
      authType: "passport_v4",
      passport: { principalKey: syntheticHash("other") } as never,
    }),
    null,
  );

  for (const auth of [syntheticAnonymousAuth(), syntheticSupabaseAuth()]) {
    await assert.rejects(
      () => requireEligibleLocalMiniDramaUser({ requireUser: async () => auth }),
      (error: unknown) =>
        error instanceof LocalMiniDramaOwnerError &&
        error.code === "unauthorized" &&
        error.status === 401,
    );
  }
  check("phone-aiuser-passport-owner-keys-and-reviewer-subjects-eligible-only");
}

/* ------------------------------------------------------------------ *
 * 2. Registry durability, replay/conflict, corruption and size limits.
 * ------------------------------------------------------------------ */
const registryFile = path.join(testRoot, "registry.json");
{
  const phone = await createSyntheticOwnerFixture({
    file: registryFile,
    projectIds: [101],
  });
  const ownerKey = phone.identity.ownerKey;

  // Reopen sees the durable binding.
  const reopened = new FileLocalMiniDramaOwnerRegistry(registryFile);
  assert.equal((await reopened.findByProjectId(101))?.ownerKey, ownerKey);
  assert.equal(await reopened.findByProjectId(999), undefined);

  // Wrong owner is denied exactly like unknown/unbound.
  const wrongIdentity = localMiniDramaOwnerIdentity(
    syntheticAiUserAuth("wrong-owner"),
  )!;
  const unknownError = await requireLocalMiniDramaProjectOwner(
    loopbackRequest("http://127.0.0.1:4200/x"),
    999,
    { requireUser: async () => phone.auth, registry: reopened },
  ).then(
    () => null,
    (error: unknown) => error as LocalMiniDramaOwnerError,
  );
  const wrongError = await requireLocalMiniDramaProjectOwner(
    loopbackRequest("http://127.0.0.1:4200/x"),
    101,
    {
      requireUser: async () => syntheticAiUserAuth("wrong-owner"),
      registry: reopened,
    },
  ).then(
    () => null,
    (error: unknown) => error as LocalMiniDramaOwnerError,
  );
  assert.ok(unknownError && wrongError);
  assert.equal(wrongError!.code, "not_found");
  assert.equal(unknownError!.code, "not_found");
  assert.equal(wrongError!.status, unknownError!.status);
  assert.equal(wrongError!.publicMessage, unknownError!.publicMessage);

  // First access cannot claim an existing/unbound id.
  await assert.rejects(
    () =>
      requireLocalMiniDramaProjectOwner(
        loopbackRequest("http://127.0.0.1:4200/x"),
        555,
        {
          requireUser: async () => syntheticAiUserAuth("first-access"),
          registry: reopened,
        },
      ),
    /not_found|不存在|不属于/,
  );
  assert.equal(await reopened.findByProjectId(555), undefined);

  // Exact replay is idempotent; a changed identity/existing id conflicts.
  const replayInput = {
    projectId: 111,
    ownerKey,
    requestId: "replay-request-0001",
    creationFingerprint: syntheticHash("draft-111"),
    createdAt: new Date().toISOString(),
  };
  const firstBind = await reopened.bindCreatedProject(replayInput);
  assert.equal(firstBind.kind, "created");
  const replay = await reopened.bindCreatedProject(replayInput);
  assert.equal(replay.kind, "existing");
  await assert.rejects(
    () =>
      reopened.bindCreatedProject({
        ...replayInput,
        ownerKey: wrongIdentity.ownerKey,
      }),
    (error: unknown) =>
      error instanceof LocalMiniDramaOwnerError &&
      error.code === "owner_binding_conflict",
  );
  await assert.rejects(
    () =>
      reopened.bindCreatedProject({
        ...replayInput,
        projectId: 112,
      }),
    (error: unknown) =>
      error instanceof LocalMiniDramaOwnerError &&
      error.code === "owner_binding_conflict",
  );
  const conflictLookup = await reopened.lookupReplay({
    ownerKey,
    requestId: replayInput.requestId,
    creationFingerprint: syntheticHash("different-draft"),
  });
  assert.equal(conflictLookup.kind, "conflict");

  // Concurrent writers on two instances merge without dropping entries.
  const writerA = new FileLocalMiniDramaOwnerRegistry(registryFile);
  const writerB = new FileLocalMiniDramaOwnerRegistry(registryFile);
  await Promise.all([
    writerA.bindCreatedProject({
      projectId: 201,
      ownerKey,
      requestId: "concurrent-request-201",
      creationFingerprint: syntheticHash("draft-201"),
      createdAt: new Date().toISOString(),
    }),
    writerB.bindCreatedProject({
      projectId: 202,
      ownerKey,
      requestId: "concurrent-request-202",
      creationFingerprint: syntheticHash("draft-202"),
      createdAt: new Date().toISOString(),
    }),
  ]);
  const merged = new FileLocalMiniDramaOwnerRegistry(registryFile);
  assert.ok(await merged.findByProjectId(201));
  assert.ok(await merged.findByProjectId(202));
  await merged.ensureReady();
  assert.equal(
    (await readdir(path.dirname(registryFile))).some((name) =>
      name.endsWith(".tmp"),
    ),
    false,
  );
  check("registry-reopen-wrong-owner-indistinguishable-first-access-cannot-claim");
  check("registry-replay-conflict-concurrent-writers-atomic-no-temp-residue");

  // Capacity limit fails closed.
  const crowdedBindings: Record<string, unknown> = {};
  for (let index = 0; index < LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS + 1; index += 1) {
    const projectId = 100_000 + index;
    crowdedBindings[String(projectId)] = {
      version: 1,
      projectId,
      ownerKey,
      requestId: `capacity-request-${projectId}`,
      creationFingerprint: syntheticHash(`capacity-${projectId}`),
      createdAt: new Date().toISOString(),
    };
  }
  const crowdedFile = path.join(testRoot, "crowded.json");
  await writeFile(
    crowdedFile,
    JSON.stringify({ version: 1, bindings: crowdedBindings }),
    "utf8",
  );
  await assert.rejects(
    () => new FileLocalMiniDramaOwnerRegistry(crowdedFile).findByProjectId(101),
    (error: unknown) =>
      error instanceof LocalMiniDramaOwnerError &&
      error.code === "owner_registry_corrupt",
  );

  // Corruption and oversize fail closed.
  const corruptFile = path.join(testRoot, "corrupt.json");
  await writeFile(corruptFile, "{not-json", "utf8");
  await assert.rejects(
    () => new FileLocalMiniDramaOwnerRegistry(corruptFile).findByProjectId(1),
    (error: unknown) =>
      error instanceof LocalMiniDramaOwnerError &&
      error.code === "owner_registry_corrupt",
  );
  const oversizeFile = path.join(testRoot, "oversize.json");
  await writeFile(
    oversizeFile,
    JSON.stringify({
      version: 1,
      bindings: {},
      padding: "x".repeat(LOCAL_MINIDRAMA_OWNER_MAX_STATE_BYTES + 1),
    }),
    "utf8",
  );
  await assert.rejects(
    () => new FileLocalMiniDramaOwnerRegistry(oversizeFile).findByProjectId(1),
    (error: unknown) =>
      error instanceof LocalMiniDramaOwnerError &&
      (error.code === "owner_registry_corrupt" ||
        error.code === "owner_registry_unavailable"),
  );
  const failure = localMiniDramaOwnerFailure(
    new LocalMiniDramaOwnerError("owner_registry_corrupt"),
  );
  assert.equal(failure.status, 503);
  check("registry-corruption-oversize-capacity-fail-closed");
}

/* ------------------------------------------------------------------ *
 * 2b. Ordinary project list is owner-filtered before any title is read.
 * ------------------------------------------------------------------ */
const listRegistryFile = path.join(testRoot, "list-registry.json");
{
  const phone = await createSyntheticOwnerFixture({
    file: listRegistryFile,
    auth: syntheticPhoneAuth(),
    projectIds: [1001, 2001, 2002, 2003],
  });
  const ai = await createSyntheticOwnerFixture({
    file: listRegistryFile,
    auth: syntheticAiUserAuth("list-aiuser"),
    projectIds: [1003],
  });
  const passport = localMiniDramaOwnerIdentity(
    syntheticPassportAuth("list-passport"),
  )!;
  const reads: number[] = [];
  const readDrama = async (projectId: number) => {
    reads.push(projectId);
    return {
      id: projectId,
      title: `owned-${projectId}`,
      description: `desc-${projectId}`,
      total_episodes: 1,
      status: "draft",
    } as never;
  };
  const listUrl =
    "http://127.0.0.1:4200/api/localminidrama/dramas?page=1&page_size=100";
  const phoneDeps = {
    requireUser: async () => phone.auth,
    registry: phone.registry,
    getDrama: readDrama,
  };
  type ListBody = {
    ok: boolean;
    data: {
      items: Array<{ id: number; title: string }>;
      pagination: {
        page: number;
        page_size: number;
        total: number;
        total_pages: number;
      };
    };
  };

  const phoneList = await dramasRoute.handleLocalMiniDramaDramasGet(
    loopbackRequest(listUrl),
    phoneDeps,
  );
  assert.equal(phoneList.status, 200);
  const phoneBody = await json<ListBody>(phoneList);
  assert.equal(phoneBody.ok, true);
  assert.deepEqual(
    phoneBody.data.items.map((item) => item.id),
    [1001, 2001, 2002, 2003],
  );
  assert.deepEqual(
    phoneBody.data.items.map((item) => item.title),
    ["owned-1001", "owned-2001", "owned-2002", "owned-2003"],
  );
  assert.equal(phoneBody.data.pagination.total, 4);
  assert.equal(phoneBody.data.pagination.page, 1);
  assert.deepEqual(reads, [1001, 2001, 2002, 2003]);
  // Registry enumeration is deterministic ascending and bounded by its limit.
  assert.deepEqual(
    await phone.registry.listOwnedProjectIds(phone.identity.ownerKey),
    [1001, 2001, 2002, 2003],
  );
  assert.deepEqual(
    await phone.registry.listOwnedProjectIds(phone.identity.ownerKey, {
      limit: 2,
    }),
    [1001, 2001],
  );
  // Unbound donor ids are neither read nor counted.
  assert.equal(reads.includes(1002), false);
  assert.equal(reads.includes(1004), false);

  // Pagination stays inside the owned set and reads only that page.
  reads.length = 0;
  const pageTwo = await dramasRoute.handleLocalMiniDramaDramasGet(
    loopbackRequest(
      "http://127.0.0.1:4200/api/localminidrama/dramas?page=2&page_size=2",
    ),
    phoneDeps,
  );
  const pageTwoBody = await json<ListBody>(pageTwo);
  assert.deepEqual(
    pageTwoBody.data.items.map((item) => item.id),
    [2002, 2003],
  );
  assert.equal(pageTwoBody.data.pagination.total, 4);
  assert.equal(pageTwoBody.data.pagination.page, 2);
  assert.deepEqual(reads, [2002, 2003]);

  // Keyword filtering still only scans the owned set.
  reads.length = 0;
  const keyword = await dramasRoute.handleLocalMiniDramaDramasGet(
    loopbackRequest(
      "http://127.0.0.1:4200/api/localminidrama/dramas?page=1&page_size=100&keyword=owned-2001",
    ),
    phoneDeps,
  );
  const keywordBody = await json<ListBody>(keyword);
  assert.deepEqual(
    keywordBody.data.items.map((item) => item.id),
    [2001],
  );
  assert.equal(keywordBody.data.pagination.total, 1);
  assert.deepEqual(reads, [1001, 2001, 2002, 2003]);

  // A different owner sees only its own project and no other title/count.
  reads.length = 0;
  const aiList = await dramasRoute.handleLocalMiniDramaDramasGet(
    loopbackRequest(listUrl),
    { requireUser: async () => ai.auth, registry: ai.registry, getDrama: readDrama },
  );
  const aiBody = await json<ListBody>(aiList);
  assert.deepEqual(
    aiBody.data.items.map((item) => item.id),
    [1003],
  );
  assert.equal(aiBody.data.pagination.total, 1);
  assert.deepEqual(reads, [1003]);

  // A third eligible owner with no bindings sees an empty owned set.
  reads.length = 0;
  const wrongList = await dramasRoute.handleLocalMiniDramaDramasGet(
    loopbackRequest(listUrl),
    {
      requireUser: async () =>
        syntheticPassportAuth("list-passport") as never,
      registry: phone.registry,
      getDrama: readDrama,
    },
  );
  const wrongBody = await json<ListBody>(wrongList);
  assert.equal(wrongList.status, 200);
  assert.deepEqual(wrongBody.data.items, []);
  assert.equal(wrongBody.data.pagination.total, 0);
  assert.deepEqual(reads, []);
  assert.notEqual(passport.ownerKey, phone.identity.ownerKey);

  // Anonymous and legacy supabase sessions are blocked before any donor read.
  for (const blockedAuth of [
    syntheticAnonymousAuth(),
    syntheticSupabaseAuth(),
  ]) {
    const blocked = await dramasRoute.handleLocalMiniDramaDramasGet(
      loopbackRequest(listUrl),
      {
        requireUser: async () => blockedAuth,
        registry: phone.registry,
        getDrama: readDrama,
      },
    );
    assert.equal(blocked.status, 401);
    const blockedBody = await json<{ ok: boolean; code: string }>(blocked);
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.code, "unauthorized");
  }
  assert.deepEqual(reads, []);

  // An expired/changed auth blocks the very next list request.
  let mutableListAuth = phone.auth;
  const mutableListDeps = {
    requireUser: async () => mutableListAuth,
    registry: phone.registry,
    getDrama: readDrama,
  };
  const beforeExpiry = await dramasRoute.handleLocalMiniDramaDramasGet(
    loopbackRequest(listUrl),
    mutableListDeps,
  );
  assert.equal(beforeExpiry.status, 200);
  mutableListAuth = syntheticAnonymousAuth();
  const afterExpiry = await dramasRoute.handleLocalMiniDramaDramasGet(
    loopbackRequest(listUrl),
    mutableListDeps,
  );
  assert.equal(afterExpiry.status, 401);

  // Cross-origin reads never touch the registry or donor.
  reads.length = 0;
  const crossOrigin = await dramasRoute.handleLocalMiniDramaDramasGet(
    new Request("http://evil.example/api/localminidrama/dramas", {
      headers: { host: "evil.example" },
    }),
    phoneDeps,
  );
  assert.equal(crossOrigin.status, 403);
  assert.deepEqual(reads, []);

  // No list request bound or claimed anything.
  const listState = JSON.parse(await fileText(listRegistryFile)) as {
    version: number;
    bindings: Record<string, { ownerKey: string }>;
  };
  assert.equal(listState.version, 2);
  assert.equal(listState.bindings["1001"]!.ownerKey, phone.identity.ownerKey);
  assert.equal(listState.bindings["1003"]!.ownerKey, ai.identity.ownerKey);
  assert.equal(listState.bindings["1002"], undefined);
  check("owner-list-returns-only-bound-titles-ids-counts");
  check("owner-list-anonymous-supabase-third-owner-zero-metadata");
  check("owner-list-expiry-blocks-next-request-and-never-claims");
}

/* ------------------------------------------------------------------ *
 * 2c. Version-1 owner files migrate forward without losing bindings.
 * ------------------------------------------------------------------ */
{
  const phone = localMiniDramaOwnerIdentity(syntheticPhoneAuth())!;
  const legacyFile = path.join(testRoot, "legacy-v1.json");
  const legacyBinding = {
    version: 1,
    projectId: 1201,
    ownerKey: phone.ownerKey,
    requestId: "legacy-request-0001",
    creationFingerprint: syntheticHash("legacy-draft-1201"),
    createdAt: "2026-11-20T00:00:00.000Z",
  };
  await writeFile(
    legacyFile,
    JSON.stringify({
      version: 1,
      bindings: { "1201": legacyBinding },
    }),
    "utf8",
  );

  const legacyRegistry = new FileLocalMiniDramaOwnerRegistry(legacyFile);
  assert.equal((await legacyRegistry.findByProjectId(1201))?.ownerKey, phone.ownerKey);
  assert.deepEqual(await legacyRegistry.listOwnedProjectIds(phone.ownerKey), [
    1201,
  ]);

  const begin = await legacyRegistry.beginCreateIntent({
    ownerKey: phone.ownerKey,
    requestId: "legacy-intent-0001",
    creationFingerprint: syntheticHash("legacy-intent"),
    createdAt: "2026-11-21T00:00:00.000Z",
  });
  assert.equal(begin.kind, "created");
  const migrated = JSON.parse(await fileText(legacyFile)) as {
    version: number;
    bindings: Record<string, { version: number; projectId: number; ownerKey: string }>;
    intents: Record<string, { status: string }>;
  };
  assert.equal(migrated.version, 2);
  // The version-1 binding identity and its original version field survive.
  assert.equal(migrated.bindings["1201"]!.version, 1);
  assert.equal(migrated.bindings["1201"]!.projectId, 1201);
  assert.equal(migrated.bindings["1201"]!.ownerKey, phone.ownerKey);
  assert.equal(migrated.intents["legacy-intent-0001"]!.status, "pending");

  // A malformed legacy shape is a non-mutating corrupt boundary.
  const badLegacyFile = path.join(testRoot, "legacy-bad.json");
  await writeFile(
    badLegacyFile,
    JSON.stringify({ version: 1, bindings: {}, intents: {} }),
    "utf8",
  );
  await assert.rejects(
    () => new FileLocalMiniDramaOwnerRegistry(badLegacyFile).findByProjectId(1),
    (error: unknown) =>
      error instanceof LocalMiniDramaOwnerError &&
      error.code === "owner_registry_corrupt",
  );
  assert.equal(
    JSON.parse(await fileText(badLegacyFile)).version,
    1,
  );
  check("version-1-bindings-migrate-forward-intact-non-mutating-boundary");
}

/* ------------------------------------------------------------------ *
 * 2d. Generic ProjectAsset loopback bypass closes only for park-comfy.
 * ------------------------------------------------------------------ */
const genericRegistryFile = path.join(testRoot, "generic-registry.json");
{
  const phone = await createSyntheticOwnerFixture({
    file: genericRegistryFile,
    auth: syntheticPhoneAuth(),
    projectIds: [1101],
  });
  const ai = await createSyntheticOwnerFixture({
    file: genericRegistryFile,
    auth: syntheticAiUserAuth("generic-aiuser"),
    projectIds: [1103],
  });
  const syntheticAsset = (
    input: Pick<ProjectAsset, "id" | "projectId" | "provenance"> &
      Partial<ProjectAsset>,
  ): ProjectAsset => ({
    id: input.id,
    projectId: input.projectId,
    jobId: `job-${input.id}`,
    provider: input.provider ?? "park-comfy",
    modality: input.modality ?? "video",
    status: "ready",
    name: input.name ?? `asset-name-${input.id}`,
    url: input.url ?? `/api/aistory-cache/media/${"a".repeat(64)}.mp4`,
    contentHash: input.contentHash ?? "b".repeat(64),
    contentType: input.contentType ?? "video/mp4",
    bytes: input.bytes ?? 3,
    orientation: input.orientation ?? "landscape",
    provenance: input.provenance,
    generatedAt: input.generatedAt ?? "2026-11-21T00:00:00.000Z",
    createdAt: input.createdAt ?? "2026-11-21T00:00:00.000Z",
  });
  const parkAsset = syntheticAsset({
    id: "asset-park-1",
    projectId: 1101,
    name: "park-comfy-private-name",
    provenance: {
      source: "aistory-park-comfy",
      runId: "lmrun-1",
      shotId: null,
      requestId: "lmreq-1",
    },
  });
  const generationAsset = syntheticAsset({
    id: "asset-generation-1",
    projectId: 1101,
    name: "generation-private-name",
    provider: "comfyui",
    provenance: {
      source: "aistory-generation-job",
      requestFingerprint: "c".repeat(64),
      generationStatus: "succeeded",
    },
  });
  const genericUrl =
    "http://127.0.0.1:4200/api/project-assets?projectId=1101";
  let rawBytesServed = 0;
  const streamVideo = async () => {
    rawBytesServed += 1;
    return new Response(new Uint8Array([9, 9, 9]), {
      headers: { "content-type": "video/mp4" },
    });
  };
  const getAsset = async (_projectId: number, assetId: string) => {
    if (assetId === parkAsset.id) return parkAsset;
    if (assetId === generationAsset.id) return generationAsset;
    return undefined;
  };
  const listAssets = async (projectId: number) => ({
    projectId,
    total: 1,
    items: [parkAsset],
  });

  // Park-comfy list metadata is owner-gated and never leaks to a wrong owner.
  const ownerList = await projectAssetsRoute.handleProjectAssetsGet(
    loopbackRequest(genericUrl),
    {
      requireUser: async () => phone.auth,
      registry: phone.registry,
      listAssets,
    },
  );
  assert.equal(ownerList.status, 200);
  assert.equal((await ownerList.text()).includes(parkAsset.name), true);

  // An expired/changed owner session blocks the very next metadata read.
  let mutableGenericAuth = phone.auth;
  const expiringListDeps = {
    requireUser: async () => mutableGenericAuth,
    registry: phone.registry,
    listAssets,
  };
  const beforeGenericExpiry = await projectAssetsRoute.handleProjectAssetsGet(
    loopbackRequest(genericUrl),
    expiringListDeps,
  );
  assert.equal(beforeGenericExpiry.status, 200);
  mutableGenericAuth = syntheticAnonymousAuth();
  const afterGenericExpiry = await projectAssetsRoute.handleProjectAssetsGet(
    loopbackRequest(genericUrl),
    expiringListDeps,
  );
  assert.equal(afterGenericExpiry.status, 401);
  assert.equal(
    (await afterGenericExpiry.text()).includes(parkAsset.name),
    false,
  );

  const wrongList = await projectAssetsRoute.handleProjectAssetsGet(
    loopbackRequest(genericUrl),
    {
      requireUser: async () => ai.auth,
      registry: ai.registry,
      listAssets,
    },
  );
  assert.equal(wrongList.status, 404);
  assert.equal((await wrongList.text()).includes(parkAsset.name), false);

  const anonymousList = await projectAssetsRoute.handleProjectAssetsGet(
    loopbackRequest(genericUrl),
    {
      requireUser: async () => syntheticAnonymousAuth(),
      registry: phone.registry,
      listAssets,
    },
  );
  assert.equal(anonymousList.status, 401);
  assert.equal((await anonymousList.text()).includes(parkAsset.name), false);

  const corruptOwnerFile = path.join(testRoot, "generic-owner-corrupt.json");
  await writeFile(corruptOwnerFile, "{not-json", "utf8");
  const corruptList = await projectAssetsRoute.handleProjectAssetsGet(
    loopbackRequest(genericUrl),
    {
      requireUser: async () => phone.auth,
      registry: new FileLocalMiniDramaOwnerRegistry(corruptOwnerFile),
      listAssets,
    },
  );
  assert.equal(corruptList.status, 503);
  assert.equal((await corruptList.text()).includes(parkAsset.name), false);

  // A non-LMD list keeps the legacy loopback-only behavior with no auth read.
  const legacyList = await projectAssetsRoute.handleProjectAssetsGet(
    loopbackRequest(genericUrl),
    {
      requireUser: async () => syntheticAnonymousAuth(),
      registry: phone.registry,
      listAssets: async (projectId: number) => ({
        projectId,
        total: 1,
        items: [generationAsset],
      }),
    },
  );
  assert.equal(legacyList.status, 200);
  assert.equal(
    (await legacyList.text()).includes(generationAsset.name),
    true,
  );

  // Generic content: metadata first, owner gate for park-comfy, then stream.
  const contentUrl =
    "http://127.0.0.1:4200/api/project-assets/1101/assets/asset-park-1/content";
  const ownerContent = await genericAssetContentRoute.handleProjectAssetContent(
    loopbackRequest(contentUrl),
    "1101",
    parkAsset.id,
    {
      requireUser: async () => phone.auth,
      registry: phone.registry,
      getAsset,
      streamVideo,
    },
  );
  assert.equal(ownerContent.status, 200);
  assert.deepEqual(
    new Uint8Array(await ownerContent.arrayBuffer()),
    new Uint8Array([9, 9, 9]),
  );
  assert.equal(rawBytesServed, 1);

  const wrongContent = await genericAssetContentRoute.handleProjectAssetContent(
    loopbackRequest(contentUrl),
    "1101",
    parkAsset.id,
    {
      requireUser: async () => ai.auth,
      registry: ai.registry,
      getAsset,
      streamVideo,
    },
  );
  assert.equal(wrongContent.status, 404);
  assert.equal(rawBytesServed, 1);
  const wrongContentBytes = new Uint8Array(
    await wrongContent.arrayBuffer(),
  );
  assert.equal(
    Buffer.from(wrongContentBytes).includes(Buffer.from([9, 9, 9])),
    false,
  );

  const anonymousContent =
    await genericAssetContentRoute.handleProjectAssetContent(
      loopbackRequest(contentUrl),
      "1101",
      parkAsset.id,
      {
        requireUser: async () => syntheticAnonymousAuth(),
        registry: phone.registry,
        getAsset,
        streamVideo,
      },
    );
  assert.equal(anonymousContent.status, 401);
  assert.equal(rawBytesServed, 1);

  const corruptContent =
    await genericAssetContentRoute.handleProjectAssetContent(
      loopbackRequest(contentUrl),
      "1101",
      parkAsset.id,
      {
        requireUser: async () => phone.auth,
        registry: new FileLocalMiniDramaOwnerRegistry(corruptOwnerFile),
        getAsset,
        streamVideo,
      },
    );
  assert.equal(corruptContent.status, 503);
  assert.equal(rawBytesServed, 1);

  // A non-LMD asset still streams under the historical loopback contract.
  const legacyContent =
    await genericAssetContentRoute.handleProjectAssetContent(
      loopbackRequest(
        "http://127.0.0.1:4200/api/project-assets/1101/assets/asset-generation-1/content",
      ),
      "1101",
      generationAsset.id,
      {
        requireUser: async () => syntheticAnonymousAuth(),
        registry: phone.registry,
        getAsset,
        streamVideo,
      },
    );
  assert.equal(legacyContent.status, 200);
  assert.deepEqual(
    new Uint8Array(await legacyContent.arrayBuffer()),
    new Uint8Array([9, 9, 9]),
  );
  assert.equal(rawBytesServed, 2);

  const missingContent =
    await genericAssetContentRoute.handleProjectAssetContent(
      loopbackRequest(
        "http://127.0.0.1:4200/api/project-assets/1101/assets/missing/content",
      ),
      "1101",
      "missing",
      {
        requireUser: async () => phone.auth,
        registry: phone.registry,
        getAsset,
        streamVideo,
      },
    );
  assert.equal(missingContent.status, 404);
  assert.equal(rawBytesServed, 2);

  // Generic adoption: bound project requires the exact owner.
  let adoptCalls = 0;
  const adoptArtifact = async (_projectId: number) => {
    void _projectId;
    adoptCalls += 1;
    return { asset: parkAsset, created: false };
  };
  const adoptionBody = { projectId: 1101, jobId: "job-adopt-1" };
  const wrongAdopt = await projectAssetsRoute.handleProjectAssetsPost(
    jsonMutation("http://127.0.0.1:4200/api/project-assets", adoptionBody),
    {
      requireUser: async () => ai.auth,
      registry: ai.registry,
      adoptArtifact,
    },
  );
  assert.equal(wrongAdopt.status, 404);
  assert.equal(adoptCalls, 0);

  const ownerAdopt = await projectAssetsRoute.handleProjectAssetsPost(
    jsonMutation("http://127.0.0.1:4200/api/project-assets", adoptionBody),
    {
      requireUser: async () => phone.auth,
      registry: phone.registry,
      adoptArtifact,
    },
  );
  assert.equal(ownerAdopt.status, 200);
  assert.equal(adoptCalls, 1);

  // An unbound numeric project keeps the legacy loopback contract.
  const unboundAdopt = await projectAssetsRoute.handleProjectAssetsPost(
    jsonMutation("http://127.0.0.1:4200/api/project-assets", {
      projectId: 999_901,
      jobId: "job-adopt-2",
    }),
    {
      requireUser: async () => syntheticAnonymousAuth(),
      registry: phone.registry,
      adoptArtifact,
    },
  );
  assert.equal(unboundAdopt.status, 200);
  assert.equal(adoptCalls, 2);

  // Unavailable/corrupt owner registry fails closed before adoption.
  const corruptAdopt = await projectAssetsRoute.handleProjectAssetsPost(
    jsonMutation("http://127.0.0.1:4200/api/project-assets", adoptionBody),
    {
      requireUser: async () => phone.auth,
      registry: new FileLocalMiniDramaOwnerRegistry(corruptOwnerFile),
      adoptArtifact,
    },
  );
  assert.equal(corruptAdopt.status, 503);
  assert.equal(adoptCalls, 2);

  check("generic-park-comfy-list-content-owner-gated-zero-bytes");
  check("generic-non-lmd-asset-retains-legacy-loopback-contract");
  check("generic-adoption-bound-project-requires-exact-owner");
}

/* ------------------------------------------------------------------ *
 * 3. Donor-create intent state machine: no duplicate donor side effect.
 * ------------------------------------------------------------------ */
const createRegistryFile = path.join(testRoot, "create-registry.json");
{
  const owner = await createSyntheticOwnerFixture({
    file: createRegistryFile,
    auth: syntheticPhoneAuth(),
  });
  const otherOwner = await createSyntheticOwnerFixture({
    file: createRegistryFile,
    auth: syntheticAiUserAuth("create-other"),
    projectIds: [701],
  });
  const createCalls: unknown[] = [];
  const getCalls: number[] = [];
  const createdDrama = (id: number, title = "created-title") => ({
    drama: { id, title } as never,
    frontendUrl: "http://127.0.0.1:4107",
    detailUrl: `http://127.0.0.1:4107/drama/${id}`,
    filmUrl: `http://127.0.0.1:4107/film/${id}`,
  });
  const baseDraft = {
    title: "created-title", summary: "s", sourceText: "x",
    genre: "test", style: "cinematic", tags: [], characters: [],
    episodes: [], branches: [], continuation: {},
  };
  const deps = {
    requireUser: async () => owner.auth,
    registry: owner.registry,
    now: () => new Date("2026-11-21T00:00:00.000Z"),
    createDraft: async (draft: unknown) => {
      createCalls.push(draft);
      return createdDrama(601);
    },
    getDrama: async (projectId: number) => {
      getCalls.push(projectId);
      return { id: projectId, title: "created-title" } as never;
    },
  };

  class PinFailingRegistry extends FileLocalMiniDramaOwnerRegistry {
    override async pinCreateIntentProject(_input: {
      ownerKey: string;
      requestId: string;
      creationFingerprint: string;
      projectId: number;
      updatedAt?: string;
    }): Promise<LocalMiniDramaCreationIntent> {
      void _input;
      throw new LocalMiniDramaOwnerError("owner_registry_unavailable");
    }
  }

  class FinalizeFailingRegistry extends FileLocalMiniDramaOwnerRegistry {
    override async finalizeCreateIntent(
      _input: LocalMiniDramaBindableInput,
    ): Promise<LocalMiniDramaBindResult> {
      void _input;
      throw new LocalMiniDramaOwnerError("owner_binding_failed", {
        message: "项目已创建但未能绑定创建者；该项目不会被自动认领。",
      });
    }
  }

  const createUrl = "http://127.0.0.1:4200/api/localminidrama/dramas";
  const requestHeaders = { "x-aistory-lmd-request-id": "create-request-0001" };
  const first = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(
      createUrl,
      // A client-supplied id/title coincidence must be ignored.
      { ...baseDraft, id: 601, title: "another-existing-title" },
      requestHeaders,
    ),
    deps,
  );
  assert.equal(first.status, 200);
  const firstBody = await json<{ ok: boolean; data: { drama: { id: number } } }>(
    first,
  );
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.data.drama.id, 601);
  assert.equal(createCalls.length, 1);
  assert.equal((await owner.registry.findByProjectId(601))?.ownerKey, owner.identity.ownerKey);
  assert.equal(await owner.registry.findByProjectId(999999), undefined);

  // Exact replay returns the already-bound project with zero donor create.
  getCalls.length = 0;
  const replay = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, { ...baseDraft, id: 601, title: "another-existing-title" }, requestHeaders),
    deps,
  );
  assert.equal(replay.status, 200);
  assert.equal(createCalls.length, 1);
  assert.deepEqual(getCalls, [601]);

  // Same request id with different content is a conflict, still no donor call.
  const conflict = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, { ...baseDraft, title: "different" }, requestHeaders),
    deps,
  );
  assert.equal(conflict.status, 409);
  assert.equal(createCalls.length, 1);

  // Another owner cannot replay/claim this request id.
  const wrongOwnerReplay = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, baseDraft, requestHeaders),
    {
      ...deps,
      requireUser: async () => otherOwner.auth,
      registry: otherOwner.registry,
    },
  );
  assert.equal(wrongOwnerReplay.status, 409);
  assert.equal(createCalls.length, 1);

  // A brand-new request id creates a new donor project and binds only its id.
  const createdDeps = {
    ...deps,
    createDraft: async (draft: unknown) => {
      createCalls.push(draft);
      return createdDrama(602);
    },
  };
  const second = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, baseDraft, {
      "x-aistory-lmd-request-id": "create-request-0002",
    }),
    createdDeps,
  );
  assert.equal(second.status, 200);
  assert.equal(createCalls.length, 2);
  assert.equal((await owner.registry.findByProjectId(602))?.ownerKey, owner.identity.ownerKey);

  // Failure before the donor call: corrupt registry means zero donor attempts.
  const corruptCreateFile = path.join(testRoot, "create-corrupt.json");
  await writeFile(corruptCreateFile, "{not-json", "utf8");
  let beforeDonorCalls = 0;
  const beforeDonor = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, { ...baseDraft, title: "before-donor" }, {
      "x-aistory-lmd-request-id": "create-before-donor-0001",
    }),
    {
      ...deps,
      registry: new FileLocalMiniDramaOwnerRegistry(corruptCreateFile),
      createDraft: async () => {
        beforeDonorCalls += 1;
        return createdDrama(603);
      },
    },
  );
  assert.equal(beforeDonor.status, 503);
  assert.equal(beforeDonorCalls, 0);

  // Crash after the intent write but before the donor call: the exact retry
  // stays unknown and never calls the donor or claims an id.
  const pendingRequestId = "create-pending-0001";
  await owner.registry.beginCreateIntent({
    ownerKey: owner.identity.ownerKey,
    requestId: pendingRequestId,
    creationFingerprint: localMiniDramaCreationFingerprint(baseDraft),
    createdAt: "2026-11-21T00:00:00.000Z",
  });
  let pendingDonorCalls = 0;
  const pendingRetry = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, baseDraft, {
      "x-aistory-lmd-request-id": pendingRequestId,
    }),
    {
      ...deps,
      createDraft: async () => {
        pendingDonorCalls += 1;
        return createdDrama(603);
      },
    },
  );
  assert.equal(pendingRetry.status, 502);
  assert.equal(
    (await json<{ code: string }>(pendingRetry)).code,
    "owner_binding_unknown",
  );
  assert.equal(pendingDonorCalls, 0);
  assert.equal(await owner.registry.findByProjectId(603), undefined);

  // Donor succeeded but the returned id was not durably pinned: the exact
  // retry is still unknown, never a second donor call, never an arbitrary id.
  const pinFailRequestId = "create-pin-fail-0001";
  const pinFailDraft = { ...baseDraft, title: "pin-fail-title" };
  let pinFailDonorCalls = 0;
  const pinFail = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, pinFailDraft, {
      "x-aistory-lmd-request-id": pinFailRequestId,
    }),
    {
      ...deps,
      registry: new PinFailingRegistry(createRegistryFile),
      createDraft: async () => {
        pinFailDonorCalls += 1;
        return createdDrama(604, "pin-fail-title");
      },
    },
  );
  assert.equal(pinFail.status, 502);
  assert.equal(
    (await json<{ code: string }>(pinFail)).code,
    "owner_binding_unknown",
  );
  assert.equal(pinFailDonorCalls, 1);
  assert.equal(await owner.registry.findByProjectId(604), undefined);
  const pinFailRetry = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, pinFailDraft, {
      "x-aistory-lmd-request-id": pinFailRequestId,
    }),
    {
      ...deps,
      registry: new FileLocalMiniDramaOwnerRegistry(createRegistryFile),
      createDraft: async () => {
        pinFailDonorCalls += 1;
        return createdDrama(605, "pin-fail-title");
      },
    },
  );
  assert.equal(pinFailRetry.status, 502);
  assert.equal(
    (await json<{ code: string }>(pinFailRetry)).code,
    "owner_binding_unknown",
  );
  assert.equal(pinFailDonorCalls, 1);
  assert.equal(await owner.registry.findByProjectId(604), undefined);
  assert.equal(await owner.registry.findByProjectId(605), undefined);
  assert.equal((await fileText(createRegistryFile)).includes('"604"'), false);

  // Donor succeeded and the id was pinned but final binding failed: an exact
  // retry may finalize only that same id, never a new one.
  const finalizeFailRequestId = "create-finalize-fail-0001";
  const finalizeFailDraft = { ...baseDraft, title: "finalize-fail-title" };
  const finalizeFailFingerprint =
    localMiniDramaCreationFingerprint(finalizeFailDraft);
  let finalizeDonorCalls = 0;
  const finalizeFail = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, finalizeFailDraft, {
      "x-aistory-lmd-request-id": finalizeFailRequestId,
    }),
    {
      ...deps,
      registry: new FinalizeFailingRegistry(createRegistryFile),
      createDraft: async () => {
        finalizeDonorCalls += 1;
        return createdDrama(606, "finalize-fail-title");
      },
    },
  );
  assert.equal(finalizeFail.status, 502);
  assert.equal(
    (await json<{ code: string }>(finalizeFail)).code,
    "owner_binding_failed",
  );
  assert.equal(finalizeDonorCalls, 1);
  assert.equal(await owner.registry.findByProjectId(606), undefined);
  const pinnedLookup = await new FileLocalMiniDramaOwnerRegistry(
    createRegistryFile,
  ).beginCreateIntent({
    ownerKey: owner.identity.ownerKey,
    requestId: finalizeFailRequestId,
    creationFingerprint: finalizeFailFingerprint,
  });
  assert.equal(pinnedLookup.kind, "pinned");
  if (pinnedLookup.kind !== "pinned") throw new Error("unreachable");
  assert.equal(pinnedLookup.intent.projectId, 606);

  // Different donor id cannot finalize the pinned intent.
  const mismatchFinalize = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, finalizeFailDraft, {
      "x-aistory-lmd-request-id": finalizeFailRequestId,
    }),
    {
      ...deps,
      getDrama: async () => ({ id: 999_606, title: "other" }) as never,
    },
  );
  assert.equal(mismatchFinalize.status, 502);
  assert.equal(await owner.registry.findByProjectId(999_606), undefined);
  assert.equal(await owner.registry.findByProjectId(606), undefined);
  assert.equal(finalizeDonorCalls, 1);

  // The exact pinned id finalizes on retry with zero additional donor call.
  const finalizedRetry = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, finalizeFailDraft, {
      "x-aistory-lmd-request-id": finalizeFailRequestId,
    }),
    deps,
  );
  assert.equal(finalizedRetry.status, 200);
  const finalizedBody = await json<{ data: { drama: { id: number } } }>(
    finalizedRetry,
  );
  assert.equal(finalizedBody.data.drama.id, 606);
  assert.equal(finalizeDonorCalls, 1);
  assert.equal(
    (await owner.registry.findByProjectId(606))?.ownerKey,
    owner.identity.ownerKey,
  );

  // A donor failure is honestly unknown; the exact retry never calls it again.
  const throwRequestId = "create-donor-throw-0001";
  const throwDraft = { ...baseDraft, title: "donor-throw-title" };
  let throwDonorCalls = 0;
  const thrown = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, throwDraft, {
      "x-aistory-lmd-request-id": throwRequestId,
    }),
    {
      ...deps,
      createDraft: async () => {
        throwDonorCalls += 1;
        throw new Error("donor transport lost the response");
      },
    },
  );
  assert.equal(thrown.status, 502);
  assert.equal(
    (await json<{ code: string }>(thrown)).code,
    "owner_binding_unknown",
  );
  assert.equal(throwDonorCalls, 1);
  const throwRetry = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, throwDraft, {
      "x-aistory-lmd-request-id": throwRequestId,
    }),
    {
      ...deps,
      createDraft: async () => {
        throwDonorCalls += 1;
        return createdDrama(607, "donor-throw-title");
      },
    },
  );
  assert.equal(throwRetry.status, 502);
  assert.equal(
    (await json<{ code: string }>(throwRetry)).code,
    "owner_binding_unknown",
  );
  assert.equal(throwDonorCalls, 1);
  assert.equal(await owner.registry.findByProjectId(607), undefined);

  // An id already bound to another owner cannot be claimed by this create.
  let pinConflictCalls = 0;
  const pinConflict = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, { ...baseDraft, title: "pin-conflict-title" }, {
      "x-aistory-lmd-request-id": "create-pin-conflict-0001",
    }),
    {
      ...deps,
      createDraft: async () => {
        pinConflictCalls += 1;
        return createdDrama(701, "pin-conflict-title");
      },
    },
  );
  assert.equal(pinConflict.status, 409);
  assert.equal(
    (await json<{ code: string }>(pinConflict)).code,
    "owner_binding_conflict",
  );
  assert.equal(pinConflictCalls, 1);
  assert.equal(
    (await owner.registry.findByProjectId(701))?.ownerKey,
    otherOwner.identity.ownerKey,
  );

  // Invalid donor id is rejected before any binding.
  const invalid = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, baseDraft, {
      "x-aistory-lmd-request-id": "create-request-0004",
    }),
    {
      ...deps,
      createDraft: async () => {
        throw new Error("LocalMiniDrama returned an invalid numeric project id.");
      },
    },
  );
  assert.equal(invalid.status, 502);
  assert.equal(
    (await json<{ code: string }>(invalid)).code,
    "owner_binding_unknown",
  );
  await assert.rejects(
    () => owner.registry.findByProjectId(0),
    (error: unknown) =>
      error instanceof LocalMiniDramaOwnerError &&
      error.code === "invalid_request",
  );

  // Unauthenticated create is blocked before any donor call.
  const unauthenticatedCalls = createCalls.length;
  const unauthenticated = await dramasRoute.handleLocalMiniDramaDramasPost(
    jsonMutation(createUrl, baseDraft),
    { requireUser: async () => syntheticAnonymousAuth(), registry: owner.registry },
  );
  assert.equal(unauthenticated.status, 401);
  assert.equal(createCalls.length, unauthenticatedCalls);

  // Successful final binding removed its pending intent; no donor was retried.
  const createState = JSON.parse(await fileText(createRegistryFile)) as {
    version: number;
    intents: Record<string, unknown>;
  };
  assert.equal(createState.version, 2);
  // A crash before the donor call leaves the intent un-driven (pending or
  // explicitly unknown); neither state can ever call the donor again.
  assert.equal(
    ["pending", "unknown"].includes(
      (createState.intents[pendingRequestId] as { status?: string } | undefined)
        ?.status ?? "none",
    ),
    true,
  );
  assert.equal(
    (createState.intents[pinFailRequestId] as { status?: string } | undefined)
      ?.status ?? "none",
    "unknown",
  );
  assert.equal(createState.intents[finalizeFailRequestId], undefined);
  check("create-intent-before-donor-blocks-donor-repeat");
  check("create-pin-unknown-orphan-never-claims-id");
  check("create-pinned-identical-id-finalizes-only-same-id");
  check("create-wrong-owner-payload-or-id-conflicts-never-binds");
}

/* ------------------------------------------------------------------ *
 * 4. Route boundaries: fresh exact owner, zero factory/asset work, no claim.
 * ------------------------------------------------------------------ */
const routeRegistryFile = path.join(testRoot, "route-registry.json");
{
  const phoneOwner = await createSyntheticOwnerFixture({
    file: routeRegistryFile,
    auth: syntheticPhoneAuth(),
    projectIds: [501],
  });
  const aiOwner = await createSyntheticOwnerFixture({
    file: routeRegistryFile,
    auth: syntheticAiUserAuth("route-aiuser"),
    projectIds: [503],
  });
  const beforeFile = await fileText(routeRegistryFile);

  const counters = {
    capability: 0,
    importStatus: 0,
    importMutation: 0,
    listRuns: 0,
    start: 0,
    getRun: 0,
    resume: 0,
    cancel: 0,
    contextRead: 0,
    listAssets: 0,
    streamAsset: 0,
    hostCalls: 0,
  };
  const runDto = (projectId: number, runId = `run-${projectId}`) => ({
    runId,
    projectId,
    shots: [],
    composition: { state: "blocked", artifact: { state: "none", adopted: false, blockers: [] }, blockers: [] },
    blockers: [],
  });
  const service = {
    async listRuns() {
      counters.listRuns += 1;
      return { ok: true, data: [] };
    },
    async start() {
      counters.start += 1;
      counters.hostCalls += 1;
      return {
        ok: false,
        code: "provider_unavailable",
        message: "blocked by fixture",
        blockers: [],
      };
    },
    async getRun(runId: string) {
      counters.getRun += 1;
      const projectId = runId.endsWith("503") ? 503 : 501;
      return { ok: true, data: runDto(projectId) };
    },
    async resume() {
      counters.resume += 1;
      counters.hostCalls += 1;
      return { ok: true, data: runDto(501) };
    },
    async cancel() {
      counters.cancel += 1;
      counters.hostCalls += 1;
      return { ok: false, code: "cancel_not_supported", message: "no", blockers: [] };
    },
  };
  const controller = {
    async getCapability() {
      counters.capability += 1;
      return { available: false, trustedImport: { state: "not_configured", blockers: [] }, blockers: [] };
    },
    getService() {
      return service;
    },
    async getPublicImportStatus() {
      counters.importStatus += 1;
      return {
        state: "not_started",
        configured: false,
        available: false,
        shotCount: 0,
        sourceRevisionLabel: null,
        sourceRevisionHash: null,
        blockers: [],
      };
    },
    async importSelectedProject() {
      counters.importMutation += 1;
      counters.hostCalls += 1;
      return {
        ok: true,
        data: {
          state: "needs_confirmation",
          configured: true,
          available: true,
          shotCount: 0,
          sourceRevisionLabel: null,
          sourceRevisionHash: null,
          blockers: [],
        },
      };
    },
  };
  const phoneDeps = {
    requireUser: async () => phoneOwner.auth,
    registry: phoneOwner.registry,
    controller: controller as never,
  };
  const aiDeps = {
    requireUser: async () => aiOwner.auth,
    registry: aiOwner.registry,
    controller: controller as never,
  };
  const noAuthDeps = {
    requireUser: async () => syntheticAnonymousAuth(),
    registry: phoneOwner.registry,
    controller: controller as never,
  };

  // Capability: eligible auth only, mutation-free.
  const capability = await capabilityRoute.handleParkComfyCapabilityGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/park-comfy/capability"),
    phoneDeps,
  );
  assert.equal(capability.status, 200);
  assert.equal(counters.capability, 1);
  assert.equal(await fileText(routeRegistryFile), beforeFile);

  // Project context: owner read once, wrong owner zero donor reads.
  const contextDeps = {
    ...phoneDeps,
    readContext: async (projectId: number) => {
      counters.contextRead += 1;
      return { project: { id: projectId, title: "ctx" } } as never;
    },
  };
  const ownerContext = await contextRoute.handleLocalMiniDramaProjectContextGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/projects/501/context"),
    "501",
    contextDeps,
  );
  assert.equal(ownerContext.status, 200);
  assert.equal(counters.contextRead, 1);
  const wrongContext = await contextRoute.handleLocalMiniDramaProjectContextGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/projects/501/context"),
    "501",
    { ...aiDeps, readContext: contextDeps.readContext },
  );
  assert.equal(wrongContext.status, 404);
  assert.equal(counters.contextRead, 1);
  // Online Studio string id is never coerced to a numeric LocalMiniDrama id.
  const studioString = await contextRoute.handleLocalMiniDramaProjectContextGet(
    loopbackRequest(
      "http://127.0.0.1:4200/api/localminidrama/projects/studio_project_123/context",
    ),
    "studio_project_123",
    contextDeps,
  );
  assert.equal(studioString.status, 400);
  assert.equal(counters.contextRead, 1);

  // Import GET/POST.
  const importGet = await importsRoute.handleParkComfyImportsGet(
    loopbackRequest(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/imports?projectId=501",
    ),
    phoneDeps,
  );
  assert.equal(importGet.status, 200);
  assert.equal(counters.importStatus, 1);
  const wrongImportGet = await importsRoute.handleParkComfyImportsGet(
    loopbackRequest(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/imports?projectId=501",
    ),
    aiDeps,
  );
  assert.equal(wrongImportGet.status, 404);
  assert.equal(counters.importStatus, 1);

  const importPost = await importsRoute.handleParkComfyImportsPost(
    jsonMutation("http://127.0.0.1:4200/api/localminidrama/park-comfy/imports", {
      projectId: 501,
    }),
    phoneDeps,
  );
  assert.equal(importPost.status, 200);
  assert.equal(counters.importMutation, 1);
  const wrongImportPost = await importsRoute.handleParkComfyImportsPost(
    jsonMutation("http://127.0.0.1:4200/api/localminidrama/park-comfy/imports", {
      projectId: 501,
    }),
    aiDeps,
  );
  assert.equal(wrongImportPost.status, 404);
  assert.equal(counters.importMutation, 1);

  // Runs list/start.
  const runsGet = await runsRoute.handleParkComfyRunsGet(
    loopbackRequest(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/runs?projectId=501",
    ),
    phoneDeps,
  );
  assert.equal(runsGet.status, 200);
  assert.equal(counters.listRuns, 1);
  const runsGetMissing = await runsRoute.handleParkComfyRunsGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/park-comfy/runs"),
    phoneDeps,
  );
  assert.equal(runsGetMissing.status, 400);
  assert.equal(counters.listRuns, 1);

  const runsPost = await runsRoute.handleParkComfyRunsPost(
    jsonMutation("http://127.0.0.1:4200/api/localminidrama/park-comfy/runs", {
      projectId: 501,
    }),
    phoneDeps,
  );
  assert.equal(runsPost.status, 503);
  assert.equal(counters.start, 1);
  const wrongRunsPost = await runsRoute.handleParkComfyRunsPost(
    jsonMutation("http://127.0.0.1:4200/api/localminidrama/park-comfy/runs", {
      projectId: 501,
    }),
    aiDeps,
  );
  assert.equal(wrongRunsPost.status, 404);
  assert.equal(counters.start, 1);

  // Run read resolves the project then requires the exact owner.
  const ownRun = await runRoute.handleParkComfyRunGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/park-comfy/runs/run-501"),
    "run-501",
    phoneDeps,
  );
  assert.equal(ownRun.status, 200);
  const wrongRun = await runRoute.handleParkComfyRunGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/park-comfy/runs/run-501"),
    "run-501",
    aiDeps,
  );
  assert.equal(wrongRun.status, 404);
  const wrongRunBody = await json<{ code: string; error: string }>(wrongRun);
  assert.equal(wrongRunBody.code, "run_not_found");

  // Run actions require owner before resume/cancel.
  const resume = await runActionsRoute.handleParkComfyRunActionPost(
    jsonMutation(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/runs/run-501/actions",
      { action: "resume" },
    ),
    "run-501",
    phoneDeps,
  );
  assert.equal(resume.status, 200);
  assert.equal(counters.resume, 1);
  const wrongResume = await runActionsRoute.handleParkComfyRunActionPost(
    jsonMutation(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/runs/run-501/actions",
      { action: "resume" },
    ),
    "run-501",
    aiDeps,
  );
  assert.equal(wrongResume.status, 404);
  assert.equal(counters.resume, 1);
  assert.equal(counters.cancel, 0);

  // Asset list and controlled content.
  const listDeps = {
    ...phoneDeps,
    listAssets: async () => {
      counters.listAssets += 1;
      return { items: [], total: 0 } as never;
    },
  };
  const ownAssets = await assetsRoute.handleLocalMiniDramaProjectAssetsGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/projects/501/assets"),
    "501",
    listDeps,
  );
  assert.equal(ownAssets.status, 200);
  assert.equal(counters.listAssets, 1);
  const wrongAssets = await assetsRoute.handleLocalMiniDramaProjectAssetsGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/projects/501/assets"),
    "501",
    { ...aiDeps, listAssets: listDeps.listAssets },
  );
  assert.equal(wrongAssets.status, 404);
  assert.equal(counters.listAssets, 1);

  const contentDeps = {
    ...phoneDeps,
    streamAsset: async () => {
      counters.streamAsset += 1;
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "video/mp4" },
      });
    },
  };
  const ownContent = await assetContentRoute.handleLocalMiniDramaProjectAssetContent(
    loopbackRequest(
      "http://127.0.0.1:4200/api/localminidrama/projects/501/assets/asset-1/content",
    ),
    "501",
    "asset-1",
    contentDeps,
  );
  assert.equal(ownContent.status, 200);
  assert.equal(counters.streamAsset, 1);
  const wrongContent =
    await assetContentRoute.handleLocalMiniDramaProjectAssetContent(
      loopbackRequest(
        "http://127.0.0.1:4200/api/localminidrama/projects/501/assets/asset-1/content",
      ),
      "501",
      "asset-1",
      { ...aiDeps, streamAsset: contentDeps.streamAsset },
    );
  assert.equal(wrongContent.status, 404);
  assert.equal(counters.streamAsset, 1);
  const wrongContentBytes = await wrongContent.arrayBuffer();
  assert.equal(wrongContentBytes.byteLength > 0, true);
  assert.equal(
    Buffer.from(wrongContentBytes).toString("utf8").includes("\u0001\u0002\u0003"),
    false,
  );

  // Project 503 belongs to the AIUser fixture: that owner succeeds, phone 404s.
  const aiContext = await contextRoute.handleLocalMiniDramaProjectContextGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/projects/503/context"),
    "503",
    { ...aiDeps, readContext: contextDeps.readContext },
  );
  assert.equal(aiContext.status, 200);
  const otherContext = await contextRoute.handleLocalMiniDramaProjectContextGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/projects/503/context"),
    "503",
    { ...phoneDeps, readContext: contextDeps.readContext },
  );
  assert.equal(otherContext.status, 404);

  // Auth change/revocation fixture blocks the very next request.
  let mutableAuth = phoneOwner.auth;
  const mutableDeps = {
    requireUser: async () => mutableAuth,
    registry: phoneOwner.registry,
    controller: controller as never,
  };
  const beforeRevocation = await capabilityRoute.handleParkComfyCapabilityGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/park-comfy/capability"),
    mutableDeps,
  );
  assert.equal(beforeRevocation.status, 200);
  mutableAuth = syntheticAnonymousAuth();
  const afterRevocation = await capabilityRoute.handleParkComfyCapabilityGet(
    loopbackRequest("http://127.0.0.1:4200/api/localminidrama/park-comfy/capability"),
    mutableDeps,
  );
  assert.equal(afterRevocation.status, 401);

  // Default/no auth is blocked; nothing is bound.
  const anonymous = await runsRoute.handleParkComfyRunsGet(
    loopbackRequest(
      "http://127.0.0.1:4200/api/localminidrama/park-comfy/runs?projectId=501",
    ),
    noAuthDeps,
  );
  assert.equal(anonymous.status, 401);
  assert.equal(counters.listRuns, 1);

  // No route created/claimed a binding; only capability read counters moved.
  assert.equal(await fileText(routeRegistryFile), beforeFile);
  // Only the three successful owner operations reached factory/host work:
  // one import, one start attempt, one resume. Every wrong-owner request made
  // zero additional provider/factory calls.
  assert.equal(counters.hostCalls, 3);
  assert.equal(counters.cancel, 0);
  check("routes-require-fresh-exact-owner-zero-factory-asset-work");
  check("auth-change-revocation-blocks-next-request-and-no-binding-mutation");
  check("capability-page-get-mutation-free-and-default-auth-blocked");
  check("online-studio-string-id-not-lmd-id-and-title-coincidence-grantless");

  // Reviewer projection only after exact owner check; never browser DTO.
  const reviewer = await requireLocalMiniDramaReviewer(
    loopbackRequest("http://127.0.0.1:4200/x"),
    501,
    { requireUser: async () => phoneOwner.auth, registry: phoneOwner.registry },
  );
  assert.equal(reviewer.issuer, LOCAL_MINIDRAMA_REVIEWER_ISSUER);
  assert.equal(reviewer.subject, `phone:${SYNTHETIC_PHONE_USER_ID}`);
  assert.notEqual(reviewer.subject, phoneOwner.identity.ownerKey);
  await assert.rejects(
    () =>
      requireLocalMiniDramaReviewer(
        loopbackRequest("http://127.0.0.1:4200/x"),
        501,
        { requireUser: async () => aiOwner.auth, registry: aiOwner.registry },
      ),
    (error: unknown) =>
      error instanceof LocalMiniDramaOwnerError &&
      error.code === "not_found",
  );
  check("server-only-reviewer-subject-after-exact-owner-no-factory-review-call");
}

/* ------------------------------------------------------------------ *
 * 5. UI honesty: login/ownership unavailable, no review/import unlock.
 * ------------------------------------------------------------------ */
{
  const panel = await readFile(
    path.join(process.cwd(), "components", "ParkComfyProductionPanel.tsx"),
    "utf8",
  );
  assert.match(panel, /登录不可用/);
  assert.match(panel, /当前账号不是该本地项目的创建者/);
  assert.match(panel, /请先登录 AIstory/);
  assert.match(panel, /const effectiveAccess: AccessState =/);
  assert.match(panel, /const accessReady = effectiveAccess === "ok"/);
  assert.match(panel, /projectId !== null && accessReady && importStatus\?\.available === true/);
  assert.match(panel, /if \(!projectId \|\| !capabilityReady \|\| !accessReady\)/);
  assert.equal(/api\/localminidrama\/park-comfy\/approve/.test(panel), false);
  assert.equal(/(^|[^A-Za-z])approved\s*:/.test(panel), false);

  const shell = await readFile(
    path.join(process.cwd(), "components", "CreatorStudioShell.tsx"),
    "utf8",
  );
  assert.match(shell, /localMiniDramaProjectAssetsUrl\(projectId\)/);
  assert.match(shell, /"login"/);
  assert.match(shell, /"not_owned"/);

  const contextPanel = await readFile(
    path.join(process.cwd(), "components", "CreatorProjectContextPanel.tsx"),
    "utf8",
  );
  assert.match(contextPanel, /请先登录 AIstory/);
  assert.match(contextPanel, /不会自动认领或授予访问/);

  const studio = await readFile(
    path.join(process.cwd(), "components", "LocalMiniDramaStudio.tsx"),
    "utf8",
  );
  assert.match(studio, /x-aistory-lmd-request-id/);
  assert.match(studio, /const body = JSON\.stringify\(normalizedDraft\)/);
  assert.match(studio, /const attempt = await prepareStudioCreateAttempt\(body\)/);
  assert.match(studio, /"x-aistory-lmd-request-id": attempt\.requestId/);
  assert.match(studio, /finalizeStudioCreateAttempt\(attempt\.requestId\)/);
  assert.equal(
    studio.indexOf("isCreatedProjectId(projectId)") <
      studio.indexOf("finalizeStudioCreateAttempt(attempt.requestId)"),
    true,
  );
  assert.equal(
    /x-aistory-lmd-request-id": crypto\.randomUUID\(\)/.test(studio),
    false,
  );
  assert.equal(
    studio.indexOf("hasCreatableContent(normalizedDraft)") <
      studio.indexOf("prepareStudioCreateAttempt(body)"),
    true,
  );
  assert.equal(
    studio.indexOf("const attempt = await prepareStudioCreateAttempt(body)") <
      studio.indexOf('fetch("/api/localminidrama/dramas"'),
    true,
  );
  assert.match(studio, /需要已验证登录身份的创建者绑定/);
  assert.equal(/AISTORY_LOCALMINIDRAMA_OWNERS_FILE/.test(studio), false);

  const studioPage = await readFile(
    path.join(process.cwd(), "app", "[locale]", "studio", "page.tsx"),
    "utf8",
  );
  assert.equal(
    /bindCreatedProject|localminidrama\/owner|LOCALMINIDRAMA_OWNERS/.test(
      studioPage,
    ),
    false,
  );
  check("ui-honest-login-ownership-disabled-import-start-no-review-unlock");
}

/* ------------------------------------------------------------------ *
 * 6. Browser create replay identity: one bounded pending attempt.
 * ------------------------------------------------------------------ */
{
  class MemoryStorage {
    private readonly entries = new Map<string, string>();
    getItem(key: string): string | null {
      return this.entries.get(key) ?? null;
    }
    setItem(key: string, value: string): void {
      this.entries.set(key, String(value));
    }
    removeItem(key: string): void {
      this.entries.delete(key);
    }
  }

  const storage = new MemoryStorage();
  let generatedIds = 0;
  const deps = {
    storage,
    randomUUID: () => {
      generatedIds += 1;
      return `browser-request-${String(generatedIds).padStart(4, "0")}`;
    },
    now: () => new Date("2026-11-21T00:00:00.000Z"),
  };
  const payloadA = JSON.stringify({
    title: "a-title",
    summary: "a-summary",
    sourceText: "a-source",
  });
  const payloadB = JSON.stringify({
    title: "b-title",
    summary: "b-summary",
    sourceText: "b-source",
  });
  const pendingText = () => storage.getItem(STUDIO_CREATE_ATTEMPT_STORAGE_KEY);

  // 1. The attempt exists in localStorage before the fetch is issued.
  const attemptA1 = await prepareStudioCreateAttempt(payloadA, deps);
  assert.equal(generatedIds, 1);
  let observedAtFetch: string | null = null;
  const fakeFetch = async () => {
    observedAtFetch = pendingText();
    return { ok: false, status: 0 };
  };
  await fakeFetch();
  assert.ok(observedAtFetch);
  const storedA = JSON.parse(String(observedAtFetch)) as {
    requestId: string;
    payloadFingerprint: string;
    createdAt: string;
    version: number;
  };
  assert.equal(storedA.version, 1);
  assert.equal(storedA.requestId, attemptA1.requestId);
  assert.equal(storedA.payloadFingerprint, attemptA1.payloadFingerprint);
  assert.equal(storedA.createdAt, "2026-11-21T00:00:00.000Z");
  assert.match(attemptA1.requestId, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/);
  assert.match(attemptA1.payloadFingerprint, /^[0-9a-f]{64}$/);
  // No payload text, owner key, token or server identity is persisted.
  const rawPending = pendingText()!;
  assert.equal(rawPending.includes("a-source"), false);
  assert.equal(rawPending.includes("sourceText"), false);
  assert.equal(rawPending.includes("a-title"), false);
  assert.equal(rawPending.length <= STUDIO_CREATE_ATTEMPT_MAX_BYTES, true);

  // 2. A lost response plus remount/reload reuses the exact same request id.
  const attemptA2 = await prepareStudioCreateAttempt(payloadA, deps);
  assert.equal(attemptA2.requestId, attemptA1.requestId);
  assert.equal(attemptA2.payloadFingerprint, attemptA1.payloadFingerprint);
  assert.equal(attemptA2.createdAt, attemptA1.createdAt);
  assert.equal(generatedIds, 1, "exact replay must not generate a new UUID");
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previousWindow = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage: storage },
  });
  try {
    const attemptA3 = await prepareStudioCreateAttempt(payloadA, {
      randomUUID: deps.randomUUID,
      now: deps.now,
    });
    assert.equal(attemptA3.requestId, attemptA1.requestId);
    assert.equal(generatedIds, 1);
  } finally {
    if (hadWindow) {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: previousWindow,
      });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }

  // 3. Only a confirmed numeric-project success finalizes/clears the attempt.
  finalizeStudioCreateAttempt(attemptA1.requestId, { storage });
  assert.equal(readStudioCreateAttempt({ storage }), null);
  assert.equal(pendingText(), null);
  const attemptA4 = await prepareStudioCreateAttempt(payloadA, deps);
  assert.equal(generatedIds, 2);
  finalizeStudioCreateAttempt("different-request-0001", { storage });
  assert.equal(
    readStudioCreateAttempt({ storage })?.requestId,
    attemptA4.requestId,
  );
  finalizeStudioCreateAttempt(attemptA4.requestId, { storage });
  assert.equal(readStudioCreateAttempt({ storage }), null);

  // 4. A changed payload gets a fresh id and never revives an older id.
  const attemptB = await prepareStudioCreateAttempt(payloadB, deps);
  assert.equal(generatedIds, 3);
  assert.notEqual(attemptB.requestId, attemptA1.requestId);
  assert.notEqual(attemptB.payloadFingerprint, attemptA1.payloadFingerprint);
  const attemptBReplay = await prepareStudioCreateAttempt(payloadB, deps);
  assert.equal(attemptBReplay.requestId, attemptB.requestId);
  assert.equal(generatedIds, 3);
  const attemptAAgain = await prepareStudioCreateAttempt(payloadA, deps);
  assert.equal(generatedIds, 4);
  assert.notEqual(attemptAAgain.requestId, attemptA1.requestId);
  assert.notEqual(attemptAAgain.requestId, attemptB.requestId);
  assert.equal(
    readStudioCreateAttempt({ storage })?.requestId,
    attemptAAgain.requestId,
  );

  // 5. Corrupt/legacy/oversize state is discarded, and the replacement attempt
  //    must still be persisted and read back before it is returned.
  storage.setItem(STUDIO_CREATE_ATTEMPT_STORAGE_KEY, "{not-json");
  const afterCorrupt = await prepareStudioCreateAttempt(payloadA, deps);
  assert.equal(generatedIds, 5);
  assert.equal(
    readStudioCreateAttempt({ storage })?.requestId,
    afterCorrupt.requestId,
  );

  storage.setItem(
    STUDIO_CREATE_ATTEMPT_STORAGE_KEY,
    JSON.stringify({
      version: 0,
      requestId: attemptA1.requestId,
      payloadFingerprint: attemptA1.payloadFingerprint,
      createdAt: attemptA1.createdAt,
    }),
  );
  const afterLegacy = await prepareStudioCreateAttempt(payloadA, deps);
  assert.equal(generatedIds, 6);
  assert.notEqual(afterLegacy.requestId, attemptA1.requestId);
  assert.equal(
    readStudioCreateAttempt({ storage })?.requestId,
    afterLegacy.requestId,
  );

  storage.setItem(
    STUDIO_CREATE_ATTEMPT_STORAGE_KEY,
    "x".repeat(STUDIO_CREATE_ATTEMPT_MAX_BYTES + 1),
  );
  const afterOversize = await prepareStudioCreateAttempt(payloadA, deps);
  assert.equal(generatedIds, 7);
  assert.notEqual(afterOversize.requestId, afterLegacy.requestId);
  assert.equal(
    readStudioCreateAttempt({ storage })?.requestId,
    afterOversize.requestId,
  );
  assert.equal(
    pendingText()!.length <= STUDIO_CREATE_ATTEMPT_MAX_BYTES,
    true,
  );

  // 6. Unavailable/blocked/failing storage fails closed. Running the same
  //    ordering as the component (prepare first, fetch only after it resolves)
  //    proves an unpersisted id can never reach the non-idempotent donor.
  let fetchCalls = 0;
  async function componentCreate(
    payloadText: string,
    componentDeps: Parameters<typeof prepareStudioCreateAttempt>[1],
  ) {
    const attempt = await prepareStudioCreateAttempt(payloadText, componentDeps);
    // The component's single donor fetch stands after prepare succeeds.
    fetchCalls += 1;
    return attempt;
  }

  async function expectFailClosed(
    label: string,
    componentDeps: Parameters<typeof prepareStudioCreateAttempt>[1],
    maxUuidCalls: number,
    uuidCalls: () => number,
  ): Promise<void> {
    const fetchBefore = fetchCalls;
    await assert.rejects(
      componentCreate(payloadB, componentDeps),
      (error: unknown) => {
        assert.equal(error instanceof Error, true, `${label}: must throw Error`);
        assert.equal(
          (error as Error).message,
          STUDIO_CREATE_ATTEMPT_STORAGE_ERROR,
          `${label}: browser-safe failure message`,
        );
        assert.equal(
          (error as Error).message.includes(STUDIO_CREATE_ATTEMPT_STORAGE_KEY),
          false,
          `${label}: must not leak the storage key`,
        );
        assert.equal(
          (error as Error).message.includes("storage blocked"),
          false,
          `${label}: must not leak raw storage errors`,
        );
        return true;
      },
    );
    assert.equal(fetchCalls, fetchBefore, `${label}: zero fetch/donor calls`);
    assert.equal(
      uuidCalls() <= maxUuidCalls,
      true,
      `${label}: at most ${maxUuidCalls} request id`,
    );
  }

  let blockedUuidCalls = 0;
  const blockedStorage = {
    getItem(): string | null {
      throw new Error("storage blocked");
    },
    setItem(): void {
      throw new Error("storage blocked");
    },
    removeItem(): void {
      throw new Error("storage blocked");
    },
  };
  await expectFailClosed(
    "blocked storage",
    {
      storage: blockedStorage,
      randomUUID: () => {
        blockedUuidCalls += 1;
        return "blocked-request-0001";
      },
    },
    1,
    () => blockedUuidCalls,
  );
  // A blocked read rejects before any id is minted, and the shared read helper
  // fails closed instead of pretending the store is empty.
  assert.equal(blockedUuidCalls, 0);
  await assert.rejects(
    async () => readStudioCreateAttempt({ storage: blockedStorage }),
    (error: unknown) =>
      error instanceof Error &&
      error.message === STUDIO_CREATE_ATTEMPT_STORAGE_ERROR,
  );
  // Best-effort clearing must never throw or claim the attempt is gone.
  finalizeStudioCreateAttempt("blocked-request-0001", {
    storage: blockedStorage,
  });

  // Quota/set failure: one id may be minted, but no unpersisted id is returned.
  let quotaUuidCalls = 0;
  const quotaStorage = {
    getItem(): string | null {
      return null;
    },
    setItem(): void {
      throw new Error("QuotaExceededError");
    },
    removeItem(): void {},
  };
  await expectFailClosed(
    "quota error",
    {
      storage: quotaStorage,
      randomUUID: () => {
        quotaUuidCalls += 1;
        return `quota-request-000${quotaUuidCalls}`;
      },
    },
    1,
    () => quotaUuidCalls,
  );
  assert.equal(quotaUuidCalls, 1);

  // A storage that silently drops writes fails the read-back proof.
  let silentUuidCalls = 0;
  const silentStorage = {
    getItem(): string | null {
      return null;
    },
    setItem(): void {},
    removeItem(): void {},
  };
  await expectFailClosed(
    "silent write",
    {
      storage: silentStorage,
      randomUUID: () => {
        silentUuidCalls += 1;
        return `silent-request-000${silentUuidCalls}`;
      },
    },
    1,
    () => silentUuidCalls,
  );
  assert.equal(silentUuidCalls, 1);

  // Removal/write ambiguity: corrupt state that cannot be removed and cannot be
  // overwritten still rejects instead of reusing the corrupt record.
  let ambiguousUuidCalls = 0;
  const ambiguousStorage = {
    getItem(): string | null {
      return "{not-json";
    },
    setItem(): void {},
    removeItem(): void {
      throw new Error("storage blocked");
    },
  };
  await expectFailClosed(
    "removal/write ambiguity",
    {
      storage: ambiguousStorage,
      randomUUID: () => {
        ambiguousUuidCalls += 1;
        return `ambiguous-request-000${ambiguousUuidCalls}`;
      },
    },
    1,
    () => ambiguousUuidCalls,
  );
  assert.equal(ambiguousUuidCalls, 1);

  // An explicit absent/unavailable window storage also fails closed; the
  // component cannot fall back to an unpersisted id.
  const previousWindowForBlocked = (
    globalThis as { window?: { localStorage?: unknown } }
  ).window;
  const hadWindowForBlocked = Object.prototype.hasOwnProperty.call(
    globalThis,
    "window",
  );
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      get localStorage(): Storage {
        throw new Error("storage blocked");
      },
    },
  });
  try {
    await expectFailClosed(
      "unavailable window.localStorage",
      { randomUUID: () => "window-request-0001" },
      1,
      () => 0,
    );
  } finally {
    if (hadWindowForBlocked) {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: previousWindowForBlocked,
      });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }

  check("browser-create-attempt-persisted-before-fetch-remount-reuses-id");
  check("browser-create-attempt-cleared-only-after-confirmed-project");
  check("browser-create-attempt-changed-payload-new-id-never-reuses-old");
  check("browser-create-attempt-corrupt-legacy-oversize-replaced-and-read-back");
  check("browser-create-attempt-storage-unavailable-fails-closed-zero-fetch");
}

/* Explicit local workspace: no login only on the direct loopback origin. */
{
  const priorMode = process.env.AISTORY_LOCALMINIDRAMA_WORKSPACE_MODE;
  const priorNodeEnv = process.env.NODE_ENV;
  const localUrl = "http://127.0.0.1:4200/api/localminidrama/dramas";
  const localRequest = loopbackRequest(localUrl);
  try {
    delete process.env.AISTORY_LOCALMINIDRAMA_WORKSPACE_MODE;
    assert.equal(isLocalMiniDramaWorkspaceRequest(localRequest), false);
    process.env.AISTORY_LOCALMINIDRAMA_WORKSPACE_MODE = "loopback-shared-v1";
    process.env.NODE_ENV = "production";
    assert.equal(isLocalMiniDramaWorkspaceRequest(localRequest), false);
    process.env.NODE_ENV = "development";
    assert.equal(isLocalMiniDramaWorkspaceRequest(localRequest), true);
    for (const headers of [
      { "x-forwarded-for": "198.51.100.10" },
      { "x-forwarded-host": "example.com" },
      { "x-real-ip": "198.51.100.10" },
      { "x-aistory-lan-gateway": "1" },
      { "x-aistory-lan-gateway": "" },
      { forwarded: "for=198.51.100.10" },
    ]) {
      assert.equal(isLocalMiniDramaWorkspaceRequest(loopbackRequest(localUrl, { headers })), false);
    }
    assert.equal(isLocalMiniDramaWorkspaceRequest(loopbackRequest(
      "http://example.com/api/localminidrama/dramas",
    )), false);
    assert.equal(isLocalMiniDramaWorkspaceRequest(loopbackRequest(localUrl, {
      headers: { host: "example.com" },
    })), false);
    const localRegistry = new FileLocalMiniDramaOwnerRegistry(
      path.join(testRoot, "local-workspace-registry.json"),
    );
    await localRegistry.ensureReady();
    const localIdentity = await requireEligibleLocalMiniDramaUser({}, localRequest);
    assert.equal(localIdentity.authType, "local_workspace");
    const oldProject = await requireLocalMiniDramaProjectOwner(
      loopbackRequest("http://127.0.0.1:4200/api/localminidrama/projects/777/context"),
      777,
      { registry: localRegistry },
    );
    assert.equal(oldProject.authType, "local_workspace");
    assert.equal(await localRegistry.findByProjectId(777), undefined);
    await assert.rejects(
      () => requireLocalMiniDramaReviewer(
        loopbackRequest("http://127.0.0.1:4200/api/localminidrama/park-comfy/reviews"),
        777,
        { registry: localRegistry, requireUser: async () => syntheticAnonymousAuth() },
      ),
      (error: unknown) => error instanceof LocalMiniDramaOwnerError &&
        error.code === "unauthorized",
    );
    let donorCreates = 0;
    const localDeps = {
      registry: localRegistry,
      createDraft: async () => {
        donorCreates++;
        return {
          drama: { id: 778, title: "local-draft" },
          frontendUrl: "http://127.0.0.1:4107",
          detailUrl: "http://127.0.0.1:4107/drama/778",
          filmUrl: "http://127.0.0.1:4107/film/778",
        } as never;
      },
      getDrama: async () => ({ id: 778, title: "local-draft" }) as never,
    };
    const invalid = await dramasRoute.handleLocalMiniDramaDramasPost(
      jsonMutation(localUrl, { title: "missing-episodes", sourceText: "text" },
        { "x-aistory-lmd-request-id": "local-invalid-0001" }),
      localDeps,
    );
    assert.equal(invalid.status, 400);
    assert.equal(donorCreates, 0);
    const localState = await readFile(
      path.join(testRoot, "local-workspace-registry.json"), "utf8",
    ).catch(() => "");
    assert.equal(localState === "" ||
      (JSON.parse(localState) as { intents: Record<string, unknown> })
        .intents["local-invalid-0001"] === undefined, true);
    const crossOrigin = await dramasRoute.handleLocalMiniDramaDramasPost(
      jsonMutation(localUrl, { title: "cross-origin" },
        { origin: "http://example.com", "x-aistory-lmd-request-id": "local-cross-0001" }),
      localDeps,
    );
    assert.equal(crossOrigin.status, 403);
    const validDraft = {
      title: "local-draft", summary: "summary", sourceText: "text",
      genre: "test", style: "cinematic", tags: [], characters: [],
      episodes: [], branches: [], continuation: {},
    };
    const created = await dramasRoute.handleLocalMiniDramaDramasPost(
      jsonMutation(localUrl, validDraft,
        { "x-aistory-lmd-request-id": "local-valid-0001" }),
      localDeps,
    );
    assert.equal(created.status, 200);
    assert.equal(donorCreates, 1);
    assert.equal((await localRegistry.findByProjectId(778))?.ownerKey, localIdentity.ownerKey);
    check("local-workspace-selector-production-remote-forwarded-and-cross-origin-fail-closed");
    check("local-workspace-unbound-old-project-read-and-valid-create-without-donor-retry");
    check("malformed-draft-rejected-before-creation-intent");
    check("shared-workspace-never-becomes-human-review-attestation");
  } finally {
    if (priorMode === undefined) delete process.env.AISTORY_LOCALMINIDRAMA_WORKSPACE_MODE;
    else process.env.AISTORY_LOCALMINIDRAMA_WORKSPACE_MODE = priorMode;
    if (priorNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = priorNodeEnv;
  }
}

const uniqueChecks = [...new Set(checks)];
console.log(`PASS localminidrama owner binding: ${uniqueChecks.length} checks`);
console.log(`checks: ${uniqueChecks.join(", ")}`);

await rm(testRoot, { recursive: true, force: true }).catch(() => undefined);
