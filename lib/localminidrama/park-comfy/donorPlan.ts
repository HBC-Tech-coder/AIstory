import "server-only";

import { getLocalMiniDramaDrama, getLocalMiniDramaProjectContext } from "@/lib/localminidrama/server";
import { listProjectAssets } from "@/lib/project-assets/repository";
import type { ProjectAsset } from "@/lib/project-assets/types";
import type { LocalMiniDramaProjectContext } from "../types";

import {
  deriveParkComfyDonorPlanRequestId,
  donorSnapshotScript,
  normalizeParkComfyDonorSnapshot,
  type ParkComfyDonorPlanReference,
  type ParkComfyDonorSnapshot,
} from "./donorSnapshot";
import { LocalMiniDramaParkComfyError } from "./errors";
import { sha256HexValue } from "./identity";
import { canonicalExternalProjectId } from "./localDramaProjects";
import type { ParkComfyProvisionEvidence } from "./projectProvision";
import type { ParkComfyProjectAuthority } from "./ports";
import type {
  ParkComfyBlocker,
  ParkComfyProjectAuthorityOutcome,
  ParkComfyTrustedReferenceAsset,
  ParkComfyTrustedShot,
} from "./types";
import {
  parseParkComfyTrustedImportPlan,
  PARK_COMFY_TRUSTED_IMPORT_PLAN_VERSION,
  type ParkComfyTrustedImportPlan,
} from "./trustedImportPlan";
import {
  buildParkComfyTrustedImportRequest,
  type ParkComfyCachedMediaReader,
  type ParkComfyProjectAssetLoader,
} from "./trustedImportReferences";
import { LOCAL_REFERENCE_PROVENANCE_SOURCE, resolveLocalReferenceHead } from "@/lib/project-assets/localReference";

const MIN_SHOTS = 1;

/** Versioned domain separator for the derived per-shot revision number. */
const DONOR_SHOT_REVISION_DOMAIN = "aistory.lmd.donor-shot.revision.v1" as const;

export type ParkComfyDonorShotReferenceState =
  | "ready"
  | "missing"
  | "stale"
  | "duplicate";

/** Safe browser preview for one current donor storyboard. */
export type ParkComfyDonorShotPreview = Readonly<{
  sourceShotId: string;
  order: number;
  label: string;
  referenceState: ParkComfyDonorShotReferenceState;
}>;

export type ParkComfyDonorReadDrama = (projectId: number) => Promise<unknown>;
export type ParkComfyDonorListAssets = (
  projectId: number,
) => Promise<{ readonly items: readonly ProjectAsset[] }>;

export type ParkComfyDonorPlanOptions = Readonly<{
  projectId: number;
  evidence?: ParkComfyProvisionEvidence;
  readDrama?: ParkComfyDonorReadDrama;
  listAssets?: ParkComfyDonorListAssets;
  loadProjectAsset?: ParkComfyProjectAssetLoader;
  readCachedMediaFile?: ParkComfyCachedMediaReader;
  loadProjectContext?: (
    projectId: number,
  ) => Promise<LocalMiniDramaProjectContext>;
}>;

function invalid(message: string): never {
  throw new LocalMiniDramaParkComfyError("invalid_request", { message });
}

function currentReference(
  asset: ProjectAsset,
  projectId: number,
  revision: string,
  sourceShotId: string,
): boolean {
  const provenance = asset.provenance as {
    source?: unknown;
    sourceShotId?: unknown;
    donorSnapshotRevision?: unknown;
  };
  return (
    asset.projectId === projectId &&
    provenance.source === LOCAL_REFERENCE_PROVENANCE_SOURCE &&
    provenance.sourceShotId === sourceShotId &&
    provenance.donorSnapshotRevision === revision
  );
}

type ReferenceScan = Readonly<{
  state: ParkComfyDonorShotReferenceState;
  asset: ProjectAsset | undefined;
}>;

function scanReference(
  assets: readonly ProjectAsset[],
  projectId: number,
  revision: string,
  sourceShotId: string,
): ReferenceScan {
  const exact = assets.filter((asset) =>
    currentReference(asset, projectId, revision, sourceShotId),
  );
  const bound = assets.filter((asset) => {
    const provenance = asset.provenance as { source?: unknown; sourceShotId?: unknown };
    return (
      asset.projectId === projectId &&
      provenance.source === LOCAL_REFERENCE_PROVENANCE_SOURCE &&
      provenance.sourceShotId === sourceShotId
    );
  });
  if (exact.length === 0) {
    return { state: bound.length > 0 ? "stale" : "missing", asset: undefined };
  }
  // The active reference is the unique immutable chain head for this exact
  // project + shot + donor revision. A fork, cycle, dangling or cross-scope
  // supersession fails closed as a duplicate/conflict, never "ready".
  const chain = resolveLocalReferenceHead(exact);
  if (!chain.ok) return { state: "duplicate", asset: undefined };
  return { state: "ready", asset: chain.head };
}

/** Read the fresh owner-bound donor project through existing helpers only. */
async function readDonorSnapshot(
  options: ParkComfyDonorPlanOptions,
): Promise<ParkComfyDonorSnapshot> {
  const readDrama = options.readDrama ?? getLocalMiniDramaDrama;
  let drama: unknown;
  try {
    drama = await readDrama(options.projectId);
  } catch {
    throw new LocalMiniDramaParkComfyError("project_unavailable", {
      message: "读取当前 LocalMiniDrama 项目失败；未联系工厂主机。",
    });
  }
  return normalizeParkComfyDonorSnapshot(drama, options.projectId);
}

async function scanDonorReferences(options: {
  projectId: number;
  snapshot: ParkComfyDonorSnapshot;
  listAssets: ParkComfyDonorListAssets;
}): Promise<Map<string, ReferenceScan>> {
  const list = await options.listAssets(options.projectId);
  const assets = Array.isArray(list.items) ? list.items : [];
  const result = new Map<string, ReferenceScan>();
  for (const shot of options.snapshot.shots) {
    result.set(
      shot.sourceShotId,
      scanReference(
        assets,
        options.projectId,
        options.snapshot.revision,
        shot.sourceShotId,
      ),
    );
  }
  return result;
}

/**
 * Read-only donor shot preview for the existing panel. It never contacts the
 * factory host, never uploads and never mutates state.
 */
export async function previewParkComfyDonorShots(
  options: ParkComfyDonorPlanOptions,
): Promise<{
  readonly revision: string;
  readonly shots: readonly ParkComfyDonorShotPreview[];
}> {
  const snapshot = await readDonorSnapshot(options);
  const scan = await scanDonorReferences({
    projectId: options.projectId,
    snapshot,
    listAssets: options.listAssets ?? listProjectAssets,
  });
  return Object.freeze({
    revision: snapshot.revision,
    shots: Object.freeze(
      snapshot.shots.map((shot, index) =>
        Object.freeze({
          sourceShotId: shot.sourceShotId,
          order: index + 1,
          label: shot.label,
          referenceState: scan.get(shot.sourceShotId)?.state ?? "missing",
        }),
      ),
    ),
  });
}

/**
 * Build the existing schema-v1 trusted plan from the fresh donor snapshot plus
 * exactly one current-revision local reference ProjectAsset per storyboard.
 *
 * The reference bytes/hash/MIME are re-read through the existing ProjectAsset
 * repository and content-addressed media cache before the plan is returned, so
 * missing/duplicate/foreign/stale/corrupt references fail closed locally and no
 * factory request is ever made here.
 */
export async function buildParkComfyDonorImportPlan(
  options: ParkComfyDonorPlanOptions,
): Promise<ParkComfyTrustedImportPlan> {
  return buildPlanFromSnapshot(options, await readDonorSnapshot(options));
}

/**
 * One fresh owner-authorized donor snapshot produces both the trusted import
 * plan and the matching start authority. The dynamic product path must never
 * resolve a second shot authority (for example an operator shot manifest) that
 * can drift from the plan/projection it is about to run.
 */
export type ParkComfyDonorImportBundle = Readonly<{
  plan: ParkComfyTrustedImportPlan;
  authority: ParkComfyProjectAuthority;
}>;

export async function buildParkComfyDonorImportBundle(
  options: ParkComfyDonorPlanOptions,
): Promise<ParkComfyDonorImportBundle> {
  const snapshot = await readDonorSnapshot(options);
  const plan = await buildPlanFromSnapshot(options, snapshot);
  if (options.evidence === undefined) {
    invalid("缺少当前所有者的项目创建证据；无法派生受信任启动授权。");
  }
  return Object.freeze({
    plan,
    authority: createParkComfyDonorPlanAuthority({
      projectId: options.projectId,
      evidence: options.evidence,
      plan,
      ...(options.readDrama === undefined ? {} : { readDrama: options.readDrama }),
      ...(options.listAssets === undefined
        ? {}
        : { listAssets: options.listAssets }),
      ...(options.loadProjectContext === undefined
        ? {}
        : { loadProjectContext: options.loadProjectContext }),
    }),
  });
}

async function buildPlanFromSnapshot(
  options: ParkComfyDonorPlanOptions,
  snapshot: ParkComfyDonorSnapshot,
): Promise<ParkComfyTrustedImportPlan> {
  if (options.evidence === undefined) {
    invalid("缺少当前所有者的项目创建证据；无法派生受信任计划身份。");
  }
  const evidence = options.evidence;
  if (
    evidence.binding.projectId !== options.projectId ||
    evidence.binding.ownerKey !== evidence.identity.ownerKey
  ) {
    invalid("当前所有者证据与所选项目不一致。");
  }
  const scan = await scanDonorReferences({
    projectId: options.projectId,
    snapshot,
    listAssets: options.listAssets ?? listProjectAssets,
  });

  const references: ParkComfyDonorPlanReference[] = [];
  for (const shot of snapshot.shots) {
    const found = scan.get(shot.sourceShotId);
    if (found === undefined || found.state !== "ready" || found.asset === undefined) {
      const state = found?.state ?? "missing";
      invalid(
        state === "duplicate"
          ? "同一镜头存在多条当前修订的本地参考图；必须由所有者清理后才能导入。"
          : state === "stale"
            ? "本地参考图绑定的是旧的分镜快照；请重新上传确认。"
            : "缺少当前分镜的本地参考图；请由所有者上传确认。",
      );
    }
    references.push({
      sourceShotId: shot.sourceShotId,
      referenceProjectAssetId: found.asset.id,
      expectedSha256: found.asset.contentHash,
    });
  }
  if (references.length < MIN_SHOTS) {
    invalid("受信任计划没有可用镜头。");
  }

  const plan = parseParkComfyTrustedImportPlan({
    schemaVersion: PARK_COMFY_TRUSTED_IMPORT_PLAN_VERSION,
    projectId: options.projectId,
    externalProjectId: canonicalExternalProjectId(options.projectId),
    requestId: deriveParkComfyDonorPlanRequestId({
      projectId: options.projectId,
      evidence,
      snapshotRevision: snapshot.revision,
      references,
    }),
    sourceRevision: snapshot.revision,
    script: donorSnapshotScript(snapshot),
    shots: references,
  });

  // Re-read every reference's cached bytes/hash/MIME through the existing
  // ProjectAsset loader before returning the plan.
  await buildParkComfyTrustedImportRequest({
    plan,
    projectId: options.projectId,
    ...(options.loadProjectAsset === undefined
      ? {}
      : { loadProjectAsset: options.loadProjectAsset }),
    ...(options.readCachedMediaFile === undefined
      ? {}
      : { readCachedMediaFile: options.readCachedMediaFile }),
  });
  return plan;
}

/**
 * Per-shot revision derived from the exact plan source revision and the shot
 * id. It is a stable positive integer (the frozen run store requires one) that
 * changes when the donor revision changes, so a stale authority cannot be
 * rebound to a different revision.
 */
export function deriveParkComfyDonorShotRevision(
  snapshotRevision: string,
  sourceShotId: string,
): number {
  const digest = sha256HexValue({
    domain: DONOR_SHOT_REVISION_DOMAIN,
    snapshotRevision,
    sourceShotId,
  });
  return (Number.parseInt(digest.slice(0, 8), 16) % 2_147_483_646) + 1;
}

export type ParkComfyDonorPlanAuthorityOptions = Readonly<{
  projectId: number;
  evidence: ParkComfyProvisionEvidence;
  plan: ParkComfyTrustedImportPlan;
  readDrama?: ParkComfyDonorReadDrama;
  listAssets?: ParkComfyDonorListAssets;
  loadProjectContext?: (
    projectId: number,
  ) => Promise<LocalMiniDramaProjectContext>;
}>;

function failure(
  outcome: "unavailable" | "shot_not_authorized",
  code: ParkComfyBlocker["code"],
  message: string,
): ParkComfyProjectAuthorityOutcome {
  return { outcome, blockers: [Object.freeze({ code, message })] };
}

function referenceAsset(
  asset: ProjectAsset | undefined,
): ParkComfyTrustedReferenceAsset | undefined {
  if (asset === undefined) return undefined;
  if (asset.status !== "ready") return undefined;
  if (!Number.isSafeInteger(asset.bytes) || asset.bytes <= 0) return undefined;
  const contentType =
    typeof asset.contentType === "string"
      ? asset.contentType.toLowerCase().trim()
      : "";
  if (!/^(image|video)\/[a-z0-9.+-]{1,80}$/.test(contentType)) return undefined;
  return Object.freeze({
    assetId: asset.id,
    contentHash: asset.contentHash,
    bytes: asset.bytes,
    contentType,
  });
}

/**
 * Dynamic donor start authority. It is derived from the same owner-authorized
 * donor snapshot, shot set/revision and ProjectAsset reference SHA that produced
 * the trusted plan/projection, and it re-reads all three at resolve time. A
 * revision, shot-set or reference-hash change rejects the authority as stale; it
 * never reads `AISTORY_PARK_COMFY_SHOT_MANIFEST_FILE`.
 */
export function createParkComfyDonorPlanAuthority(
  options: ParkComfyDonorPlanAuthorityOptions,
): ParkComfyProjectAuthority {
  const plan = options.plan;
  if (plan.projectId !== options.projectId) {
    invalid("受信任计划与所选项目不一致。");
  }
  if (
    options.evidence.binding.projectId !== options.projectId ||
    options.evidence.binding.ownerKey !== options.evidence.identity.ownerKey
  ) {
    invalid("当前所有者证据与所选项目不一致。");
  }
  const expectedShotIds = plan.shots.map((shot) => shot.sourceShotId);

  return {
    async resolve({ projectId, shotIds }): Promise<ParkComfyProjectAuthorityOutcome> {
      if (projectId !== options.projectId) {
        return failure(
          "shot_not_authorized",
          "shot_not_authorized",
          "所选项目未被当前受信任计划授权。",
        );
      }
      if (shotIds !== undefined) {
        const authorized = new Set(expectedShotIds);
        for (const shotId of shotIds) {
          if (!authorized.has(shotId)) {
            return failure(
              "shot_not_authorized",
              "shot_not_authorized",
              "所选镜头未被受信任计划授权。",
            );
          }
        }
      }
      let snapshot: ParkComfyDonorSnapshot;
      try {
        snapshot = await readDonorSnapshot({
          projectId: options.projectId,
          ...(options.readDrama === undefined
            ? {}
            : { readDrama: options.readDrama }),
        });
      } catch {
        return failure(
          "unavailable",
          "project_unavailable",
          "读取当前 LocalMiniDrama 项目失败；未发出任何请求。",
        );
      }
      if (snapshot.revision !== plan.sourceRevision) {
        return failure(
          "shot_not_authorized",
          "shot_not_authorized",
          "当前分镜修订已不同于受信任导入计划；请重新导入后再开始生成。",
        );
      }
      const currentShotIds = new Set(
        snapshot.shots.map((shot) => shot.sourceShotId),
      );
      if (
        currentShotIds.size !== expectedShotIds.length ||
        expectedShotIds.some((shotId) => !currentShotIds.has(shotId))
      ) {
        return failure(
          "shot_not_authorized",
          "shot_not_authorized",
          "当前分镜集合已不同于受信任导入计划；请重新导入后再开始生成。",
        );
      }
      let projectContext: LocalMiniDramaProjectContext;
      try {
        projectContext = await (
          options.loadProjectContext ?? defaultLoadProjectContext
        )(options.projectId);
      } catch {
        return failure(
          "unavailable",
          "project_unavailable",
          "AIstory 项目上下文暂不可用。",
        );
      }
      if (projectContext.project?.id !== options.projectId) {
        return failure(
          "unavailable",
          "project_unavailable",
          "AIstory 项目上下文身份不匹配。",
        );
      }
      let scan: Map<string, ReferenceScan>;
      try {
        scan = await scanDonorReferences({
          projectId: options.projectId,
          snapshot,
          listAssets: options.listAssets ?? listProjectAssets,
        });
      } catch {
        return failure(
          "unavailable",
          "reference_asset_unavailable",
          "已批准参考素材暂不可用。",
        );
      }
      const references: ParkComfyTrustedReferenceAsset[] = [];
      const seenAssetIds = new Set<string>();
      const shots: ParkComfyTrustedShot[] = [];
      for (let index = 0; index < plan.shots.length; index += 1) {
        const shot = plan.shots[index]!;
        // Re-evaluate the same current active reference chain the donor scan
        // built the plan from. The plan's old immutable asset may still exist
        // after a replacement upload, so resolving by asset id is not enough.
        const current = scan.get(shot.sourceShotId);
        if (current === undefined || current.state === "missing") {
          return failure(
            "unavailable",
            "reference_asset_unavailable",
            "受信任导入引用的本地参考素材已缺失；请重新导入。",
          );
        }
        if (current.state === "stale") {
          return failure(
            "unavailable",
            "reference_asset_unavailable",
            "本地参考图已被更新的当前参考替换；请重新导入。",
          );
        }
        if (current.state === "duplicate") {
          return failure(
            "unavailable",
            "reference_asset_unavailable",
            "同一镜头存在多条当前修订的本地参考图；必须由所有者清理后才能开始生成。",
          );
        }
        const reference = referenceAsset(current.asset);
        if (reference === undefined) {
          return failure(
            "unavailable",
            "reference_asset_unavailable",
            "受信任导入引用的本地参考素材已缺失；请重新导入。",
          );
        }
        if (reference.assetId !== shot.referenceProjectAssetId) {
          return failure(
            "unavailable",
            "reference_asset_unavailable",
            "本地参考图已被更新的当前参考替换；请重新导入。",
          );
        }
        if (reference.contentHash !== shot.expectedSha256) {
          return failure(
            "unavailable",
            "reference_asset_unavailable",
            "本地参考素材内容哈希已变化；请重新导入。",
          );
        }
        if (!seenAssetIds.has(reference.assetId)) {
          seenAssetIds.add(reference.assetId);
          references.push(reference);
        }
        shots.push(
          Object.freeze({
            shotId: shot.sourceShotId,
            shotRevision: deriveParkComfyDonorShotRevision(
              plan.sourceRevision,
              shot.sourceShotId,
            ),
            order: index + 1,
            approved: true,
            referenceAssetIds: Object.freeze([reference.assetId]),
          }),
        );
      }
      return {
        outcome: "ready",
        projectContext,
        shots: Object.freeze(shots),
        references: Object.freeze(references),
      };
    },
  };
}

function defaultLoadProjectContext(
  projectId: number,
): Promise<LocalMiniDramaProjectContext> {
  return getLocalMiniDramaProjectContext(projectId);
}

/** Exported for the upload mutation: current donor revision + shot lookup. */
export async function readParkComfyDonorShotBinding(input: {
  projectId: number;
  sourceShotId: string;
  readDrama?: ParkComfyDonorReadDrama;
}): Promise<{ revision: string; sourceShotId: string }> {
  const snapshot = await readDonorSnapshot({
    projectId: input.projectId,
    ...(input.readDrama === undefined ? {} : { readDrama: input.readDrama }),
  });
  const shot = snapshot.shots.find(
    (item) => item.sourceShotId === input.sourceShotId,
  );
  if (shot === undefined) {
    invalid("本地参考图必须绑定当前 LocalMiniDrama 分镜。");
  }
  return Object.freeze({
    revision: snapshot.revision,
    sourceShotId: shot.sourceShotId,
  });
}

export type { ParkComfyDonorSnapshot };
