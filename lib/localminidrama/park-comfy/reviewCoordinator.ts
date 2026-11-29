import "server-only";

import { createHash } from "node:crypto";

import { readCachedMedia } from "@/lib/engine/mediaCache";
import { localMiniDramaProjectAssetContentUrl } from "@/lib/localminidrama/owner/urls";
import { getProjectAsset } from "@/lib/project-assets/repository";
import type { ProjectAsset } from "@/lib/project-assets/types";

import { isLocalDramaReviewError } from "./localDramaReview/errors";
import {
  sameReviewSourceRevision,
  type LocalDramaReviewRecord,
  type LocalDramaReviewReviewedBy,
  type LocalDramaReviewTarget,
} from "./localDramaReview";
import type { LocalDramaReviewPort } from "./localDramaReview/types";
import { capabilityPart, dedupeBlockers } from "./ports";
import {
  ParkComfyReviewLedgerConflictError,
  deriveParkComfyReviewId,
  parkComfyReviewPayloadHash,
  reviewIdentityMatchesRecord,
  type ParkComfyReviewIdentity,
  type ParkComfyReviewLedger,
  type ParkComfyReviewLedgerRecord,
} from "./reviewLedger";
import type { ParkComfyImportProjection, ParkComfyImportShotProjection } from "./trustedImport";
import type { ParkComfyTrustedImportPlan } from "./trustedImportPlan";
import type {
  ParkComfyBlocker,
  ParkComfyCapabilityPart,
  ParkComfyPublicReviewShot,
  ParkComfyPublicReviewState,
  ParkComfyPublicReviews,
  ParkComfyReviewAdmission,
} from "./types";

const CONTROLLED_IMAGE_URL =
  /^\/api\/aistory-cache\/media\/([a-f0-9]{64}\.(png|jpe?g|webp))$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ACCEPTED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);

const HISTORICAL_NOTICE =
  "这里是历史批准回执：它不是“当前图片仍然已批准”的声明；真正开始前，主机会再次校验当前 ACL 与当前参考图。";

export type ParkComfyProjectAssetLoader = (
  projectId: number,
  assetId: string,
) => Promise<ProjectAsset | undefined>;

export type ParkComfyCachedMediaReader = (
  file: string,
) => Promise<{ readonly body: Uint8Array; readonly contentType: string } | null>;

export type ParkComfyReviewCoordinatorOptions = {
  /** Exact AIstory project; never browser supplied. */
  readonly projectId: number;
  /** Exact configured external/host production project id. */
  readonly externalProjectId: string;
  /** Exact configured host Domain project id. */
  readonly hostProjectId: string;
  readonly projection: ParkComfyImportProjection;
  readonly plan: ParkComfyTrustedImportPlan;
  readonly port: LocalDramaReviewPort;
  readonly ledger: ParkComfyReviewLedger;
  readonly loadProjectAsset?: ParkComfyProjectAssetLoader;
  readonly readCachedMediaFile?: ParkComfyCachedMediaReader;
};

export type ParkComfyReviewMutationResult =
  | { readonly ok: true; readonly data: ParkComfyPublicReviews }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly blockers: readonly ParkComfyBlocker[];
    };

type LocalReference = {
  readonly asset: ProjectAsset;
  readonly url: string;
};

function normalizeContentType(value: string): string {
  return value.split(";")[0]?.trim().toLowerCase() ?? "";
}

function hasImageMagic(mime: string, bytes: Uint8Array): boolean {
  if (mime === "image/png") {
    return (
      bytes.byteLength >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mime === "image/jpeg") {
    return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === "image/webp") {
    return (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

function blocker(
  code: ParkComfyBlocker["code"],
  message: string,
): ParkComfyBlocker {
  return Object.freeze({ code, message });
}

function failure(
  status: number,
  code: string,
  message: string,
  blockers: readonly ParkComfyBlocker[] = [],
): ParkComfyReviewMutationResult {
  return { ok: false, status, code, message, blockers };
}

/** Map a factory/client error to the honest public failure without leaking. */
function submitFailure(error: unknown): ParkComfyReviewMutationResult {
  if (!isLocalDramaReviewError(error)) {
    return failure(502, "provider_unavailable", "参考评审查询未完成；未批准任何图片。");
  }
  if (error.code === "reference_changed") {
    return failure(409, "reference_changed", "当前参考图已被替换；旧确认已失效，不会批准。", [
      blocker("review_reference_changed", "当前参考图已被替换；旧确认已失效。"),
    ]);
  }
  if (error.code === "revision_conflict") {
    return failure(409, "revision_conflict", "制作修订已变化；旧确认已失效，不会批准。", [
      blocker("review_stale", "制作修订已变化；旧确认已失效。"),
    ]);
  }
  if (error.code === "review_conflict") {
    return failure(409, "review_conflict", "同一个审核身份已绑定不同内容；未提交新批准。", [
      blocker("review_blocked", "同一个审核身份已绑定不同内容。"),
    ]);
  }
  if (error.code === "review_disabled") {
    return failure(403, "review_disabled", "当前项目映射未启用参考图审核中继。", [
      blocker("review_blocked", "当前项目映射未启用参考图审核中继。"),
    ]);
  }
  if (error.code === "reviewer_denied") {
    return failure(403, "reviewer_denied", "当前审核签发方不在该映射的白名单内。", [
      blocker("review_issuer_withdrawn", "当前审核签发方不在该映射的白名单内。"),
    ]);
  }
  if (error.code === "context_denied") {
    return failure(403, "context_denied", "当前服务身份或项目映射已被撤销。", [
      blocker("review_blocked", "当前服务身份或项目映射已被撤销。"),
    ]);
  }
  if (error.code === "unauthenticated") {
    return failure(401, "unauthenticated", "私有主机认证失败；未批准。");
  }
  if (error.code === "invalid_request") {
    return failure(400, "invalid_request", "参考评审请求无效；未批准。");
  }
  if (error.ambiguous) {
    return failure(502, "review_outcome_unknown", "参考评审结果未知；会按原审核 ID 查询，绝不自动重发。", [
      blocker("review_unknown", "参考评审结果未知；会按原审核 ID 查询，绝不自动重发。"),
    ]);
  }
  return failure(502, "provider_unavailable", "参考评审未完成；未批准任何图片。");
}

/**
 * Server-only reference review coordinator.
 *
 * It reuses the already imported projection/plan and the owner-scoped
 * ProjectAsset/media cache. It never creates a queue, downloader, second media
 * store or a new approval system, and it never accepts browser actor/sha/
 * context/production/shot/revision fields.
 */
export class ParkComfyReviewCoordinator {
  private readonly projectId: number;
  private readonly externalProjectId: string;
  private readonly hostProjectId: string;
  private readonly projection: ParkComfyImportProjection;
  private readonly plan: ParkComfyTrustedImportPlan;
  private readonly port: LocalDramaReviewPort;
  private readonly ledger: ParkComfyReviewLedger;
  private readonly loadAsset: ParkComfyProjectAssetLoader;
  private readonly readMedia: ParkComfyCachedMediaReader;

  constructor(options: ParkComfyReviewCoordinatorOptions) {
    if (
      options.projection.externalProjectId !== options.externalProjectId ||
      options.projection.hostProjectId !== options.hostProjectId ||
      options.plan.externalProjectId !== options.externalProjectId ||
      options.plan.projectId !== options.projectId
    ) {
      throw new ParkComfyReviewLedgerConflictError();
    }
    this.projectId = options.projectId;
    this.externalProjectId = options.externalProjectId;
    this.hostProjectId = options.hostProjectId;
    this.projection = options.projection;
    this.plan = options.plan;
    this.port = options.port;
    this.ledger = options.ledger;
    this.loadAsset = options.loadProjectAsset ?? getProjectAsset;
    this.readMedia = options.readCachedMediaFile ?? readCachedMedia;
  }

  private shotFor(
    sourceShotId: string,
  ):
    | {
        readonly planShot: ParkComfyTrustedImportPlan["shots"][number];
        readonly projectionShot: ParkComfyImportShotProjection;
        readonly index: number;
      }
    | undefined {
    const index = this.plan.shots.findIndex(
      (shot) => shot.sourceShotId === sourceShotId,
    );
    if (index < 0) return undefined;
    const planShot = this.plan.shots[index];
    if (planShot === undefined) return undefined;
    const projectionShot = this.projection.shots.find(
      (shot) => shot.sourceShotId === sourceShotId,
    );
    if (projectionShot === undefined) return undefined;
    return { planShot, projectionShot, index };
  }

  private identity(
    sourceShotId: string,
    reviewer: LocalDramaReviewReviewedBy,
  ): ParkComfyReviewIdentity | undefined {
    const shot = this.shotFor(sourceShotId);
    if (shot === undefined || this.projection.productionId === null) {
      return undefined;
    }
    return {
      projectId: this.projectId,
      externalProjectId: this.externalProjectId,
      sourceRevision: this.projection.sourceRevision,
      sourceContextId: shot.projectionShot.sourceContextId,
      sourceShotId,
      productionId: this.projection.productionId,
      hostShotId: shot.projectionShot.hostShotId,
      referenceSha256: shot.projectionShot.referenceSha256,
      reviewer,
    };
  }

  /** Local displayed reference bytes/hash/MIME/magic re-verified from cache. */
  private async loadReference(
    planShot: ParkComfyTrustedImportPlan["shots"][number],
    projectionShot: ParkComfyImportShotProjection,
  ): Promise<{ readonly reference?: LocalReference; readonly blocker?: ParkComfyBlocker }> {
    const asset = await this.loadAsset(this.projectId, planShot.referenceProjectAssetId);
    if (asset === undefined || asset.projectId !== this.projectId) {
      return { blocker: blocker("reference_asset_unavailable", "受信任参考图不属于该 AIstory 项目或不存在。") };
    }
    if (asset.status !== "ready" || asset.modality !== "image") {
      return { blocker: blocker("reference_asset_invalid", "参考图不是就绪图片素材。") };
    }
    const mime = normalizeContentType(asset.contentType);
    if (
      !ACCEPTED_IMAGE_MIME.has(mime) ||
      !SHA256.test(asset.contentHash) ||
      asset.contentHash !== planShot.expectedSha256 ||
      asset.contentHash !== projectionShot.referenceSha256
    ) {
      return { blocker: blocker("reference_asset_invalid", "参考图 MIME 或内容哈希与受信任计划不一致。") };
    }
    const controlled = CONTROLLED_IMAGE_URL.exec(asset.url);
    if (!controlled || controlled[1] === undefined) {
      return { blocker: blocker("reference_asset_invalid", "参考图必须指向受控媒体缓存。") };
    }
    const extension = controlled[1].slice(controlled[1].lastIndexOf(".") + 1);
    const extensionMime =
      extension === "png"
        ? "image/png"
        : extension === "webp"
          ? "image/webp"
          : "image/jpeg";
    if (extensionMime !== mime) {
      return { blocker: blocker("reference_asset_invalid", "参考图缓存 MIME 与素材记录不一致。") };
    }
    const cached = await this.readMedia(controlled[1]);
    if (
      cached === null ||
      normalizeContentType(cached.contentType) !== mime ||
      cached.body.byteLength !== asset.bytes ||
      cached.body.byteLength <= 0
    ) {
      return { blocker: blocker("reference_asset_invalid", "参考图缓存缺失或长度不一致。") };
    }
    const digest = createHash("sha256").update(cached.body).digest("hex");
    if (digest !== asset.contentHash || !hasImageMagic(mime, cached.body)) {
      return { blocker: blocker("reference_asset_invalid", "参考图缓存哈希或格式无效。") };
    }
    return {
      reference: Object.freeze({
        asset,
        url: localMiniDramaProjectAssetContentUrl(
          this.projectId,
          planShot.referenceProjectAssetId,
        ),
      }),
    };
  }

  /**
   * Verify a fresh target against the imported projection, trusted plan and the
   * locally displayed ProjectAsset bytes/hash. No field is coerced.
   */
  private async verifyTarget(
    target: LocalDramaReviewTarget,
    sourceShotId: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly blocker: ParkComfyBlocker }> {
    const shot = this.shotFor(sourceShotId);
    if (shot === undefined) {
      return { ok: false, blocker: blocker("review_stale", "镜头不属于当前受信任导入。") };
    }
    const { planShot, projectionShot } = shot;
    const reference = await this.loadReference(planShot, projectionShot);
    if (reference.blocker !== undefined) {
      return { ok: false, blocker: reference.blocker };
    }
    if (
      target.externalProjectId !== this.externalProjectId ||
      !sameReviewSourceRevision(target.sourceRevision, this.projection.sourceRevision) ||
      target.sourceContextId !== projectionShot.sourceContextId ||
      target.sourceShotId !== sourceShotId ||
      target.productionId !== this.projection.productionId ||
      target.shotId !== projectionShot.hostShotId ||
      target.referenceSha256 !== projectionShot.referenceSha256 ||
      target.referenceSha256 !== planShot.expectedSha256
    ) {
      return {
        ok: false,
        blocker: blocker("review_stale", "主机返回的参考目标与本地受信任导入/计划不一致。"),
      };
    }
    return { ok: true };
  }

  private receiptMatches(
    receipt: LocalDramaReviewRecord,
    identity: ParkComfyReviewIdentity,
    reviewId: string,
    expectedRevision?: number,
  ): boolean {
    return (
      receipt.reviewId === reviewId &&
      receipt.status === "approved" &&
      receipt.approvedRevision !== null &&
      receipt.externalProjectId === identity.externalProjectId &&
      receipt.sourceContextId === identity.sourceContextId &&
      receipt.sourceShotId === identity.sourceShotId &&
      receipt.productionId === identity.productionId &&
      receipt.shotId === identity.hostShotId &&
      receipt.referenceSha256 === identity.referenceSha256 &&
      receipt.reviewedBy.issuer === identity.reviewer.issuer &&
      receipt.reviewedBy.subject === identity.reviewer.subject &&
      sameReviewSourceRevision(receipt.sourceRevision, identity.sourceRevision) &&
      (expectedRevision === undefined ||
        receipt.approvedRevision === expectedRevision + 1)
    );
  }

  /** Re-query only the original stored review id; never submit or mint one. */
  private async recover(
    record: ParkComfyReviewLedgerRecord,
  ): Promise<ParkComfyReviewLedgerRecord> {
    if (record.status !== "pending" && record.status !== "unknown") {
      return record;
    }
    try {
      const receipt = await this.port.getReview({
        reviewId: record.reviewId,
        externalProjectId: record.externalProjectId,
      });
      if (receipt.status === "approved") {
        return await this.ledger.markApproved(record.reviewId, receipt);
      }
      return await this.ledger.markUnknown(record.reviewId, "factory_unknown");
    } catch (error) {
      if (isLocalDramaReviewError(error)) {
        if (error.code === "reviewer_denied" || error.code === "review_disabled") {
          return await this.ledger.markBlocked(record.reviewId, error.code);
        }
        // `context_denied` on an intent the factory never saw stays unknown;
        // it is never re-submitted by a read.
      }
      return record;
    }
  }

  async getState(reviewer: LocalDramaReviewReviewedBy): Promise<ParkComfyPublicReviews> {
    if (
      this.projection.status !== "needs_confirmation" ||
      this.projection.productionId === null ||
      this.projection.shots.length === 0
    ) {
      return this.emptyState([
        blocker("trusted_import_needs_confirmation", "受信任导入尚未完成，无法进行参考图审核。"),
      ]);
    }
    let records = await this.ledger.listForProject(this.projectId);
    const shots: ParkComfyPublicReviewShot[] = [];
    for (let index = 0; index < this.plan.shots.length; index += 1) {
      const planShot = this.plan.shots[index];
      if (planShot === undefined) continue;
      const identity = this.identity(planShot.sourceShotId, reviewer);
      if (identity === undefined) continue;
      const reviewId = deriveParkComfyReviewId(identity);
      let record = records.find((entry) => entry.reviewId === reviewId);
      if (record !== undefined) {
        record = await this.recover(record);
        records = await this.ledger.listForProject(this.projectId);
        record = records.find((entry) => entry.reviewId === reviewId);
      }
      const projectionShot = this.projection.shots.find(
        (shot) => shot.sourceShotId === planShot.sourceShotId,
      );
      const local =
        projectionShot === undefined
          ? {
              blocker: blocker(
                "trusted_import_not_ready",
                "镜头不属于当前受信任导入结果。",
              ),
            }
          : await this.loadReference(planShot, projectionShot);
      const reference = local.reference;
      let state: ParkComfyPublicReviewState;
      let blockers: ParkComfyBlocker[] = [];
      if (local.blocker !== undefined) {
        state = "blocked";
        blockers = [local.blocker];
      } else if (record === undefined) {
        const stale = records.some(
          (entry) =>
            entry.sourceShotId === planShot.sourceShotId &&
            entry.status === "approved" &&
            entry.reviewId !== reviewId,
        );
        state = stale ? "stale" : "pending";
        blockers = stale
          ? [blocker("review_stale", "旧的参考图确认已不适用于当前导入/图片。")]
          : [blocker("review_required", "此参考图尚未由项目创建者确认。")];
      } else if (record.status === "approved" && record.receipt !== undefined) {
        state =
          this.receiptMatches(record.receipt, identity, reviewId)
            ? "approved_historical"
            : "stale";
        blockers =
          state === "approved_historical"
            ? []
            : [blocker("review_stale", "历史回执与当前参考图不再一致。")];
        if (state === "approved_historical" && projectionShot !== undefined) {
          // A receipt is historical evidence only. Probe the fresh target so a
          // replacement or a withdrawn mapping is surfaced as stale/blocked,
          // never silently upgraded.
          try {
            const target = await this.port.getTarget({
              sourceContextId: projectionShot.sourceContextId,
              externalProjectId: this.externalProjectId,
            });
            const verified = await this.verifyTarget(target, planShot.sourceShotId);
            if (!verified.ok) {
              state = "stale";
              blockers = [verified.blocker];
            }
          } catch (error) {
            if (errorIsDefinitiveReviewDenial(error)) {
              state = "blocked";
              blockers = [
                blocker("review_blocked", "当前映射或审核身份已拒绝该历史回执。"),
              ];
            } else if (
              isLocalDramaReviewError(error) &&
              (error.code === "reference_changed" ||
                error.code === "revision_conflict")
            ) {
              state = "stale";
              blockers = [
                blocker(
                  error.code === "reference_changed"
                    ? "review_reference_changed"
                    : "review_stale",
                  error.code === "reference_changed"
                    ? "当前参考图已被替换；历史回执不再是当前批准。"
                    : "制作修订已变化；历史回执不再是当前批准。",
                ),
              ];
            } else {
              state = "unknown";
              blockers = [
                blocker("review_target_unavailable", "无法读取当前参考目标；历史回执待重新验证。"),
              ];
            }
          }
        }
      } else if (record.status === "blocked") {
        state = "blocked";
        blockers = [blocker("review_blocked", "工厂/映射已拒绝该参考图审核。")];
      } else {
        state = "unknown";
        blockers = [
          blocker("review_unknown", "参考评审结果未知；只按原审核 ID 查询，不自动重发。"),
        ];
      }
      shots.push(
        Object.freeze({
          sourceShotId: planShot.sourceShotId,
          order: index + 1,
          state,
          referenceUrl: reference?.url ?? null,
          blockers: Object.freeze(blockers),
        }),
      );
    }
    const blockers = dedupeBlockers(shots.flatMap((shot) => shot.blockers));
    return Object.freeze({
      projectId: this.projectId,
      configured: true,
      available: true,
      approvalScope: "historical" as const,
      currentApprovalNotAsserted: true as const,
      notice: HISTORICAL_NOTICE,
      shots: Object.freeze(shots),
      blockers: Object.freeze(blockers),
    });
  }

  private emptyState(blockers: readonly ParkComfyBlocker[]): ParkComfyPublicReviews {
    return Object.freeze({
      projectId: this.projectId,
      configured: false,
      available: false,
      approvalScope: "historical" as const,
      currentApprovalNotAsserted: true as const,
      notice: HISTORICAL_NOTICE,
      shots: Object.freeze([]),
      blockers: Object.freeze(dedupeBlockers(blockers)),
    });
  }

  /**
   * The explicit user confirm click. It fetches a fresh target, persists the
   * intent before POST, and only replays the exact same stable submission.
   */
  async confirm(input: {
    readonly sourceShotId: string;
    readonly reviewer: LocalDramaReviewReviewedBy;
  }): Promise<ParkComfyReviewMutationResult> {
    const shot = this.shotFor(input.sourceShotId);
    const identity = this.identity(input.sourceShotId, input.reviewer);
    if (shot === undefined || identity === undefined) {
      return failure(400, "invalid_request", "所选镜头不属于当前受信任导入。");
    }
    const reviewId = deriveParkComfyReviewId(identity);
    let target: LocalDramaReviewTarget;
    try {
      target = await this.port.getTarget({
        sourceContextId: shot.projectionShot.sourceContextId,
        externalProjectId: this.externalProjectId,
      });
    } catch (error) {
      const existing = await this.ledger.get(reviewId);
      if (existing !== undefined && isLocalDramaReviewError(error)) {
        await this.ledger
          .markBlocked(reviewId, error.code)
          .catch(() => undefined);
      }
      return submitFailure(error);
    }
    const verified = await this.verifyTarget(target, input.sourceShotId);
    if (!verified.ok) {
      await this.ledger.markBlocked(reviewId, "reference_changed").catch(() => undefined);
      return failure(409, "reference_changed", verified.blocker.message, [
        verified.blocker,
      ]);
    }
    const payloadHash = parkComfyReviewPayloadHash({
      reviewId,
      externalProjectId: this.externalProjectId,
      sourceRevision: target.sourceRevision,
      sourceContextId: target.sourceContextId,
      sourceShotId: target.sourceShotId,
      productionId: target.productionId,
      shotId: target.shotId,
      referenceSha256: target.referenceSha256,
      expectedRevision: target.expectedRevision,
      reviewer: input.reviewer,
    });
    const existing = await this.ledger.get(reviewId);
    if (existing !== undefined) {
      // An already-committed historical receipt is replayed as-is. Clicking
      // again never mints a new approval nor asserts the current image.
      if (
        existing.status === "approved" &&
        existing.receipt !== undefined &&
        reviewIdentityMatchesRecord(identity, existing) &&
        this.receiptMatches(existing.receipt, identity, reviewId)
      ) {
        return { ok: true, data: await this.getState(input.reviewer) };
      }
      if (existing.payloadHash !== payloadHash) {
        // The image/shot snapshot is unchanged but the host revision moved.
        // An explicit click may replay the *exact stored* POST identity so the
        // factory can reconcile its own effect; it never reuses this id with a
        // different payload.
        if (
          existing.status !== "approved" &&
          reviewIdentityMatchesRecord(identity, existing)
        ) {
          return this.submitStored(
            {
              reviewId,
              externalProjectId: existing.externalProjectId,
              sourceRevision: existing.sourceRevision,
              sourceContextId: existing.sourceContextId,
              sourceShotId: existing.sourceShotId,
              productionId: existing.productionId,
              shotId: existing.hostShotId,
              referenceSha256: existing.referenceSha256,
              expectedRevision: existing.expectedRevision,
              action: "approve-reference",
              reviewedBy: input.reviewer,
            },
            identity,
            existing.expectedRevision,
          );
        }
        return failure(409, "review_conflict", "同一个审核身份已绑定不同内容；未提交新批准。", [
          blocker("review_blocked", "同一个审核身份已绑定不同内容。"),
        ]);
      }
    }
    let record: ParkComfyReviewLedgerRecord;
    try {
      const begun = await this.ledger.begin({
        identity,
        expectedRevision: target.expectedRevision,
        payloadHash,
      });
      record = begun.record;
    } catch (error) {
      if (error instanceof ParkComfyReviewLedgerConflictError) {
        return failure(409, "review_conflict", "同一个审核身份已绑定不同内容；未提交新批准。", [
          blocker("review_blocked", "同一个审核身份已绑定不同内容。"),
        ]);
      }
      return failure(503, "state_store_unavailable", "参考评审状态存储不可用。");
    }
    // Same unchanged target/click and an already committed receipt: replay the
    // durable receipt, never a second approval.
    if (
      record.status === "approved" &&
      record.receipt !== undefined &&
      reviewIdentityMatchesRecord(identity, record)
    ) {
      return { ok: true, data: await this.getState(input.reviewer) };
    }
    return this.submitStored(
      {
        reviewId,
        externalProjectId: target.externalProjectId,
        sourceRevision: target.sourceRevision,
        sourceContextId: target.sourceContextId,
        sourceShotId: target.sourceShotId,
        productionId: target.productionId,
        shotId: target.shotId,
        referenceSha256: target.referenceSha256,
        expectedRevision: target.expectedRevision,
        action: "approve-reference",
        reviewedBy: input.reviewer,
      },
      identity,
      target.expectedRevision,
    );
  }

  /** One exact POST; success commits the receipt, ambiguity never approves. */
  private async submitStored(
    payload: {
      readonly reviewId: string;
      readonly externalProjectId: string;
      readonly sourceRevision: LocalDramaReviewTarget["sourceRevision"];
      readonly sourceContextId: string;
      readonly sourceShotId: string;
      readonly productionId: string;
      readonly shotId: string;
      readonly referenceSha256: string;
      readonly expectedRevision: number;
      readonly action: "approve-reference";
      readonly reviewedBy: LocalDramaReviewReviewedBy;
    },
    identity: ParkComfyReviewIdentity,
    expectedRevision: number,
  ): Promise<ParkComfyReviewMutationResult> {
    const reviewId = payload.reviewId;
    try {
      const receipt = await this.port.submitReview(payload);
      if (!this.receiptMatches(receipt, identity, reviewId, expectedRevision)) {
        await this.ledger.markUnknown(reviewId, "receipt_mismatch").catch(() => undefined);
        return failure(502, "review_outcome_unknown", "回执与提交身份不一致；未视为批准。", [
          blocker("review_unknown", "回执与提交身份不一致；未视为批准。"),
        ]);
      }
      await this.ledger.markApproved(reviewId, receipt);
      return { ok: true, data: await this.getState(payload.reviewedBy) };
    } catch (error) {
      const result = submitFailure(error);
      if (isLocalDramaReviewError(error)) {
        if (error.ambiguous || error.code === "response_invalid") {
          await this.ledger.markUnknown(reviewId, error.code).catch(() => undefined);
        } else if (
          error.code === "review_conflict" ||
          error.code === "reference_changed" ||
          error.code === "revision_conflict" ||
          error.code === "reviewer_denied" ||
          error.code === "review_disabled" ||
          error.code === "context_denied"
        ) {
          await this.ledger.markBlocked(reviewId, error.code).catch(() => undefined);
        }
      }
      return result;
    }
  }

  /**
   * Dynamic admission: every expected shot needs an approved historical receipt
   * whose source identity and reference SHA still match a fresh target and the
   * local plan/image bytes. `ready` means only "allowed to try a fresh host
   * prepare"; it is never a current-approval assertion.
   */
  async admission(): Promise<ParkComfyReviewAdmission> {
    if (
      this.projection.status !== "needs_confirmation" ||
      this.projection.productionId === null ||
      this.projection.shots.length === 0 ||
      this.plan.shots.length !== this.projection.shots.length
    ) {
      return {
        outcome: "blocked",
        blockers: [
          blocker(
            "trusted_import_needs_confirmation",
            "受信任导入尚未完成；没有可用的逐镜头历史确认。",
          ),
        ],
      };
    }
    const records = await this.ledger.listForProject(this.projectId);
    const blockers: ParkComfyBlocker[] = [];
    for (const planShot of this.plan.shots) {
      const projectionShot = this.projection.shots.find(
        (shot) => shot.sourceShotId === planShot.sourceShotId,
      );
      if (projectionShot === undefined) {
        blockers.push(blocker("review_stale", "镜头不属于当前受信任导入。"));
        continue;
      }
      const local = await this.loadReference(planShot, projectionShot);
      if (local.blocker !== undefined) {
        blockers.push(local.blocker);
        continue;
      }
      const candidate = records.find(
        (record) =>
          record.status === "approved" &&
          record.receipt !== undefined &&
          record.projectId === this.projectId &&
          record.externalProjectId === this.externalProjectId &&
          record.sourceShotId === planShot.sourceShotId &&
          record.sourceContextId === projectionShot.sourceContextId &&
          record.productionId === this.projection.productionId &&
          record.hostShotId === projectionShot.hostShotId &&
          record.referenceSha256 === planShot.expectedSha256 &&
          sameReviewSourceRevision(record.sourceRevision, this.projection.sourceRevision),
      );
      if (candidate === undefined) {
        const anyForShot = records.some(
          (record) =>
            record.projectId === this.projectId &&
            record.sourceShotId === planShot.sourceShotId,
        );
        blockers.push(
          anyForShot
            ? blocker("review_stale", `镜头 ${planShot.sourceShotId} 的历史确认已不适用于当前导入/图片。`)
            : blocker("review_required", `镜头 ${planShot.sourceShotId} 尚无历史参考图确认。`),
        );
        continue;
      }
      // The receipt is server-only; its exact identity is re-proved against a
      // fresh target below, so a stale/withdrawn mapping or changed image can
      // never silently admit a prepare.
      const receipt = candidate.receipt;
      if (receipt === undefined) {
        blockers.push(blocker("review_stale", `镜头 ${planShot.sourceShotId} 的回执缺失。`));
        continue;
      }
      try {
        const target = await this.port.getTarget({
          sourceContextId: projectionShot.sourceContextId,
          externalProjectId: this.externalProjectId,
        });
        const verified = await this.verifyTarget(target, planShot.sourceShotId);
        if (!verified.ok && verified.blocker !== undefined) {
          blockers.push(verified.blocker);
          continue;
        }
        const identity = this.identity(planShot.sourceShotId, receipt.reviewedBy);
        if (
          identity === undefined ||
          !this.receiptMatches(receipt, identity, candidate.reviewId)
        ) {
          blockers.push(
            blocker("review_stale", `镜头 ${planShot.sourceShotId} 的回执与当前参考图不再一致。`),
          );
          continue;
        }
      } catch (error) {
        const mapped = submitFailure(error);
        blockers.push(
          errorIsDefinitiveReviewDenial(error)
            ? blocker(
                "review_blocked",
                mapped.ok ? "映射或审核身份已拒绝；暂不放行 prepare。" : mapped.message,
              )
            : blocker("review_target_unavailable", "无法读取当前参考目标；暂不放行 prepare。"),
        );
      }
    }
    if (blockers.length === 0) return { outcome: "ready" };
    return { outcome: "blocked", blockers: dedupeBlockers(blockers) };
  }

  async admissionPart(): Promise<ParkComfyCapabilityPart> {
    const admission = await this.admission();
    return admission.outcome === "ready"
      ? capabilityPart("ready", [])
      : capabilityPart("blocked", admission.blockers);
  }
}

function errorIsDefinitiveReviewDenial(error: unknown): boolean {
  return (
    isLocalDramaReviewError(error) &&
    (error.code === "review_disabled" ||
      error.code === "reviewer_denied" ||
      error.code === "context_denied" ||
      error.code === "unauthenticated")
  );
}

/** Narrow helper for the runtime wiring; keeps the exact plan/projection. */
export function createParkComfyReviewCoordinator(
  options: ParkComfyReviewCoordinatorOptions,
): ParkComfyReviewCoordinator {
  return new ParkComfyReviewCoordinator(options);
}
