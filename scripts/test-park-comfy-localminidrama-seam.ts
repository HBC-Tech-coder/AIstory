/**
 * Focused regression coverage for the AIstory-owned LocalMiniDrama park-comfy
 * seam after the `local-drama-r1` execution-boundary repair.
 *
 * Zero-network: every host port, fetch, adopter and durable store is an
 * in-process fake or a task-owned temp directory. The frozen external contract
 * document is read-only evidence and is never executed.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { LocalMiniDramaProjectContext } from "../lib/localminidrama/types";
import {
  FileParkComfyRunRepository,
  InMemoryParkComfyRunRepository,
  LocalDramaR1Error,
  LocalDramaR1HttpClient,
  LOCAL_DRAMA_R1_CONTRACT,
  LOCAL_DRAMA_R1_CONTRACT_DOCUMENT_SHA256,
  LOCAL_DRAMA_R1_OPERATIONS,
  LocalMiniDramaParkComfyError,
  LocalMiniDramaParkComfyService,
  assertLocalDramaR1ContractDocumentSha256,
  evaluateParkComfyCompositionReadiness,
  getLocalMiniDramaParkComfyService,
  parseLocalDramaR1Capability,
  parseLocalDramaR1Job,
  parseParkComfyActionInput,
  parseParkComfyShotManifest,
  parseParkComfyStartInput,
  resolveLocalMiniDramaParkComfyCapabilityFromEnv,
  resolveParkComfyRunsFile,
  sha256HexValue,
  type LocalDramaR1ArtifactMetadata,
  type LocalDramaR1ArtifactResponse,
  type LocalDramaR1Capability,
  type LocalDramaR1Job,
  type LocalDramaR1Port,
  type LocalDramaR1PreparedContext,
  type LocalDramaR1Range,
  type LocalDramaR1VerifiedContent,
  type LocalMiniDramaParkComfyCapability,
  type ParkComfyArtifactAdopter,
  type ParkComfyComposeInputVerifier,
  type ParkComfyComposeVerificationInput,
  type ParkComfyComposeVerificationOutcome,
  type ParkComfyExpectedHostIdentity,
  type ParkComfyPerShotBindingResolution,
  type ParkComfyPerShotBindingResolver,
  type ParkComfyProjectAuthority,
  type ParkComfyRunRepository,
  type ParkComfyShotHostBinding,
  type ParkComfyTrustedReferenceAsset,
  type ParkComfyTrustedShot,
} from "../lib/localminidrama/park-comfy";

const PROJECT_ID = 7;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const ENDPOINT = "http://127.0.0.1:45679";
const TOKEN = "s".repeat(48);
const SECRET_OUTPUT_DIR = "SECRET_OUTPUT_DIR_MARKER";
/** Server-only host identity the injected bindings declare. Never projected. */
const HOST_PROJECT_ID = "7";
const HOST_PRODUCTION_ID = "prod_1";
const LEGACY_HOST_SHOT_ID = "host-shot-legacy";
const COMPOSE_HOST: ParkComfyExpectedHostIdentity = {
  hostProjectId: HOST_PROJECT_ID,
  hostProductionId: HOST_PRODUCTION_ID,
  hostShotId: null,
};

const checks: string[] = [];
function check(name: string): void {
  checks.push(name);
}

function parkComfySeamRoot(): string {
  return path.join(process.cwd(), "lib", "localminidrama", "park-comfy");
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function context(projectId = PROJECT_ID): LocalMiniDramaProjectContext {
  return {
    state: "ready",
    project: {
      id: projectId,
      title: "AIstory 本地项目",
      status: "draft",
      genre: "interactive",
      style: "cinematic",
      episodeCount: 3,
      updatedAt: "2026-11-20T10:00:00.000Z",
    },
    counts: {
      characters: 2,
      scenes: 3,
      props: 1,
      tasks: 0,
      media: 2,
      images: 2,
      videos: 0,
    },
    activeTasks: [],
    lastUpdatedAt: "2026-11-20T10:05:00.000Z",
    warnings: [],
    checkedAt: "2026-11-20T10:06:00.000Z",
  };
}

function references(): ParkComfyTrustedReferenceAsset[] {
  return [
    {
      assetId: "asset-ref-1",
      contentHash: sha256HexValue({ ref: 1 }),
      bytes: 1_024,
      contentType: "image/png",
    },
    {
      assetId: "asset-ref-2",
      contentHash: sha256HexValue({ ref: 2 }),
      bytes: 2_048,
      contentType: "image/webp",
    },
  ];
}

function shots(approved = true): ParkComfyTrustedShot[] {
  return [
    {
      shotId: "shot-1",
      shotRevision: 1,
      order: 1,
      approved,
      referenceAssetIds: ["asset-ref-1"],
    },
    {
      shotId: "shot-2",
      shotRevision: 1,
      order: 2,
      approved,
      referenceAssetIds: ["asset-ref-2"],
    },
    {
      shotId: "shot-3",
      shotRevision: 1,
      order: 3,
      approved,
      referenceAssetIds: [],
    },
  ];
}

type MutableAuthority = ParkComfyProjectAuthority & {
  calls: number;
  setShots(next: ParkComfyTrustedShot[]): void;
};

function authority(initialShots = shots()): MutableAuthority {
  const state = { projectId: PROJECT_ID, shots: initialShots };
  return {
    calls: 0,
    async resolve(input) {
      this.calls += 1;
      if (input.projectId !== state.projectId) {
        return {
          outcome: "shot_not_authorized" as const,
          blockers: [
            { code: "shot_not_authorized" as const, message: "未授权项目。" },
          ],
        };
      }
      if (
        input.shotIds !== undefined &&
        input.shotIds.some(
          (shotId) => !state.shots.some((shot) => shot.shotId === shotId),
        )
      ) {
        return {
          outcome: "shot_not_authorized" as const,
          blockers: [
            { code: "shot_not_authorized" as const, message: "未授权镜头。" },
          ],
        };
      }
      return {
        outcome: "ready" as const,
        projectContext: context(state.projectId),
        shots: state.shots,
        references: references(),
      };
    },
    setShots(next) {
      state.shots = next;
    },
  };
}

class FakeAdopter implements ParkComfyArtifactAdopter {
  calls: Array<{ shotId: string | null; requestId: string }> = [];
  adoption: "adopted" | "blocked" = "adopted";

  async adopt(input: {
    runId: string;
    shotId: string | null;
    requestId: string;
  }) {
    this.calls.push({ shotId: input.shotId, requestId: input.requestId });
    if (this.adoption === "blocked") {
      return {
        outcome: "blocked" as const,
        code: "adoption_blocked",
        message: "synthetic adoption blocked",
      };
    }
    return {
      outcome: "adopted" as const,
      projectAssetId:
        input.shotId === null ? "pa_composed" : `pa_${input.shotId}`,
    };
  }
}

function defaultHostShotFor(shotId: string): string {
  return `host-${shotId}`;
}

function defaultPerShotBindings(): Record<string, ParkComfyShotHostBinding> {
  return {
    "shot-1": {
      registrationId: "reg_video",
      sourceContextId: "src_video_1",
      hostProjectId: HOST_PROJECT_ID,
      hostProductionId: HOST_PRODUCTION_ID,
      hostShotId: defaultHostShotFor("shot-1"),
    },
    "shot-2": {
      registrationId: "reg_video",
      sourceContextId: "src_video_2",
      hostProjectId: HOST_PROJECT_ID,
      hostProductionId: HOST_PRODUCTION_ID,
      hostShotId: defaultHostShotFor("shot-2"),
    },
    "shot-3": {
      registrationId: "reg_video",
      sourceContextId: "src_video_3",
      hostProjectId: HOST_PROJECT_ID,
      hostProductionId: HOST_PRODUCTION_ID,
      hostShotId: defaultHostShotFor("shot-3"),
    },
  };
}

type ResolverCall = {
  runId: string;
  projectId: number;
  shotId: string;
  shotRevision: number;
  shotOrder: number;
  contextRevision: string;
};

/** Explicit server-only per-shot mapping. `missing` proves fail-closed gaps. */
class FakePerShotResolver implements ParkComfyPerShotBindingResolver {
  readonly calls: ResolverCall[] = [];
  private readonly bindings = new Map<
    string,
    ParkComfyShotHostBinding | "missing"
  >();

  constructor(initial: Record<string, ParkComfyShotHostBinding | "missing">) {
    for (const [shotId, binding] of Object.entries(initial)) {
      this.bindings.set(shotId, binding);
    }
  }

  set(shotId: string, binding: ParkComfyShotHostBinding | "missing"): void {
    this.bindings.set(shotId, binding);
  }

  async resolve(input: ResolverCall): Promise<ParkComfyPerShotBindingResolution> {
    this.calls.push({ ...input });
    const binding = this.bindings.get(input.shotId);
    if (binding === undefined || binding === "missing") {
      return {
        outcome: "missing",
        blocker: {
          code: "per_shot_binding_missing",
          message: `镜头 ${input.shotId} 没有受信任的 host 绑定；未准备或提交。`,
        },
      };
    }
    return { outcome: "ready", binding: { ...binding } };
  }
}

class FakeComposeVerifier implements ParkComfyComposeInputVerifier {
  readonly calls: ParkComfyComposeVerificationInput[] = [];
  outcome: "ready" | "blocked" = "ready";

  async verify(
    input: ParkComfyComposeVerificationInput,
  ): Promise<ParkComfyComposeVerificationOutcome> {
    this.calls.push(input);
    if (this.outcome === "blocked") {
      return {
        outcome: "blocked",
        blocker: {
          code: "compose_input_verification_failed",
          message: "合成输入校验失败：主机冻结快照与本地已采用片段不一致。",
        },
      };
    }
    return { outcome: "ready" };
  }
}

function mediaBytes(requestId: string): Uint8Array {
  return new Uint8Array(Buffer.from(`MP4_BYTES:${requestId}`, "utf8"));
}

function operationOf(requestId: string): "video" | "compose" {
  return requestId.startsWith("lmcreq_") ? "compose" : "video";
}

class FakeLocalDramaPort implements LocalDramaR1Port {
  calls = {
    capability: 0,
    prepare: 0,
    create: 0,
    query: 0,
    artifact: 0,
    download: 0,
  };
  createCalls: Array<{
    contextId: string;
    requestId: string;
    operation: "video" | "compose";
  }> = [];
  queryCalls: Array<{ contextId: string; requestId: string }> = [];
  prepareCalls: Array<{ registrationId: string; sourceContextId: string }> = [];
  capabilityData: LocalDramaR1Capability = {
    contract: "local-drama-r1",
    operations: [...LOCAL_DRAMA_R1_OPERATIONS],
    availableOperations: [...LOCAL_DRAMA_R1_OPERATIONS],
    cancelSupported: false,
    artifactMode: "authenticated-bytes",
    observeAdmittedAfterExpiry: true,
  };
  createDefault: (input: {
    contextId: string;
    requestId: string;
    operation: "video" | "compose";
  }) => Promise<LocalDramaR1Job> = async (input) =>
    this.job(input, "running");
  queryDefault: (input: {
    contextId: string;
    requestId: string;
  }) => Promise<LocalDramaR1Job> = async (input) =>
    this.job(
      {
        contextId: input.contextId,
        requestId: input.requestId,
        operation: operationOf(input.requestId),
      },
      "succeeded",
    );
  private readonly contextHashes = new Map<string, string>();
  private prepared = 0;
  /**
   * Host shot id that each declared source context prepares. The compose
   * source context maps to `null` (one all-shot operation).
   */
  private readonly hostShotBySourceContext = new Map<string, string | null>([
    ["src_video", LEGACY_HOST_SHOT_ID],
    ["src_video_1", defaultHostShotFor("shot-1")],
    ["src_video_2", defaultHostShotFor("shot-2")],
    ["src_video_3", defaultHostShotFor("shot-3")],
    ["src_compose", null],
  ]);
  private readonly preparedHostShotByContextId = new Map<string, string | null>();
  /** Test seam for a wrong project/production/shot artifact response. */
  artifactIdentityHook:
    | ((input: {
        contextId: string;
        requestId: string;
      }) => { projectId: string; productionId: string; shotId: string | null })
    | undefined;

  /**
   * Restart seam: a second port instance must know the host shot identity for
   * a context that was prepared before the process restart.
   */
  seedPreparedContext(contextId: string, hostShotId: string | null): void {
    this.preparedHostShotByContextId.set(contextId, hostShotId);
  }

  private job(
    input: {
      contextId: string;
      requestId: string;
      operation: "video" | "compose";
    },
    status: LocalDramaR1Job["status"],
  ): LocalDramaR1Job {
    return {
      contextId: input.contextId,
      requestId: input.requestId,
      operation: input.operation,
      status,
      inputHash:
        this.contextHashes.get(input.contextId) ??
        sha256Hex(`fallback:${input.contextId}`),
      ...(status === "running" && input.operation === "video"
        ? { jobId: `job_${input.requestId.slice(-8)}` }
        : {}),
      cancelRequested: false,
    };
  }

  async capability(): Promise<LocalDramaR1Capability> {
    this.calls.capability += 1;
    return this.capabilityData;
  }

  async prepareContext(input: {
    registrationId: string;
    sourceContextId: string;
  }): Promise<LocalDramaR1PreparedContext> {
    this.calls.prepare += 1;
    this.prepareCalls.push({ ...input });
    this.prepared += 1;
    const operation =
      input.registrationId === "reg_compose" ? "compose" : "video";
    const contextId = `ctx_${this.prepared}_${sha256Hex(input.registrationId).slice(0, 16)}`;
    const snapshotHash = sha256Hex(`${contextId}:${input.sourceContextId}`);
    this.contextHashes.set(contextId, snapshotHash);
    this.preparedHostShotByContextId.set(
      contextId,
      this.hostShotBySourceContext.get(input.sourceContextId) ?? null,
    );
    return {
      contextId,
      expiresAt: Math.floor(NOW / 1000) + 3_600,
      snapshotHash,
      allowedOperations: [operation],
    };
  }

  async createRequest(input: {
    contextId: string;
    requestId: string;
    operation: "video" | "compose";
  }): Promise<LocalDramaR1Job> {
    this.calls.create += 1;
    this.createCalls.push({ ...input });
    return this.createDefault(input);
  }

  async queryRequest(input: {
    contextId: string;
    requestId: string;
  }): Promise<LocalDramaR1Job> {
    this.calls.query += 1;
    this.queryCalls.push({ ...input });
    return this.queryDefault(input);
  }

  private artifactFor(
    input: { contextId: string; requestId: string },
    metadata: LocalDramaR1ArtifactMetadata,
  ): LocalDramaR1ArtifactResponse {
    const override = this.artifactIdentityHook?.(input);
    const hostShotId =
      override === undefined
        ? (this.preparedHostShotByContextId.get(input.contextId) ?? null)
        : override.shotId;
    return {
      job: this.job(
        {
          contextId: input.contextId,
          requestId: input.requestId,
          operation: operationOf(input.requestId),
        },
        "succeeded",
      ),
      projectId: override?.projectId ?? HOST_PROJECT_ID,
      productionId: override?.productionId ?? HOST_PRODUCTION_ID,
      shotId: hostShotId,
      artifact: metadata,
    };
  }

  private metadata(input: {
    contextId: string;
    requestId: string;
  }): LocalDramaR1ArtifactMetadata {
    const bytes = mediaBytes(input.requestId);
    return {
      assetId: "asset-1",
      mime: "video/mp4",
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      width: 768,
      height: 480,
      fps: 24,
      frames: 96,
      durationSeconds: 4,
      hasAudio: true,
      url: `${ENDPOINT}/v1/drama/requests/${input.requestId}/artifact/content?contextId=${input.contextId}`,
    };
  }

  async getArtifact(input: {
    contextId: string;
    requestId: string;
  }): Promise<LocalDramaR1ArtifactResponse> {
    this.calls.artifact += 1;
    return this.artifactFor(input, this.metadata(input));
  }

  async downloadContent(input: {
    contextId: string;
    requestId: string;
    metadata: LocalDramaR1ArtifactMetadata;
    range?: LocalDramaR1Range;
  }): Promise<LocalDramaR1VerifiedContent> {
    this.calls.download += 1;
    assert.equal(input.metadata.sha256, sha256Hex(mediaBytes(input.requestId)));
    return {
      bytes: mediaBytes(input.requestId),
      sha256: input.metadata.sha256,
      etagSha256: input.metadata.sha256,
      mime: "video/mp4",
      totalBytes: input.metadata.bytes,
      partial: false,
      status: 200,
    };
  }
}

function makeService(options: {
  repository?: ParkComfyRunRepository;
  port?: FakeLocalDramaPort;
  adoption?: FakeAdopter;
  recipe?: { id: string; version: string; available: boolean };
  capability?: () => LocalMiniDramaParkComfyCapability;
  authority?: ParkComfyProjectAuthority;
  now?: () => number;
  /** `null` omits the production per-shot resolver on purpose. */
  perShotBindings?: ParkComfyPerShotBindingResolver | null;
  /** `null` omits the compose-input verifier on purpose. */
  composeVerifier?: ParkComfyComposeInputVerifier | null;
  /** Legacy single-shot static host; never authorizes 2+ shots. */
  videoStaticHost?: ParkComfyExpectedHostIdentity | null;
  composeHost?: ParkComfyExpectedHostIdentity | null;
}): LocalMiniDramaParkComfyService {
  const perShotBindings =
    options.perShotBindings === undefined
      ? new FakePerShotResolver(defaultPerShotBindings())
      : options.perShotBindings;
  const composeVerifier =
    options.composeVerifier === undefined
      ? new FakeComposeVerifier()
      : options.composeVerifier;
  const videoStaticHost =
    options.videoStaticHost === undefined ? null : options.videoStaticHost;
  const composeHost =
    options.composeHost === undefined ? COMPOSE_HOST : options.composeHost;
  return new LocalMiniDramaParkComfyService({
    repository: options.repository ?? new InMemoryParkComfyRunRepository(),
    authority: options.authority ?? authority(),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.capability === undefined
      ? {}
      : { capability: options.capability }),
    recipe: options.recipe ?? {
      id: "purchased-local-drama",
      version: "1",
      available: true,
    },
    bindings: {
      video: {
        registrationId: "reg_video",
        sourceContextId: "src_video",
        ...(videoStaticHost === null ? {} : { host: videoStaticHost }),
      },
      compose: {
        registrationId: "reg_compose",
        sourceContextId: "src_compose",
        ...(composeHost === null ? {} : { host: composeHost }),
      },
    },
    ...(perShotBindings === null ? {} : { perShotBindings }),
    ...(composeVerifier === null ? {} : { composeVerifier }),
    ...(options.adoption === undefined ? {} : { artifactAdoption: options.adoption }),
    now: options.now ?? (() => NOW),
  });
}

function expectOk<T>(
  result:
    | { ok: true; data: T }
    | { ok: false; code: string; message: string; blockers: readonly unknown[] },
): T {
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error("unreachable");
  return result.data;
}

function expectFailure(
  result:
    | { ok: true; data: unknown }
    | { ok: false; code: string; message: string; blockers: readonly unknown[] },
  code: string,
) {
  assert.equal(result.ok, false, JSON.stringify(result));
  if (result.ok) throw new Error("unreachable");
  assert.equal(result.code, code, JSON.stringify(result));
  return result;
}

type FetchCall = { url: string; init: RequestInit };

function fakeFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): { fetch: (url: string, init: RequestInit) => Promise<Response>; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  return {
    calls,
    async fetch(url, init) {
      const call = { url, init };
      calls.push(call);
      return await handler(call);
    },
  };
}

function validMetadata(input: {
  requestId: string;
  contextId: string;
  bytes?: Uint8Array;
}): LocalDramaR1ArtifactMetadata {
  const bytes = input.bytes ?? mediaBytes(input.requestId);
  return {
    assetId: "asset-1",
    mime: "video/mp4",
    bytes: bytes.byteLength,
    sha256: sha256Hex(bytes),
    width: 768,
    height: 480,
    fps: 24,
    frames: 96,
    durationSeconds: 4,
    hasAudio: true,
    url: `${ENDPOINT}/v1/drama/requests/${input.requestId}/artifact/content?contextId=${input.contextId}`,
  };
}

function headerValue(init: RequestInit, name: string): string {
  const headers = init.headers as Record<string, string> | undefined;
  assert.ok(headers, "headers must be present");
  const value = headers[name];
  assert.equal(typeof value, "string");
  return value;
}

async function main(): Promise<void> {
  // 1. Frozen contract pin and exact embedded schema.
  const frozenPath =
    "D:\\AIbigbang\\work\\script-drama-connect-r1\\local-drama-service-bridge-r1\\freeze-r1\\HTTP-CONTRACT.json";
  const frozenBytes = await readFile(frozenPath);
  assert.equal(sha256Hex(frozenBytes), LOCAL_DRAMA_R1_CONTRACT_DOCUMENT_SHA256);
  assert.equal(
    assertLocalDramaR1ContractDocumentSha256(
      LOCAL_DRAMA_R1_CONTRACT_DOCUMENT_SHA256,
    ),
    LOCAL_DRAMA_R1_CONTRACT_DOCUMENT_SHA256,
  );
  assert.throws(
    () => assertLocalDramaR1ContractDocumentSha256("0".repeat(64)),
    (error: unknown) =>
      error instanceof LocalDramaR1Error &&
      error.code === "contract_hash_mismatch",
  );
  const frozen = JSON.parse(frozenBytes.toString("utf8")) as {
    contract: string;
    capabilities: { response: Record<string, unknown> };
    prepareContext: { request: Record<string, unknown> };
    create: {
      request: Record<string, unknown>;
      responseFields: Record<string, unknown>;
      statusEnum: string[];
    };
    artifact: { artifactFields: Record<string, unknown> };
    cancel: { responseStatus: number; errorCode: string; cancelSupported: boolean };
    content: { headers: Record<string, string> };
  };
  assert.equal(frozen.contract, LOCAL_DRAMA_R1_CONTRACT);
  assert.deepEqual(
    Object.keys(frozen.capabilities.response).sort(),
    [
      "contract",
      "operations",
      "availableOperations",
      "cancelSupported",
      "artifactMode",
      "observeAdmittedAfterExpiry",
    ].sort(),
  );
  const frozenCapability = frozen.capabilities.response as {
    operations: string[];
    cancelSupported: boolean;
    artifactMode: string;
    observeAdmittedAfterExpiry: boolean;
  };
  assert.deepEqual(frozenCapability.operations, [...LOCAL_DRAMA_R1_OPERATIONS]);
  assert.equal(frozenCapability.cancelSupported, false);
  assert.equal(frozenCapability.artifactMode, "authenticated-bytes");
  assert.equal(frozenCapability.observeAdmittedAfterExpiry, true);
  assert.deepEqual(
    Object.keys(frozen.prepareContext.request).sort(),
    ["registrationId", "sourceContextId"].sort(),
  );
  assert.deepEqual(
    Object.keys(frozen.create.request).sort(),
    ["contextId", "requestId", "operation"].sort(),
  );
  assert.deepEqual(
    Object.keys(frozen.create.responseFields).sort(),
    [
      "contextId",
      "requestId",
      "operation",
      "status",
      "inputHash",
      "jobId",
      "cancelRequested",
    ].sort(),
  );
  assert.deepEqual(
    [...frozen.create.statusEnum].sort(),
    ["queued", "running", "unknown", "succeeded", "failed"].sort(),
  );
  assert.deepEqual(
    Object.keys(frozen.artifact.artifactFields).sort(),
    [
      "assetId",
      "mime",
      "bytes",
      "sha256",
      "width",
      "height",
      "fps",
      "frames",
      "durationSeconds",
      "hasAudio",
      "url",
    ].sort(),
  );
  assert.equal(frozen.cancel.responseStatus, 409);
  assert.equal(frozen.cancel.errorCode, "cancel_not_supported");
  assert.equal(frozen.cancel.cancelSupported, false);
  assert.equal(frozen.content.headers["Content-Type"], "video/mp4");
  check("frozen-contract-pin-and-exact-schema");

  // 2. Exact naked DTO validation: no wrappers, no keyframe, no cancel.
  assert.throws(
    () =>
      parseLocalDramaR1Capability({
        data: {
          contract: "local-drama-r1",
          operations: ["video", "compose"],
          availableOperations: [],
          cancelSupported: false,
          artifactMode: "authenticated-bytes",
          observeAdmittedAfterExpiry: true,
        },
      }),
    (error: unknown) =>
      error instanceof LocalDramaR1Error && error.code === "response_invalid",
  );
  for (const bad of [
    { cancelSupported: true },
    { artifactMode: "url" },
    { operations: ["keyframe", "video"] },
    { operations: ["video", "compose"], cancelSupported: false, artifactMode: "authenticated-bytes", observeAdmittedAfterExpiry: false },
  ]) {
    assert.throws(
      () =>
        parseLocalDramaR1Capability({
          contract: "local-drama-r1",
          operations: ["video", "compose"],
          availableOperations: ["video", "compose"],
          cancelSupported: false,
          artifactMode: "authenticated-bytes",
          observeAdmittedAfterExpiry: true,
          ...bad,
        }),
      (error: unknown) =>
        error instanceof LocalDramaR1Error && error.code === "response_invalid",
    );
  }
  assert.throws(
    () =>
      parseLocalDramaR1Job({
        contextId: "ctx_1",
        requestId: "lmreq_1",
        operation: "keyframe",
        status: "running",
        inputHash: "a".repeat(64),
        cancelRequested: false,
      }),
    (error: unknown) =>
      error instanceof LocalDramaR1Error && error.code === "response_invalid",
  );
  assert.throws(
    () =>
      parseLocalDramaR1Job({
        data: {},
      }),
    (error: unknown) =>
      error instanceof LocalDramaR1Error && error.code === "response_invalid",
  );
  check("exact-naked-dto-validation-no-keyframe");

  // 3. Artifact content: same-origin fresh Bearer, full bytes, ETag/hash/MIME/
  // length checks, redirect rejection and Range handling.
  const contentRequestId = "lmreq_content_1";
  const contentContextId = "ctx_content_1";
  const contentBytes = mediaBytes(contentRequestId);
  const contentMetadata = validMetadata({
    requestId: contentRequestId,
    contextId: contentContextId,
    bytes: contentBytes,
  });

  let authCalls = 0;
  const sameOrigin = fakeFetch(() => {
    return new Response(Buffer.from(contentBytes), {
      status: 200,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(contentBytes.byteLength),
        etag: `"${contentMetadata.sha256}"`,
        "accept-ranges": "bytes",
        "cache-control": "no-store",
      },
    });
  });
  const sameOriginClient = new LocalDramaR1HttpClient({
    endpoint: ENDPOINT,
    auth: () => {
      authCalls += 1;
      return TOKEN;
    },
    fetchImpl: sameOrigin.fetch,
  });
  const verified = await sameOriginClient.downloadContent({
    contextId: contentContextId,
    requestId: contentRequestId,
    metadata: contentMetadata,
  });
  assert.equal(verified.sha256, contentMetadata.sha256);
  assert.equal(verified.bytes.byteLength, contentBytes.byteLength);
  assert.equal(verified.partial, false);
  assert.equal(sameOrigin.calls.length, 1);
  assert.equal(
    headerValue(sameOrigin.calls[0]!.init, "authorization"),
    `Bearer ${TOKEN}`,
  );
  assert.equal(authCalls, 1);

  // Fresh Bearer for every request: the callback runs per call.
  const capabilityCall = fakeFetch(
    () =>
      new Response(
        JSON.stringify({
          contract: "local-drama-r1",
          operations: ["video", "compose"],
          availableOperations: [],
          cancelSupported: false,
          artifactMode: "authenticated-bytes",
          observeAdmittedAfterExpiry: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  let capabilityAuthCalls = 0;
  const capabilityClient = new LocalDramaR1HttpClient({
    endpoint: ENDPOINT,
    auth: () => {
      capabilityAuthCalls += 1;
      return TOKEN;
    },
    fetchImpl: capabilityCall.fetch,
  });
  await capabilityClient.capability();
  assert.equal(capabilityAuthCalls, 1);
  assert.equal(
    headerValue(capabilityCall.calls[0]!.init, "authorization"),
    `Bearer ${TOKEN}`,
  );

  // Cross-origin artifact URL is rejected before any fetch.
  const crossOrigin = fakeFetch(() => {
    throw new Error("must not fetch cross-origin content");
  });
  const crossOriginClient = new LocalDramaR1HttpClient({
    endpoint: ENDPOINT,
    auth: () => TOKEN,
    fetchImpl: crossOrigin.fetch,
  });
  await assert.rejects(
    () =>
      crossOriginClient.downloadContent({
        contextId: contentContextId,
        requestId: contentRequestId,
        metadata: {
          ...contentMetadata,
          url: `https://evil.example/v1/drama/requests/${contentRequestId}/artifact/content?contextId=${contentContextId}`,
        },
      }),
    (error: unknown) =>
      error instanceof LocalDramaR1Error && error.code === "content_integrity",
  );
  assert.equal(crossOrigin.calls.length, 0);

  // MIME, Content-Length, ETag and body-hash mismatches fail closed.
  const mismatchCases: Array<{
    name: string;
    headers: Record<string, string>;
    body?: Uint8Array;
  }> = [
    {
      name: "mime",
      headers: {
        "content-type": "image/png",
        "content-length": String(contentBytes.byteLength),
        etag: `"${contentMetadata.sha256}"`,
      },
    },
    {
      name: "length",
      headers: {
        "content-type": "video/mp4",
        "content-length": String(contentBytes.byteLength + 1),
        etag: `"${contentMetadata.sha256}"`,
      },
    },
    {
      name: "etag",
      headers: {
        "content-type": "video/mp4",
        "content-length": String(contentBytes.byteLength),
        etag: `"${"0".repeat(64)}"`,
      },
    },
    {
      name: "hash",
      headers: {
        "content-type": "video/mp4",
        "content-length": String(contentBytes.byteLength),
        etag: `"${contentMetadata.sha256}"`,
      },
      body: new Uint8Array(Buffer.from("DIFFERENT_BYTES", "utf8")),
    },
  ];
  for (const mismatch of mismatchCases) {
    const fake = fakeFetch(
      () =>
        new Response(Buffer.from(mismatch.body ?? contentBytes), {
          status: 200,
          headers: mismatch.headers,
        }),
    );
    const client = new LocalDramaR1HttpClient({
      endpoint: ENDPOINT,
      auth: () => TOKEN,
      fetchImpl: fake.fetch,
    });
    await assert.rejects(
      () =>
        client.downloadContent({
          contextId: contentContextId,
          requestId: contentRequestId,
          metadata: contentMetadata,
        }),
      (error: unknown) =>
        error instanceof LocalDramaR1Error &&
        error.code === "content_integrity",
      mismatch.name,
    );
  }

  // Redirects are rejected, never followed to another origin.
  const redirectFake = fakeFetch(
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/content" },
      }),
  );
  const redirectClient = new LocalDramaR1HttpClient({
    endpoint: ENDPOINT,
    auth: () => TOKEN,
    fetchImpl: redirectFake.fetch,
  });
  await assert.rejects(
    () =>
      redirectClient.downloadContent({
        contextId: contentContextId,
        requestId: contentRequestId,
        metadata: contentMetadata,
      }),
    (error: unknown) =>
      error instanceof LocalDramaR1Error && error.code === "redirect_rejected",
  );

  // Full 206 range and partial ranges are validated, not trusted.
  const rangeFake = fakeFetch(() => {
    const slice = contentBytes.subarray(0, 3);
    return new Response(Buffer.from(slice), {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(slice.byteLength),
        etag: `"${contentMetadata.sha256}"`,
        "content-range": `bytes 0-2/${contentBytes.byteLength}`,
        "accept-ranges": "bytes",
      },
    });
  });
  const rangeClient = new LocalDramaR1HttpClient({
    endpoint: ENDPOINT,
    auth: () => TOKEN,
    fetchImpl: rangeFake.fetch,
  });
  const partial = await rangeClient.downloadContent({
    contextId: contentContextId,
    requestId: contentRequestId,
    metadata: contentMetadata,
    range: { start: 0, end: 2 },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.partial, true);
  assert.equal(partial.bytes.byteLength, 3);
  assert.equal(partial.sha256, null);
  assert.equal(
    headerValue(rangeFake.calls[0]!.init, "range"),
    "bytes=0-2",
  );

  // Short Bearer tokens never reach the transport.
  const authFake = fakeFetch(() => new Response("{}", { status: 200 }));
  const shortAuthClient = new LocalDramaR1HttpClient({
    endpoint: ENDPOINT,
    auth: () => "short",
    fetchImpl: authFake.fetch,
  });
  await assert.rejects(
    () =>
      shortAuthClient.downloadContent({
        contextId: contentContextId,
        requestId: contentRequestId,
        metadata: contentMetadata,
      }),
    (error: unknown) =>
      error instanceof LocalDramaR1Error && error.code === "auth_invalid",
  );
  assert.equal(authFake.calls.length, 0);
  check("artifact-content-same-origin-auth-integrity-range-redirect");

  // 4. Default capability stays not_configured with explicit missing pieces.
  const defaultCapability = resolveLocalMiniDramaParkComfyCapabilityFromEnv({});
  assert.equal(defaultCapability.provider, "park-comfy");
  assert.equal(defaultCapability.contract, "local-drama-r1");
  assert.equal(defaultCapability.available, false);
  assert.equal(defaultCapability.cancelSupported, false);
  assert.deepEqual(defaultCapability.operations, ["video", "compose"]);
  assert.equal(defaultCapability.artifactMode, null);
  assert.equal(defaultCapability.observeAdmittedAfterExpiry, null);
  assert.equal(defaultCapability.video.state, "not_configured");
  assert.equal(defaultCapability.composition.state, "not_configured");
  assert.equal(defaultCapability.trustedImport.state, "not_configured");
  const defaultCodes = new Set(defaultCapability.blockers.map((b) => b.code));
  for (const code of [
    "local_drama_r1_not_configured",
    "recipe_not_configured",
    "source_binding_not_configured",
    "trusted_source_import_not_configured",
  ]) {
    assert.ok(defaultCodes.has(code as never), `missing blocker ${code}`);
  }
  assert.equal(JSON.stringify(defaultCapability).toLowerCase().includes("seedance"), false);
  check("default-capability-not-configured-no-baked-provider");

  // 5. Recipe unavailable blocks submit before any host capability/network call.
  const recipePort = new FakeLocalDramaPort();
  const recipeAdopter = new FakeAdopter();
  const recipeService = makeService({
    port: recipePort,
    adoption: recipeAdopter,
    recipe: { id: "purchased-local-drama", version: "1", available: false },
  });
  const recipeCapability = await recipeService.getCapability();
  assert.equal(recipeCapability.available, false);
  assert.equal(recipeCapability.video.state, "blocked");
  assert.ok(
    recipeCapability.blockers.some((b) => b.code === "recipe_unavailable"),
  );
  const recipeStart = expectFailure(
    await recipeService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-recipe-unavailable",
    }),
    "provider_unavailable",
  );
  assert.ok(recipeStart.blockers.some((b) => b.code === "recipe_unavailable"));
  assert.equal(recipePort.calls.capability, 0);
  assert.equal(recipePort.calls.prepare, 0);
  assert.equal(recipePort.calls.create, 0);
  assert.equal(recipeAdopter.calls.length, 0);
  check("recipe-unavailable-blocks-submit-before-network");

  // 5b. New submission after host context expiry is refused; no create call.
  const expiryPort = new FakeLocalDramaPort();
  expiryPort.prepareContext = async (input) => {
    expiryPort.calls.prepare += 1;
    expiryPort.prepareCalls.push({ ...input });
    return {
      contextId: "ctx_expired_1",
      expiresAt: Math.floor(NOW / 1000),
      snapshotHash: sha256Hex("expired-context"),
      allowedOperations: ["video"],
    };
  };
  const expiryService = makeService({
    port: expiryPort,
    adoption: new FakeAdopter(),
  });
  const expiryRun = expectOk(
    await expiryService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-expired-context",
    }),
  );
  assert.equal(expiryPort.createCalls.length, 0);
  assert.equal(expiryRun.shots[0]?.contextState, "expired");
  assert.ok(
    expiryRun.shots[0]?.blockers.some(
      (blocker) => blocker.code === "context_expired",
    ),
  );
  expectOk(await expiryService.resume(expiryRun.runId));
  assert.equal(
    expiryPort.createCalls.length,
    0,
    "an expired context never creates a new request",
  );
  check("expired-context-refuses-new-submission");

  // 5c. A host capability that violates the frozen contract is rejected.
  const invalidHostPort = new FakeLocalDramaPort();
  invalidHostPort.capabilityData = {
    ...invalidHostPort.capabilityData,
    cancelSupported: true,
  } as never;
  const invalidHostService = makeService({
    port: invalidHostPort,
    adoption: new FakeAdopter(),
  });
  const invalidHostCapability = await invalidHostService.getCapability();
  assert.equal(invalidHostCapability.available, false);
  assert.equal(invalidHostCapability.video.state, "contract_unavailable");
  assert.ok(
    invalidHostCapability.blockers.some(
      (blocker) => blocker.code === "local_drama_r1_contract_unavailable",
    ),
  );
  expectFailure(
    await invalidHostService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-invalid-host",
    }),
    "provider_unavailable",
  );
  assert.equal(invalidHostPort.calls.prepare, 0);
  assert.equal(invalidHostPort.calls.create, 0);
  check("invalid-host-capability-contract-rejected-before-submit");

  // 5d. Without a ProjectAsset adoption bridge the video bytes are still
  // verified but stay non-adopted with an explicit blocker, and compose is
  // never requested.
  const noAdoptionPort = new FakeLocalDramaPort();
  const noAdoptionService = makeService({ port: noAdoptionPort });
  const noAdoptionCapability = await noAdoptionService.getCapability();
  assert.equal(noAdoptionCapability.available, true);
  assert.equal(noAdoptionCapability.video.state, "ready");
  assert.equal(noAdoptionCapability.composition.state, "blocked");
  assert.ok(
    noAdoptionCapability.blockers.some(
      (blocker) => blocker.code === "artifact_adoption_not_configured",
    ),
  );
  const noAdoptionRun = expectOk(
    await noAdoptionService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-no-adoption",
    }),
  );
  assert.equal(noAdoptionRun.status, "blocked");
  for (const shot of noAdoptionRun.shots) {
    assert.equal(shot.artifactState, "verified");
    assert.equal(shot.artifact?.adopted, false);
    assert.ok(
      shot.blockers.some(
        (blocker) => blocker.code === "artifact_adoption_not_configured",
      ),
    );
  }
  assert.equal(
    noAdoptionPort.createCalls.filter((call) => call.operation === "compose")
      .length,
    0,
  );
  expectFailure(
    await noAdoptionService.compose(noAdoptionRun.runId),
    "composition_not_configured",
  );
  check("missing-adoption-keeps-result-non-adopted-and-blocks-compose");

  // 5e. Default fail-closed: without an injected per-shot resolver the video
  // side stays not_configured; without a compose verifier composition stays
  // blocked. No host capability/prepare/create call happens either way.
  const unconfiguredPort = new FakeLocalDramaPort();
  const unconfiguredService = makeService({
    port: unconfiguredPort,
    adoption: new FakeAdopter(),
    perShotBindings: null,
    composeVerifier: null,
    composeHost: null,
  });
  const unconfiguredCapability = await unconfiguredService.getCapability();
  assert.equal(unconfiguredCapability.available, false);
  assert.equal(unconfiguredCapability.video.state, "not_configured");
  assert.equal(unconfiguredCapability.composition.state, "blocked");
  assert.ok(
    unconfiguredCapability.video.blockers.some(
      (blocker) => blocker.code === "source_binding_not_configured",
    ),
  );
  assert.ok(
    unconfiguredCapability.composition.blockers.some(
      (blocker) => blocker.code === "compose_input_verifier_not_configured",
    ),
  );
  expectFailure(
    await unconfiguredService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-unconfigured-host",
    }),
    "provider_unavailable",
  );
  assert.equal(unconfiguredPort.calls.capability, 0);
  assert.equal(unconfiguredPort.calls.prepare, 0);
  assert.equal(unconfiguredPort.calls.create, 0);

  // The product default service injects neither seam, even when host/recipe
  // environment values look configured.
  const defaultRunFile = path.join(
    os.tmpdir(),
    `park-comfy-default-runs-${process.pid}.json`,
  );
  const defaultService = getLocalMiniDramaParkComfyService({
    NODE_ENV: "test",
    AISTORY_PARK_COMFY_RUNS_FILE: defaultRunFile,
    AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION: "local_development",
    AISTORY_PARK_COMFY_RECIPE_ID: "purchased-local-drama",
    AISTORY_PARK_COMFY_HOST_ENDPOINT: ENDPOINT,
    AISTORY_PARK_COMFY_HOST_TOKEN: TOKEN,
    AISTORY_PARK_COMFY_SHOT_MANIFEST_FILE: path.join(
      os.tmpdir(),
      "park-comfy-default-manifest.json",
    ),
    COMFYUI_ENABLED: "true",
  });
  const defaultServiceCapability = await defaultService.getCapability();
  assert.equal(defaultServiceCapability.available, false);
  assert.equal(defaultServiceCapability.video.state, "not_configured");
  assert.equal(defaultServiceCapability.composition.state, "not_configured");
  expectFailure(
    await defaultService.start({ projectId: PROJECT_ID }),
    "provider_unavailable",
  );
  const defaultServiceSource = await readFile(
    path.join(parkComfySeamRoot(), "defaultService.ts"),
    "utf8",
  );
  assert.equal(/perShotBindings|composeVerifier/.test(defaultServiceSource), false);
  assert.equal(/bindings\s*:/.test(defaultServiceSource), false);
  check("default-service-no-resolver-no-verifier-fail-closed");

  // 5f. Per-shot binding failures stop the run before any prepare/submit.
  const knownBindings = defaultPerShotBindings();
  const bindingCounterexamples: Array<{
    name: string;
    code: string;
    idempotencyKey: string;
    bindings: Record<string, ParkComfyShotHostBinding | "missing">;
  }> = [
    {
      name: "missing",
      code: "per_shot_binding_missing",
      idempotencyKey: "idem-binding-missing",
      bindings: {
        "shot-1": knownBindings["shot-1"]!,
        "shot-2": "missing",
        "shot-3": knownBindings["shot-3"]!,
      },
    },
    {
      name: "duplicate",
      code: "per_shot_binding_conflict",
      idempotencyKey: "idem-binding-duplicate",
      bindings: {
        "shot-1": knownBindings["shot-1"]!,
        "shot-2": knownBindings["shot-2"]!,
        "shot-3": {
          ...knownBindings["shot-3"]!,
          hostShotId: knownBindings["shot-1"]!.hostShotId,
        },
      },
    },
  ];
  for (const scenario of bindingCounterexamples) {
    const port = new FakeLocalDramaPort();
    const service = makeService({
      port,
      adoption: new FakeAdopter(),
      perShotBindings: new FakePerShotResolver(scenario.bindings),
    });
    const bindingFailure = expectFailure(
      await service.start({
        projectId: PROJECT_ID,
        idempotencyKey: scenario.idempotencyKey,
      }),
      "provider_unavailable",
    );
    assert.ok(
      bindingFailure.blockers.some(
        (blocker) => blocker.code === scenario.code,
      ),
      scenario.name,
    );
    assert.equal(port.calls.prepare, 0, scenario.name);
    assert.equal(port.calls.create, 0, scenario.name);
  }

  // A mapping that changes for a persisted, not-yet-submitted shot is refused
  // on replay before any new prepare/submit.
  const replayPort = new FakeLocalDramaPort();
  const replayRepository = new InMemoryParkComfyRunRepository();
  const replayResolver = new FakePerShotResolver(defaultPerShotBindings());
  const boundPrepare = replayPort.prepareContext.bind(replayPort);
  let replayPrepareAttempts = 0;
  replayPort.prepareContext = async (input) => {
    replayPrepareAttempts += 1;
    if (replayPrepareAttempts === 1) {
      throw new LocalDramaR1Error("transport_unavailable");
    }
    return await boundPrepare(input);
  };
  const replayService = makeService({
    repository: replayRepository,
    port: replayPort,
    adoption: new FakeAdopter(),
    perShotBindings: replayResolver,
  });
  const replayRun = expectOk(
    await replayService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-binding-changed-replay",
    }),
  );
  const persistedReplayShot = replayRepository.read().runs[replayRun.runId]!
    .shots[0]!;
  assert.equal(persistedReplayShot.request.state, "none");
  assert.equal(
    persistedReplayShot.hostBinding?.hostShotId,
    defaultHostShotFor("shot-1"),
  );
  replayResolver.set("shot-1", {
    ...defaultPerShotBindings()["shot-1"]!,
    hostShotId: "host-shot-changed",
  });
  const replayPort2 = new FakeLocalDramaPort();
  const replayService2 = makeService({
    repository: replayRepository,
    port: replayPort2,
    adoption: new FakeAdopter(),
    perShotBindings: replayResolver,
  });
  const changedFailure = expectFailure(
    await replayService2.resume(replayRun.runId),
    "provider_unavailable",
  );
  assert.ok(
    changedFailure.blockers.some(
      (blocker) => blocker.code === "per_shot_binding_changed",
    ),
  );
  assert.equal(replayPort2.calls.prepare, 0);
  assert.equal(replayPort2.calls.create, 0);

  // Legacy static video binding is single-shot-only: 2+ shots never prepare.
  const legacyStaticHost: ParkComfyExpectedHostIdentity = {
    hostProjectId: HOST_PROJECT_ID,
    hostProductionId: HOST_PRODUCTION_ID,
    hostShotId: LEGACY_HOST_SHOT_ID,
  };
  const legacyMultiPort = new FakeLocalDramaPort();
  const legacyMultiService = makeService({
    port: legacyMultiPort,
    adoption: new FakeAdopter(),
    perShotBindings: null,
    videoStaticHost: legacyStaticHost,
  });
  const legacyMultiFailure = expectFailure(
    await legacyMultiService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-legacy-multi-shot",
    }),
    "provider_unavailable",
  );
  assert.ok(
    legacyMultiFailure.blockers.some(
      (blocker) => blocker.code === "per_shot_binding_not_configured",
    ),
  );
  assert.equal(legacyMultiPort.calls.prepare, 0);
  assert.equal(legacyMultiPort.calls.create, 0);

  // The explicit single-shot compatibility path still works with one shot.
  const legacySinglePort = new FakeLocalDramaPort();
  const legacySingleRepository = new InMemoryParkComfyRunRepository();
  const legacySingleService = makeService({
    repository: legacySingleRepository,
    port: legacySinglePort,
    adoption: new FakeAdopter(),
    perShotBindings: null,
    videoStaticHost: legacyStaticHost,
    authority: authority([
      {
        shotId: "shot-1",
        shotRevision: 1,
        order: 1,
        approved: true,
        referenceAssetIds: ["asset-ref-1"],
      },
    ]),
  });
  const legacySingleRun = expectOk(
    await legacySingleService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-legacy-single-shot",
    }),
  );
  assert.equal(legacySingleRun.shots.length, 1);
  assert.equal(legacySingleRun.shots[0]!.artifactState, "adopted");
  assert.equal(
    legacySingleRepository.read().runs[legacySingleRun.runId]!.shots[0]!
      .hostBinding?.hostShotId,
    LEGACY_HOST_SHOT_ID,
  );
  assert.equal(legacySinglePort.calls.prepare, 1);
  check("per-shot-binding-missing-duplicate-changed-legacy-single-shot");

  // 5g. A video artifact response must carry the persisted trusted host
  // project/production/shot identity; a mismatch blocks before adoption.
  const artifactIdentityMismatches: Array<{
    name: string;
    identity: { projectId?: string; productionId?: string; shotId?: string };
  }> = [
    { name: "project", identity: { projectId: "8" } },
    { name: "production", identity: { productionId: "prod_other" } },
    { name: "shot", identity: { shotId: "host-shot-99" } },
  ];
  for (const mismatch of artifactIdentityMismatches) {
    const port = new FakeLocalDramaPort();
    port.artifactIdentityHook = (input) =>
      input.requestId.startsWith("lmcreq_")
        ? undefined
        : {
            projectId: HOST_PROJECT_ID,
            productionId: HOST_PRODUCTION_ID,
            shotId: defaultHostShotFor("shot-1"),
            ...mismatch.identity,
          };
    const adopter = new FakeAdopter();
    const service = makeService({ port, adoption: adopter });
    const run = expectOk(
      await service.start({
        projectId: PROJECT_ID,
        idempotencyKey: `idem-artifact-identity-${mismatch.name}`,
      }),
    );
    assert.equal(run.status, "failed", mismatch.name);
    for (const shot of run.shots) {
      assert.equal(shot.artifactState, "failed", mismatch.name);
      assert.equal(shot.artifact, undefined, mismatch.name);
      assert.ok(
        shot.blockers.some(
          (blocker) => blocker.code === "host_identity_mismatch",
        ),
        mismatch.name,
      );
    }
    assert.equal(adopter.calls.length, 0, mismatch.name);
    assert.equal(port.calls.download, 0, mismatch.name);
  }
  check("video-artifact-host-identity-mismatch-blocks-before-adoption");

  // 6. Cancel is unsupported before any network or store work.
  const cancelPort = new FakeLocalDramaPort();
  const cancelRepository = new InMemoryParkComfyRunRepository();
  const cancelService = makeService({
    repository: cancelRepository,
    port: cancelPort,
    adoption: new FakeAdopter(),
  });
  const cancelResult = expectFailure(
    await cancelService.cancel("lmrun_cancel_test", { action: "cancel" }),
    "cancel_not_supported",
  );
  assert.ok(
    cancelResult.blockers.some((b) => b.code === "cancel_not_supported"),
  );
  assert.deepEqual(cancelPort.calls, {
    capability: 0,
    prepare: 0,
    create: 0,
    query: 0,
    artifact: 0,
    download: 0,
  });
  assert.throws(() => cancelRepository.read(), (error: unknown) => {
    return (
      error instanceof LocalMiniDramaParkComfyError &&
      error.code === "state_store_unavailable"
    );
  });
  check("cancel-unsupported-before-network");

  // 7. Happy path: one stable video request per shot with a distinct per-shot
  // host context/identity, byte verification, adoption, then exactly one host
  // compose operation after every shot and only after the compose-input
  // verifier confirms the frozen order/hashes.
  const happyPort = new FakeLocalDramaPort();
  const happyAdopter = new FakeAdopter();
  const happyRepo = new InMemoryParkComfyRunRepository();
  const happyResolver = new FakePerShotResolver(defaultPerShotBindings());
  const happyVerifier = new FakeComposeVerifier();
  const happyService = makeService({
    repository: happyRepo,
    port: happyPort,
    adoption: happyAdopter,
    perShotBindings: happyResolver,
    composeVerifier: happyVerifier,
  });
  const happyRun = expectOk(
    await happyService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-happy-r1",
    }),
  );
  assert.equal(happyRun.provider, "park-comfy");
  assert.equal(happyRun.shots.length, 3);
  assert.equal(happyRun.status, "ready_to_compose");
  assert.deepEqual(
    happyPort.createCalls.map((call) => call.operation),
    ["video", "video", "video"],
    "no keyframe/R3 call in the video path",
  );
  const videoRequestIds = happyRun.shots.map((shot) => shot.requestId);
  assert.equal(new Set(videoRequestIds).size, 3);
  for (const shot of happyRun.shots) {
    assert.match(shot.requestId, /^lmreq_[0-9a-f]{32}$/);
    assert.equal(shot.artifactState, "adopted");
    assert.equal(shot.artifact?.adopted, true);
    assert.equal(shot.artifact?.mime, "video/mp4");
  }
  assert.equal(happyPort.calls.prepare, 3);
  assert.equal(happyPort.calls.create, 3);
  assert.equal(happyPort.calls.download, 3);
  assert.equal(happyAdopter.calls.filter((c) => c.shotId !== null).length, 3);

  // Every AIstory shot resolves and persists its own exact host shot identity;
  // the multi-shot run never reuses one static host shot.
  assert.equal(happyResolver.calls.length, 3);
  assert.deepEqual(
    happyResolver.calls.map((call) => call.shotId),
    ["shot-1", "shot-2", "shot-3"],
  );
  for (const call of happyResolver.calls) {
    assert.equal(call.runId, happyRun.runId);
    assert.equal(call.projectId, PROJECT_ID);
    assert.equal(call.contextRevision, happyRun.contextRevision);
    assert.equal(call.shotRevision, 1);
  }
  const happyPersisted = happyRepo.read().runs[happyRun.runId]!;
  assert.deepEqual(
    happyPersisted.shots.map((shot) => shot.hostBinding?.hostShotId),
    [defaultHostShotFor("shot-1"), defaultHostShotFor("shot-2"), defaultHostShotFor("shot-3")],
  );
  assert.equal(
    new Set(happyPersisted.shots.map((shot) => shot.hostBinding?.hostShotId))
      .size,
    3,
    "each AIstory shot owns a distinct host shot",
  );
  assert.equal(
    new Set(happyPersisted.shots.map((shot) => shot.context.contextId)).size,
    3,
    "each shot is prepared in its own host context",
  );
  const videoPrepareCalls = happyPort.prepareCalls.filter(
    (call) => call.sourceContextId !== "src_compose",
  );
  assert.deepEqual(
    [...videoPrepareCalls.map((call) => call.sourceContextId)].sort(),
    ["src_video_1", "src_video_2", "src_video_3"],
  );

  // Compose requests exactly one host operation only after every shot adopted
  // and only after the injected verifier confirms the frozen compose input.
  const composeRun = expectOk(await happyService.compose(happyRun.runId));
  assert.equal(composeRun.status, "succeeded");
  assert.equal(composeRun.composition.state, "succeeded");
  assert.equal(composeRun.composition.artifact.adopted, true);
  const composeCalls = happyPort.createCalls.filter(
    (call) => call.operation === "compose",
  );
  assert.equal(composeCalls.length, 1);
  assert.match(composeCalls[0]!.requestId, /^lmcreq_[0-9a-f]{32}$/);
  assert.equal(happyPort.calls.prepare, 4);
  assert.equal(happyAdopter.calls.filter((c) => c.shotId === null).length, 1);
  assert.equal(happyPort.calls.download, 4);
  const composePrepared = happyPort.prepareCalls.filter(
    (call) => call.sourceContextId === "src_compose",
  );
  assert.equal(composePrepared.length, 1);
  assert.equal(composePrepared[0]!.registrationId, "reg_compose");
  assert.equal(happyVerifier.calls.length, 1);
  const verification = happyVerifier.calls[0]!;
  const persistedComposition = happyRepo.read().runs[happyRun.runId]!
    .composition;
  assert.equal(verification.runId, happyRun.runId);
  assert.equal(verification.projectId, PROJECT_ID);
  assert.equal(verification.contextId, persistedComposition.context.contextId);
  assert.equal(
    verification.snapshotHash,
    persistedComposition.context.snapshotHash,
  );
  assert.deepEqual(
    verification.clips.map((clip) => clip.shotId),
    ["shot-1", "shot-2", "shot-3"],
  );
  assert.deepEqual(
    verification.clips.map((clip) => clip.hostShotId),
    [defaultHostShotFor("shot-1"), defaultHostShotFor("shot-2"), defaultHostShotFor("shot-3")],
  );
  assert.equal(
    new Set(verification.clips.map((clip) => clip.contentSha256)).size,
    3,
  );
  assert.deepEqual(
    verification.clips.map((clip) => clip.projectAssetId),
    ["pa_shot-1", "pa_shot-2", "pa_shot-3"],
  );
  check("distinct-per-shot-host-identity-and-verified-compose-inputs");

  // 8. Compose is blocked before every shot video is adopted (no first clip).
  const blockedAdopter = new FakeAdopter();
  blockedAdopter.adoption = "blocked";
  const prematurePort = new FakeLocalDramaPort();
  const prematureService = makeService({
    port: prematurePort,
    adoption: blockedAdopter,
  });
  const prematureRun = expectOk(
    await prematureService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-premature-compose",
    }),
  );
  assert.equal(prematureRun.status, "blocked");
  const blockedCompose = expectFailure(
    await prematureService.compose(prematureRun.runId),
    "composition_blocked",
  );
  assert.ok(
    blockedCompose.blockers.some(
      (blocker) =>
        blocker.code === "shot_result_missing" ||
        blocker.code === "shot_not_approved",
    ),
  );
  assert.equal(
    prematurePort.prepareCalls.filter(
      (call) => call.sourceContextId === "src_compose",
    ).length,
    0,
    "no compose context is prepared without every adopted shot",
  );
  assert.equal(
    prematurePort.createCalls.filter((call) => call.operation === "compose")
      .length,
    0,
    "no compose operation is submitted without every shot",
  );

  // A partially adopted run (only one shot) is rejected as partial.
  await happyRepo.update(happyRun.runId, (draft) => {
    draft.composition = {
      state: "not_attempted",
      context: { state: "none", updatedAt: draft.updatedAt },
      request: {
        requestId: draft.composition.request.requestId,
        operation: "compose",
        state: "none",
        updatedAt: draft.updatedAt,
      },
      artifact: { state: "none", updatedAt: draft.updatedAt },
      blockers: [],
    };
    for (const shot of draft.shots.slice(1)) {
      shot.artifact.state = "verified";
    }
  });
  const partialGate = evaluateParkComfyCompositionReadiness(
    happyRepo.read().runs[happyRun.runId]!,
  );
  assert.equal(partialGate.ready, false);
  if (!partialGate.ready) {
    assert.ok(partialGate.blockers.length > 0);
  }
  assert.equal(
    happyPort.createCalls.filter((call) => call.operation === "compose").length,
    1,
    "partial adoption never triggers another compose submission",
  );
  check("compose-rejects-partial-and-first-clip");

  // 8b. Without the compose-input verifier, composition capability is blocked
  // and no compose context is prepared or submitted.
  const noVerifierPort = new FakeLocalDramaPort();
  const noVerifierService = makeService({
    port: noVerifierPort,
    adoption: new FakeAdopter(),
    composeVerifier: null,
  });
  const noVerifierCapability = await noVerifierService.getCapability();
  assert.equal(noVerifierCapability.available, true);
  assert.equal(noVerifierCapability.composition.state, "blocked");
  assert.ok(
    noVerifierCapability.composition.blockers.some(
      (blocker) => blocker.code === "compose_input_verifier_not_configured",
    ),
  );
  const noVerifierRun = expectOk(
    await noVerifierService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-no-compose-verifier",
    }),
  );
  assert.equal(noVerifierRun.status, "ready_to_compose");
  const noVerifierCompose = expectFailure(
    await noVerifierService.compose(noVerifierRun.runId),
    "composition_not_configured",
  );
  assert.ok(
    noVerifierCompose.blockers.some(
      (blocker) => blocker.code === "compose_input_verifier_not_configured",
    ),
  );
  assert.equal(
    noVerifierPort.prepareCalls.filter(
      (call) => call.sourceContextId === "src_compose",
    ).length,
    0,
  );
  assert.equal(
    noVerifierPort.createCalls.filter((call) => call.operation === "compose")
      .length,
    0,
  );

  // 8c. A verifier mismatch persists a blocker and never submits compose.
  const mismatchPort = new FakeLocalDramaPort();
  const mismatchRepository = new InMemoryParkComfyRunRepository();
  const mismatchAdopter = new FakeAdopter();
  const mismatchVerifier = new FakeComposeVerifier();
  mismatchVerifier.outcome = "blocked";
  const mismatchService = makeService({
    repository: mismatchRepository,
    port: mismatchPort,
    adoption: mismatchAdopter,
    composeVerifier: mismatchVerifier,
  });
  const mismatchRun = expectOk(
    await mismatchService.start({
      projectId: PROJECT_ID,
      idempotencyKey: "idem-compose-verifier-mismatch",
    }),
  );
  assert.equal(mismatchRun.status, "ready_to_compose");
  const verifierFailure = expectFailure(
    await mismatchService.compose(mismatchRun.runId),
    "composition_blocked",
  );
  assert.ok(
    verifierFailure.blockers.some(
      (blocker) => blocker.code === "compose_input_verification_failed",
    ),
  );
  assert.equal(mismatchVerifier.calls.length, 1);
  assert.deepEqual(
    mismatchVerifier.calls[0]!.clips.map((clip) => clip.hostShotId),
    [defaultHostShotFor("shot-1"), defaultHostShotFor("shot-2"), defaultHostShotFor("shot-3")],
  );
  assert.equal(
    mismatchPort.prepareCalls.filter(
      (call) => call.sourceContextId === "src_compose",
    ).length,
    1,
    "the compose context is prepared once before verification",
  );
  assert.equal(
    mismatchPort.createCalls.filter((call) => call.operation === "compose")
      .length,
    0,
    "a verified compose input is required before any submit",
  );
  const mismatchComposition = mismatchRepository.read().runs[mismatchRun.runId]!
    .composition;
  assert.equal(mismatchComposition.state, "blocked");
  assert.equal(mismatchComposition.context.state, "prepared");
  assert.equal(mismatchComposition.request.state, "none");
  check("compose-verifier-missing-and-mismatch-never-submit");

  // 8d. The composed artifact must carry the trusted compose host
  // project/production identity and exactly `shotId === null`.
  const composeArtifactMismatches: Array<{
    name: string;
    identity: { projectId?: string; productionId?: string; shotId?: string };
  }> = [
    { name: "project", identity: { projectId: "8" } },
    { name: "production", identity: { productionId: "prod_other" } },
    { name: "shot", identity: { shotId: defaultHostShotFor("shot-1") } },
  ];
  for (const mismatch of composeArtifactMismatches) {
    const port = new FakeLocalDramaPort();
    const adopter = new FakeAdopter();
    const service = makeService({ port, adoption: adopter });
    const run = expectOk(
      await service.start({
        projectId: PROJECT_ID,
        idempotencyKey: `idem-compose-artifact-${mismatch.name}`,
      }),
    );
    assert.equal(run.status, "ready_to_compose", mismatch.name);
    port.artifactIdentityHook = (input) =>
      input.requestId.startsWith("lmcreq_")
        ? {
            projectId: HOST_PROJECT_ID,
            productionId: HOST_PRODUCTION_ID,
            shotId: null,
            ...mismatch.identity,
          }
        : undefined;
    const downloadsBefore = port.calls.download;
    const composeFailure = expectFailure(
      await service.compose(run.runId),
      "composition_failed",
    );
    assert.ok(
      composeFailure.blockers.some(
        (blocker) => blocker.code === "host_identity_mismatch",
      ),
      mismatch.name,
    );
    assert.equal(
      adopter.calls.filter((call) => call.shotId === null).length,
      0,
      mismatch.name,
    );
    assert.equal(port.calls.download, downloadsBefore, mismatch.name);
  }
  check("compose-artifact-host-identity-mismatch-blocks-adoption");

  // 9. Unknown-only query recovery across a repository reopen. Context,
  // request and input hash are persisted server-side; the original request id
  // is never resubmitted.
  const reopenDir = await mkdtemp(
    path.join(os.tmpdir(), "park-comfy-r1-reopen-"),
  );
  try {
    const runFile = path.join(reopenDir, "runs.json");
    const firstPort = new FakeLocalDramaPort();
    firstPort.queryDefault = async () => {
      throw new LocalDramaR1Error("transport_unavailable");
    };
    const firstService = makeService({
      repository: new FileParkComfyRunRepository(runFile),
      port: firstPort,
      adoption: new FakeAdopter(),
    });
    const firstRun = expectOk(
      await firstService.start({
        projectId: PROJECT_ID,
        idempotencyKey: "idem-reopen-r1",
      }),
    );
    assert.equal(firstRun.shots[0]?.state, "unknown");
    assert.equal(
      firstPort.createCalls.length,
      1,
      "unknown stops the run before later shots are submitted",
    );

    const persisted = JSON.parse(await readFile(runFile, "utf8")) as {
      runs: Record<
        string,
        {
          shots: Array<{
            shotId: string;
            requestId: string;
            hostBinding?: { hostShotId: string };
            context: { contextId?: string; state: string };
            request: { state: string; inputHash?: string; jobId?: string };
          }>;
          composition: { request: { requestId: string } };
        }
      >;
    };
    const persistedRun = persisted.runs[firstRun.runId];
    assert.ok(persistedRun);
    const persistedShot = persistedRun.shots[0];
    assert.ok(persistedShot);
    assert.equal(persistedShot.context.state, "prepared");
    assert.ok(persistedShot.context.contextId);
    assert.equal(persistedShot.request.state, "unknown");
    assert.ok(persistedShot.request.inputHash);
    assert.ok(persistedShot.request.jobId);
    const originalContextId = persistedShot.context.contextId;
    const originalRequestId = persistedShot.request.requestId;
    const originalComposeRequestId = persistedRun.composition.request.requestId;
    assert.match(originalComposeRequestId, /^lmcreq_/);

    const secondPort = new FakeLocalDramaPort();
    // The pre-restart context belongs to a prior port instance; the host shot
    // identity is persisted server-side, so seed the restart seam with it.
    for (const shot of persistedRun.shots) {
      if (shot.context.contextId !== undefined && shot.hostBinding !== undefined) {
        secondPort.seedPreparedContext(
          shot.context.contextId,
          shot.hostBinding.hostShotId,
        );
      }
    }
    const secondService = makeService({
      repository: new FileParkComfyRunRepository(runFile),
      port: secondPort,
      adoption: new FakeAdopter(),
    });
    const resumed = expectOk(await secondService.resume(firstRun.runId));
    assert.equal(
      secondPort.createCalls.some(
        (call) => call.requestId === originalRequestId,
      ),
      false,
      "restart/unknown recovery must never resubmit the original request",
    );
    assert.ok(
      secondPort.queryCalls.some(
        (call) =>
          call.requestId === originalRequestId &&
          call.contextId === originalContextId,
      ),
      "unknown recovery must query the original request/context",
    );
    assert.equal(
      firstPort.createCalls.length + secondPort.createCalls.length,
      3,
      "each shot receives exactly one stable video request",
    );
    assert.equal(resumed.shots[0]?.requestId, originalRequestId);
    assert.equal(resumed.status, "ready_to_compose");
    const reopened = JSON.parse(await readFile(runFile, "utf8")) as {
      runs: Record<
        string,
        {
          shots: Array<{
            requestId: string;
            context: { contextId?: string };
            request: { inputHash?: string; jobId?: string };
          }>;
          composition: { request: { requestId: string } };
        }
      >;
    };
    const reopenedRun = reopened.runs[firstRun.runId];
    assert.ok(reopenedRun);
    assert.equal(reopenedRun.shots[0]?.requestId, originalRequestId);
    assert.equal(reopenedRun.shots[0]?.context.contextId, originalContextId);
    assert.equal(
      reopenedRun.composition.request.requestId,
      originalComposeRequestId,
    );
    check("exact-identity-unknown-query-only-across-reopen");
  } finally {
    await rm(reopenDir, { recursive: true, force: true });
  }

  // 10. Public DTO redaction: no host URL/context/job id/token/path/snapshot
  // and no server-only expected host project/production/shot binding.
  const redacted = JSON.stringify(happyRun);
  for (const secret of [
    "ctx_1",
    "job_",
    ENDPOINT,
    TOKEN,
    SECRET_OUTPUT_DIR,
    "asset-1",
    "prod_1",
    "host-shot-",
    "hostProjectId",
    "hostProductionId",
    "hostShotId",
    "hostBinding",
    "src_video_",
  ]) {
    assert.equal(redacted.includes(secret), false, `leaked ${secret}`);
  }
  const forbiddenKeys = new Set([
    "snapshot",
    "prompt",
    "actor",
    "actors",
    "acl",
    "providerToken",
    "token",
    "workflow",
    "outputDir",
    "contextId",
    "jobId",
    "url",
    "assetId",
    "credential",
    "secret",
    "path",
    "hostBinding",
    "hostProjectId",
    "hostProductionId",
    "hostShotId",
    "sourceContextId",
    "registrationId",
  ]);
  const collectKeys = (value: unknown, found: Set<string>): void => {
    if (Array.isArray(value)) {
      for (const entry of value) collectKeys(entry, found);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        found.add(key);
        collectKeys(entry, found);
      }
    }
  };
  const keys = new Set<string>();
  collectKeys(happyRun, keys);
  for (const forbidden of forbiddenKeys) {
    assert.equal(keys.has(forbidden), false, `forbidden public key ${forbidden}`);
  }
  assert.equal(keys.has("providerJobKnown"), true);
  assert.equal(
    JSON.stringify(await happyService.getCapability()).includes(ENDPOINT),
    false,
  );
  check("public-dto-redaction-no-host-leakage");

  // 11. Browser authority and manifest boundaries remain intact.
  const forbiddenBodies: unknown[] = [
    { projectId: PROJECT_ID, actors: [{ id: "owner" }] },
    { projectId: PROJECT_ID, provider: "seedance" },
    { projectId: PROJECT_ID, references: ["asset-ref-1"] },
    { projectId: PROJECT_ID, mapping: { projectId: 1 } },
    { projectId: "7" },
  ];
  const rejectingService = makeService({
    port: new FakeLocalDramaPort(),
    adoption: new FakeAdopter(),
  });
  for (const body of forbiddenBodies) {
    const result = await rejectingService.start(body);
    assert.equal(result.ok, false);
    assert.ok(
      result.code === "unknown_field" || result.code === "invalid_request",
      JSON.stringify(result),
    );
  }
  assert.throws(
    () => parseParkComfyStartInput({ projectId: PROJECT_ID, owner: "x" }),
    (error: unknown) =>
      error instanceof LocalMiniDramaParkComfyError &&
      error.code === "unknown_field",
  );
  assert.throws(
    () => parseParkComfyActionInput({ action: "cancel", providerToken: "x" }),
    (error: unknown) =>
      error instanceof LocalMiniDramaParkComfyError &&
      error.code === "unknown_field",
  );
  assert.throws(
    () =>
      parseParkComfyShotManifest({
        schemaVersion: 1,
        projects: {
          "7": {
            shots: [
              {
                shotId: "shot-1",
                revision: 1,
                order: 1,
                approved: true,
                referenceAssetIds: [],
                prompt: "nope",
              },
            ],
          },
        },
      }),
    (error: unknown) =>
      error instanceof LocalMiniDramaParkComfyError &&
      error.code === "invalid_request",
  );
  assert.throws(() => resolveParkComfyRunsFile({}), (error: unknown) => {
    return (
      error instanceof LocalMiniDramaParkComfyError &&
      error.code === "state_store_missing"
    );
  });
  check("browser-authority-and-manifest-boundaries");

  // 12. Static boundary: the new path has no R3/keyframe, no local FFmpeg, no
  // baked port/endpoint/token, and the UI exposes no working cancel button.
  const seamRoot = path.join(process.cwd(), "lib", "localminidrama", "park-comfy");
  const seamFiles = [
    "service.ts",
    "ports.ts",
    "types.ts",
    "state.ts",
    "repository.ts",
    "composition.ts",
    "trustedContext.ts",
    "authority.ts",
    path.join("localDramaR1", "client.ts"),
    path.join("localDramaR1", "contract.ts"),
    path.join("localDramaR1", "validate.ts"),
    path.join("localDramaR1", "types.ts"),
  ];
  for (const name of seamFiles) {
    const source = await readFile(path.join(seamRoot, name), "utf8");
    assert.equal(
      /keyframe/i.test(source),
      false,
      `${name} must not mention keyframe`,
    );
    assert.equal(
      /lib\/park-comfy\/r3|park-comfy\/r3/i.test(source),
      false,
      `${name} must not select the historical R3 client`,
    );
    assert.equal(
      /(?:from|import\()\s*["'][^"']*ffmpeg/i.test(source) ||
        /from\s+["']node:child_process["']/.test(source),
      false,
      `${name} must not add an FFmpeg/child-process pipeline`,
    );
    assert.equal(/8188|8189/.test(source), false, `${name} must not bake a port`);
    assert.equal(
      /http:\/\/127\.0\.0\.1|http:\/\/localhost/.test(source),
      false,
      `${name} must not bake an endpoint`,
    );
  }
  const uiSource = await readFile(
    path.join(process.cwd(), "components", "ParkComfyProductionPanel.tsx"),
    "utf8",
  );
  assert.equal(/取消该镜头/.test(uiSource), false);
  assert.equal(/action:\s*"cancel"/.test(uiSource), false);
  assert.equal(/cancelSupported/.test(uiSource), true);
  const actionsRoute = await readFile(
    path.join(seamRoot, "runActionsRoute.ts"),
    "utf8",
  );
  assert.match(actionsRoute, /assertTrustedLoopbackMutation/);
  const capabilityRoute = await readFile(
    path.join(seamRoot, "capabilityRoute.ts"),
    "utf8",
  );
  assert.match(capabilityRoute, /isLoopbackReadRequest/);
  // Frozen historical R3 files still exist and were not deleted.
  for (const file of ["client.ts", "contract.ts", "ledger.ts", "production.ts"]) {
    const frozenR3 = await readFile(
      path.join(process.cwd(), "lib", "park-comfy", "r3", file),
      "utf8",
    );
    assert.ok(frozenR3.length > 0, `frozen R3 file ${file} must remain`);
  }
  check("static-no-r3-keyframe-no-ffmpeg-no-baked-port-cancel-unsupported");

  const uniqueChecks = [...new Set(checks)];
  console.log(`PASS park-comfy local-drama-r1 seam: ${uniqueChecks.length} checks`);
  console.log(`checks: ${uniqueChecks.join(", ")}`);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
