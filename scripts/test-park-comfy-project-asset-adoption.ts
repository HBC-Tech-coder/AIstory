/**
 * Focused zero-network coverage for the AIstory-owned ProjectAsset side of
 * `local-drama-r1`:
 *
 * - verified `video/mp4` bytes adoption through the concrete adopter;
 * - SHA/bytes/MIME/length/magic rejection;
 * - project-scoped idempotent replay, restart reconciliation and conflict;
 * - controlled project-assets content delivery (200/206/416/HEAD);
 * - public run DTO media fields only after adoption;
 * - LMD final-step CTA/UI and honest cancel/blocked wording.
 *
 * Every store is a task-owned temp directory. No host, provider, GPU or network
 * request is made.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { LocalMiniDramaProjectContext } from "../lib/localminidrama/types";
import type {
  LocalDramaR1ArtifactMetadata,
  LocalDramaR1ArtifactResponse,
  LocalDramaR1Capability,
  LocalDramaR1Job,
  LocalDramaR1Port,
  LocalDramaR1PreparedContext,
  LocalDramaR1Range,
  LocalDramaR1VerifiedContent,
} from "../lib/localminidrama/park-comfy/localDramaR1/types";
import type {
  LocalMiniDramaParkComfyCapability,
  ParkComfyPersistedArtifactMetadata,
  ParkComfyTrustedShot,
} from "../lib/localminidrama/park-comfy/types";
import type {
  ParkComfyComposeInputVerifier,
  ParkComfyPerShotBindingResolver,
} from "../lib/localminidrama/park-comfy/ports";
import type { ParkComfyRunRepository } from "../lib/localminidrama/park-comfy/repository";

const testRoot = path.resolve(
  process.cwd(),
  `.test-park-comfy-adoption-${process.pid}-${Date.now()}`,
);
assert.equal(testRoot.startsWith(path.resolve(process.cwd()) + path.sep), true);
process.env.AISTORY_CACHE_DIR = path.join(testRoot, "cache");
process.env.AISTORY_PROJECT_ASSET_DIR = path.join(testRoot, "assets");
process.env.AISTORY_PARK_COMFY_RUNS_FILE = path.join(testRoot, "runs.json");
process.env.AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION = "local_development";
await mkdir(testRoot, { recursive: true });

const { readCachedMedia } = await import("../lib/engine/mediaCache");
const {
  findProjectAssetByJobId,
  getProjectAsset,
  listProjectAssets,
} = await import("../lib/project-assets/repository");
const {
  createLocalProjectAssetAdopter,
  parkComfyAdoptionKey,
  resolveParkComfyArtifactAdopterFromEnv,
} = await import("../lib/localminidrama/park-comfy/projectAssetAdopter");
const { LocalMiniDramaParkComfyService } = await import(
  "../lib/localminidrama/park-comfy/service"
);
const {
  FileParkComfyRunRepository,
  InMemoryParkComfyRunRepository,
} = await import("../lib/localminidrama/park-comfy/repository");
const { toPublicRunDto } = await import(
  "../lib/localminidrama/park-comfy/state"
);
const { resolveLocalMiniDramaParkComfyCapabilityFromEnv } = await import(
  "../lib/localminidrama/park-comfy/ports"
);
const projectAssetContentRoute = await import(
  "../lib/project-assets/contentRoute"
);
const {
  createSyntheticOwnerFixture: createContentOwnerFixture,
  syntheticPhoneAuth: syntheticContentOwnerAuth,
} = await import("./fixtures/localminidrama-owner-fixtures");

// The generic content route stays loopback-only for non-LMD assets but now
// requires the exact LocalMiniDrama owner for park-comfy provenance.
const contentOwner = await createContentOwnerFixture({
  file: path.join(testRoot, "content-owners.json"),
  auth: syntheticContentOwnerAuth(),
  projectIds: [7],
});

const checks: string[] = [];
function check(name: string): void {
  checks.push(name);
}

function sha256(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A minimal ISO-BMFF header (`ftyp`) plus a unique payload. */
function mp4Bytes(marker: string): Uint8Array {
  const header = Uint8Array.from([
    0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x00, 0x00, 0x69, 0x73, 0x6f, 0x6d,
  ]);
  const payload = new Uint8Array(Buffer.from(`PAYLOAD:${marker}`, "utf8"));
  const bytes = new Uint8Array(header.byteLength + payload.byteLength);
  bytes.set(header, 0);
  bytes.set(payload, header.byteLength);
  return bytes;
}

const PROVIDER_HOST = "http://127.0.0.1:45679";
const PROVIDER_ASSET_ID = "provider-asset-secret";
const PROVIDER_TOKEN = "secret-bearer-token-value";
const FILESYSTEM_MARKER = "C:\\private\\comfy\\outputs\\secret.mp4";

function metadataFor(
  bytes: Uint8Array,
  overrides: Partial<LocalDramaR1ArtifactMetadata> = {},
): ParkComfyPersistedArtifactMetadata {
  return {
    assetId: PROVIDER_ASSET_ID,
    url: `${PROVIDER_HOST}/v1/drama/requests/lmreq_secret/artifact/content?contextId=ctx_secret&token=${PROVIDER_TOKEN}&path=${encodeURIComponent(FILESYSTEM_MARKER)}`,
    sha256: sha256(bytes),
    mime: "video/mp4",
    bytes: bytes.byteLength,
    width: 768,
    height: 480,
    fps: 24,
    frames: 96,
    durationSeconds: 4,
    hasAudio: true,
    ...overrides,
  };
}

function contentFor(
  bytes: Uint8Array,
  overrides: Partial<LocalDramaR1VerifiedContent> = {},
): LocalDramaR1VerifiedContent {
  const hash = sha256(bytes);
  return {
    bytes,
    sha256: hash,
    etagSha256: hash,
    mime: "video/mp4",
    totalBytes: bytes.byteLength,
    partial: false,
    status: 200,
    ...overrides,
  };
}

type AdoptInput = {
  projectId: number;
  runId: string;
  shotId: string | null;
  requestId: string;
  metadata: ParkComfyPersistedArtifactMetadata;
  content: LocalDramaR1VerifiedContent;
};

const adopter = createLocalProjectAssetAdopter();

async function adoptOverrides(
  bytes: Uint8Array,
  overrides: {
    projectId?: number;
    runId?: string;
    shotId?: string | null;
    requestId?: string;
    metadata?: Partial<LocalDramaR1ArtifactMetadata>;
    content?: Partial<LocalDramaR1VerifiedContent>;
  } = {},
): Promise<Awaited<ReturnType<typeof adopter.adopt>>> {
  return adopter.adopt({
    projectId: overrides.projectId ?? 7,
    runId: overrides.runId ?? "lmrun_adoption_test",
    shotId: overrides.shotId === undefined ? "shot-1" : overrides.shotId,
    requestId: overrides.requestId ?? "lmreq_adoption_test",
    metadata: metadataFor(bytes, overrides.metadata),
    content: contentFor(bytes, overrides.content),
  } satisfies AdoptInput);
}

try {
  // 1. Verified bytes are written atomically/content-addressed and adopted
  // once as a project-scoped ProjectAsset tied to run/shot/request.
  const shot1Bytes = mp4Bytes("shot-1");
  const first = await adoptOverrides(shot1Bytes);
  assert.equal(first.outcome, "adopted");
  if (first.outcome !== "adopted") throw new Error("unreachable");
  assert.ok(first.projectAssetId);
  const firstId = first.projectAssetId!;
  const firstAsset = await getProjectAsset(7, firstId);
  assert.ok(firstAsset);
  assert.equal(firstAsset!.projectId, 7);
  assert.equal(firstAsset!.provider, "park-comfy");
  assert.equal(firstAsset!.modality, "video");
  assert.equal(firstAsset!.status, "ready");
  assert.equal(firstAsset!.contentType, "video/mp4");
  assert.equal(firstAsset!.contentHash, sha256(shot1Bytes));
  assert.equal(firstAsset!.bytes, shot1Bytes.byteLength);
  assert.match(firstAsset!.url, /^\/api\/aistory-cache\/media\/[a-f0-9]{64}\.mp4$/);
  assert.equal(firstAsset!.provenance.source, "aistory-park-comfy");
  if (firstAsset!.provenance.source !== "aistory-park-comfy") {
    throw new Error("unreachable");
  }
  assert.equal(firstAsset!.provenance.runId, "lmrun_adoption_test");
  assert.equal(firstAsset!.provenance.shotId, "shot-1");
  assert.equal(firstAsset!.provenance.requestId, "lmreq_adoption_test");
  assert.equal((await listProjectAssets(7)).total, 1);

  // Cached bytes are the verified bytes and the file is content addressed.
  const cachedName = firstAsset!.url.split("/").pop()!;
  const cached = await readCachedMedia(cachedName);
  assert.ok(cached);
  assert.equal(sha256(cached!.body), sha256(shot1Bytes));
  assert.equal(cached!.body.byteLength, shot1Bytes.byteLength);
  assert.equal(cached!.contentType, "video/mp4");

  // No provider URL/token/asset id/context/path is persisted in public
  // ProjectAsset metadata.
  const serializedAsset = JSON.stringify(firstAsset);
  for (const secret of [
    PROVIDER_HOST,
    PROVIDER_TOKEN,
    PROVIDER_ASSET_ID,
    "ctx_secret",
    "lmreq_secret",
    FILESYSTEM_MARKER,
    process.cwd(),
  ]) {
    assert.equal(
      serializedAsset.includes(secret),
      false,
      `ProjectAsset leaked ${secret}`,
    );
  }
  assert.equal(serializedAsset.includes("aistory-cache/media/"), true);
  check("verified-bytes-project-asset-adoption-no-provider-leak");

  // 2. Replay returns the same asset; a fresh adopter instance simulates a
  // response loss/restart reconciliation against the reopened repository.
  const replay = await adoptOverrides(shot1Bytes);
  assert.equal(replay.outcome, "adopted");
  if (replay.outcome !== "adopted") throw new Error("unreachable");
  assert.equal(replay.projectAssetId, firstId);
  assert.equal((await listProjectAssets(7)).total, 1);
  const restarted = createLocalProjectAssetAdopter();
  const restartReplay = await restarted.adopt({
    projectId: 7,
    runId: "lmrun_adoption_test",
    shotId: "shot-1",
    requestId: "lmreq_adoption_test",
    metadata: metadataFor(shot1Bytes),
    content: contentFor(shot1Bytes),
  });
  assert.equal(restartReplay.outcome, "adopted");
  if (restartReplay.outcome !== "adopted") throw new Error("unreachable");
  assert.equal(restartReplay.projectAssetId, firstId);
  assert.equal(
    (await findProjectAssetByJobId(parkComfyAdoptionKey({
      runId: "lmrun_adoption_test",
      shotId: "shot-1",
      requestId: "lmreq_adoption_test",
    })))!.id,
    firstId,
  );
  check("idempotent-replay-same-project-asset-across-reopen");

  // 3. Same stable identity with different bytes, project or shot conflicts.
  const changedBytes = mp4Bytes("shot-1-changed");
  const conflictBytes = await adoptOverrides(changedBytes);
  assert.equal(conflictBytes.outcome, "blocked");
  if (conflictBytes.outcome !== "blocked") throw new Error("unreachable");
  assert.equal(conflictBytes.code, "adoption_identity_conflict");
  assert.equal((await listProjectAssets(7)).total, 1);
  assert.equal((await getProjectAsset(7, firstId))!.contentHash, sha256(shot1Bytes));

  const conflictProject = await adoptOverrides(shot1Bytes, { projectId: 8 });
  assert.equal(conflictProject.outcome, "blocked");
  if (conflictProject.outcome !== "blocked") throw new Error("unreachable");
  assert.equal(conflictProject.code, "adoption_identity_conflict");
  assert.equal((await listProjectAssets(8)).total, 0);

  // The stable identity covers run/request; a different shot for that same
  // request is a conflict, not a second asset.
  const conflictShot = await adoptOverrides(shot1Bytes, {
    shotId: "shot-other",
  });
  assert.equal(conflictShot.outcome, "blocked");
  if (conflictShot.outcome !== "blocked") throw new Error("unreachable");
  assert.equal(conflictShot.code, "adoption_identity_conflict");
  assert.equal((await listProjectAssets(7)).total, 1);

  // Concurrent callers for one identity can never mint two assets.
  const raceInput = {
    runId: "lmrun_adoption_race",
    requestId: "lmreq_adoption_race",
  };
  const raceResults = await Promise.all([
    adoptOverrides(shot1Bytes, { ...raceInput, shotId: "shot-race-a" }),
    adoptOverrides(shot1Bytes, { ...raceInput, shotId: "shot-race-b" }),
  ]);
  assert.equal(
    raceResults.filter((result) => result.outcome === "adopted").length,
    1,
  );
  assert.equal(
    raceResults.filter(
      (result) =>
        result.outcome === "blocked" &&
        result.code === "adoption_identity_conflict",
    ).length,
    1,
  );
  assert.equal((await listProjectAssets(7)).total, 2);

  // A different shot is a different stable identity and becomes its own asset.
  const shot2Bytes = mp4Bytes("shot-2");
  const second = await adoptOverrides(shot2Bytes, {
    shotId: "shot-2",
    requestId: "lmreq_adoption_test_2",
  });
  assert.equal(second.outcome, "adopted");
  if (second.outcome !== "adopted") throw new Error("unreachable");
  assert.notEqual(second.projectAssetId, firstId);
  assert.equal((await listProjectAssets(7)).total, 3);
  check("adoption-identity-conflicts-no-second-asset-no-overwrite");

  // 4. Hash / bytes / MIME / length / ETag / partial / magic mismatches fail
  // closed before any write.
  const mismatchCases: Array<{
    name: string;
    code: string;
    bytes: Uint8Array;
    metadata?: Partial<LocalDramaR1ArtifactMetadata>;
    content?: Partial<LocalDramaR1VerifiedContent>;
  }> = [
    {
      name: "hash",
      code: "adoption_invalid_content",
      bytes: mp4Bytes("mismatch-hash"),
      content: { sha256: "0".repeat(64) },
    },
    {
      name: "etag",
      code: "adoption_invalid_content",
      bytes: mp4Bytes("mismatch-etag"),
      content: { etagSha256: "0".repeat(64) },
    },
    {
      name: "length",
      code: "adoption_invalid_content",
      bytes: mp4Bytes("mismatch-length"),
      metadata: { bytes: mp4Bytes("mismatch-length").byteLength + 1 },
    },
    {
      name: "mime",
      code: "adoption_invalid_content",
      bytes: mp4Bytes("mismatch-mime"),
      content: { mime: "image/png" as never },
    },
    {
      name: "partial",
      code: "adoption_invalid_content",
      bytes: mp4Bytes("mismatch-partial"),
      content: { partial: true, status: 206, sha256: null },
    },
    {
      name: "magic",
      code: "adoption_invalid_content",
      bytes: Uint8Array.from(Buffer.from("NOT_AN_MP4_CONTAINER", "utf8")),
    },
    {
      name: "provider-mime",
      code: "adoption_invalid_content",
      bytes: mp4Bytes("mismatch-provider-mime"),
      metadata: { mime: "video/webm" as never },
    },
    {
      // Adoption validation must require positive frames.
      name: "zero-frames",
      code: "adoption_invalid_content",
      bytes: mp4Bytes("mismatch-zero-frames"),
      metadata: { frames: 0 },
    },
    {
      name: "negative-frames",
      code: "adoption_invalid_content",
      bytes: mp4Bytes("mismatch-negative-frames"),
      metadata: { frames: -1 },
    },
  ];
  for (const mismatch of mismatchCases) {
    const result = await adoptOverrides(mismatch.bytes, {
      metadata: mismatch.metadata,
      content: mismatch.content,
      runId: `lmrun_mismatch_${mismatch.name}`,
      requestId: `lmreq_mismatch_${mismatch.name}`,
    });
    assert.equal(result.outcome, "blocked", mismatch.name);
    if (result.outcome !== "blocked") throw new Error("unreachable");
    assert.equal(result.code, mismatch.code, mismatch.name);
  }
  assert.equal((await listProjectAssets(7)).total, 3);
  check("hash-bytes-mime-length-etag-partial-magic-rejection");

  // 5. Controlled project-assets content route: full 200, range 206,
  // invalid range 416, HEAD, ETag/Content-Type/Content-Length, no paths.
  async function routeResponse(input: {
    method?: string;
    range?: string;
    host?: string;
    projectId?: string;
    assetId?: string;
  }): Promise<Response> {
    const projectId = input.projectId ?? "7";
    const assetId = input.assetId ?? firstId;
    const headers: Record<string, string> = {
      host: input.host ?? "127.0.0.1:4200",
    };
    if (input.range) headers.range = input.range;
    const request = new Request(
      `http://127.0.0.1:4200/api/project-assets/${projectId}/assets/${assetId}/content`,
      { method: input.method ?? "GET", headers },
    );
    return projectAssetContentRoute.handleProjectAssetContent(
      request,
      projectId,
      assetId,
      {
        requireUser: async () => contentOwner.auth,
        registry: contentOwner.registry,
      },
    );
  }

  const full = await routeResponse({});
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-type"), "video/mp4");
  assert.equal(full.headers.get("content-length"), String(shot1Bytes.byteLength));
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("etag"), `"sha256-${sha256(shot1Bytes)}"`);
  assert.deepEqual(
    new Uint8Array(await full.arrayBuffer()),
    shot1Bytes,
  );
  const fullHeaderText = Array.from(full.headers.keys())
    .map((key) => `${key}: ${full.headers.get(key)}`)
    .join("\n");
  assert.equal(fullHeaderText.includes("aistory-cache"), false);
  assert.equal(fullHeaderText.includes(process.cwd()), false);

  const head = await routeResponse({ method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(shot1Bytes.byteLength));
  assert.equal(head.headers.get("etag"), `"sha256-${sha256(shot1Bytes)}"`);
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const partial = await routeResponse({ range: "bytes=0-7" });
  assert.equal(partial.status, 206);
  assert.equal(
    partial.headers.get("content-range"),
    `bytes 0-7/${shot1Bytes.byteLength}`,
  );
  assert.equal(partial.headers.get("content-length"), "8");
  assert.deepEqual(
    new Uint8Array(await partial.arrayBuffer()),
    shot1Bytes.subarray(0, 8),
  );

  const suffix = await routeResponse({ range: "bytes=-4" });
  assert.equal(suffix.status, 206);
  assert.deepEqual(
    new Uint8Array(await suffix.arrayBuffer()),
    shot1Bytes.subarray(shot1Bytes.byteLength - 4),
  );

  const invalidRange = await routeResponse({ range: "bytes=999999-" });
  assert.equal(invalidRange.status, 416);
  assert.equal(
    invalidRange.headers.get("content-range"),
    `bytes */${shot1Bytes.byteLength}`,
  );
  assert.equal(invalidRange.headers.get("content-length"), "0");

  const missing = await routeResponse({ assetId: "00000000-0000-4000-8000-000000000000" });
  assert.equal(missing.status, 404);
  const crossOrigin = await routeResponse({ host: "evil.example" });
  assert.equal(crossOrigin.status, 403);
  const pathTraversal = await routeResponse({ assetId: "..%2F..%2Fsecret.mp4" });
  assert.equal(pathTraversal.status, 404);
  check("controlled-content-route-200-206-416-head-no-path");

  // 6. Repository/cache tamper is detected on replay and never overwritten.
  const shot2Asset = await getProjectAsset(7, second.projectAssetId!);
  assert.ok(shot2Asset);
  const shot2FileName = shot2Asset!.url.split("/").pop()!;
  const shot2Path = path.join(
    process.env.AISTORY_CACHE_DIR!,
    "media",
    shot2FileName,
  );
  await writeFile(shot2Path, Buffer.from("TAMPERED", "utf8"));
  const tamperedReplay = await adoptOverrides(shot2Bytes, {
    shotId: "shot-2",
    requestId: "lmreq_adoption_test_2",
  });
  assert.equal(tamperedReplay.outcome, "blocked");
  if (tamperedReplay.outcome !== "blocked") throw new Error("unreachable");
  assert.equal(tamperedReplay.code, "adoption_cache_unavailable");
  assert.equal((await getProjectAsset(7, second.projectAssetId!))!.contentHash, sha256(shot2Bytes));
  assert.equal((await listProjectAssets(7)).total, 3);
  const tamperedDelivery = await routeResponse({
    assetId: second.projectAssetId!,
  });
  assert.equal(tamperedDelivery.status, 404);
  check("cache-tamper-replay-fails-closed-no-overwrite");

  // 7. Service integration: adopter persistence, run DTO URL and restart.
  const SERVICE_PROJECT = 99;
  const serviceShots: ParkComfyTrustedShot[] = [
    {
      shotId: "shot-svc",
      shotRevision: 1,
      order: 1,
      approved: true,
      referenceAssetIds: [],
    },
  ];
  function serviceContext(projectId: number): LocalMiniDramaProjectContext {
    return {
      state: "ready",
      project: {
        id: projectId,
        title: "AIstory 本地项目",
        status: "draft",
        genre: "interactive",
        style: "cinematic",
        episodeCount: 1,
        updatedAt: "2026-11-21T00:00:00.000Z",
      },
      counts: {
        characters: 0,
        scenes: 1,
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
  }
  const serviceAuthority = {
    async resolve(input: { projectId: number }) {
      if (input.projectId !== SERVICE_PROJECT) {
        return {
          outcome: "shot_not_authorized" as const,
          blockers: [
            { code: "shot_not_authorized" as const, message: "未授权项目。" },
          ],
        };
      }
      return {
        outcome: "ready" as const,
        projectContext: serviceContext(SERVICE_PROJECT),
        shots: serviceShots,
        references: [],
      };
    },
  };

  class FakePort implements LocalDramaR1Port {
    calls = { prepare: 0, create: 0, query: 0, artifact: 0, download: 0 };
    createCalls: Array<{ requestId: string; operation: "video" | "compose" }> = [];
    bytesFor(requestId: string): Uint8Array {
      return mp4Bytes(`service:${requestId}`);
    }
    metadataFor(requestId: string): LocalDramaR1ArtifactMetadata {
      const bytes = this.bytesFor(requestId);
      return {
        assetId: "provider-svc-asset",
        url: `${PROVIDER_HOST}/v1/drama/requests/${requestId}/artifact/content`,
        sha256: sha256(bytes),
        mime: "video/mp4",
        bytes: bytes.byteLength,
        width: 768,
        height: 480,
        fps: 24,
        frames: 96,
        durationSeconds: 4,
        hasAudio: true,
      };
    }
    job(
      input: { contextId: string; requestId: string; operation: "video" | "compose" },
      status: LocalDramaR1Job["status"],
    ): LocalDramaR1Job {
      return {
        contextId: input.contextId,
        requestId: input.requestId,
        operation: input.operation,
        status,
        inputHash: "a".repeat(64),
        cancelRequested: false,
      };
    }
    async capability(): Promise<LocalDramaR1Capability> {
      return {
        contract: "local-drama-r1",
        operations: ["video", "compose"],
        availableOperations: ["video", "compose"],
        cancelSupported: false,
        artifactMode: "authenticated-bytes",
        observeAdmittedAfterExpiry: true,
      };
    }
    async prepareContext(input: {
      registrationId: string;
      sourceContextId: string;
    }): Promise<LocalDramaR1PreparedContext> {
      this.calls.prepare += 1;
      return {
        contextId: `ctx_${input.registrationId}`,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        snapshotHash: "b".repeat(64),
        allowedOperations: ["video", "compose"],
      };
    }
    async createRequest(input: {
      contextId: string;
      requestId: string;
      operation: "video" | "compose";
    }): Promise<LocalDramaR1Job> {
      this.calls.create += 1;
      this.createCalls.push({
        requestId: input.requestId,
        operation: input.operation,
      });
      return this.job(input, "running");
    }
    async queryRequest(input: {
      contextId: string;
      requestId: string;
    }): Promise<LocalDramaR1Job> {
      this.calls.query += 1;
      return this.job(
        {
          contextId: input.contextId,
          requestId: input.requestId,
          operation: input.requestId.startsWith("lmcreq_") ? "compose" : "video",
        },
        "succeeded",
      );
    }
    async getArtifact(input: {
      contextId: string;
      requestId: string;
    }): Promise<LocalDramaR1ArtifactResponse> {
      this.calls.artifact += 1;
      const compose = input.requestId.startsWith("lmcreq_");
      return {
        job: this.job(
          {
            contextId: input.contextId,
            requestId: input.requestId,
            operation: compose ? "compose" : "video",
          },
          "succeeded",
        ),
        projectId: String(SERVICE_PROJECT),
        productionId: "prod-svc",
        shotId: compose ? null : "shot-svc",
        artifact: this.metadataFor(input.requestId),
      };
    }
    async downloadContent(input: {
      contextId: string;
      requestId: string;
      metadata: LocalDramaR1ArtifactMetadata;
      range?: LocalDramaR1Range;
    }): Promise<LocalDramaR1VerifiedContent> {
      this.calls.download += 1;
      const bytes = this.bytesFor(input.requestId);
      return {
        bytes,
        sha256: input.metadata.sha256,
        etagSha256: input.metadata.sha256,
        mime: "video/mp4",
        totalBytes: bytes.byteLength,
        partial: false,
        status: 200,
      };
    }
  }

  /**
   * Explicit server-only per-shot binding for the single authorized shot. It
   * names the exact host shot identity the fake artifact response must carry.
   */
  const perShotResolver: ParkComfyPerShotBindingResolver = {
    async resolve() {
      return {
        outcome: "ready" as const,
        binding: {
          registrationId: "reg_video",
          sourceContextId: "src_video",
          hostProjectId: String(SERVICE_PROJECT),
          hostProductionId: "prod-svc",
          hostShotId: "shot-svc",
        },
      };
    },
  };
  /** Explicit compose-input verifier: the frozen factory snapshot is missing. */
  const composeVerifier: ParkComfyComposeInputVerifier = {
    async verify() {
      return { outcome: "ready" as const };
    },
  };

  function makeService(options: {
    repository: ParkComfyRunRepository;
    port: FakePort;
    adoption?: boolean;
    capability?: () => LocalMiniDramaParkComfyCapability;
  }): InstanceType<typeof LocalMiniDramaParkComfyService> {
    return new LocalMiniDramaParkComfyService({
      repository: options.repository,
      authority: serviceAuthority,
      port: options.port,
      recipe: { id: "purchased-local-drama", version: "1", available: true },
      bindings: {
        video: { registrationId: "reg_video", sourceContextId: "src_video" },
        compose: {
          registrationId: "reg_compose",
          sourceContextId: "src_compose",
          host: {
            hostProjectId: String(SERVICE_PROJECT),
            hostProductionId: "prod-svc",
            hostShotId: null,
          },
        },
      },
      perShotBindings: perShotResolver,
      composeVerifier,
      ...(options.adoption === false
        ? {}
        : { artifactAdoption: createLocalProjectAssetAdopter() }),
      ...(options.capability === undefined
        ? {}
        : { capability: options.capability }),
      now: () => Date.parse("2026-11-21T00:00:00.000Z"),
    });
  }

  const runFile = path.join(testRoot, "service-runs.json");
  const servicePort = new FakePort();
  const service = makeService({
    repository: new FileParkComfyRunRepository(runFile),
    port: servicePort,
  });
  const startResult = await service.start({
    projectId: SERVICE_PROJECT,
    idempotencyKey: "idem-adoption-service",
  });
  assert.equal(startResult.ok, true, JSON.stringify(startResult));
  if (!startResult.ok) throw new Error("unreachable");
  const startedRun = startResult.data;
  assert.equal(startedRun.shots.length, 1);
  assert.equal(startedRun.shots[0]!.artifactState, "adopted");
  assert.ok(startedRun.shots[0]!.artifact?.adoptedAssetId);
  assert.equal(
    startedRun.shots[0]!.artifact?.playbackUrl,
    `/api/localminidrama/projects/${SERVICE_PROJECT}/assets/${startedRun.shots[0]!.artifact?.adoptedAssetId}/content`,
  );
  assert.equal(
    startedRun.shots[0]!.artifact?.downloadUrl,
    startedRun.shots[0]!.artifact?.playbackUrl,
  );
  assert.equal((await listProjectAssets(SERVICE_PROJECT)).total, 1);
  const serviceRunId = startedRun.runId;
  const serviceAssetId = startedRun.shots[0]!.artifact!.adoptedAssetId!;

  // Composition adoption uses the same adopter with `shotId: null` and gains
  // its own controlled URL only after adoption.
  const composeResult = await service.compose(serviceRunId);
  assert.equal(composeResult.ok, true, JSON.stringify(composeResult));
  if (!composeResult.ok) throw new Error("unreachable");
  assert.equal(composeResult.data.composition.state, "succeeded");
  assert.equal(composeResult.data.composition.artifact.adopted, true);
  const compositionMetadata = composeResult.data.composition.artifact.metadata;
  assert.ok(compositionMetadata);
  const compositionAssetId = compositionMetadata!.adoptedAssetId!;
  assert.ok(compositionAssetId);
  assert.equal(
    compositionMetadata!.playbackUrl,
    `/api/localminidrama/projects/${SERVICE_PROJECT}/assets/${compositionAssetId}/content`,
  );
  assert.equal(
    compositionMetadata!.downloadUrl,
    compositionMetadata!.playbackUrl,
  );
  const compositionAsset = await getProjectAsset(
    SERVICE_PROJECT,
    compositionAssetId,
  );
  assert.ok(compositionAsset);
  assert.equal(compositionAsset!.provenance.source, "aistory-park-comfy");
  if (compositionAsset!.provenance.source !== "aistory-park-comfy") {
    throw new Error("unreachable");
  }
  assert.equal(compositionAsset!.provenance.shotId, null);
  assert.equal((await listProjectAssets(SERVICE_PROJECT)).total, 2);

  // The persisted run stores the safe adopted asset id only after adoption.
  const persistedRepository = new FileParkComfyRunRepository(runFile);
  await persistedRepository.open();
  const persistedRun = persistedRepository.read().runs[serviceRunId]!;
  assert.equal(
    persistedRun.shots[0]!.artifact.projectAssetId,
    serviceAssetId,
  );
  assert.equal(
    persistedRun.composition.artifact.projectAssetId,
    compositionAssetId,
  );
  // The exact expected host identity is persisted server-side (never public)
  // so restart/response-loss verification never trusts a fresh response.
  assert.equal(persistedRun.shots[0]!.hostBinding?.hostProjectId, String(SERVICE_PROJECT));
  assert.equal(persistedRun.shots[0]!.hostBinding?.hostProductionId, "prod-svc");
  assert.equal(persistedRun.shots[0]!.hostBinding?.hostShotId, "shot-svc");
  assert.equal(
    persistedRun.composition.hostBinding?.hostProjectId,
    String(SERVICE_PROJECT),
  );
  assert.equal(
    persistedRun.composition.hostBinding?.hostProductionId,
    "prod-svc",
  );
  const projected = toPublicRunDto(persistedRun);
  assert.equal(
    projected.shots[0]!.artifact?.playbackUrl,
    `/api/localminidrama/projects/${SERVICE_PROJECT}/assets/${serviceAssetId}/content`,
  );
  assert.equal(
    projected.shots[0]!.artifact?.downloadUrl,
    projected.shots[0]!.artifact?.playbackUrl,
  );
  assert.equal(
    projected.composition.artifact.metadata?.playbackUrl,
    `/api/localminidrama/projects/${SERVICE_PROJECT}/assets/${compositionAssetId}/content`,
  );

  // Restart with the same durable run file: same asset and same URL, no second
  // adoption and no provider resubmission.
  const restartPort = new FakePort();
  const restartedService = makeService({
    repository: new FileParkComfyRunRepository(runFile),
    port: restartPort,
  });
  const restartedRun = await restartedService.getRun(serviceRunId);
  assert.equal(restartedRun.ok, true);
  if (!restartedRun.ok) throw new Error("unreachable");
  assert.equal(
    restartedRun.data.shots[0]!.artifact?.adoptedAssetId,
    serviceAssetId,
  );
  assert.equal(
    restartedRun.data.shots[0]!.artifact?.playbackUrl,
    startedRun.shots[0]!.artifact?.playbackUrl,
  );
  assert.equal(
    restartedRun.data.composition.artifact.metadata?.playbackUrl,
    composeResult.data.composition.artifact.metadata?.playbackUrl,
  );
  assert.equal(restartPort.createCalls.length, 0);
  assert.equal((await listProjectAssets(SERVICE_PROJECT)).total, 2);

  const publicDto = JSON.stringify(restartedRun.data);
  for (const secret of [
    PROVIDER_HOST,
    PROVIDER_ASSET_ID,
    "ctx_",
    "provider-svc-asset",
    FILESYSTEM_MARKER,
    process.cwd(),
  ]) {
    assert.equal(publicDto.includes(secret), false, `DTO leaked ${secret}`);
  }
  assert.equal(publicDto.includes("playbackUrl"), true);
  for (const serverOnly of [
    "hostBinding",
    "hostProjectId",
    "hostProductionId",
    "hostShotId",
    "sourceContextId",
    "registrationId",
  ]) {
    assert.equal(
      publicDto.includes(serverOnly),
      false,
      `DTO leaked ${serverOnly}`,
    );
  }
  check("service-adoption-dto-controlled-url-and-restart-reconciliation");

  // 9. Before adoption the public DTO has no adopted id and no controlled URL.
  const noAdoptionPort = new FakePort();
  const noAdoptionService = makeService({
    repository: new InMemoryParkComfyRunRepository(),
    port: noAdoptionPort,
    adoption: false,
  });
  const noAdoptionStart = await noAdoptionService.start({
    projectId: SERVICE_PROJECT,
    idempotencyKey: "idem-no-adoption-dto",
  });
  assert.equal(noAdoptionStart.ok, true);
  if (!noAdoptionStart.ok) throw new Error("unreachable");
  const verifiedShot = noAdoptionStart.data.shots[0]!;
  assert.equal(verifiedShot.artifactState, "verified");
  assert.equal(verifiedShot.artifact?.adopted, false);
  assert.equal(verifiedShot.artifact?.adoptedAssetId, undefined);
  assert.equal(verifiedShot.artifact?.playbackUrl, undefined);
  assert.equal(verifiedShot.artifact?.downloadUrl, undefined);
  assert.ok(
    verifiedShot.blockers.some(
      (blocker) => blocker.code === "artifact_adoption_not_configured",
    ),
  );
  check("no-controlled-url-before-adoption");

  // 10. Unknown/cancel honesty and absent host/workflow/import stays blocked.
  const defaultCapability = resolveLocalMiniDramaParkComfyCapabilityFromEnv({});
  assert.equal(defaultCapability.available, false);
  assert.equal(defaultCapability.cancelSupported, false);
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

  assert.ok(resolveParkComfyArtifactAdopterFromEnv({}));
  assert.equal(
    resolveParkComfyArtifactAdopterFromEnv({ NODE_ENV: "production" }),
    undefined,
  );
  assert.equal(
    resolveParkComfyArtifactAdopterFromEnv({
      AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION: "disabled",
    }),
    undefined,
  );
  assert.equal(
    resolveParkComfyArtifactAdopterFromEnv({
      AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION: "unknown_mode",
    }),
    undefined,
  );
  assert.equal(
    resolveParkComfyArtifactAdopterFromEnv({
      AISTORY_PROJECT_ASSET_DIR: "relative/assets",
    }),
    undefined,
  );
  check("absent-host-workflow-import-blocked-and-adopter-env-fail-closed");

  // 11. UI/DTO contract: real player/download only after adoption, LMD final
  // step CTA opens park-comfy, and cancel wording stays honest.
  const panelSource = await readFile(
    path.join(process.cwd(), "components", "ParkComfyProductionPanel.tsx"),
    "utf8",
  );
  assert.match(panelSource, /<video/);
  assert.match(panelSource, /download/);
  assert.match(panelSource, /playbackUrl/);
  assert.match(panelSource, /!artifact\.adopted \|\| !artifact\.playbackUrl/);
  assert.equal(/https?:\/\//.test(panelSource), false);
  assert.match(panelSource, /下载已采用视频/);
  assert.match(panelSource, /尚未采用到 ProjectAsset/);
  assert.match(panelSource, /cancelSupported=false/);
  assert.match(panelSource, /不会报告为已取消/);
  assert.equal(/action:\s*"cancel"/.test(panelSource), false);
  assert.equal(/取消该镜头/.test(panelSource), false);

  const studioSource = await readFile(
    path.join(process.cwd(), "components", "LocalMiniDramaStudio.tsx"),
    "utf8",
  );
  assert.match(studioSource, /本地 ComfyUI 渲染/);
  assert.match(
    studioSource,
    /onOpenWorkspace\(created\.drama\.id, "park-comfy"\)/,
  );
  assert.match(studioSource, /onOpenWorkspace\(drama\.id, "park-comfy"\)/);

  const shellSource = await readFile(
    path.join(process.cwd(), "components", "CreatorStudioShell.tsx"),
    "utf8",
  );
  assert.match(shellSource, /destination === "park-comfy"/);
  assert.match(shellSource, /"park-comfy-production"/);
  check("ui-player-download-lmd-final-step-cta-cancel-wording");

  const uniqueChecks = [...new Set(checks)];
  console.log(`PASS park-comfy ProjectAsset adoption: ${uniqueChecks.length} checks`);
  console.log(`checks: ${uniqueChecks.join(", ")}`);
} finally {
  await rm(testRoot, { recursive: true, force: true });
}
