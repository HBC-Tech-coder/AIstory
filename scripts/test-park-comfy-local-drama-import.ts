/**
 * Focused zero-network coverage for the AIstory-owned consumer of the frozen
 * combined LocalDrama App contract:
 *
 * - strict naked `local-drama-import-r1` / `local-drama-context-snapshot-r2`
 *   client transport (paths, headers, bounds, errors);
 * - trusted import projection conflict/replay/reconcile;
 * - per-shot resolver and exact v2 frozen-clip compose verifier;
 * - strict operator config (no modelHashes dropping, no browser input);
 * - trusted-import capability gate and honest panel wording;
 * - defaultService remains fail-closed (no remote builder wiring).
 *
 * No socket, Python process, provider or GPU is used.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

const testRoot = path.resolve(
  process.cwd(),
  `.test-park-comfy-import-${process.pid}-${Date.now()}`,
);
assert.equal(testRoot.startsWith(path.resolve(process.cwd()) + path.sep), true);
await mkdir(testRoot, { recursive: true });

const {
  LocalDramaImportError,
  LocalDramaImportHttpClient,
  createLocalDramaImportHttpClient,
  parseLocalDramaContextSnapshot,
  parseLocalDramaImportResult,
  parseLocalDramaImportUploadResponse,
} = await import("../lib/localminidrama/park-comfy/localDramaImport");
const {
  FileParkComfyImportJournal,
  InMemoryParkComfyImportJournal,
  ParkComfyTrustedImportCoordinator,
  createBlockedParkComfyHumanApprovalIssuer,
  createLocalMiniDramaParkComfyRemoteService,
  createParkComfyImportPerShotBindingResolver,
  createParkComfyOperatorAuth,
  createParkComfySnapshotComposeVerifier,
  parseParkComfyRemoteOperatorConfig,
  parseParkComfyTrustedImportRequest,
  projectParkComfyImportResult,
} = await import("../lib/localminidrama/park-comfy");
const { InMemoryParkComfyRunRepository } = await import(
  "../lib/localminidrama/park-comfy/repository"
);

const checks: string[] = [];
function check(name: string): void {
  checks.push(name);
}

const TOKEN = "svc-token-" + "a".repeat(40);
const ENDPOINT = "http://127.0.0.1:45679";
const HOST_PROJECT = "host-project-1";
const PRODUCTION = "prod-1";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function isImportError(code: string) {
  return (error: unknown): boolean =>
    error instanceof LocalDramaImportError && error.code === code;
}

// ---------------------------------------------------------------------------
// 1. Strict naked transport
// ---------------------------------------------------------------------------
{
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let tokenCalls = 0;
  const responses: Response[] = [];
  const client = createLocalDramaImportHttpClient({
    endpoint: ENDPOINT,
    auth: () => {
      tokenCalls += 1;
      return TOKEN;
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (next === undefined) throw new Error("unexpected fetch");
      return next;
    },
  });

  responses.push(
    jsonResponse({
      contract: "local-drama-import-r1",
      requestId: "lmimpup_0_deadbeef",
      externalProjectId: "ext-project-1",
      status: "uploading",
      uploadId: "upload-0123456789abcdef0123456789abcdef",
      offset: 0,
      total: 3,
    }),
  );
  const created = await client.createUpload({
    requestId: "lmimpup_0_deadbeef",
    externalProjectId: "ext-project-1",
    filename: "ref.png",
    bytes: 3,
    sha256: SHA_A,
  });
  assert.equal(created.status, "uploading");
  assert.equal(tokenCalls, 1);
  const createCall = calls[0]!;
  assert.equal(createCall.url, `${ENDPOINT}/v1/drama/import-uploads`);
  assert.equal(createCall.init.method, "POST");
  assert.equal(createCall.init.redirect, "manual");
  assert.equal(createCall.init.cache, "no-store");
  const headers = createCall.init.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers.accept, "application/json");
  assert.equal("cookie" in headers || "origin" in headers, false);
  assert.deepEqual(Object.keys(JSON.parse(String(createCall.init.body))), [
    "requestId",
    "externalProjectId",
    "filename",
    "bytes",
    "sha256",
  ]);

  responses.push(
    jsonResponse({
      contract: "local-drama-import-r1",
      requestId: "lmimpup_0_deadbeef",
      externalProjectId: "ext-project-1",
      status: "uploading",
      uploadId: "upload-0123456789abcdef0123456789abcdef",
      offset: 3,
      total: 3,
    }),
  );
  await client.getUpload("upload-0123456789abcdef0123456789abcdef");
  assert.equal(calls[1]!.url, `${ENDPOINT}/v1/drama/import-uploads/upload-0123456789abcdef0123456789abcdef`);
  assert.equal(calls[1]!.init.method, "GET");

  responses.push(
    jsonResponse({
      contract: "local-drama-import-r1",
      uploadId: "upload-0123456789abcdef0123456789abcdef",
      offset: 3,
      total: 3,
      status: "uploading",
    }),
  );
  const chunked = await client.uploadChunk({
    uploadId: "upload-0123456789abcdef0123456789abcdef",
    offset: 0,
    bytes: Uint8Array.from([1, 2, 3]),
  });
  assert.equal(chunked.offset, 3);
  assert.equal(
    calls[2]!.url,
    `${ENDPOINT}/v1/drama/import-uploads/upload-0123456789abcdef0123456789abcdef/chunks?offset=0`,
  );
  const chunkHeaders = calls[2]!.init.headers as Record<string, string>;
  assert.equal(chunkHeaders["content-type"], "application/octet-stream");
  assert.equal("cookie" in chunkHeaders || "origin" in chunkHeaders, false);
  assert.deepEqual(
    Array.from(calls[2]!.init.body as Uint8Array),
    [1, 2, 3],
  );

  responses.push(
    jsonResponse({
      contract: "local-drama-import-r1",
      requestId: "lmimpup_0_deadbeef",
      externalProjectId: "ext-project-1",
      status: "completed",
      uploadId: "upload-0123456789abcdef0123456789abcdef",
      offset: 3,
      total: 3,
      assetId: "asset-0123456789abcdef0123456789abcdef",
    }),
  );
  await client.completeUpload("upload-0123456789abcdef0123456789abcdef");
  assert.equal(
    calls[3]!.url,
    `${ENDPOINT}/v1/drama/import-uploads/upload-0123456789abcdef0123456789abcdef/complete`,
  );
  assert.equal(String(calls[3]!.init.body), "{}");

  const importResult = {
    contract: "local-drama-import-r1",
    importId: "imp_0123456789abcdef0123456789abcdef",
    externalProjectId: "ext-project-1",
    sourceRevision: "rev-1",
    productionId: PRODUCTION,
    draftId: "draft_1",
    status: "needs_confirmation",
    shots: [
      {
        sourceShotId: "s1",
        shotId: "host-shot-1",
        sourceContextId: "src-video-1",
        referenceSha256: SHA_A,
        approval: "needs_confirmation",
      },
    ],
    composeSourceContextId: "src-compose-1",
  };
  responses.push(jsonResponse(importResult));
  const imported = await client.createImport({
    requestId: "imp_consumer_test",
    externalProjectId: "ext-project-1",
    sourceRevision: "rev-1",
    script: "{}",
    shotReferences: [
      {
        sourceShotId: "s1",
        uploadId: "upload-0123456789abcdef0123456789abcdef",
        sha256: SHA_A,
      },
    ],
  });
  assert.equal(imported.status, "needs_confirmation");
  assert.equal(imported.shots[0]!.approval, "needs_confirmation");
  assert.equal(calls[4]!.url, `${ENDPOINT}/v1/drama/imports`);
  assert.deepEqual(Object.keys(JSON.parse(String(calls[4]!.init.body))), [
    "requestId",
    "externalProjectId",
    "sourceRevision",
    "script",
    "shotReferences",
  ]);

  responses.push(jsonResponse(importResult));
  await client.getImport("imp_0123456789abcdef0123456789abcdef");
  assert.equal(
    calls[5]!.url,
    `${ENDPOINT}/v1/drama/imports/imp_0123456789abcdef0123456789abcdef`,
  );

  responses.push(
    jsonResponse({
      contract: "local-drama-context-snapshot-r2",
      contextId: "ctx_0123456789abcdef",
      snapshotHash: SHA_A,
      productionId: PRODUCTION,
      operation: "compose",
      revision: 7,
      clips: [
        { shotId: "host-shot-1", mediaId: "media-1", sha256: SHA_A },
        { shotId: "host-shot-2", mediaId: "media-2", sha256: SHA_B },
      ],
    }),
  );
  const snapshot = await client.getSnapshot("ctx_0123456789abcdef");
  assert.equal(snapshot.clips.length, 2);
  assert.equal(
    calls[6]!.url,
    `${ENDPOINT}/v2/drama/contexts/ctx_0123456789abcdef/snapshot`,
  );
  check("import-client-exact-paths-headers-naked-json");

  // Stable error mapping, redirect rejection and bounded bodies.
  responses.push(
    jsonResponse(
      { error: { code: "unauthenticated", message: "Authentication is required" } },
      401,
    ),
  );
  await assert.rejects(
    () => client.getImport("imp_0123456789abcdef0123456789abcdef"),
    isImportError("unauthenticated"),
  );
  responses.push(jsonResponse({ error: { code: "weird_code", message: "x" } }, 409));
  await assert.rejects(
    () => client.getImport("imp_0123456789abcdef0123456789abcdef"),
    isImportError("response_invalid"),
  );
  responses.push(
    new Response("", { status: 302, headers: { location: "http://evil.example/" } }),
  );
  await assert.rejects(
    () => client.getImport("imp_0123456789abcdef0123456789abcdef"),
    isImportError("redirect_rejected"),
  );
  const bounded = new LocalDramaImportHttpClient({
    endpoint: ENDPOINT,
    auth: () => TOKEN,
    maxJsonBytes: 8,
    fetchImpl: async () => jsonResponse({ contract: "local-drama-import-r1" }),
  });
  await assert.rejects(
    () => bounded.getImport("imp_0123456789abcdef0123456789abcdef"),
    isImportError("response_too_large"),
  );
  assert.throws(
    () =>
      createLocalDramaImportHttpClient({
        endpoint: "http://example.com:45679",
        auth: () => TOKEN,
      }),
    isImportError("endpoint_not_loopback"),
  );
  assert.throws(
    () =>
      createLocalDramaImportHttpClient({
        endpoint: "http://127.0.0.1:45679/path",
        auth: () => TOKEN,
      }),
    isImportError("endpoint_invalid"),
  );
  await assert.rejects(
    () =>
      createLocalDramaImportHttpClient({
        endpoint: ENDPOINT,
        auth: () => "short",
      }).getImport("imp_0123456789abcdef0123456789abcdef"),
    isImportError("auth_invalid"),
  );
  await assert.rejects(
    () => client.uploadChunk({ uploadId: "upload-x", offset: 0, bytes: new Uint8Array(0) }),
    isImportError("request_invalid"),
  );
  check("import-client-stable-errors-redirect-bounds");
}

// ---------------------------------------------------------------------------
// 1b. Frozen create-input validation happens before any network request
// ---------------------------------------------------------------------------
{
  let fetchCalls = 0;
  const validating = createLocalDramaImportHttpClient({
    endpoint: ENDPOINT,
    auth: () => TOKEN,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error("the invalid input must not reach the network");
    },
  });
  const baseCreate = {
    requestId: "imp_valid_rev_1",
    externalProjectId: "ext-project-1",
    sourceRevision: 0,
    script: "{}",
    shotReferences: [
      {
        sourceShotId: "s1",
        uploadId: "upload-0123456789abcdef0123456789abcdef",
        sha256: SHA_A,
      },
    ],
  };
  const invalidInputs: Array<Record<string, unknown>> = [
    { sourceRevision: "" },
    { sourceRevision: "   " },
    { sourceRevision: "\t" },
    { sourceRevision: "a".repeat(201) },
    { sourceRevision: "rev\u0000-1" },
    { sourceRevision: "rev\u007f-1" },
    { sourceRevision: -1 },
    { sourceRevision: 1.5 },
    { sourceRevision: Number.MAX_SAFE_INTEGER + 1 },
    { sourceRevision: true },
    { sourceRevision: null },
    { sourceRevision: undefined },
    { script: "" },
  ];
  for (const override of invalidInputs) {
    await assert.rejects(
      () =>
        validating.createImport({
          ...(baseCreate as never),
          ...(override as never),
        }),
      isImportError("request_invalid"),
      `expected request_invalid for ${JSON.stringify(override)}`,
    );
  }
  assert.equal(fetchCalls, 0);

  // Valid numeric 0 and a valid bounded string both proceed to the transport.
  await assert.rejects(
    () => validating.createImport(baseCreate as never),
    isImportError("transport_unavailable"),
  );
  assert.equal(fetchCalls, 1);
  await assert.rejects(
    () =>
      validating.createImport({
        ...(baseCreate as never),
        sourceRevision: "rev-1",
      }),
    isImportError("transport_unavailable"),
  );
  assert.equal(fetchCalls, 2);
  check("import-client-create-input-frozen-source-revision-and-script");
}

// ---------------------------------------------------------------------------
// 2. Strict DTO validation (never promote an approval)
// ---------------------------------------------------------------------------
{
  const baseUpload = {
    contract: "local-drama-import-r1",
    requestId: "lmimpup_0_deadbeef",
    externalProjectId: "ext-project-1",
    status: "completed",
    uploadId: "upload-0123456789abcdef0123456789abcdef",
    offset: 3,
    total: 3,
    assetId: "asset-0123456789abcdef0123456789abcdef",
  };
  assert.equal(
    parseLocalDramaImportUploadResponse(baseUpload).status,
    "completed",
  );
  assert.throws(
    () =>
      parseLocalDramaImportUploadResponse({ ...baseUpload, extra: true }),
    isImportError("response_invalid"),
  );
  assert.throws(
    () =>
      parseLocalDramaImportUploadResponse({
        ...baseUpload,
        status: "completed",
        assetId: undefined,
      }),
    isImportError("response_invalid"),
  );

  const result = {
    contract: "local-drama-import-r1",
    importId: "imp_0123456789abcdef0123456789abcdef",
    externalProjectId: "ext-project-1",
    sourceRevision: "rev-1",
    productionId: PRODUCTION,
    draftId: "draft_1",
    status: "needs_confirmation",
    shots: [
      {
        sourceShotId: "s1",
        shotId: "host-shot-1",
        sourceContextId: "src-video-1",
        referenceSha256: SHA_A,
        approval: "approved",
      },
    ],
    composeSourceContextId: "src-compose-1",
  };
  assert.throws(
    () => parseLocalDramaImportResult(result),
    isImportError("response_invalid"),
  );
  const duplicateContexts = {
    ...result,
    shots: [
      result.shots[0]!,
      {
        ...result.shots[0]!,
        sourceShotId: "s2",
        shotId: "host-shot-2",
      },
    ],
  };
  assert.throws(
    () => parseLocalDramaImportResult(duplicateContexts),
    isImportError("response_invalid"),
  );
  assert.throws(
    () =>
      parseLocalDramaImportResult({
        ...result,
        shots: [{ ...result.shots[0]!, approval: "needs_confirmation" }],
        status: "needs_confirmation",
        composeSourceContextId: null,
      }),
    isImportError("response_invalid"),
  );

  const videoSnapshot = {
    contract: "local-drama-context-snapshot-r2",
    contextId: "ctx_0123456789abcdef",
    snapshotHash: SHA_A,
    productionId: PRODUCTION,
    operation: "video",
    revision: 1,
    clips: [],
  };
  assert.equal(parseLocalDramaContextSnapshot(videoSnapshot).clips.length, 0);
  assert.throws(
    () =>
      parseLocalDramaContextSnapshot({
        ...videoSnapshot,
        clips: [{ shotId: "host-shot-1", mediaId: "m1", sha256: SHA_A }],
      }),
    isImportError("response_invalid"),
  );
  assert.throws(
    () =>
      parseLocalDramaContextSnapshot({
        ...videoSnapshot,
        operation: "compose",
        clips: [
          { shotId: "host-shot-1", mediaId: "m1", sha256: SHA_A },
          { shotId: "host-shot-2", mediaId: "m1", sha256: SHA_B },
        ],
      }),
    isImportError("response_invalid"),
  );
  check("import-dto-approval-never-promoted-and-exact-shapes");
}

// ---------------------------------------------------------------------------
// 3. Deterministic projection, conflict and reconcile (fake host port)
// ---------------------------------------------------------------------------
function importRequest(overrides: Record<string, unknown> = {}) {
  return {
    externalProjectId: "ext-project-1",
    requestId: "imp_consumer_unit_1",
    sourceRevision: "rev-1",
    script: JSON.stringify({
      title: "unit",
      role_list: [],
      storyboard_list: [
        { id: "s1", duration: 1 },
        { id: "s2", duration: 1 },
        { id: "s3", duration: 1 },
      ],
    }),
    references: [
      { sourceShotId: "s1", filename: "a.png", bytes: Uint8Array.from([1]) },
      { sourceShotId: "s2", filename: "b.png", bytes: Uint8Array.from([2]) },
      { sourceShotId: "s3", filename: "c.png", bytes: Uint8Array.from([3]) },
    ],
    ...overrides,
  };
}

class FakeImportPort {
  uploads = new Map<string, { uploadId: string; status: string; total: number; offset: number; assetId?: string }>();
  imports = new Map<string, { hash: string; result: Record<string, unknown> }>();
  createUploadCalls = 0;
  createImportCalls = 0;
  getImportCalls = 0;
  uploadUnknown = false;
  snapshotClips: Array<{ shotId: string; mediaId: string; sha256: string }> = [];

  private canonical(requestId: string, payload: unknown): string {
    return JSON.stringify([requestId, payload]);
  }

  async createUpload(input: {
    requestId: string;
    externalProjectId: string;
    bytes: number;
  }) {
    this.createUploadCalls += 1;
    const existing = this.uploads.get(input.requestId);
    if (existing) {
      if (existing.total !== input.bytes) {
        throw new LocalDramaImportError("conflict", { status: 409 });
      }
      if (this.uploadUnknown) {
        return { contract: "local-drama-import-r1", requestId: input.requestId, externalProjectId: input.externalProjectId, status: "unknown" };
      }
      return existing.status === "completed"
        ? { contract: "local-drama-import-r1", requestId: input.requestId, externalProjectId: input.externalProjectId, status: "completed", uploadId: existing.uploadId, offset: existing.total, total: existing.total, assetId: existing.assetId }
        : { contract: "local-drama-import-r1", requestId: input.requestId, externalProjectId: input.externalProjectId, status: "uploading", uploadId: existing.uploadId, offset: 0, total: existing.total };
    }
    const uploadId = `upload-${String(this.uploads.size).padStart(32, "0")}`;
    const entry = { uploadId, status: "uploading", total: input.bytes, offset: 0 };
    this.uploads.set(input.requestId, entry);
    if (this.uploadUnknown) {
      return { contract: "local-drama-import-r1", requestId: input.requestId, externalProjectId: input.externalProjectId, status: "unknown" };
    }
    return { contract: "local-drama-import-r1", requestId: input.requestId, externalProjectId: input.externalProjectId, status: "uploading", uploadId, offset: 0, total: input.bytes };
  }

  async getUpload(uploadId: string) {
    for (const [requestId, entry] of this.uploads) {
      if (entry.uploadId === uploadId) {
        return {
          contract: "local-drama-import-r1",
          requestId,
          externalProjectId: "ext-project-1",
          status: "uploading" as const,
          uploadId,
          offset: entry.offset,
          total: entry.total,
        };
      }
    }
    throw new LocalDramaImportError("upload_missing", { status: 404 });
  }

  async uploadChunk(input: {
    uploadId: string;
    bytes: Uint8Array;
  }) {
    for (const entry of this.uploads.values()) {
      if (entry.uploadId === input.uploadId) {
        entry.offset += input.bytes.byteLength;
        return { contract: "local-drama-import-r1" as const, uploadId: input.uploadId, offset: entry.offset, total: entry.total, status: "uploading" as const };
      }
    }
    throw new LocalDramaImportError("upload_missing", { status: 404 });
  }

  async completeUpload(uploadId: string) {
    for (const [requestId, entry] of this.uploads) {
      if (entry.uploadId === uploadId) {
        entry.status = "completed";
        entry.assetId = `asset-${String(this.uploads.size).padStart(32, "0")}`;
        return { contract: "local-drama-import-r1" as const, requestId, externalProjectId: "ext-project-1", status: "completed" as const, uploadId, offset: entry.total, total: entry.total, assetId: entry.assetId };
      }
    }
    throw new LocalDramaImportError("upload_missing", { status: 404 });
  }

  async createImport(input: {
    requestId: string;
    externalProjectId: string;
    sourceRevision: unknown;
    script: string;
    shotReferences: Array<{
      sourceShotId: string;
      uploadId: string;
      sha256: string;
    }>;
  }) {
    this.createImportCalls += 1;
    const payload = {
      externalProjectId: input.externalProjectId,
      sourceRevision: input.sourceRevision,
      script: input.script,
      shotReferences: input.shotReferences,
    };
    const hash = JSON.stringify(payload);
    const existing = this.imports.get(input.requestId);
    if (existing) {
      if (existing.hash !== hash) {
        throw new LocalDramaImportError("conflict", { status: 409 });
      }
      return existing.result;
    }
    const importId = "imp_0123456789abcdef0123456789abcdef";
    const shots = input.shotReferences.map(
      (ref: { sourceShotId: string; sha256: string }) => ({
        sourceShotId: ref.sourceShotId,
        shotId: `host-${ref.sourceShotId}`,
        sourceContextId: `src-${ref.sourceShotId}`,
        referenceSha256: ref.sha256,
        approval: "needs_confirmation" as const,
      }),
    );
    const result = {
      contract: "local-drama-import-r1",
      importId,
      externalProjectId: input.externalProjectId,
      sourceRevision: input.sourceRevision,
      productionId: PRODUCTION,
      draftId: "draft_1",
      status: "needs_confirmation",
      shots,
      composeSourceContextId: "src-compose",
    };
    this.imports.set(input.requestId, { hash, result });
    this.snapshotClips = shots.map(
      (shot: { shotId: string; sourceShotId: string }, index: number) => ({
        shotId: shot.shotId,
        mediaId: `media-${shot.sourceShotId}`,
        sha256: (index + 1).toString(16).padStart(64, "0"),
      }),
    );
    return result;
  }

  async getImport(importId: string) {
    this.getImportCalls += 1;
    for (const entry of this.imports.values()) {
      if (entry.result.importId === importId) return entry.result;
    }
    throw new LocalDramaImportError("not_found", { status: 404 });
  }

  async getSnapshot(contextId: string) {
    return {
      contract: "local-drama-context-snapshot-r2" as const,
      contextId,
      snapshotHash: SHA_B,
      productionId: PRODUCTION,
      operation: "compose" as const,
      revision: 9,
      clips: this.snapshotClips,
    };
  }
}

{
  const port = new FakeImportPort();
  const journalFile = path.join(testRoot, "imports.json");
  const request = parseParkComfyTrustedImportRequest(importRequest());
  assert.equal(request.references.length, 3);
  const coordinator = new ParkComfyTrustedImportCoordinator(request, {
    port: port as never,
    hostProjectId: HOST_PROJECT,
    journalFile,
    now: () => Date.parse("2026-11-21T00:00:00.000Z"),
  });
  const projection = await coordinator.ensure();
  assert.equal(projection.status, "needs_confirmation");
  assert.equal(projection.approval, "needs_confirmation");
  assert.equal(projection.hostProjectId, HOST_PROJECT);
  assert.equal(new Set(projection.shots.map((shot) => shot.sourceContextId)).size, 3);
  assert.equal(new Set(projection.shots.map((shot) => shot.hostShotId)).size, 3);
  assert.equal(projection.composeSourceContextId, "src-compose");
  assert.equal(port.createImportCalls, 1);
  assert.equal(port.createUploadCalls, 3);

  // Identical replay is a GET reconcile, never a new import.
  const replay = new ParkComfyTrustedImportCoordinator(importRequest(), {
    port: port as never,
    hostProjectId: HOST_PROJECT,
    journalFile,
  });
  const replayed = await replay.ensure();
  assert.equal(replayed.importId, projection.importId);
  assert.equal(port.createImportCalls, 1);
  assert.equal(port.getImportCalls, 1);

  // Same stable identity with changed source revision/script/reference conflicts
  // before any new host mutation.
  const changedRevision = new ParkComfyTrustedImportCoordinator(
    importRequest({ sourceRevision: "rev-2" }),
    { port: port as never, hostProjectId: HOST_PROJECT, journalFile },
  );
  await assert.rejects(() => changedRevision.ensure(), isImportError("import_conflict"));
  assert.equal(port.createImportCalls, 1);
  const changedReferences = new ParkComfyTrustedImportCoordinator(
    {
      ...importRequest(),
      references: [
        { sourceShotId: "s1", filename: "a.png", bytes: Uint8Array.from([9]) },
        { sourceShotId: "s2", filename: "b.png", bytes: Uint8Array.from([2]) },
        { sourceShotId: "s3", filename: "c.png", bytes: Uint8Array.from([3]) },
      ],
    },
    { port: port as never, hostProjectId: HOST_PROJECT, journalFile },
  );
  await assert.rejects(
    () => changedReferences.ensure(),
    isImportError("import_conflict"),
  );
  const changedScript = new ParkComfyTrustedImportCoordinator(
    {
      ...importRequest(),
      script: JSON.stringify({
        title: "unit-changed",
        role_list: [],
        storyboard_list: [
          { id: "s1", duration: 3 },
          { id: "s2", duration: 1 },
          { id: "s3", duration: 1 },
        ],
      }),
    },
    { port: port as never, hostProjectId: HOST_PROJECT, journalFile },
  );
  await assert.rejects(
    () => changedScript.ensure(),
    isImportError("import_conflict"),
  );
  assert.equal(port.createImportCalls, 1);

  // Without a durable journal entry the host still conflicts on a changed
  // payload; an explicit in-memory journal is the test-only injection.
  const hostConflict = new ParkComfyTrustedImportCoordinator(
    importRequest({ sourceRevision: "rev-3" }),
    {
      port: port as never,
      hostProjectId: HOST_PROJECT,
      journal: new InMemoryParkComfyImportJournal(),
    },
  );
  await assert.rejects(
    () => hostConflict.ensure(),
    isImportError("conflict"),
  );

  // Ambiguous upload beginning is never guessed.
  const unknownPort = new FakeImportPort();
  unknownPort.uploadUnknown = true;
  const unknownCoordinator = new ParkComfyTrustedImportCoordinator(
    importRequest({ requestId: "imp_consumer_unknown_1" }),
    {
      port: unknownPort as never,
      hostProjectId: HOST_PROJECT,
      journal: new InMemoryParkComfyImportJournal(),
    },
  );
  await assert.rejects(
    () => unknownCoordinator.ensure(),
    isImportError("import_upload_unknown"),
  );

  // Projection keeps the exact needs_confirmation approval.
  const projected = projectParkComfyImportResult({
    result: {
      contract: "local-drama-import-r1",
      importId: "imp_0123456789abcdef0123456789abcdef",
      externalProjectId: "ext-project-1",
      sourceRevision: "rev-1",
      productionId: PRODUCTION,
      draftId: "draft_1",
      status: "needs_confirmation",
      shots: [
        {
          sourceShotId: "s1",
          shotId: "host-s1",
          sourceContextId: "src-s1",
          referenceSha256: SHA_A,
          approval: "needs_confirmation",
        },
      ],
      composeSourceContextId: "src-compose",
    },
    hostProjectId: HOST_PROJECT,
    requestPayloadHash: SHA_A,
  });
  assert.equal(projected.approval, "needs_confirmation");
  assert.equal(projected.shots[0]!.approval, "needs_confirmation");
  check("trusted-import-projection-conflict-reconcile-upload-unknown");
}

// ---------------------------------------------------------------------------
// 3b. Two-instance file journal record merges durable state (no lost entries)
// ---------------------------------------------------------------------------
{
  const journalFile = path.join(testRoot, "imports-concurrent.json");
  const updatedAt = "2026-11-21T00:00:00.000Z";
  const entryA = {
    importKey: "lmimp_concurrent_a",
    payloadHash: SHA_A,
    hostProjectId: HOST_PROJECT,
    externalProjectId: "ext-project-1",
    requestId: "imp_journal_a_1",
    importId: "imp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    updatedAt,
  };
  const entryB = {
    importKey: "lmimp_concurrent_b",
    payloadHash: SHA_B,
    hostProjectId: HOST_PROJECT,
    externalProjectId: "ext-project-1",
    requestId: "imp_journal_b_1",
    importId: "imp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    updatedAt,
  };
  const journalA = new FileParkComfyImportJournal(journalFile);
  const journalB = new FileParkComfyImportJournal(journalFile);
  // Deterministically prime both instance caches with the same empty file
  // before either instance records, which is the lost-update shape.
  assert.equal(await journalA.get(entryA.importKey), undefined);
  assert.equal(await journalB.get(entryB.importKey), undefined);
  await Promise.all([journalA.record(entryA), journalB.record(entryB)]);

  // Both entries survive a full reopen (disk is the merged state).
  const reopened = new FileParkComfyImportJournal(journalFile);
  assert.deepEqual(await reopened.get(entryA.importKey), entryA);
  assert.deepEqual(await reopened.get(entryB.importKey), entryB);
  // Each instance cache was updated from its own merged write.
  assert.deepEqual(await journalA.get(entryA.importKey), entryA);
  assert.deepEqual(await journalB.get(entryB.importKey), entryB);
  const raw = JSON.parse(await readFile(journalFile, "utf8")) as {
    version: number;
    entries: Record<string, unknown>;
  };
  assert.equal(raw.version, 1);
  assert.deepEqual(
    Object.keys(raw.entries).sort(),
    [entryA.importKey, entryB.importKey].sort(),
  );
  check("file-journal-two-instance-record-merge-reopen");
}

// ---------------------------------------------------------------------------
// 4. Per-shot resolver and exact v2 compose verifier
// ---------------------------------------------------------------------------
{
  const source = {
    async ensure() {
      return projectParkComfyImportResult({
        result: {
          contract: "local-drama-import-r1",
          importId: "imp_0123456789abcdef0123456789abcdef",
          externalProjectId: "ext-project-1",
          sourceRevision: "rev-1",
          productionId: PRODUCTION,
          draftId: "draft_1",
          status: "needs_confirmation",
          shots: [
            { sourceShotId: "s1", shotId: "host-s1", sourceContextId: "src-s1", referenceSha256: SHA_A, approval: "needs_confirmation" },
            { sourceShotId: "s2", shotId: "host-s2", sourceContextId: "src-s2", referenceSha256: SHA_B, approval: "needs_confirmation" },
          ],
          composeSourceContextId: "src-compose",
        },
        hostProjectId: HOST_PROJECT,
        requestPayloadHash: SHA_A,
      });
    },
  };
  const resolver = createParkComfyImportPerShotBindingResolver({
    source,
    projectId: 7,
    externalProjectId: "ext-project-1",
    hostProjectId: HOST_PROJECT,
  });
  const resolved = await resolver.resolve({
    runId: "lmrun_1",
    projectId: 7,
    shotId: "s2",
    shotRevision: 1,
    shotOrder: 2,
    contextRevision: SHA_A,
  });
  assert.equal(resolved.outcome, "ready");
  if (resolved.outcome !== "ready") throw new Error("unreachable");
  assert.equal(resolved.binding.hostShotId, "host-s2");
  assert.equal(resolved.binding.sourceContextId, "src-s2");
  assert.equal(resolved.binding.hostProductionId, PRODUCTION);
  assert.match(resolved.binding.registrationId, /^lmreg_[0-9a-f]{40}$/);
  const wrongProject = await resolver.resolve({
    runId: "lmrun_1",
    projectId: 8,
    shotId: "s2",
    shotRevision: 1,
    shotOrder: 2,
    contextRevision: SHA_A,
  });
  assert.equal(wrongProject.outcome, "conflict");
  assert.equal(
    wrongProject.outcome === "conflict" ? wrongProject.blocker.code : "",
    "host_identity_mismatch",
  );
  const wrongExternal = createParkComfyImportPerShotBindingResolver({
    source,
    projectId: 7,
    externalProjectId: "ext-project-2",
    hostProjectId: HOST_PROJECT,
  });
  const externalMismatch = await wrongExternal.resolve({
    runId: "lmrun_1",
    projectId: 7,
    shotId: "s2",
    shotRevision: 1,
    shotOrder: 2,
    contextRevision: SHA_A,
  });
  assert.equal(externalMismatch.outcome, "conflict");
  assert.equal(
    externalMismatch.outcome === "conflict"
      ? externalMismatch.blocker.code
      : "",
    "host_identity_mismatch",
  );
  const missing = await resolver.resolve({
    runId: "lmrun_1",
    projectId: 7,
    shotId: "s9",
    shotRevision: 1,
    shotOrder: 9,
    contextRevision: SHA_A,
  });
  assert.equal(missing.outcome, "missing");
  assert.equal(missing.outcome === "missing" ? missing.blocker.code : "", "per_shot_binding_missing");

  const snapshotClips = [
    { shotId: "host-s1", mediaId: "media-1", sha256: SHA_A },
    { shotId: "host-s2", mediaId: "media-2", sha256: SHA_B },
  ];
  const verifier = createParkComfySnapshotComposeVerifier({
    source,
    projectId: 7,
    externalProjectId: "ext-project-1",
    hostProjectId: HOST_PROJECT,
    snapshots: {
      async getSnapshot(contextId: string) {
        void contextId;
        return {
          contract: "local-drama-context-snapshot-r2" as const,
          contextId: "ctx_unit_1",
          snapshotHash: SHA_B,
          productionId: PRODUCTION,
          operation: "compose" as const,
          revision: 5,
          clips: snapshotClips,
        };
      },
    },
  });
  const clips = [
    { shotId: "s1", hostShotId: "host-s1", contentSha256: SHA_A, projectAssetId: "asset-1" },
    { shotId: "s2", hostShotId: "host-s2", contentSha256: SHA_B, projectAssetId: "asset-2" },
  ];
  const ready = await verifier.verify({
    runId: "lmrun_1",
    projectId: 7,
    contextId: "ctx_unit_1",
    snapshotHash: SHA_B,
    clips,
  });
  assert.equal(ready.outcome, "ready");
  const diagnostic = verifier.snapshotDiagnostics("ctx_unit_1");
  assert.equal(diagnostic?.clips[0]!.mediaId, "media-1");

  const otherProject = await verifier.verify({
    runId: "lmrun_1",
    projectId: 8,
    contextId: "ctx_unit_1",
    snapshotHash: SHA_B,
    clips,
  });
  assert.equal(otherProject.outcome, "blocked");
  assert.equal(
    otherProject.outcome === "blocked" ? otherProject.blocker.code : "",
    "host_identity_mismatch",
  );
  // A foreign project must not even reach the snapshot transport.
  let snapshotReads = 0;
  const scopedVerifier = createParkComfySnapshotComposeVerifier({
    source,
    projectId: 7,
    externalProjectId: "ext-project-2",
    hostProjectId: HOST_PROJECT,
    snapshots: {
      async getSnapshot(contextId: string) {
        snapshotReads += 1;
        void contextId;
        throw new Error("the mismatched projection must not read the snapshot");
      },
    },
  });
  const foreignExternal = await scopedVerifier.verify({
    runId: "lmrun_1",
    projectId: 7,
    contextId: "ctx_unit_1",
    snapshotHash: SHA_B,
    clips,
  });
  assert.equal(foreignExternal.outcome, "blocked");
  assert.equal(
    foreignExternal.outcome === "blocked"
      ? foreignExternal.blocker.code
      : "",
    "host_identity_mismatch",
  );
  assert.equal(snapshotReads, 0);
  const foreignHost = createParkComfySnapshotComposeVerifier({
    source,
    projectId: 7,
    externalProjectId: "ext-project-1",
    hostProjectId: "host-other",
    snapshots: {
      async getSnapshot(contextId: string) {
        snapshotReads += 1;
        void contextId;
        throw new Error("the mismatched projection must not read the snapshot");
      },
    },
  });
  const hostMismatch = await foreignHost.verify({
    runId: "lmrun_1",
    projectId: 7,
    contextId: "ctx_unit_1",
    snapshotHash: SHA_B,
    clips,
  });
  assert.equal(hostMismatch.outcome, "blocked");
  assert.equal(
    hostMismatch.outcome === "blocked" ? hostMismatch.blocker.code : "",
    "host_identity_mismatch",
  );
  assert.equal(snapshotReads, 0);

  const reordered = await verifier.verify({
    runId: "lmrun_1",
    projectId: 7,
    contextId: "ctx_unit_1",
    snapshotHash: SHA_B,
    clips: [clips[1]!, clips[0]!],
  });
  assert.equal(reordered.outcome, "blocked");
  assert.equal(reordered.outcome === "blocked" ? reordered.blocker.code : "", "compose_input_verification_failed");

  const changedSha = await verifier.verify({
    runId: "lmrun_1",
    projectId: 7,
    contextId: "ctx_unit_1",
    snapshotHash: SHA_B,
    clips: [clips[0]!, { ...clips[1]!, contentSha256: SHA_A }],
  });
  assert.equal(changedSha.outcome, "blocked");
  assert.equal(changedSha.outcome === "blocked" ? changedSha.blocker.code : "", "compose_input_verification_failed");

  const missingClip = await verifier.verify({
    runId: "lmrun_1",
    projectId: 7,
    contextId: "ctx_unit_1",
    snapshotHash: SHA_B,
    clips: [clips[0]!],
  });
  assert.equal(missingClip.outcome, "blocked");
  const wrongHash = await verifier.verify({
    runId: "lmrun_1",
    projectId: 7,
    contextId: "ctx_unit_1",
    snapshotHash: SHA_A,
    clips,
  });
  assert.equal(wrongHash.outcome, "blocked");
  const wrongContext = await verifier.verify({
    runId: "lmrun_1",
    projectId: 7,
    contextId: "ctx_other",
    snapshotHash: SHA_B,
    clips,
  });
  assert.equal(wrongContext.outcome, "blocked");
  const blockerText = JSON.stringify([reordered, changedSha, missingClip, wrongHash]);
  assert.equal(blockerText.includes("media-1"), false);
  assert.equal(blockerText.includes("media-2"), false);

  const wrongProduction = createParkComfySnapshotComposeVerifier({
    source,
    projectId: 7,
    externalProjectId: "ext-project-1",
    hostProjectId: HOST_PROJECT,
    snapshots: {
      async getSnapshot(contextId: string) {
        return {
          contract: "local-drama-context-snapshot-r2" as const,
          contextId,
          snapshotHash: SHA_B,
          productionId: "other-production",
          operation: "compose" as const,
          revision: 5,
          clips: snapshotClips,
        };
      },
    },
  });
  const identity = await wrongProduction.verify({
    runId: "lmrun_1",
    projectId: 7,
    contextId: "ctx_unit_1",
    snapshotHash: SHA_B,
    clips,
  });
  assert.equal(identity.outcome, "blocked");
  assert.equal(identity.outcome === "blocked" ? identity.blocker.code : "", "host_identity_mismatch");

  const issuer = createBlockedParkComfyHumanApprovalIssuer();
  const relay = await issuer.issue({
    projectId: 7,
    runId: "lmrun_1",
    productionId: PRODUCTION,
    productionRevision: "rev-1",
    shotId: "s1",
    referenceSha256: SHA_A,
  });
  assert.equal(relay.outcome, "blocked");
  assert.equal(relay.outcome === "blocked" ? relay.blocker.code : "", "approval_relay_not_configured");
  check("compose-verifier-exact-order-sha-identity-and-relay-blocked");
}

// ---------------------------------------------------------------------------
// 5. Strict operator config and service gate
// ---------------------------------------------------------------------------
{
  const good = {
    schemaVersion: 1,
    endpoint: ENDPOINT,
    tokenEnv: "PARK_COMFY_SERVICE_TOKEN",
    recipe: { id: "fixture-local-video", version: "1", available: true, modelHashes: {} },
    projectMapping: {
      externalProjectId: "ext-project-1",
      projectId: 7,
      serviceMemberId: "existing-member",
      mappingRevision: 1,
      hostProjectId: HOST_PROJECT,
    },
    importJournalFile: path.join(testRoot, "operator-imports.json"),
  };
  const parsed = parseParkComfyRemoteOperatorConfig(good);
  assert.equal(parsed.recipe.available, true);
  assert.equal(JSON.stringify(parsed).includes(TOKEN), false);
  assert.throws(
    () =>
      parseParkComfyRemoteOperatorConfig({
        ...good,
        recipe: { ...good.recipe, modelHashes: { unet: SHA_A } },
      }),
    /modelHashes/,
  );
  assert.throws(
    () => parseParkComfyRemoteOperatorConfig({ ...good, unknown: true }),
    /./,
  );
  assert.throws(
    () => parseParkComfyRemoteOperatorConfig({ ...good, endpoint: "https://example.com" }),
    /loopback/,
  );
  assert.throws(
    () =>
      parseParkComfyRemoteOperatorConfig({
        ...good,
        importJournalFile: "relative/imports.json",
      }),
    /absolute/,
  );
  const auth = createParkComfyOperatorAuth(parsed, {
    PARK_COMFY_SERVICE_TOKEN: TOKEN,
  });
  assert.equal(auth(), TOKEN);
  const missingAuth = createParkComfyOperatorAuth(parsed, {});
  assert.throws(() => missingAuth(), isImportError("auth_invalid"));

  // The production-shaped builder yields an honest blocked import capability
  // and never starts a run while the approval relay is missing.
  const port = new FakeImportPort();
  const projection = projectParkComfyImportResult({
    result: {
      contract: "local-drama-import-r1",
      importId: "imp_0123456789abcdef0123456789abcdef",
      externalProjectId: "ext-project-1",
      sourceRevision: "rev-1",
      productionId: PRODUCTION,
      draftId: "draft_1",
      status: "needs_confirmation",
      shots: [
        { sourceShotId: "s1", shotId: "host-s1", sourceContextId: "src-s1", referenceSha256: SHA_A, approval: "needs_confirmation" },
      ],
      composeSourceContextId: "src-compose",
    },
    hostProjectId: HOST_PROJECT,
    requestPayloadHash: SHA_A,
  });
  let hostCalls = 0;
  const r1Port = {
    async capability() {
      hostCalls += 1;
      return {
        contract: "local-drama-r1" as const,
        operations: ["video", "compose"] as const,
        availableOperations: ["video", "compose"] as const,
        cancelSupported: false as const,
        artifactMode: "authenticated-bytes" as const,
        observeAdmittedAfterExpiry: true as const,
      };
    },
    async prepareContext() { hostCalls += 1; throw new Error("no"); },
    async createRequest() { hostCalls += 1; throw new Error("no"); },
    async queryRequest() { hostCalls += 1; throw new Error("no"); },
    async getArtifact() { hostCalls += 1; throw new Error("no"); },
    async downloadContent() { hostCalls += 1; throw new Error("no"); },
  };
  const authority = {
    async resolve() {
      return {
        outcome: "ready" as const,
        projectContext: {
          state: "ready" as const,
          project: { id: 7, title: "p", status: "draft", genre: "g", style: "s", episodeCount: 1, updatedAt: "2026-11-21T00:00:00.000Z" },
          counts: { characters: 0, scenes: 1, props: 0, tasks: 0, media: 0, images: 0, videos: 0 },
          activeTasks: [],
          lastUpdatedAt: "2026-11-21T00:00:00.000Z",
          warnings: [],
          checkedAt: "2026-11-21T00:00:00.000Z",
        },
        shots: [{ shotId: "s1", shotRevision: 1, order: 1, approved: true, referenceAssetIds: [] }],
        references: [],
      };
    },
  };
  const wiring = await createLocalMiniDramaParkComfyRemoteService({
    repository: new InMemoryParkComfyRunRepository(),
    authority: authority as never,
    config: parsed,
    projection,
    importPort: port as never,
    r1Port: r1Port as never,
    verifyOperatorScope: (mapping) => {
      assert.equal(mapping.hostProjectId, HOST_PROJECT);
      assert.equal(mapping.projectId, 7);
    },
  });
  const capability = await wiring.service.getCapability();
  assert.equal(capability.available, false);
  assert.equal(capability.video.state, "ready");
  assert.equal(capability.trustedImport.state, "blocked");
  const codes = new Set(capability.blockers.map((blocker) => blocker.code));
  assert.ok(codes.has("trusted_import_needs_confirmation"));
  assert.ok(codes.has("approval_relay_not_configured"));
  const started = await wiring.service.start({ projectId: 7 });
  assert.equal(started.ok, false);
  if (started.ok) throw new Error("unreachable");
  assert.equal(started.code, "provider_unavailable");
  // Only the two read-only capability probes happen; no prepare/submit.
  assert.equal(hostCalls, 2);
  assert.equal(port.createImportCalls, 0);
  assert.equal(capability.cancelSupported, false);
  check("operator-config-strict-and-import-gate-blocks-start");

  // The private mapping rejects a projection or coordinator whose external or
  // host project differs, before any upload/import/service construction.
  const foreignPort = new FakeImportPort();
  const foreignRepository = () => new InMemoryParkComfyRunRepository();
  const invalidScope = (error: unknown): boolean =>
    (error as { code?: string }).code === "invalid_request";
  await assert.rejects(
    () =>
      createLocalMiniDramaParkComfyRemoteService({
        repository: foreignRepository(),
        authority: authority as never,
        config: parsed,
        projection: { ...projection, externalProjectId: "ext-project-2" },
        importPort: foreignPort as never,
        r1Port: r1Port as never,
      }),
    invalidScope,
  );
  await assert.rejects(
    () =>
      createLocalMiniDramaParkComfyRemoteService({
        repository: foreignRepository(),
        authority: authority as never,
        config: parsed,
        projection: { ...projection, hostProjectId: "host-other" },
        importPort: foreignPort as never,
        r1Port: r1Port as never,
      }),
    invalidScope,
  );
  const wrongHostCoordinator = new ParkComfyTrustedImportCoordinator(
    importRequest(),
    {
      port: foreignPort as never,
      hostProjectId: "host-other",
      journal: new InMemoryParkComfyImportJournal(),
    },
  );
  await assert.rejects(
    () =>
      createLocalMiniDramaParkComfyRemoteService({
        repository: foreignRepository(),
        authority: authority as never,
        config: parsed,
        coordinator: wrongHostCoordinator,
        importPort: foreignPort as never,
        r1Port: r1Port as never,
      }),
    invalidScope,
  );
  const wrongExternalCoordinator = new ParkComfyTrustedImportCoordinator(
    importRequest({ externalProjectId: "ext-project-2" }),
    {
      port: foreignPort as never,
      hostProjectId: HOST_PROJECT,
      journal: new InMemoryParkComfyImportJournal(),
    },
  );
  await assert.rejects(
    () =>
      createLocalMiniDramaParkComfyRemoteService({
        repository: foreignRepository(),
        authority: authority as never,
        config: parsed,
        coordinator: wrongExternalCoordinator,
        importPort: foreignPort as never,
        r1Port: r1Port as never,
      }),
    invalidScope,
  );
  assert.equal(foreignPort.createImportCalls, 0);
  assert.equal(foreignPort.createUploadCalls, 0);
  check("remote-builder-rejects-foreign-external-or-host-project");
}

// ---------------------------------------------------------------------------
// 6. Panel/default-service source contract
// ---------------------------------------------------------------------------
{
  const panelSource = await readFile(
    path.join(process.cwd(), "components", "ParkComfyProductionPanel.tsx"),
    "utf8",
  );
  for (const fragment of [
    "受信任导入状态",
    "needs_confirmation",
    "浏览器 approved=true",
    "参考图确认",
    "确认此参考图",
    "历史回执",
    "再次校验当前 ACL",
    "都不是人工批准",
    "浏览器只提交项目 ID 与镜头 ID",
  ]) {
    assert.ok(panelSource.includes(fragment), `panel missing ${fragment}`);
  }
  assert.equal(/action:\s*"approve"/.test(panelSource), false);
  assert.equal(/api\/localminidrama\/park-comfy\/approve/.test(panelSource), false);

  const defaultServiceSource = await readFile(
    path.join(process.cwd(), "lib", "localminidrama", "park-comfy", "defaultService.ts"),
    "utf8",
  );
  assert.equal(/remoteService|createLocalMiniDramaParkComfyRemoteService/.test(defaultServiceSource), false);
  assert.equal(/new LocalDramaR1HttpClient|createLocalDramaR1HttpClient/.test(defaultServiceSource), false);

  const remoteSource = await readFile(
    path.join(process.cwd(), "lib", "localminidrama", "park-comfy", "remoteService.ts"),
    "utf8",
  );
  assert.equal(/https?:\/\//.test(remoteSource), false);
  assert.equal(/Bearer [A-Za-z0-9_-]{32,}/.test(remoteSource), false);
  assert.equal(/AISTORY_PARK_COMFY_HOST_TOKEN/.test(remoteSource), false);
  check("panel-honest-import-review-default-service-fail-closed-no-baked-secret");
}

const uniqueChecks = [...new Set(checks)];
console.log(`PASS park-comfy LocalDrama import consumer: ${uniqueChecks.length} checks`);
console.log(`checks: ${uniqueChecks.join(", ")}`);
await rm(testRoot, { recursive: true, force: true });
