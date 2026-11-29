/**
 * Focused zero-network proof for the server-authored donor trusted plan and the
 * owner-gated local reference upload. No factory host, GPU, video or compose
 * request is made: the global fetch below fails closed if anything tries.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";

const testRoot = path.resolve(
  process.cwd(),
  `.test-park-comfy-trusted-plan-${process.pid}-${Date.now()}`,
);
assert.equal(testRoot.startsWith(path.resolve(process.cwd()) + path.sep), true);
process.env.AISTORY_CACHE_DIR = path.join(testRoot, "cache");
process.env.AISTORY_PROJECT_ASSET_DIR = path.join(testRoot, "assets");
await mkdir(testRoot, { recursive: true });

const realFetch = globalThis.fetch;
let hostCalls = 0;
globalThis.fetch = (async () => {
  hostCalls += 1;
  throw new Error("unexpected factory/host call");
}) as typeof fetch;

const {
  normalizeParkComfyDonorSnapshot,
  donorSnapshotScript,
  deriveParkComfyDonorPlanRequestId,
} = await import("../lib/localminidrama/park-comfy/donorSnapshot");
const {
  buildParkComfyDonorImportPlan,
  buildParkComfyDonorImportBundle,
  createParkComfyDonorPlanAuthority,
  previewParkComfyDonorShots,
} = await import("../lib/localminidrama/park-comfy/donorPlan");
const { FileParkComfyProvisionStore } = await import(
  "../lib/localminidrama/park-comfy/projectProvision"
);
const { InMemoryParkComfyRunRepository } = await import(
  "../lib/localminidrama/park-comfy/repository"
);
const { parseLocalDramaProjectResponse } = await import(
  "../lib/localminidrama/park-comfy/localDramaProjects"
);
const { uploadLocalDramaReference } = await import(
  "../lib/localminidrama/park-comfy/referenceUpload"
);
const { ParkComfyRemoteRuntimeController } = await import(
  "../lib/localminidrama/park-comfy/remoteRuntime"
);
const projectAssetsRoute = await import(
  "../lib/localminidrama/projectAssetsRoute"
);
const importsRoute = await import(
  "../lib/localminidrama/park-comfy/importsRoute"
);
const reviewsRoute = await import(
  "../lib/localminidrama/park-comfy/reviewsRoute"
);
const {
  saveProjectAssetIfAbsentStrict,
  listProjectAssets,
} = await import("../lib/project-assets/repository");
const { createSyntheticOwnerFixture, syntheticRequireUser, syntheticAiUserAuth, syntheticRejectingRequireUser } = await import(
  "./fixtures/localminidrama-owner-fixtures"
);
const { resolveLocalReferenceHead, LOCAL_REFERENCE_PROVENANCE_SOURCE } =
  await import("../lib/project-assets/localReference");
type ProjectAsset = import("../lib/project-assets/types").ProjectAsset;

const checks: string[] = [];
function check(name: string): void {
  checks.push(name);
}

const PROJECT_ID = 7;
const OTHER_PROJECT_ID = 8;
const AT = "2026-01-01T00:00:00.000Z";

function donorDrama(updatedAt = AT, extra: Record<string, unknown> = {}) {
  return {
    id: PROJECT_ID,
    updated_at: updatedAt,
    // Forbidden keys are present on purpose: they must never be hashed,
    // exported or allowed to influence the revision.
    local_path: "/home/owner/secret.png",
    image_url: "https://example.invalid/a.png",
    video_url: "https://example.invalid/a.mp4",
    owner_key: "f".repeat(64),
    provider_id: "provider-secret",
    episodes: [
      {
        id: 21,
        episode_number: 2,
        updated_at: updatedAt,
        provider_id: "provider-episode",
        storyboards: [
          {
            id: 102,
            episode_id: 21,
            storyboard_number: 1,
            title: "second episode shot",
            updated_at: updatedAt,
            dialogue: "第二集对白",
            action: "第二集动作",
            asset_id: "asset-secret-102",
            reference_asset_ids: ["asset-secret-102"],
          },
        ],
      },
      {
        id: 11,
        episode_number: 1,
        updated_at: updatedAt,
        storyboards: [
          {
            id: 101,
            episode_id: 11,
            storyboard_number: 2,
            title: "first episode second",
            updated_at: updatedAt,
            dialogue: "第一集第二镜对白",
            action: "第一集第二镜动作",
            image_prompt: "first episode second image prompt",
            video_prompt: "first episode second video prompt",
            universal_segment: "universal segment two",
            shot_type: "medium",
            camera_angle: "eye-level",
            camera_movement: "pan",
            lighting: "warm",
            depth: "shallow",
            creation_mode: "manual",
            local_path: "/home/owner/secret-101.png",
            image_url: "https://example.invalid/101.png",
          },
          {
            id: 100,
            episode_id: 11,
            storyboard_number: 1,
            title: "first episode first",
            updated_at: updatedAt,
            dialogue: "第一集第一镜对白",
            action: "第一集第一镜动作",
            narration: "第一集第一镜旁白",
            result: "第一集第一镜结果",
            location: "classroom",
            time: "dusk",
            duration: "8s",
            reference_asset_ids: ["asset-secret-100"],
          },
        ],
      },
    ],
    ...extra,
  };
}

function pngBytes(seed = 1): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, seed, 0, 0, 0, 1, 2, 3, 4,
  ]);
}
function jpegBytes(seed = 2): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, seed, 1, 2, 3]);
}
function webpBytes(seed = 3): Uint8Array {
  return new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 8, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, seed, 9, 9, 9,
  ]);
}

function formFor(sourceShotId: string, bytes: Uint8Array, mime: string, name = "ref.bin") {
  const form = new FormData();
  form.append("sourceShotId", sourceShotId);
  form.append("file", new File([bytes], name, { type: mime }));
  return form;
}

const fixture = await createSyntheticOwnerFixture({
  file: path.join(testRoot, "owners.json"),
  projectIds: [PROJECT_ID, OTHER_PROJECT_ID],
});
const binding = await fixture.registry.findByProjectId(PROJECT_ID);
assert.ok(binding);
const evid = { identity: fixture.identity, binding };
const donorReads: Array<number> = [];
let currentDonor = donorDrama();
const readDrama = async (projectId: number) => {
  donorReads.push(projectId);
  if (projectId === PROJECT_ID) return currentDonor;
  return { ...donorDrama(), id: OTHER_PROJECT_ID };
};

async function upload(
  sourceShotId: string,
  bytes: Uint8Array,
  mime: string,
): Promise<Awaited<ReturnType<typeof uploadLocalDramaReference>>> {
  return uploadLocalDramaReference({
    projectId: PROJECT_ID,
    form: formFor(sourceShotId, bytes, mime),
    dependencies: { readDrama },
  });
}

// 1) Strict normalization: stable episode/storyboard order + deterministic ids.
const snapshot = normalizeParkComfyDonorSnapshot(donorDrama(), PROJECT_ID);
assert.deepEqual(
  snapshot.shots.map((shot) => shot.sourceShotId),
  ["shot-e11-s100", "shot-e11-s101", "shot-e21-s102"],
);
assert.deepEqual(
  snapshot.shots.map((shot) => shot.episodeNumber),
  [1, 1, 2],
);
assert.equal(snapshot.revision.length, 64);
assert.equal(
  normalizeParkComfyDonorSnapshot(donorDrama(), PROJECT_ID).revision,
  snapshot.revision,
);
assert.notEqual(
  normalizeParkComfyDonorSnapshot(donorDrama("2026-01-02T00:00:00.000Z"), PROJECT_ID)
    .revision,
  snapshot.revision,
);
const scriptSource = donorSnapshotScript(snapshot);
const script = JSON.parse(scriptSource) as {
  title: string;
  role_list: unknown[];
  storyboard_list: Array<{
    id: string;
    scene: string;
    roles: string[];
    action: string;
    dialogue: string;
    emotion: string;
    camera: string;
    duration: number;
    continuity: string;
  }>;
  episodes: Array<{
    storyboards: Array<{ id: number } & Record<string, unknown>>;
  }>;
};
assert.deepEqual(
  script.storyboard_list.map((item) => item.id),
  snapshot.shots.map((shot) => shot.sourceShotId),
);
assert.equal(script.title.length > 0, true);
assert.deepEqual(script.role_list, []);
for (const shot of script.storyboard_list) {
  assert.equal(shot.scene.length > 0, true);
  assert.deepEqual(shot.roles, []);
  assert.equal(shot.action.length > 0, true);
  assert.equal(typeof shot.dialogue, "string");
  assert.equal(shot.emotion.length > 0, true);
  assert.equal(shot.camera.length > 0, true);
  assert.equal(Number.isFinite(shot.duration) && shot.duration > 0, true);
  assert.equal(shot.continuity, "independent");
}
assert.equal(script.storyboard_list[0]?.duration, 8);
// The factory script now carries the actual normalized story content needed
// for a real import, not only ids/order.
const storyboardsById = new Map(
  script.episodes.flatMap((episode) =>
    episode.storyboards.map((storyboard) => [storyboard.id, storyboard] as const),
  ),
);
assert.equal(storyboardsById.get(100)?.dialogue, "第一集第一镜对白");
assert.equal(storyboardsById.get(100)?.action, "第一集第一镜动作");
assert.equal(storyboardsById.get(100)?.narration, "第一集第一镜旁白");
assert.equal(storyboardsById.get(101)?.image_prompt, "first episode second image prompt");
assert.equal(storyboardsById.get(101)?.universal_segment, "universal segment two");
assert.equal(storyboardsById.get(101)?.shot_type, "medium");
// Forbidden keys and arbitrary donor extras are never emitted.
for (const forbidden of [
  "local_path",
  "image_url",
  "video_url",
  "asset_id",
  "reference_asset_ids",
  "owner_key",
  "provider_id",
  "https://",
  "/home/owner",
  "asset-secret",
  "provider-secret",
]) {
  assert.equal(scriptSource.includes(forbidden), false, `script leaked ${forbidden}`);
}
// Forbidden/arbitrary keys never influence the revision either.
const stripped = donorDrama();
const strip = (record: Record<string, unknown>): void => {
  for (const key of [
    "local_path",
    "image_url",
    "video_url",
    "asset_id",
    "reference_asset_ids",
    "owner_key",
    "provider_id",
  ]) {
    delete record[key];
  }
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) value.forEach((item) => strip(item as Record<string, unknown>));
    else if (value !== null && typeof value === "object") strip(value as Record<string, unknown>);
  }
};
strip(stripped as unknown as Record<string, unknown>);
assert.equal(
  normalizeParkComfyDonorSnapshot(stripped, PROJECT_ID).revision,
  snapshot.revision,
  "forbidden keys must not affect the revision",
);
// Parent counterexample: changing dialogue/action without touching timestamps
// must change the revision, the request and the script.
const dialogueMutated = structuredClone(donorDrama());
dialogueMutated.episodes[1]!.storyboards[0]!.dialogue = "被修改的对白";
const actionMutated = structuredClone(donorDrama());
actionMutated.episodes[1]!.storyboards[0]!.action = "被修改的动作";
for (const [label, mutated] of [
  ["dialogue", dialogueMutated],
  ["action", actionMutated],
] as const) {
  const mutatedSnapshot = normalizeParkComfyDonorSnapshot(mutated, PROJECT_ID);
  assert.notEqual(
    mutatedSnapshot.revision,
    snapshot.revision,
    `${label} change must change the revision`,
  );
  assert.notEqual(
    deriveParkComfyDonorPlanRequestId({
      projectId: PROJECT_ID,
      evidence: evid,
      snapshotRevision: mutatedSnapshot.revision,
      references: snapshot.shots.map((shot) => ({
        sourceShotId: shot.sourceShotId,
        referenceProjectAssetId: "a",
        expectedSha256: "b".repeat(64),
      })),
    }),
    deriveParkComfyDonorPlanRequestId({
      projectId: PROJECT_ID,
      evidence: evid,
      snapshotRevision: snapshot.revision,
      references: snapshot.shots.map((shot) => ({
        sourceShotId: shot.sourceShotId,
        referenceProjectAssetId: "a",
        expectedSha256: "b".repeat(64),
      })),
    }),
    `${label} change must change the plan request id`,
  );
  assert.notEqual(
    donorSnapshotScript(mutatedSnapshot),
    scriptSource,
    `${label} change must change the factory script`,
  );
}
check("donor-normalization-order-ids-revision-script-content");

for (const [label, mutate] of [
  ["duplicate-episode", () => {
    const drama = donorDrama();
    drama.episodes[1]!.id = 21;
    return drama;
  }],
  ["duplicate-storyboard", () => {
    const drama = donorDrama();
    drama.episodes[0]!.storyboards[0]!.id = 100;
    return drama;
  }],
  ["zero-id", () => {
    const drama = donorDrama();
    drama.episodes[0]!.id = 0;
    return drama;
  }],
  ["no-storyboards", () => ({ id: PROJECT_ID, episodes: [{ id: 1, episode_number: 1, storyboards: [] }] })],
  ["wrong-project", () => ({ ...donorDrama(), id: 9 })],
] as const) {
  assert.throws(
    () => normalizeParkComfyDonorSnapshot(mutate(), PROJECT_ID),
    /LocalMiniDrama donor/,
    label,
  );
}
check("donor-strict-rejections");

// 2) Deterministic request identity from evidence + snapshot + references.
const references = snapshot.shots.map((shot, index) => ({
  sourceShotId: shot.sourceShotId,
  referenceProjectAssetId: `asset-${index}`,
  expectedSha256: "a".repeat(64),
}));
const requestId = deriveParkComfyDonorPlanRequestId({
  projectId: PROJECT_ID,
  evidence: evid,
  snapshotRevision: snapshot.revision,
  references,
});
assert.match(requestId, /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/);
assert.equal(
  deriveParkComfyDonorPlanRequestId({
    projectId: PROJECT_ID,
    evidence: evid,
    snapshotRevision: snapshot.revision,
    references,
  }),
  requestId,
);
assert.notEqual(
  deriveParkComfyDonorPlanRequestId({
    projectId: PROJECT_ID,
    evidence: evid,
    snapshotRevision: "b".repeat(64),
    references,
  }),
  requestId,
);
check("deterministic-plan-request-identity");

// 3) Missing references fail closed before any factory request.
await assert.rejects(
  buildParkComfyDonorImportPlan({ projectId: PROJECT_ID, evidence: evid, readDrama }),
  /参考图/,
);
assert.equal(hostCalls, 0);
check("missing-reference-fails-closed-zero-host");

// 4) Upload three mixed format references, then build the plan.
const uploads = [
  await upload("shot-e11-s100", pngBytes(), "image/png"),
  await upload("shot-e11-s101", jpegBytes(), "image/jpeg"),
  await upload("shot-e21-s102", webpBytes(), "image/webp"),
];
assert.deepEqual(
  uploads.map((item) => [item.sourceShotId, item.referenceState, item.confirmationRequired]),
  [
    ["shot-e11-s100", "ready", true],
    ["shot-e11-s101", "ready", true],
    ["shot-e21-s102", "ready", true],
  ],
  "local uploads stay needs_confirmation",
);
const replay = await upload("shot-e11-s100", pngBytes(), "image/png");
assert.equal(replay.created, false, "identical bytes replay the same asset");
check("upload-replay-same-asset");

const plan = await buildParkComfyDonorImportPlan({
  projectId: PROJECT_ID,
  evidence: evid,
  readDrama,
});
assert.equal(plan.schemaVersion, 1);
assert.equal(plan.projectId, PROJECT_ID);
assert.equal(plan.externalProjectId, `lmd-${PROJECT_ID}`);
assert.equal(plan.shots.length, 3);
assert.deepEqual(
  plan.shots.map((shot) => shot.sourceShotId),
  ["shot-e11-s100", "shot-e11-s101", "shot-e21-s102"],
);
assert.equal(
  plan.requestId,
  deriveParkComfyDonorPlanRequestId({
    projectId: PROJECT_ID,
    evidence: evid,
    snapshotRevision: plan.sourceRevision,
    references: plan.shots,
  }),
);
assert.equal(hostCalls, 0);
check("three-shot-mixed-upload-to-plan-zero-host");

// 4b) Parent counterexample: replacing a wrong local file immutably supersedes
// the unique current head, yields a new plan request id and no duplicate
// blocker, while the old bytes still replay their original asset.
const planAAuthority = createParkComfyDonorPlanAuthority({
  projectId: PROJECT_ID,
  evidence: evid,
  plan,
  readDrama,
  loadProjectContext: async (projectId: number) => ({
    state: "ready" as const,
    project: {
      id: projectId,
      title: "trusted plan fixture",
      status: "draft",
      genre: "interactive",
      style: "cinematic",
      episodeCount: 2,
      updatedAt: AT,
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
    lastUpdatedAt: AT,
    warnings: [],
    checkedAt: AT,
  }),
});
const planAReady = await planAAuthority.resolve({ projectId: PROJECT_ID });
assert.equal(planAReady.outcome, "ready");
const replaced = await upload("shot-e11-s100", jpegBytes(9), "image/jpeg");
assert.equal(replaced.created, true, "different bytes create a replacement");
assert.equal(replaced.sourceShotId, "shot-e11-s100");
// The old plan-A asset is immutable and still present; the current active
// reference chain head is now reference B, so plan A's authority must fail.
assert.equal(
  (await listProjectAssets(PROJECT_ID)).items.some(
    (asset) => asset.id === plan.shots[0]!.referenceProjectAssetId,
  ),
  true,
  "the old immutable reference still exists",
);
const replacedAuthority = await planAAuthority.resolve({
  projectId: PROJECT_ID,
});
assert.equal(replacedAuthority.outcome, "unavailable");
if (replacedAuthority.outcome === "unavailable") {
  assert.equal(
    replacedAuthority.blockers[0]?.code,
    "reference_asset_unavailable",
  );
}
assert.equal(hostCalls, 0);
const replacedPlan = await buildParkComfyDonorImportPlan({
  projectId: PROJECT_ID,
  evidence: evid,
  readDrama,
});
assert.notEqual(
  replacedPlan.requestId,
  plan.requestId,
  "replacement reference must change the plan request id",
);
assert.equal(replacedPlan.shots.length, 3);
const replacedHead = await previewParkComfyDonorShots({ projectId: PROJECT_ID, readDrama });
assert.deepEqual(
  replacedHead.shots.map((shot) => shot.referenceState),
  ["ready", "ready", "ready"],
  "single unique chain head never creates a duplicate blocker",
);
assert.equal(hostCalls, 0);
check("reference-replacement-new-request-no-duplicate-zero-host");

// 5) Safe read-only preview contains no path/token/owner/host/script text.
currentDonor = donorDrama();
const preview = await previewParkComfyDonorShots({ projectId: PROJECT_ID, readDrama });
assert.deepEqual(
  preview.shots.map((shot) => shot.referenceState),
  ["ready", "ready", "ready"],
);
const previewJson = JSON.stringify(preview);
for (const forbidden of [
  "http://",
  "/api/aistory-cache",
  fixture.identity.ownerKey,
  fixture.identity.reviewerSubject,
  "storyboard_list",
]) {
  assert.equal(previewJson.includes(forbidden), false, `preview leaked ${forbidden}`);
}
assert.equal(previewJson.includes(".png"), false);
check("safe-preview-dto");

// 6) Donor snapshot change invalidates the old reference binding.
currentDonor = donorDrama("2026-02-02T00:00:00.000Z");
const stalePreview = await previewParkComfyDonorShots({ projectId: PROJECT_ID, readDrama });
assert.deepEqual(
  stalePreview.shots.map((shot) => shot.referenceState),
  ["stale", "stale", "stale"],
);
await assert.rejects(
  buildParkComfyDonorImportPlan({ projectId: PROJECT_ID, evidence: evid, readDrama }),
  /旧的分镜快照/,
);
assert.equal(hostCalls, 0);
check("donor-change-stales-references-zero-host");

currentDonor = donorDrama("2026-02-02T00:00:00.000Z");
await upload("shot-e11-s100", pngBytes(), "image/png");
await upload("shot-e11-s101", jpegBytes(), "image/jpeg");
await upload("shot-e21-s102", webpBytes(), "image/webp");
const rebuilt = await buildParkComfyDonorImportPlan({
  projectId: PROJECT_ID,
  evidence: evid,
  readDrama,
});
assert.notEqual(rebuilt.requestId, plan.requestId);
assert.equal(rebuilt.shots.length, 3);
check("changed-reference-new-deterministic-request");

// 7) Duplicate current-revision references fail closed.
const duplicateBase = (await listProjectAssets(PROJECT_ID)).items[0]!;
await saveProjectAssetIfAbsentStrict({
  ...duplicateBase,
  id: "dup-asset-1",
  jobId: `${duplicateBase.jobId}-dup`,
});
await assert.rejects(
  buildParkComfyDonorImportPlan({ projectId: PROJECT_ID, evidence: evid, readDrama }),
  /多条当前修订/,
);
assert.equal(hostCalls, 0);
check("duplicate-reference-fails-closed-zero-host");

// 7b) Immutable replacement chain resolution: legacy root, fork, cycle,
// dangling/cross-scope supersession all fail closed as required.
function chainAsset(
  id: string,
  supersedesAssetId: string | null | undefined,
): ProjectAsset {
  const provenance: Record<string, unknown> = {
    source: LOCAL_REFERENCE_PROVENANCE_SOURCE,
    sourceShotId: "shot-e11-s100",
    donorSnapshotRevision: "c".repeat(64),
  };
  if (supersedesAssetId !== undefined) provenance.supersedesAssetId = supersedesAssetId;
  return { id, provenance } as unknown as ProjectAsset;
}
const legacyOnly = resolveLocalReferenceHead([chainAsset("legacy", undefined)]);
assert.equal(legacyOnly.ok, true);
if (!legacyOnly.ok) throw new Error("unreachable");
assert.equal(legacyOnly.head.id, "legacy", "legacy record is an unambiguous root");
const legacyChain = resolveLocalReferenceHead([
  chainAsset("legacy", undefined),
  chainAsset("child", "legacy"),
]);
assert.equal(legacyChain.ok, true);
if (!legacyChain.ok) throw new Error("unreachable");
assert.equal(legacyChain.head.id, "child");
for (const [label, assets] of [
  ["fork", [chainAsset("root", null), chainAsset("a", "root"), chainAsset("b", "root")]],
  ["cycle", [chainAsset("a", "b"), chainAsset("b", "a")]],
  ["dangling", [chainAsset("a", "missing")]],
  ["cross-scope", [chainAsset("a", "other-project-asset")]],
] as const) {
  assert.equal(resolveLocalReferenceHead(assets).ok, false, `${label} must fail closed`);
}
check("reference-chain-legacy-fork-cycle-dangling-fail-closed");

// 8) Foreign project/owner authority never reuses another project's assets.
const otherPlan = await buildParkComfyDonorImportPlan({
  projectId: OTHER_PROJECT_ID,
  evidence: {
    identity: fixture.identity,
    binding: (await fixture.registry.findByProjectId(OTHER_PROJECT_ID))!,
  },
  readDrama,
}).then(
  () => "built",
  (error: unknown) => (error instanceof Error && /参考图/.test(error.message) ? "rejected" : "other"),
);
assert.equal(otherPlan, "rejected");
await assert.rejects(
  buildParkComfyDonorImportPlan({
    projectId: PROJECT_ID,
    evidence: {
      identity: { ...fixture.identity, ownerKey: "c".repeat(64) },
      binding: binding!,
    },
    readDrama,
  }),
  /证据与所选项目不一致/,
);
check("wrong-project-owner-fail-closed");

// 9) Upload rejects magic mismatch, oversize, unknown fields and unknown shots.
await assert.rejects(
  upload("shot-e11-s100", jpegBytes(7), "image/png"),
  /MIME 与实际图片字节不一致/,
);
await assert.rejects(
  upload("shot-e11-s100", new Uint8Array([0, 1, 2, 3]), "image/png"),
  /PNG\/JPEG\/WebP/,
);
await assert.rejects(
  uploadLocalDramaReference({
    projectId: PROJECT_ID,
    form: formFor("shot-e11-s100", new Uint8Array(8 * 1024 * 1024 + 1), "image/png"),
    dependencies: { readDrama },
  }),
  /8 MiB/,
);
const unknownField = formFor("shot-e11-s100", pngBytes(), "image/png");
unknownField.append("approved", "true");
await assert.rejects(
  uploadLocalDramaReference({
    projectId: PROJECT_ID,
    form: unknownField,
    dependencies: { readDrama },
  }),
  /不支持的字段/,
);
const twoFiles = formFor("shot-e11-s100", pngBytes(), "image/png");
twoFiles.append("file", new File([pngBytes(2)], "x.png", { type: "image/png" }));
await assert.rejects(
  uploadLocalDramaReference({
    projectId: PROJECT_ID,
    form: twoFiles,
    dependencies: { readDrama },
  }),
  /只能包含一个文件/,
);
await assert.rejects(
  uploadLocalDramaReference({
    projectId: PROJECT_ID,
    form: formFor("shot-e99-s999", pngBytes(), "image/png"),
    dependencies: { readDrama },
  }),
  /当前 LocalMiniDrama 分镜/,
);
assert.equal(hostCalls, 0);
check("upload-strict-rejections-zero-host");

// 10) Owner-gated route mutation: loopback + exact owner only.
function routeRequest(form: FormData): Request {
  return new Request(
    `http://127.0.0.1:4200/api/localminidrama/projects/${PROJECT_ID}/assets`,
    {
      method: "POST",
      headers: {
        host: "127.0.0.1:4200",
        origin: "http://127.0.0.1:4200",
      },
      body: form,
    },
  );
}
const routeDeps = {
  requireUser: syntheticRequireUser(fixture.auth),
  registry: fixture.registry,
  uploadReference: (input: { projectId: number; form: FormData }) =>
    uploadLocalDramaReference({ ...input, dependencies: { readDrama } }),
};
currentDonor = donorDrama("2026-02-02T00:00:00.000Z");
const routeOk = await projectAssetsRoute.handleLocalMiniDramaProjectAssetsPost(
  routeRequest(formFor("shot-e11-s100", pngBytes(), "image/png")),
  String(PROJECT_ID),
  routeDeps,
);
assert.equal(routeOk.status, 200);
const routeOkBody = (await routeOk.json()) as { ok: boolean; data?: { confirmationRequired?: boolean } };
assert.equal(routeOkBody.ok, true);
assert.equal(routeOkBody.data?.confirmationRequired, true);
const routeText = JSON.stringify(routeOkBody);
for (const forbidden of ["/api/aistory-cache", "/.aistory-cache", fixture.identity.ownerKey]) {
  assert.equal(routeText.includes(forbidden), false);
}

const crossOrigin = new Request(
  `http://127.0.0.1:4200/api/localminidrama/projects/${PROJECT_ID}/assets`,
  {
    method: "POST",
    headers: { host: "127.0.0.1:4200", origin: "http://127.0.0.1:4999" },
    body: formFor("shot-e11-s100", pngBytes(), "image/png"),
  },
);
const routeForbidden = await projectAssetsRoute.handleLocalMiniDramaProjectAssetsPost(
  crossOrigin,
  String(PROJECT_ID),
  routeDeps,
);
assert.equal(routeForbidden.status, 403);

const wrongOwner = await projectAssetsRoute.handleLocalMiniDramaProjectAssetsPost(
  routeRequest(formFor("shot-e11-s100", pngBytes(), "image/png")),
  String(999),
  routeDeps,
);
assert.equal(wrongOwner.status, 404);
assert.equal(hostCalls, 0);
check("route-owner-loopback-and-safe-dto-zero-host");

// 10b) NO remote operator config: the owner-visible storyboard preview and each
// shot's ProjectAsset referenceState come only from the existing
// `getLocalMiniDramaDrama`/`listProjectAssets` readers. The preview must never
// read an operator config/host token, contact the factory host, import, review,
// register or start.
const PREVIEW_PROJECT_ID = 71;
const previewFixture = await createSyntheticOwnerFixture({
  file: path.join(testRoot, "preview-owners.json"),
  projectIds: [PREVIEW_PROJECT_ID],
});
const previewBinding = await previewFixture.registry.findByProjectId(
  PREVIEW_PROJECT_ID,
);
assert.ok(previewBinding);
const previewEvidence = {
  identity: previewFixture.identity,
  binding: previewBinding,
};
const previewReviewer = {
  issuer: "urn:aistory:reviewer:v1",
  subject: previewFixture.identity.reviewerSubject,
};
const previewDramaReads: number[] = [];
const previewReadDrama = async (projectId: number) => {
  previewDramaReads.push(projectId);
  if (projectId !== PREVIEW_PROJECT_ID) {
    throw new Error("unexpected preview project read");
  }
  return { ...donorDrama(), id: PREVIEW_PROJECT_ID };
};
let operatorConfigLoads = 0;
let trustedPlanLoads = 0;
const noConfigController = new ParkComfyRemoteRuntimeController({
  env: {},
  readDonorDrama: previewReadDrama,
  loadOperatorConfig: async () => {
    operatorConfigLoads += 1;
    throw new Error("no operator config may be read without a selector");
  },
  loadTrustedPlan: async () => {
    trustedPlanLoads += 1;
    throw new Error("no trusted plan may be read without a selector");
  },
});

const localPreviewStatus =
  await noConfigController.getPublicImportStatus(PREVIEW_PROJECT_ID);
assert.equal(localPreviewStatus.state, "not_started");
assert.equal(localPreviewStatus.configured, false);
assert.equal(localPreviewStatus.available, false);
assert.equal(localPreviewStatus.source, "donor_snapshot");
assert.equal(localPreviewStatus.shotCount, 3);
assert.deepEqual(
  localPreviewStatus.shots.map((shot) => shot.order),
  [1, 2, 3],
);
assert.deepEqual(
  localPreviewStatus.shots.map((shot) => shot.sourceShotId),
  ["shot-e11-s100", "shot-e11-s101", "shot-e21-s102"],
);
assert.deepEqual(
  localPreviewStatus.shots.map((shot) => shot.label),
  ["1. first episode first", "2. first episode second", "3. second episode shot"],
);
assert.deepEqual(
  localPreviewStatus.shots.map((shot) => shot.referenceState),
  ["missing", "missing", "missing"],
);
assert.match(localPreviewStatus.sourceRevisionLabel ?? "", /^donor-[0-9a-f]{12}$/);
assert.equal((localPreviewStatus.sourceRevisionHash ?? "").length, 64);
assert.ok(
  localPreviewStatus.blockers.some(
    (blocker) =>
      blocker.code === "trusted_source_import_not_configured" &&
      blocker.message.includes("可先把本地参考图上传到 AIstory"),
  ),
  "no-config blocker must say uploading to AIstory is possible first",
);
assert.ok(
  localPreviewStatus.blockers.some((blocker) =>
    blocker.message.includes("尚未导入工厂"),
  ),
);
assert.ok(
  localPreviewStatus.blockers.some(
    (blocker) => blocker.code === "trusted_import_reference_required",
  ),
);
const localPreviewJson = JSON.stringify(localPreviewStatus);
for (const forbidden of [
  fixture.identity.ownerKey,
  fixture.identity.reviewerSubject,
  previewFixture.identity.ownerKey,
  previewFixture.identity.reviewerSubject,
  "storyboard_list",
  "http://",
  "https://",
  "/home/owner",
  "asset-secret",
  "image_prompt",
]) {
  assert.equal(
    localPreviewJson.includes(forbidden),
    false,
    `no-config preview leaked ${forbidden}`,
  );
}
assert.equal(hostCalls, 0);
check("no-config-owner-preview-three-shots-honest-zero-host");

// No projectId never leaks a project list or any shot.
const unscopedStatus = await noConfigController.getPublicImportStatus();
assert.equal(unscopedStatus.state, "not_started");
assert.equal(unscopedStatus.configured, false);
assert.equal(unscopedStatus.available, false);
assert.equal(unscopedStatus.shotCount, 0);
assert.deepEqual(unscopedStatus.shots, []);
assert.equal(JSON.stringify(unscopedStatus).includes("shot-e"), false);

// An unreadable/foreign project never borrows another project's storyboard.
const unreadableProjectStatus = await noConfigController.getPublicImportStatus(
  PREVIEW_PROJECT_ID + 1000,
);
assert.equal(unreadableProjectStatus.configured, false);
assert.equal(unreadableProjectStatus.available, false);
assert.equal(unreadableProjectStatus.shotCount, 0);
assert.deepEqual(unreadableProjectStatus.shots, []);
assert.equal(hostCalls, 0);
// Drop the deliberate unreadable-project probe before asserting that every
// remaining preview read stayed on the owner-bound project.
previewDramaReads.length = 0;
check("no-config-no-project-and-unreadable-project-no-shot-leak");

// The import mutation, registration, review and start stay fail-closed.
const noConfigImport = await noConfigController.importSelectedProject(
  { projectId: PREVIEW_PROJECT_ID },
  previewEvidence,
);
assert.equal(noConfigImport.ok, false);
if (noConfigImport.ok) throw new Error("unreachable");
assert.equal(noConfigImport.status, 400);

const noConfigReview = await noConfigController.getReviewState(
  PREVIEW_PROJECT_ID,
  previewReviewer,
);
assert.equal(noConfigReview.configured, false);
assert.equal(noConfigReview.available, false);
assert.deepEqual(noConfigReview.shots, []);
const noConfigConfirm = await noConfigController.confirmReview({
  projectId: PREVIEW_PROJECT_ID,
  sourceShotId: "shot-e11-s100",
  reviewer: previewReviewer,
});
assert.equal(noConfigConfirm.ok, false);
if (noConfigConfirm.ok) throw new Error("unreachable");
assert.equal(noConfigConfirm.status, 409);
assert.equal(noConfigConfirm.code, "trusted_import_not_started");

const noConfigCapability = await noConfigController.getCapability();
assert.equal(noConfigCapability.available, false);
assert.equal(noConfigCapability.trustedImport.state, "not_configured");
assert.equal(
  noConfigCapability.trustedImport.blockers.some(
    (blocker) =>
      blocker.code === "trusted_import_needs_confirmation" ||
      blocker.code === "review_required",
  ),
  false,
);
const noConfigStart = await noConfigController.getService().start({
  projectId: PREVIEW_PROJECT_ID,
});
assert.equal(noConfigStart.ok, false);
if (noConfigStart.ok) throw new Error("unreachable");
assert.equal(noConfigStart.code, "provider_unavailable");

// Registration never becomes available merely because the preview is visible.
const noConfigProvisionController = new ParkComfyRemoteRuntimeController({
  env: {},
  readDonorDrama: previewReadDrama,
});
const noConfigProvision = await noConfigProvisionController.provisionSelectedProject(
  { projectId: PREVIEW_PROJECT_ID },
  previewEvidence,
);
assert.equal(noConfigProvision.projectStatus, "blocked");
assert.equal(hostCalls, 0);
assert.equal(operatorConfigLoads, 0, "preview must not read the operator config");
assert.equal(trustedPlanLoads, 0, "preview must not read the trusted import plan");
check("no-config-import-register-review-start-stay-fail-closed-zero-host");

// Route-level projection: only an eligible exact owner sees the preview.
function previewRouteRequest(
  pathname: string,
  init: { readonly method?: string; readonly body?: string } = {},
): Request {
  return new Request(`http://127.0.0.1:4200${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      host: "127.0.0.1:4200",
      ...(init.body === undefined
        ? {}
        : {
            origin: "http://127.0.0.1:4200",
            "content-type": "application/json",
          }),
    },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}
type PreviewRouteBody = {
  ok: boolean;
  data?: {
    state: string;
    configured: boolean;
    available: boolean;
    shotCount: number;
    shots: Array<{
      sourceShotId: string;
      order: number;
      label: string;
      referenceState: string;
    }>;
    blockers: Array<{ code: string; message: string }>;
  };
};
const previewRouteDeps = {
  requireUser: syntheticRequireUser(previewFixture.auth),
  registry: previewFixture.registry,
  controller: noConfigController,
};
const ownerRouteResponse = await importsRoute.handleParkComfyImportsGet(
  previewRouteRequest(
    `/api/localminidrama/park-comfy/imports?projectId=${PREVIEW_PROJECT_ID}`,
  ),
  previewRouteDeps,
);
assert.equal(ownerRouteResponse.status, 200);
const ownerRouteBody = (await ownerRouteResponse.json()) as PreviewRouteBody;
assert.equal(ownerRouteBody.ok, true);
assert.equal(ownerRouteBody.data?.state, "not_started");
assert.equal(ownerRouteBody.data?.configured, false);
assert.equal(ownerRouteBody.data?.available, false);
assert.equal(ownerRouteBody.data?.shotCount, 3);
assert.deepEqual(
  ownerRouteBody.data?.shots.map((shot) => shot.referenceState),
  ["missing", "missing", "missing"],
);

const unscopedRouteResponse = await importsRoute.handleParkComfyImportsGet(
  previewRouteRequest("/api/localminidrama/park-comfy/imports"),
  previewRouteDeps,
);
assert.equal(unscopedRouteResponse.status, 200);
const unscopedRouteBody =
  (await unscopedRouteResponse.json()) as PreviewRouteBody;
assert.equal(unscopedRouteBody.data?.shotCount, 0);
assert.deepEqual(unscopedRouteBody.data?.shots, []);

// Non-owner: a different eligible identity must never see this project.
const intruderResponse = await importsRoute.handleParkComfyImportsGet(
  previewRouteRequest(
    `/api/localminidrama/park-comfy/imports?projectId=${PREVIEW_PROJECT_ID}`,
  ),
  {
    requireUser: syntheticRequireUser(syntheticAiUserAuth("park-preview-intruder")),
    registry: previewFixture.registry,
    controller: noConfigController,
  },
);
assert.equal(intruderResponse.status, 404);
const intruderJson = JSON.stringify(await intruderResponse.json());
assert.equal(intruderJson.includes("shot-e"), false);
assert.equal(intruderJson.includes("shots"), false);

// Unauthenticated, invalid and unbound project ids stay 401/400/404.
const anonymousResponse = await importsRoute.handleParkComfyImportsGet(
  previewRouteRequest(
    `/api/localminidrama/park-comfy/imports?projectId=${PREVIEW_PROJECT_ID}`,
  ),
  {
    requireUser: syntheticRejectingRequireUser(401),
    registry: previewFixture.registry,
    controller: noConfigController,
  },
);
assert.equal(anonymousResponse.status, 401);
const invalidResponse = await importsRoute.handleParkComfyImportsGet(
  previewRouteRequest("/api/localminidrama/park-comfy/imports?projectId=abc"),
  previewRouteDeps,
);
assert.equal(invalidResponse.status, 400);
assert.equal(
  JSON.stringify(await invalidResponse.json()).includes("shot-e"),
  false,
);
const unboundResponse = await importsRoute.handleParkComfyImportsGet(
  previewRouteRequest("/api/localminidrama/park-comfy/imports?projectId=79"),
  previewRouteDeps,
);
assert.equal(unboundResponse.status, 404);
assert.equal(
  JSON.stringify(await unboundResponse.json()).includes("shot-e"),
  false,
);

// Import/review mutations keep their loopback + owner gate and stay rejected.
const noConfigImportRoute = await importsRoute.handleParkComfyImportsPost(
  previewRouteRequest("/api/localminidrama/park-comfy/imports", {
    method: "POST",
    body: JSON.stringify({ projectId: PREVIEW_PROJECT_ID }),
  }),
  previewRouteDeps,
);
assert.equal(noConfigImportRoute.status, 400);
const noConfigImportRouteBody = (await noConfigImportRoute.json()) as {
  ok: boolean;
};
assert.equal(noConfigImportRouteBody.ok, false);
const noConfigReviewRoute = await reviewsRoute.handleParkComfyReviewsPost(
  previewRouteRequest("/api/localminidrama/park-comfy/reviews", {
    method: "POST",
    body: JSON.stringify({
      projectId: PREVIEW_PROJECT_ID,
      sourceShotId: "shot-e11-s100",
    }),
  }),
  previewRouteDeps,
);
assert.equal(noConfigReviewRoute.status, 409);
const reviewStateRoute = await reviewsRoute.handleParkComfyReviewsGet(
  previewRouteRequest(
    `/api/localminidrama/park-comfy/reviews?projectId=${PREVIEW_PROJECT_ID}`,
  ),
  previewRouteDeps,
);
assert.equal(reviewStateRoute.status, 200);
const reviewStateRouteBody = (await reviewStateRoute.json()) as {
  ok: boolean;
  data: { configured: boolean; available: boolean; shots: unknown[] };
};
assert.equal(reviewStateRouteBody.data.configured, false);
assert.equal(reviewStateRouteBody.data.available, false);
assert.deepEqual(reviewStateRouteBody.data.shots, []);
assert.equal(hostCalls, 0);
check("no-config-route-owner-gating-and-mutations-fail-closed");

// A local owner upload flips exactly one shot to `ready`; nothing else changes.
await uploadLocalDramaReference({
  projectId: PREVIEW_PROJECT_ID,
  form: formFor("shot-e11-s101", jpegBytes(4), "image/jpeg"),
  dependencies: { readDrama: previewReadDrama },
});
const afterUploadStatus =
  await noConfigController.getPublicImportStatus(PREVIEW_PROJECT_ID);
assert.equal(afterUploadStatus.state, "not_started");
assert.equal(afterUploadStatus.configured, false);
assert.equal(afterUploadStatus.available, false);
assert.equal(afterUploadStatus.shotCount, 3);
assert.deepEqual(
  afterUploadStatus.shots.map((shot) => shot.referenceState),
  ["missing", "ready", "missing"],
);
const afterUploadRoute = await importsRoute.handleParkComfyImportsGet(
  previewRouteRequest(
    `/api/localminidrama/park-comfy/imports?projectId=${PREVIEW_PROJECT_ID}`,
  ),
  previewRouteDeps,
);
assert.equal(afterUploadRoute.status, 200);
const afterUploadRouteBody =
  (await afterUploadRoute.json()) as PreviewRouteBody;
assert.deepEqual(
  afterUploadRouteBody.data?.shots.map((shot) => shot.referenceState),
  ["missing", "ready", "missing"],
);
assert.equal(hostCalls, 0);
assert.equal(operatorConfigLoads, 0);
assert.equal(trustedPlanLoads, 0);
assert.equal(
  previewDramaReads.every((projectId) => projectId === PREVIEW_PROJECT_ID),
  true,
  "the preview never reads a foreign project",
);
check("no-config-upload-ready-only-for-uploaded-shot-zero-host");

// 11) Remote runtime: explicit operator plan wins; dynamic only when enabled.
const configFile = path.join(testRoot, "operator.json");
await writeFile(
  configFile,
  JSON.stringify({
    schemaVersion: 2,
    endpoint: "http://127.0.0.1:5799",
    tokenEnv: "PARK_COMFY_FIXTURE_TOKEN",
    projectProvisioning: { enabled: true },
  }),
);
const dynamicEnv = { AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: configFile };
const dynamicController = new ParkComfyRemoteRuntimeController({
  env: dynamicEnv,
  readDonorDrama: readDrama,
});
const dynamicStatus = await dynamicController.getPublicImportStatus(PROJECT_ID);
assert.equal(dynamicStatus.source, "donor_snapshot");
assert.equal(dynamicStatus.configured, true);
assert.equal(dynamicStatus.available, true);
assert.equal(dynamicStatus.shotCount, 3);
assert.deepEqual(
  dynamicStatus.shots.map((shot) => shot.order),
  [1, 2, 3],
);
assert.match(dynamicStatus.sourceRevisionLabel ?? "", /^donor-[0-9a-f]{12}$/);
const statusJson = JSON.stringify(dynamicStatus);
for (const forbidden of [
  configFile,
  "http://127.0.0.1:5799",
  fixture.identity.ownerKey,
  fixture.identity.reviewerSubject,
  "storyboard_list",
  "/api/aistory-cache",
]) {
  assert.equal(statusJson.includes(forbidden), false, `status leaked ${forbidden}`);
}
assert.equal(hostCalls, 0);
check("dynamic-status-safe-dto-zero-host");

const noEvidence = await dynamicController.importSelectedProject({ projectId: PROJECT_ID });
assert.equal(noEvidence.ok, false);
assert.equal(hostCalls, 0);
check("dynamic-import-requires-owner-evidence-zero-host");

const disabledConfig = path.join(testRoot, "operator-disabled.json");
await writeFile(
  disabledConfig,
  JSON.stringify({
    schemaVersion: 2,
    endpoint: "http://127.0.0.1:5799",
    tokenEnv: "PARK_COMFY_FIXTURE_TOKEN",
  }),
);
const disabledController = new ParkComfyRemoteRuntimeController({
  env: { AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: disabledConfig },
  readDonorDrama: readDrama,
});
const disabledImport = await disabledController.importSelectedProject(
  { projectId: PROJECT_ID },
  evid,
);
assert.equal(disabledImport.ok, false);
if (disabledImport.ok) throw new Error("unreachable");
assert.equal(disabledImport.status, 400, "builder requires projectProvisioning.enabled");
assert.equal(hostCalls, 0);
check("dynamic-builder-requires-provisioning-enabled");

const planFile = path.join(testRoot, "plan.json");
await writeFile(
  planFile,
  JSON.stringify({
    schemaVersion: 1,
    projectId: PROJECT_ID,
    externalProjectId: `lmd-${PROJECT_ID}`,
    requestId: "lmdimp1_operatorplanfixture",
    sourceRevision: "operator-rev-1",
    script: JSON.stringify({
      storyboard_list: [{ id: "op-shot-1" }],
    }),
    shots: [
      {
        sourceShotId: "op-shot-1",
        referenceProjectAssetId: (await listProjectAssets(PROJECT_ID)).items[0]!.id,
        expectedSha256: (await listProjectAssets(PROJECT_ID)).items[0]!.contentHash,
      },
    ],
  }),
);
let donorReadDuringExplicit = 0;
const explicitController = new ParkComfyRemoteRuntimeController({
  env: {
    AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: configFile,
    AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE: planFile,
  },
  readDonorDrama: async (projectId: number) => {
    donorReadDuringExplicit += 1;
    return donorDrama(projectId);
  },
});
const explicitStatus = await explicitController.getPublicImportStatus(PROJECT_ID);
assert.equal(explicitStatus.source, "operator_plan");
assert.equal(explicitStatus.shotCount, 1);
assert.deepEqual(
  explicitStatus.shots.map((shot) => shot.sourceShotId),
  ["op-shot-1"],
);
assert.equal(donorReadDuringExplicit, 0, "explicit plan never builds from the donor");
assert.equal(hostCalls, 0);
check("explicit-operator-plan-precedence");

// 12) Route files export only supported Next.js exports.
const assetsRouteFile = path.join(
  process.cwd(),
  "app/api/localminidrama/projects/[projectId]/assets/route.ts",
);
const routeSource = await readFile(assetsRouteFile, "utf8");
const exported = [
  ...routeSource.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+([A-Za-z_$][\w$]*)/gm),
].map((match) => match[1]);
assert.deepEqual(exported.sort(), ["GET", "POST", "runtime"]);
assert.equal(/\bexport\s+(?:type|interface|class|default)\b/.test(routeSource), false);
check("route-file-supported-exports-only");

// 13) The dynamic start authority is derived from the same fresh donor
// snapshot, shot set/revision and ProjectAsset reference SHA as its plan.
// `AISTORY_PARK_COMFY_SHOT_MANIFEST_FILE` is not read anywhere on this path.
const DYNAMIC_PROJECT_ID = 77;
const dynamicFixture = await createSyntheticOwnerFixture({
  file: path.join(testRoot, "dynamic-owners.json"),
  projectIds: [DYNAMIC_PROJECT_ID],
});
const dynamicBinding = (await dynamicFixture.registry.findByProjectId(
  DYNAMIC_PROJECT_ID,
))!;
const dynamicEvidence = {
  identity: dynamicFixture.identity,
  binding: dynamicBinding,
};
let dynamicDonorUpdatedAt = AT;
const readDynamicDrama = async (projectId: number) => {
  if (projectId !== DYNAMIC_PROJECT_ID) {
    throw new Error("the dynamic fixture never reads a foreign project");
  }
  return { ...donorDrama(dynamicDonorUpdatedAt), id: DYNAMIC_PROJECT_ID };
};
const loadDynamicProjectContext = async (projectId: number) => ({
  state: "ready" as const,
  project: {
    id: projectId,
    title: "dynamic donor fixture",
    status: "draft",
    genre: "interactive",
    style: "cinematic",
    episodeCount: 2,
    updatedAt: AT,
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
  lastUpdatedAt: AT,
  warnings: [],
  checkedAt: AT,
});
for (const [shotId, bytes, mime] of [
  ["shot-e11-s100", pngBytes(), "image/png"],
  ["shot-e11-s101", jpegBytes(), "image/jpeg"],
  ["shot-e21-s102", webpBytes(), "image/webp"],
] as const) {
  await uploadLocalDramaReference({
    projectId: DYNAMIC_PROJECT_ID,
    form: formFor(shotId, bytes, mime),
    dependencies: { readDrama: readDynamicDrama },
  });
}
{
  delete process.env.AISTORY_PARK_COMFY_SHOT_MANIFEST_FILE;
  const bundle = await buildParkComfyDonorImportBundle({
    projectId: DYNAMIC_PROJECT_ID,
    evidence: dynamicEvidence,
    readDrama: readDynamicDrama,
    loadProjectContext: loadDynamicProjectContext,
  });
  const ready = await bundle.authority.resolve({
    projectId: DYNAMIC_PROJECT_ID,
  });
  assert.equal(ready.outcome, "ready");
  if (ready.outcome !== "ready") throw new Error("unreachable");
  assert.deepEqual(
    ready.shots.map((shot) => shot.shotId),
    bundle.plan.shots.map((shot) => shot.sourceShotId),
  );
  assert.deepEqual(
    ready.shots.map((shot) => shot.order),
    [1, 2, 3],
  );
  assert.deepEqual(
    ready.shots.map((shot) => shot.referenceAssetIds),
    bundle.plan.shots.map((shot) => [shot.referenceProjectAssetId]),
  );
  const referenceHashes = new Set(
    ready.references.map((reference) => reference.contentHash),
  );
  for (const shot of bundle.plan.shots) {
    assert.equal(
      referenceHashes.has(shot.expectedSha256),
      true,
      "authority uses the plan's exact ProjectAsset reference SHA",
    );
  }
  for (const shot of ready.shots) {
    assert.equal(
      Number.isSafeInteger(shot.shotRevision) && shot.shotRevision > 0,
      true,
    );
    assert.equal(shot.approved, true);
  }
  assert.equal(process.env.AISTORY_PARK_COMFY_SHOT_MANIFEST_FILE, undefined);
  assert.equal(hostCalls, 0);

  // A changed donor revision rejects the stale authority (same object).
  dynamicDonorUpdatedAt = "2026-03-03T00:00:00.000Z";
  const staleRevision = await bundle.authority.resolve({
    projectId: DYNAMIC_PROJECT_ID,
  });
  assert.equal(staleRevision.outcome, "shot_not_authorized");
  if (staleRevision.outcome === "shot_not_authorized") {
    assert.equal(staleRevision.blockers[0]?.code, "shot_not_authorized");
  }
  dynamicDonorUpdatedAt = AT;
  // A changed shot set (same revision) rejects the stale authority too.
  const changedShotSet = await createParkComfyDonorPlanAuthority({
    projectId: DYNAMIC_PROJECT_ID,
    evidence: dynamicEvidence,
    plan: { ...bundle.plan, shots: bundle.plan.shots.slice(0, 2) },
    readDrama: readDynamicDrama,
    loadProjectContext: loadDynamicProjectContext,
  }).resolve({ projectId: DYNAMIC_PROJECT_ID });
  assert.equal(changedShotSet.outcome, "shot_not_authorized");
  // A changed reference SHA rejects the stale authority.
  const changedReference = await createParkComfyDonorPlanAuthority({
    projectId: DYNAMIC_PROJECT_ID,
    evidence: dynamicEvidence,
    plan: {
      ...bundle.plan,
      shots: bundle.plan.shots.map((shot, index) =>
        index === 0 ? { ...shot, expectedSha256: "d".repeat(64) } : shot,
      ),
    },
    readDrama: readDynamicDrama,
    loadProjectContext: loadDynamicProjectContext,
  }).resolve({ projectId: DYNAMIC_PROJECT_ID });
  assert.equal(changedReference.outcome, "unavailable");
  if (changedReference.outcome === "unavailable") {
    assert.equal(
      changedReference.blockers[0]?.code,
      "reference_asset_unavailable",
    );
  }
  // An unknown selected shot is never authorized.
  dynamicDonorUpdatedAt = AT;
  const unknownShot = await bundle.authority.resolve({
    projectId: DYNAMIC_PROJECT_ID,
    shotIds: ["shot-e99-s999"],
  });
  assert.equal(unknownShot.outcome, "shot_not_authorized");
  assert.equal(hostCalls, 0);
  check("dynamic-authority-same-snapshot-revision-reference-sha");
}

// 14) Dynamic import + start wiring requires no operator shot manifest file.
{
  const dynamicConfig = path.join(testRoot, "dynamic-import-config.json");
  const dynamicJournal = path.join(testRoot, "dynamic-imports.json");
  await writeFile(
    dynamicConfig,
    JSON.stringify({
      schemaVersion: 2,
      endpoint: "http://127.0.0.1:5799",
      tokenEnv: "PARK_COMFY_FIXTURE_TOKEN",
      projectProvisioning: { enabled: true },
      importJournalFile: dynamicJournal,
    }),
  );
  const provisionStore = new FileParkComfyProvisionStore(
    path.join(testRoot, "dynamic-provisions.json"),
  );
  let provisionPosts = 0;
  const provisionPort = {
    async submit(input: {
      requestId: string;
      externalProjectId: string;
      creator: { issuer: string; subject: string };
      sourceBinding: {
        version: 1 | 2;
        projectId: number;
        ownerKey: string;
        creationRequestId: string;
        creationFingerprint: string;
        createdAt: string;
      };
    }) {
      provisionPosts += 1;
      return parseLocalDramaProjectResponse({
        contract: "local-drama-project-r1",
        requestId: input.requestId,
        externalProjectId: input.externalProjectId,
        projectId: "proj_donor_dynamic",
        mappingRevision: 1,
        creator: input.creator,
        sourceBinding: input.sourceBinding,
        actingService: {
          namespace: "aistory.park-comfy.service.v1",
          principalId: "fixture-principal",
          serviceMemberId: "svc-donor-member",
        },
        status: "provisioned",
      });
    },
    async query() {
      throw new Error("unexpected provision query");
    },
  };
  const uploadCalls = { createUpload: 0, createImport: 0, getImport: 0 };
  let uploadSequence = 0;
  const importPort = {
    async createUpload(input: { bytes: number; sha256: string }) {
      uploadCalls.createUpload += 1;
      uploadSequence += 1;
      return {
        contract: "local-drama-import-r1" as const,
        requestId: `uplreq_${uploadSequence}`,
        externalProjectId: `lmd-${PROJECT_ID}`,
        status: "completed" as const,
        uploadId: `upl_${uploadSequence}_${input.sha256.slice(0, 8)}`,
        offset: input.bytes,
        total: input.bytes,
        assetId: `asset_${uploadSequence}`,
      };
    },
    async getUpload(uploadId: string) {
      throw new Error(`unknown upload ${uploadId}`);
    },
    async uploadChunk() {
      throw new Error("unexpected chunk upload");
    },
    async completeUpload() {
      throw new Error("unexpected upload completion");
    },
    async createImport(input: {
      requestId: string;
      externalProjectId: string;
      sourceRevision: string | number;
      script: string;
      shotReferences: ReadonlyArray<{ sourceShotId: string; sha256: string }>;
    }) {
      uploadCalls.createImport += 1;
      const parsed = JSON.parse(input.script) as {
        storyboard_list: Array<{ id: string }>;
      };
      const importId = `imp_${input.requestId
        .replace(/[^A-Za-z0-9]/g, "")
        .slice(0, 24)}`;
      return {
        contract: "local-drama-import-r1" as const,
        importId,
        externalProjectId: input.externalProjectId,
        sourceRevision: input.sourceRevision,
        productionId: `prod_${importId.slice(4, 20)}`,
        draftId: `draft_${importId.slice(4, 20)}`,
        status: "needs_confirmation" as const,
        shots: parsed.storyboard_list.map((item, index) => ({
          sourceShotId: item.id,
          shotId: `hostshot_${index + 1}`,
          sourceContextId: `srccontext_${index + 1}_${importId.slice(4, 12)}`,
          referenceSha256: input.shotReferences[index]!.sha256,
          approval: "needs_confirmation" as const,
        })),
        composeSourceContextId: `srccompose_${importId.slice(4, 12)}`,
      };
    },
    async getImport(importId: string) {
      uploadCalls.getImport += 1;
      throw new Error(`unknown import ${importId}`);
    },
    async getSnapshot() {
      throw new Error("unexpected snapshot");
    },
  };
  let manifestAuthorityCalls = 0;
  const dynamicImportController = new ParkComfyRemoteRuntimeController({
    env: {
      AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE: dynamicConfig,
      // A configured manifest is never read on the dynamic donor path.
      AISTORY_PARK_COMFY_SHOT_MANIFEST_FILE: path.join(
        testRoot,
        "must-not-be-read-manifest.json",
      ),
      AISTORY_PARK_COMFY_RUNS_FILE: path.join(testRoot, "dynamic-runs.json"),
      AISTORY_PARK_COMFY_REVIEWS_FILE: path.join(
        testRoot,
        "dynamic-reviews.json",
      ),
    },
    readDonorDrama: readDynamicDrama,
    provisionPort: provisionPort as never,
    provisionStore,
    importPort: importPort as never,
    createRepository: () => new InMemoryParkComfyRunRepository(),
    createAuthority: () => {
      manifestAuthorityCalls += 1;
      throw new Error("the env shot manifest authority must not be used");
    },
  });
  const provisioned = await dynamicImportController.provisionSelectedProject(
    { projectId: DYNAMIC_PROJECT_ID },
    dynamicEvidence,
  );
  assert.equal(provisioned.projectStatus, "ready");
  assert.equal(provisionPosts, 1);
  const dynamicImport = await dynamicImportController.importSelectedProject(
    { projectId: DYNAMIC_PROJECT_ID },
    dynamicEvidence,
  );
  assert.equal(dynamicImport.ok, true);
  if (!dynamicImport.ok) throw new Error("unreachable");
  assert.equal(dynamicImport.data.state, "needs_confirmation");
  assert.equal(dynamicImport.data.source, "donor_snapshot");
  assert.equal(dynamicImport.data.shotCount, 3);
  assert.equal(uploadCalls.createImport, 1);
  assert.equal(uploadCalls.createUpload, 3);
  assert.equal(
    manifestAuthorityCalls,
    0,
    "the dynamic path never resolves a second shot manifest authority",
  );
  assert.equal(provisionPosts, 1);
  assert.equal(hostCalls, 0);
  check("dynamic-import-no-shot-manifest-same-donor-authority");
}

assert.equal(hostCalls, 0);
globalThis.fetch = realFetch;
await rm(testRoot, { recursive: true, force: true });

console.log(`park-comfy trusted plan builder checks passed: ${checks.length}`);
for (const name of checks) console.log(`- ${name}`);
