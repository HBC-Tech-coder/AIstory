import "server-only";

import path from "node:path";

import {
  createLocalDramaImportHttpClient,
  type LocalDramaImportFetch,
  type LocalDramaImportPort,
} from "./localDramaImport";
import { isLocalDramaImportError } from "./localDramaImport/errors";
import {
  createLocalDramaR1HttpClient,
  type LocalDramaR1Fetch,
  type LocalDramaR1Port,
} from "./localDramaR1";
import {
  createLocalDramaReviewHttpClient,
  type LocalDramaReviewFetch,
  type LocalDramaReviewPort,
  type LocalDramaReviewReviewedBy,
} from "./localDramaReview";
import {
  createLocalDramaProjectHttpClient,
  type LocalDramaProjectFetch,
  type LocalDramaProjectPort,
} from "./localDramaProjects";
import { createLocalMiniDramaParkComfyAuthorityFromEnv } from "./authority";
import { createLocalMiniDramaParkComfyDefaultService } from "./defaultService";
import {
  LocalMiniDramaParkComfyError,
  type LocalMiniDramaParkComfyErrorCode,
} from "./errors";
import { parkComfyFailureStatus } from "./http";
import { isPlainObject, sha256HexValue } from "./identity";
import {
  createParkComfyTrustedImportCoordinator,
  type ParkComfyTrustedImportCoordinator,
} from "./importCoordinator";
import type { ParkComfyImportJournal } from "./importJournal";
import { assertPrivateOperatorPath } from "./operatorPaths";
import {
  FileParkComfyProvisionStore,
  ParkComfyProjectProvisioner,
  parkComfyBlockedProvisionMessage,
  parkComfyProvisionMapping,
  readParkComfyProvisionStatus,
  resolveParkComfyProvisionFileFromEnv,
  type ParkComfyProvisionEvidence,
  type ParkComfyProvisionRecord,
  type ParkComfyProvisionStore,
} from "./projectProvision";
import { capabilityPart, dedupeBlockers, type ParkComfyProjectAuthority } from "./ports";
import { resolveParkComfyArtifactAdopterFromEnv } from "./projectAssetAdopter";
import {
  createParkComfyReviewCoordinator,
  type ParkComfyReviewMutationResult,
} from "./reviewCoordinator";
import {
  createParkComfyReviewLedger,
  resolveParkComfyReviewLedgerFileFromEnv,
  type ParkComfyReviewLedger,
} from "./reviewLedger";
import {
  FileParkComfyRunRepository,
  resolveParkComfyRunsFileFromEnv,
  type ParkComfyRunRepository,
} from "./repository";
import {
  createLocalMiniDramaParkComfyRemoteService,
  createParkComfyOperatorAuth,
  loadParkComfyRemoteOperatorConfigFile,
  type LocalMiniDramaParkComfyRemoteWiring,
  type ParkComfyRemoteOperatorConfig,
  type ParkComfyRemoteProjectMapping,
} from "./remoteService";
import type { LocalMiniDramaParkComfyService } from "./service";
import {
  parkComfyTrustedImportBlockers,
  parkComfyTrustedImportPayloadHash,
  type ParkComfyImportProjection,
  type ParkComfyTrustedImportRequest,
} from "./trustedImport";
import {
  loadParkComfyTrustedImportPlanFile,
  parkComfyTrustedImportPlanFingerprint,
  type ParkComfyTrustedImportPlan,
} from "./trustedImportPlan";
import { buildParkComfyTrustedImportRequest } from "./trustedImportReferences";
import {
  buildParkComfyDonorImportBundle,
  previewParkComfyDonorShots,
  type ParkComfyDonorShotPreview,
  type ParkComfyDonorReadDrama,
  type ParkComfyDonorListAssets,
} from "./donorPlan";
import type {
  LocalMiniDramaParkComfyCapability,
  ParkComfyBlocker,
  ParkComfyBlockerCode,
  ParkComfyPublicImportStatus,
  ParkComfyPublicReviews,
} from "./types";

export type { ParkComfyReviewMutationResult };

/** Exact private operator config selector. Documented in `.env.example`. */
export const PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE_ENV =
  "AISTORY_PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE" as const;
/** Exact trusted import plan selector. Documented in `.env.example`. */
export const PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE_ENV =
  "AISTORY_PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE" as const;

const MAX_PROJECT_ID = 2_147_483_647;
const IMPORT_SELECTION_FIELDS = Object.freeze(["projectId"] as const);

const NOT_STARTED_MESSAGE =
  "受信任导入尚未开始；只有从 park-comfy 面板显式触发的导入才会读取受信任计划并联系私有主机。";
const NOT_CONFIGURED_MESSAGE =
  "显式远程操作员配置或受信任导入计划无效/缺失；未执行导入，也未联系私有主机。";

export type ParkComfyRemoteEnvSelection =
  | { readonly state: "absent" }
  | {
      readonly state: "partial";
      readonly configFile: string | undefined;
      readonly planFile: string | undefined;
    }
  | {
      readonly state: "explicit";
      readonly configFile: string;
      readonly planFile: string;
    };

function selectedEnvPath(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function resolveParkComfyRemoteEnvSelection(
  env: NodeJS.ProcessEnv = process.env,
): ParkComfyRemoteEnvSelection {
  const configFile = selectedEnvPath(
    env[PARK_COMFY_REMOTE_OPERATOR_CONFIG_FILE_ENV],
  );
  const planFile = selectedEnvPath(env[PARK_COMFY_TRUSTED_IMPORT_PLAN_FILE_ENV]);
  if (configFile === undefined && planFile === undefined) {
    return { state: "absent" };
  }
  if (configFile === undefined || planFile === undefined) {
    return { state: "partial", configFile, planFile };
  }
  return { state: "explicit", configFile, planFile };
}

export type ParkComfyImportMutationResult =
  | { readonly ok: true; readonly data: ParkComfyPublicImportStatus }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: LocalMiniDramaParkComfyErrorCode;
      readonly message: string;
    };

export type ParkComfyRemoteRuntimeControllerOptions = {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly loadOperatorConfig?: (
    filePath: string,
  ) => Promise<ParkComfyRemoteOperatorConfig>;
  readonly loadTrustedPlan?: (
    filePath: string,
  ) => Promise<ParkComfyTrustedImportPlan>;
  readonly buildImportRequest?: (input: {
    readonly plan: ParkComfyTrustedImportPlan;
    readonly projectId: number;
  }) => Promise<ParkComfyTrustedImportRequest>;
  readonly baseService?: (env: NodeJS.ProcessEnv) => LocalMiniDramaParkComfyService;
  readonly createRepository?: (env: NodeJS.ProcessEnv) => ParkComfyRunRepository;
  readonly createAuthority?: (
    env: NodeJS.ProcessEnv,
  ) => ParkComfyProjectAuthority;
  readonly artifactAdoption?: ReturnType<
    typeof resolveParkComfyArtifactAdopterFromEnv
  >;
  readonly importPort?: LocalDramaImportPort;
  readonly r1Port?: LocalDramaR1Port;
  readonly reviewPort?: LocalDramaReviewPort;
  readonly provisionPort?: LocalDramaProjectPort;
  readonly provisionStore?: ParkComfyProvisionStore;
  readonly fetchImpl?: LocalDramaImportFetch &
    LocalDramaR1Fetch &
    LocalDramaReviewFetch &
    LocalDramaProjectFetch;
  readonly journal?: ParkComfyImportJournal;
  readonly reviewLedger?: ParkComfyReviewLedger;
  /** Exact donor project reader; defaults to the existing server helper. */
  readonly readDonorDrama?: ParkComfyDonorReadDrama;
  /** Exact ProjectAsset lister; defaults to the existing repository. */
  readonly listDonorAssets?: ParkComfyDonorListAssets;
  /** Explicit server-side scope check before any host call. */
  readonly verifyOperatorScope?: (
    mapping: ParkComfyRemoteProjectMapping,
  ) => Promise<void> | void;
};

type LoadedRemoteSelection = {
  readonly config: ParkComfyRemoteOperatorConfig;
  readonly plan: ParkComfyTrustedImportPlan;
  readonly planFingerprint: string;
  /** Static mapping, or the never-resolved dynamic placeholder. */
  readonly mapping: ParkComfyRemoteProjectMapping | undefined;
  /** Which server-authored source produced this plan. */
  readonly source: "operator_plan" | "donor_snapshot";
  /**
   * Dynamic donor authority derived from the same snapshot/shot/revision and
   * ProjectAsset reference SHA as this plan. Absent for the explicit
   * operator-plan compatibility mode, which keeps the env manifest authority.
   */
  readonly authority?: ParkComfyProjectAuthority;
};

/** Explicit provision-store seam for the route boundary; never browser input. */
export type ParkComfyProvisionStoreOverride = Readonly<{
  readonly provisionStore?: ParkComfyProvisionStore;
}>;

export type ParkComfyProvisionPublicResult = Readonly<{
  /** Public-safe registration state; never a factory id or member. */
  projectStatus: "ready" | "pending" | "blocked";
  label: "本地 ComfyUI";
  message: string;
}>;

function publicImportStatus(input: {
  readonly state: ParkComfyPublicImportStatus["state"];
  readonly configured: boolean;
  readonly available: boolean;
  readonly shotCount: number;
  readonly sourceRevisionLabel: string | null;
  readonly sourceRevisionHash: string | null;
  readonly blockers: readonly ParkComfyBlocker[];
  readonly source?: "operator_plan" | "donor_snapshot" | null;
  readonly shots?: readonly ParkComfyDonorShotPreview[];
}): ParkComfyPublicImportStatus {
  return Object.freeze({
    state: input.state,
    configured: input.configured,
    available: input.available,
    source: input.source ?? null,
    shotCount: input.shotCount,
    sourceRevisionLabel: input.sourceRevisionLabel,
    sourceRevisionHash: input.sourceRevisionHash,
    shots: Object.freeze(
      (input.shots ?? []).map((shot) =>
        Object.freeze({
          sourceShotId: shot.sourceShotId,
          order: shot.order,
          label: shot.label,
          referenceState: shot.referenceState,
        }),
      ),
    ),
    blockers: Object.freeze([...input.blockers]),
  });
}

function notStartedBlocker(message: string): ParkComfyBlocker {
  return { code: "trusted_import_not_started", message };
}

function parseImportSelection(raw: unknown): number | undefined {
  if (!isPlainObject(raw)) return undefined;
  const keys = Object.keys(raw);
  if (
    keys.length !== IMPORT_SELECTION_FIELDS.length ||
    keys.some((key) => !(IMPORT_SELECTION_FIELDS as readonly string[]).includes(key))
  ) {
    return undefined;
  }
  const projectId = raw.projectId;
  if (
    typeof projectId !== "number" ||
    !Number.isSafeInteger(projectId) ||
    projectId <= 0 ||
    projectId > MAX_PROJECT_ID
  ) {
    return undefined;
  }
  return projectId;
}

/**
 * Default runtime/controller around the existing `defaultService` and the
 * tested `createLocalMiniDramaParkComfyRemoteService` builder.
 *
 * - With no explicit private operator config + plan selector it delegates to
 *   the existing fail-closed default service and touches nothing.
 * - Reads (capability/run reads/GET import status) never import and never
 *   contact the private host before an explicit loopback import mutation.
 * - A successful import ends at `needs_confirmation`; the missing human
 *   approval relay keeps capability/start blocked with no video/compose call.
 */
export class ParkComfyRemoteRuntimeController {
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: (() => number) | undefined;
  private readonly loadConfig: (
    filePath: string,
  ) => Promise<ParkComfyRemoteOperatorConfig>;
  private readonly loadPlan: (
    filePath: string,
  ) => Promise<ParkComfyTrustedImportPlan>;
  private readonly buildRequest: (input: {
    readonly plan: ParkComfyTrustedImportPlan;
    readonly projectId: number;
  }) => Promise<ParkComfyTrustedImportRequest>;
  private readonly baseService: (env: NodeJS.ProcessEnv) => LocalMiniDramaParkComfyService;
  private readonly createRepository: (env: NodeJS.ProcessEnv) => ParkComfyRunRepository;
  private readonly createAuthority: (env: NodeJS.ProcessEnv) => ParkComfyProjectAuthority;
  private readonly injectedAdoption:
    | ReturnType<typeof resolveParkComfyArtifactAdopterFromEnv>
    | undefined;
  private readonly importPort: LocalDramaImportPort | undefined;
  private readonly r1Port: LocalDramaR1Port | undefined;
  private readonly reviewPort: LocalDramaReviewPort | undefined;
  private readonly provisionPort: LocalDramaProjectPort | undefined;
  private readonly provisionStore: ParkComfyProvisionStore | undefined;
  private readonly fetchImpl:
    | (LocalDramaImportFetch &
        LocalDramaR1Fetch &
        LocalDramaReviewFetch &
        LocalDramaProjectFetch)
    | undefined;
  private readonly journal: ParkComfyImportJournal | undefined;
  private readonly reviewLedger: ParkComfyReviewLedger | undefined;
  private readonly readDonorDrama: ParkComfyDonorReadDrama | undefined;
  private readonly listDonorAssets: ParkComfyDonorListAssets | undefined;
  private readonly verifyOperatorScope:
    | ((mapping: ParkComfyRemoteProjectMapping) => Promise<void> | void)
    | undefined;

  private wiring: LocalMiniDramaParkComfyRemoteWiring | undefined;
  private wiringSignature: string | undefined;
  private projection: ParkComfyImportProjection | undefined;
  private importedPlan: ParkComfyTrustedImportPlan | undefined;
  private importedSource: "operator_plan" | "donor_snapshot" | null = null;
  private importedProjectId: number | undefined;
  private failedStatus:
    | { readonly projectId: number; readonly status: ParkComfyPublicImportStatus }
    | undefined;
  private importInFlight: Promise<ParkComfyImportMutationResult> | undefined;
  private importInFlightProject: number | undefined;
  /**
   * One run repository object for the whole controller lifetime. Both the
   * pre-import/default service and the imported remote service use it, so the
   * same run file never has two in-process repository instances.
   */
  private repositoryInstance: ParkComfyRunRepository | undefined;
  private baseServiceInstance: LocalMiniDramaParkComfyService | undefined;
  private provisionStoreInstance: ParkComfyProvisionStore | undefined;

  constructor(options: ParkComfyRemoteRuntimeControllerOptions = {}) {
    this.env = options.env ?? process.env;
    this.now = options.now;
    this.loadConfig =
      options.loadOperatorConfig ?? loadParkComfyRemoteOperatorConfigFile;
    this.loadPlan =
      options.loadTrustedPlan ?? loadParkComfyTrustedImportPlanFile;
    this.buildRequest =
      options.buildImportRequest ??
      ((input) =>
        buildParkComfyTrustedImportRequest({
          plan: input.plan,
          projectId: input.projectId,
        }));
    this.baseService =
      options.baseService ??
      ((env) =>
        createLocalMiniDramaParkComfyDefaultService({
          env,
          repository: this.runRepository(),
        }));
    this.createRepository =
      options.createRepository ??
      ((env) =>
        new FileParkComfyRunRepository(resolveParkComfyRunsFileFromEnv(env)));
    this.createAuthority =
      options.createAuthority ??
      ((env) => createLocalMiniDramaParkComfyAuthorityFromEnv(env));
    this.injectedAdoption = options.artifactAdoption;
    this.importPort = options.importPort;
    this.r1Port = options.r1Port;
    this.reviewPort = options.reviewPort;
    this.provisionPort = options.provisionPort;
    this.provisionStore = options.provisionStore;
    this.fetchImpl = options.fetchImpl;
    this.journal = options.journal;
    this.reviewLedger = options.reviewLedger;
    this.readDonorDrama = options.readDonorDrama;
    this.listDonorAssets = options.listDonorAssets;
    this.verifyOperatorScope = options.verifyOperatorScope;
  }

  /** The single lazy run repository shared by every mounted service. */
  private runRepository(): ParkComfyRunRepository {
    this.repositoryInstance ??= this.createRepository(this.env);
    return this.repositoryInstance;
  }

  private base(): LocalMiniDramaParkComfyService {
    this.baseServiceInstance ??= this.baseService(this.env);
    return this.baseServiceInstance;
  }

  private provisionStoreFor(
    override?: ParkComfyProvisionStore,
  ): ParkComfyProvisionStore {
    if (override !== undefined) return override;
    if (this.provisionStore !== undefined) return this.provisionStore;
    this.provisionStoreInstance ??= new FileParkComfyProvisionStore(
      resolveParkComfyProvisionFileFromEnv(this.env),
    );
    return this.provisionStoreInstance;
  }

  /** Exact env selector state without reading a file or contacting a host. */
  getEnvSelection(): ParkComfyRemoteEnvSelection {
    return resolveParkComfyRemoteEnvSelection(this.env);
  }

  /**
   * Mutation-free capability read. Before an explicit import it reports
   * `trusted_import_not_started` and makes no host call; with no explicit
   * selector it is byte-identical to the existing default capability.
   */
  async getCapability(): Promise<LocalMiniDramaParkComfyCapability> {
    if (this.wiring !== undefined) return this.wiring.service.getCapability();
    const selection = resolveParkComfyRemoteEnvSelection(this.env);
    const base = this.base();
    if (selection.state === "absent") return base.getCapability();
    let loaded = false;
    try {
      const dynamic = await this.dynamicSelection();
      if (dynamic.state !== "dynamic") await this.loadSelection();
      loaded = true;
    } catch {
      loaded = false;
    }
    return this.preImportCapability(
      await base.getCapability(),
      loaded,
      this.failedStatus?.status,
    );
  }

  /**
   * Mutation-free service resolution for existing run reads/POSTs. It only
   * uses the mounted remote service after this controller has a projection.
   */
  getService(): LocalMiniDramaParkComfyService {
    return this.wiring?.service ?? this.base();
  }

  /**
   * Explicit import status. It never imports and never contacts the host for a
   * mutation. On a fresh controller the first authorized (owner-gated) read
   * reconciles the phase from the durable provision record, import journal and
   * local review/run stores using the original import id GET only: zero POST,
   * zero new import id, zero upload/approval/job.
   */
  async getPublicImportStatus(
    projectId?: number,
    evidence?: ParkComfyProvisionEvidence,
  ): Promise<ParkComfyPublicImportStatus> {
    const projection = this.projection;
    const importedPlan = this.importedPlan;
    if (
      this.wiring !== undefined &&
      projection !== undefined &&
      importedPlan !== undefined &&
      projectId !== undefined &&
      this.importedProjectId === projectId
    ) {
      return this.statusFromProjection(projection, importedPlan);
    }
    if (this.failedStatus !== undefined && this.failedStatus.projectId === projectId) {
      return this.failedStatus.status;
    }
    if (projectId !== undefined) {
      const reconciled = await this.reconcileFromDurableState(
        projectId,
        evidence,
      );
      if (
        reconciled !== undefined &&
        this.projection !== undefined &&
        this.importedPlan !== undefined &&
        this.importedProjectId === projectId
      ) {
        return this.statusFromProjection(this.projection, this.importedPlan);
      }
    }
    let dynamic:
      | { readonly state: "dynamic"; readonly config: ParkComfyRemoteOperatorConfig }
      | { readonly state: "other" };
    try {
      dynamic = await this.dynamicSelection();
    } catch {
      dynamic = { state: "other" };
    }
    if (dynamic.state === "dynamic") {
      if (projectId === undefined) {
        return publicImportStatus({
          state: "not_started",
          configured: true,
          available: false,
          source: "donor_snapshot",
          shotCount: 0,
          sourceRevisionLabel: null,
          sourceRevisionHash: null,
          shots: [],
          blockers: [
            notStartedBlocker("请先选择 AIstory 项目后再执行受信任导入。"),
          ],
        });
      }
      try {
        const preview = await previewParkComfyDonorShots(
          this.donorPlanOptions(projectId),
        );
        const notReady = preview.shots.filter(
          (shot) => shot.referenceState !== "ready",
        );
        return publicImportStatus({
          state: "not_started",
          configured: true,
          available: true,
          source: "donor_snapshot",
          shotCount: preview.shots.length,
          sourceRevisionLabel: `donor-${preview.revision.slice(0, 12)}`,
          sourceRevisionHash: preview.revision,
          shots: preview.shots,
          blockers: [
            notStartedBlocker(NOT_STARTED_MESSAGE),
            ...(notReady.length === 0
              ? []
              : [
                  {
                    code: "trusted_import_reference_required" as const,
                    message:
                      "部分当前分镜仍缺少本地用户提供的参考图；请由所有者在本地选择文件上传后再导入。",
                  },
                ]),
          ],
        });
      } catch {
        return publicImportStatus({
          state: "not_started",
          configured: true,
          available: false,
          source: "donor_snapshot",
          shotCount: 0,
          sourceRevisionLabel: null,
          sourceRevisionHash: null,
          shots: [],
          blockers: [
            notStartedBlocker(
              "无法读取当前 LocalMiniDrama 项目分镜；未联系私有主机，也未开始导入。",
            ),
          ],
        });
      }
    }
    const selection = resolveParkComfyRemoteEnvSelection(this.env);
    // No private operator config is selected, so there is no factory path at
    // all. The storyboard/reference preview is still honest and useful: it is
    // produced only through the existing local drama/ProjectAsset readers,
    // never from a host token and never by contacting the host.
    if (selection.state === "absent" || selection.configFile === undefined) {
      return this.localPreviewImportStatus(projectId);
    }
    let loaded: LoadedRemoteSelection;
    try {
      loaded = await this.loadSelection();
    } catch {
      return publicImportStatus({
        state: "not_started",
        configured: false,
        available: false,
        shotCount: 0,
        sourceRevisionLabel: null,
        sourceRevisionHash: null,
        blockers: [notStartedBlocker(NOT_CONFIGURED_MESSAGE)],
      });
    }
    if (projectId === undefined) {
      return publicImportStatus({
        state: "not_started",
        configured: true,
        available: false,
        shotCount: 0,
        sourceRevisionLabel: null,
        sourceRevisionHash: null,
        blockers: [
          notStartedBlocker("请先选择 AIstory 项目后再执行受信任导入。"),
        ],
      });
    }
    if (loaded.plan.projectId !== projectId) {
      return publicImportStatus({
        state: "not_started",
        configured: true,
        available: false,
        shotCount: 0,
        sourceRevisionLabel: null,
        sourceRevisionHash: null,
        blockers: [
          notStartedBlocker("受信任导入计划不属于所选项目；未执行导入。"),
        ],
      });
    }
    return publicImportStatus({
      state: "not_started",
      configured: true,
      available: true,
      source: "operator_plan",
      shotCount: loaded.plan.shots.length,
      sourceRevisionLabel: String(loaded.plan.sourceRevision),
      sourceRevisionHash: sha256HexValue(loaded.plan.sourceRevision),
      shots: loaded.plan.shots.map((shot, index) => ({
        sourceShotId: shot.sourceShotId,
        order: index + 1,
        label: shot.sourceShotId,
        referenceState: "ready" as const,
      })),
      blockers: [notStartedBlocker(NOT_STARTED_MESSAGE)],
    });
  }

  /**
   * Honest local-only preview when no private operator config is selected.
   *
   * It reads only the existing `getLocalMiniDramaDrama`/`listProjectAssets`
   * helpers (optionally injected for focused tests), never an operator config,
   * host token, host endpoint or journal, and it never imports/reviews/generates.
   * `configured`/`available` stay false so every factory mutation stays
   * fail-closed: this preview cannot register, import, approve or start.
   */
  private async localPreviewImportStatus(
    projectId: number | undefined,
  ): Promise<ParkComfyPublicImportStatus> {
    const base = {
      state: "not_started" as const,
      configured: false,
      available: false,
      sourceRevisionLabel: null,
      sourceRevisionHash: null,
    };
    if (projectId === undefined) {
      // No project selection exists, so no storyboard/shot is projected at all.
      return publicImportStatus({
        ...base,
        source: null,
        shotCount: 0,
        shots: [],
        blockers: [
          {
            code: "trusted_source_import_not_configured",
            message:
              "尚未提供显式远程操作员配置与受信任导入计划；请先选择 AIstory 项目。",
          },
        ],
      });
    }
    try {
      const preview = await previewParkComfyDonorShots(
        this.donorPlanOptions(projectId),
      );
      const notReady = preview.shots.filter(
        (shot) => shot.referenceState !== "ready",
      );
      return publicImportStatus({
        ...base,
        source: "donor_snapshot",
        shotCount: preview.shots.length,
        sourceRevisionLabel: `donor-${preview.revision.slice(0, 12)}`,
        sourceRevisionHash: preview.revision,
        shots: preview.shots,
        blockers: [
          {
            code: "trusted_source_import_not_configured",
            message:
              "尚未提供显式远程操作员配置与受信任导入计划：可先把本地参考图上传到 AIstory，但尚未导入工厂，也尚未完成审图批准。",
          },
          ...(notReady.length === 0
            ? []
            : [
                {
                  code: "trusted_import_reference_required" as const,
                  message:
                    "部分当前分镜仍缺少本地用户提供的参考图；请由所有者在本地选择文件上传（仍需导入与审图批准）。",
                },
              ]),
        ],
      });
    } catch {
      return publicImportStatus({
        ...base,
        source: null,
        shotCount: 0,
        shots: [],
        blockers: [
          {
            code: "trusted_source_import_not_configured",
            message:
              "显式远程操作员配置与受信任导入计划尚未提供；无法读取当前项目分镜，未联系工厂主机，也未执行导入。",
          },
        ],
      });
    }
  }

  /**
   * Read-only reference-review projection for one exact project. It exposes
   * only safe sourceShotId/order/state and an owner-scoped ProjectAsset URL.
   * Before an explicit import it never contacts the host.
   */
  async getReviewState(
    projectId: number,
    reviewer: LocalDramaReviewReviewedBy,
  ): Promise<ParkComfyPublicReviews> {
    const coordinator = this.wiring?.reviewCoordinator;
    if (
      coordinator !== undefined &&
      this.wiring !== undefined &&
      this.importedProjectId === projectId &&
      this.importedPlan !== undefined
    ) {
      try {
        return await coordinator.getState(reviewer);
      } catch {
        return this.reviewUnavailable(
          projectId,
          "参考评审状态不可用；未进行任何批准。",
        );
      }
    }
    const selection = resolveParkComfyRemoteEnvSelection(this.env);
    return this.reviewUnavailable(
      projectId,
      selection.state === "absent"
        ? "尚未提供显式远程操作员配置与受信任导入计划；没有可审核的参考图。"
        : "受信任导入尚未通过显式操作完成；没有可审核的参考图。",
    );
  }

  /**
   * The explicit owner confirm click. The reviewer identity is supplied only by
   * the route's `requireLocalMiniDramaReviewer`; browser fields never reach it.
   */
  async confirmReview(input: {
    readonly projectId: number;
    readonly sourceShotId: string;
    readonly reviewer: LocalDramaReviewReviewedBy;
  }): Promise<ParkComfyReviewMutationResult> {
    const coordinator = this.wiring?.reviewCoordinator;
    if (
      coordinator === undefined ||
      this.importedProjectId !== input.projectId ||
      this.importedPlan === undefined
    ) {
      return {
        ok: false,
        status: 409,
        code: "trusted_import_not_started",
        message: "受信任导入尚未完成；没有可确认的参考图，也没有发出批准。",
        blockers: [],
      };
    }
    return coordinator.confirm({
      sourceShotId: input.sourceShotId,
      reviewer: input.reviewer,
    });
  }

  private reviewUnavailable(
    projectId: number,
    message: string,
  ): ParkComfyPublicReviews {
    return Object.freeze({
      projectId,
      configured: false,
      available: false,
      approvalScope: "historical" as const,
      currentApprovalNotAsserted: true as const,
      notice:
        "参考图确认只是历史回执；真正开始前主机会再次校验当前 ACL 与当前图片。",
      shots: Object.freeze([]),
      blockers: Object.freeze([
        {
          code: "trusted_import_not_started" as const,
          message,
        },
      ]),
    });
  }

  /**
   * The only import entry point. It validates the explicit plan/mapping and
   * every ProjectAsset reference before the first host call, then imports once
   * through the existing coordinator. The result is never an approval.
   * Concurrent identical requests share one in-flight import.
   */
  async importSelectedProject(
    raw: unknown,
    evidence?: ParkComfyProvisionEvidence,
  ): Promise<ParkComfyImportMutationResult> {
    const projectId = parseImportSelection(raw);
    if (projectId === undefined) {
      return {
        ok: false,
        status: 400,
        code: "invalid_request",
        message: "导入请求必须且只能包含 projectId。",
      };
    }
    if (
      this.importInFlight !== undefined &&
      this.importInFlightProject === projectId
    ) {
      return this.importInFlight;
    }
    const pending = this.runImport(projectId, evidence);
    this.importInFlight = pending;
    this.importInFlightProject = projectId;
    try {
      return await pending;
    } finally {
      if (this.importInFlight === pending) {
        this.importInFlight = undefined;
        this.importInFlightProject = undefined;
      }
    }
  }

  private provisioner(
    config: ParkComfyRemoteOperatorConfig,
    store: ParkComfyProvisionStore,
  ): ParkComfyProjectProvisioner {
    const auth = createParkComfyOperatorAuth(config, this.env);
    const port =
      this.provisionPort ??
      createLocalDramaProjectHttpClient({
        endpoint: config.endpoint,
        auth,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      });
    return new ParkComfyProjectProvisioner({ store, port });
  }

  /**
   * Shared provision resolver for the GET and POST paths: identical evidence
   * validation, static-mapping precedence (including disabled), explicit
   * provisioning requirement and one provision store object. It never contacts
   * the host.
   */
  private async planProvision(
    projectId: number,
    evidence: ParkComfyProvisionEvidence | undefined,
    storeOverride: ParkComfyProvisionStore | undefined,
  ): Promise<
    | Readonly<{ kind: "blocked"; message: string }>
    | Readonly<{
        kind: "static";
        projectStatus: "ready" | "blocked";
        message: string;
      }>
    | Readonly<{
        kind: "dynamic";
        config: ParkComfyRemoteOperatorConfig;
        store: ParkComfyProvisionStore;
        evidence: ParkComfyProvisionEvidence;
      }>
  > {
    if (evidence === undefined || evidence.binding.projectId !== projectId) {
      return {
        kind: "blocked",
        message: "缺少当前所有者的项目证据；未联系私有主机。",
      };
    }
    // Provisioning is independent of trusted import: it reads only the private
    // operator config and never opens/validates the trusted import plan.
    let config: ParkComfyRemoteOperatorConfig;
    try {
      config = await this.loadOperatorConfig();
    } catch {
      return {
        kind: "blocked",
        message: "显式远程操作员配置缺失或无效；未联系私有主机。",
      };
    }
    // A static mapping (including disabled) is authoritative; it never falls
    // back to dynamic provisioning.
    if (config.projectMapping !== undefined) {
      return config.projectMapping.projectId === projectId
        ? {
            kind: "static",
            projectStatus: "ready",
            message: "项目映射已由静态私有配置提供。",
          }
        : {
            kind: "static",
            projectStatus: "blocked",
            message: "静态项目映射优先；未使用动态注册。",
          };
    }
    if (config.projectProvisioning === undefined) {
      return {
        kind: "blocked",
        message: "未显式启用项目注册；未联系私有主机。",
      };
    }
    return {
      kind: "dynamic",
      config,
      store: this.provisionStoreFor(storeOverride),
      evidence,
    };
  }

  /**
   * Explicit project registration/mapping step. It provisions before any
   * trusted import; browser fields never supply owner/creator/sourceBinding.
   * The public result carries no factory project/member/principal/token.
   */
  async provisionSelectedProject(
    raw: unknown,
    evidence: ParkComfyProvisionEvidence | undefined,
    options: ParkComfyProvisionStoreOverride = {},
  ): Promise<ParkComfyProvisionPublicResult> {
    const projectId = parseImportSelection(raw);
    if (projectId === undefined) {
      return {
        projectStatus: "blocked",
        label: "本地 ComfyUI",
        message: "项目注册请求无效。",
      };
    }
    const plan = await this.planProvision(
      projectId,
      evidence,
      options.provisionStore,
    );
    if (plan.kind !== "dynamic") {
      return {
        projectStatus:
          plan.kind === "static" ? plan.projectStatus : ("blocked" as const),
        label: "本地 ComfyUI",
        message: plan.message,
      };
    }
    const result = await this.provisioner(plan.config, plan.store).ensure(
      plan.evidence,
    );
    if (result.kind === "ready") {
      return {
        projectStatus: "ready",
        label: "本地 ComfyUI",
        message: "项目映射已注册。",
      };
    }
    return {
      projectStatus: result.kind,
      label: "本地 ComfyUI",
      message:
        result.kind === "pending"
          ? "项目注册结果未知；只会查询原注册请求，不会再次提交。"
          : parkComfyBlockedProvisionMessage(result.reason),
    };
  }

  /**
   * Read-only registration projection for one exact owner evidence. It goes
   * through the same provision resolver/rules as the POST, shares one store
   * object and never contacts the host or creates a record.
   */
  async getProjectProvisionStatus(
    evidence: ParkComfyProvisionEvidence | undefined,
    options: ParkComfyProvisionStoreOverride = {},
  ): Promise<ParkComfyProvisionPublicResult> {
    const projectId = evidence?.binding.projectId;
    if (projectId === undefined) {
      return {
        projectStatus: "blocked",
        label: "本地 ComfyUI",
        message: "缺少当前所有者的项目证据；未联系私有主机。",
      };
    }
    const plan = await this.planProvision(
      projectId,
      evidence,
      options.provisionStore,
    );
    if (plan.kind !== "dynamic") {
      return {
        projectStatus:
          plan.kind === "static" ? plan.projectStatus : ("blocked" as const),
        label: "本地 ComfyUI",
        message: plan.message,
      };
    }
    let read;
    try {
      read = await readParkComfyProvisionStatus(plan.store, plan.evidence);
    } catch {
      return {
        projectStatus: "blocked",
        label: "本地 ComfyUI",
        message: "请先显式执行项目注册；状态仅在本机服务端记录。",
      };
    }
    if (read.kind === "none") {
      return {
        projectStatus: "blocked",
        label: "本地 ComfyUI",
        message: "请先显式执行项目注册；状态仅在本机服务端记录。",
      };
    }
    return {
      projectStatus: read.state,
      label: "本地 ComfyUI",
      message:
        read.state === "ready"
          ? "项目映射已注册。"
          : read.state === "pending"
            ? "项目注册结果未知；只会查询原注册请求。"
            : parkComfyBlockedProvisionMessage(read.record.reason),
    };
  }

  private async resolveImportMapping(
    loaded: LoadedRemoteSelection,
    projectId: number,
    evidence: ParkComfyProvisionEvidence | undefined,
  ): Promise<
    | { readonly kind: "mapping"; readonly mapping: ParkComfyRemoteProjectMapping }
    | { readonly kind: "static" }
  > {
    if (loaded.config.projectMapping !== undefined) {
      return { kind: "static" };
    }
    if (loaded.config.projectProvisioning === undefined) {
      throw new LocalMiniDramaParkComfyError("project_unavailable", {
        message: "未配置静态项目映射，也未启用项目注册。",
      });
    }
    if (evidence === undefined || evidence.binding.projectId !== projectId) {
      throw new LocalMiniDramaParkComfyError("project_unavailable", {
        message: "缺少当前所有者的项目证据；未联系私有主机。",
      });
    }
    const result = await this.provisioner(
      loaded.config,
      this.provisionStoreFor(undefined),
    ).ensure(evidence);
    if (result.kind !== "ready") {
      throw new LocalMiniDramaParkComfyError("project_unavailable", {
        message: "项目注册尚未确认；未开始受信任导入。",
      });
    }
    return { kind: "mapping", mapping: result.mapping };
  }

  private async runImport(
    projectId: number,
    evidence?: ParkComfyProvisionEvidence,
  ): Promise<ParkComfyImportMutationResult> {
    let loaded: LoadedRemoteSelection;
    try {
      loaded = await this.loadSelectionForProject(projectId, evidence);
    } catch (error) {
      return this.mutationFailure(error);
    }
    if (loaded.plan.projectId !== projectId) {
      return {
        ok: false,
        status: 409,
        code: "invalid_request",
        message: "所选项目与受信任导入计划不一致；未读取素材，也未联系私有主机。",
      };
    }
    // The durable import journal is mandatory before any provision POST, import
    // fetch or upload: an ephemeral journal would break restart reconciliation.
    try {
      this.assertDurableImportJournal(loaded.config);
    } catch (error) {
      return this.mutationFailure(error);
    }
    let mapping: ParkComfyRemoteProjectMapping;
    try {
      const resolved = await this.resolveImportMapping(
        loaded,
        projectId,
        evidence,
      );
      mapping =
        resolved.kind === "static"
          ? (loaded.config.projectMapping as ParkComfyRemoteProjectMapping)
          : resolved.mapping;
    } catch (error) {
      return this.mutationFailure(error);
    }
    if (mapping.externalProjectId !== loaded.plan.externalProjectId) {
      return {
        ok: false,
        status: 409,
        code: "invalid_request",
        message: "受信任导入计划与已注册项目映射不一致；未联系私有主机。",
      };
    }
    let request: ParkComfyTrustedImportRequest;
    try {
      request = await this.buildRequest({
        plan: loaded.plan,
        projectId,
      });
    } catch (error) {
      return this.mutationFailure(error);
    }
    const signature = this.importSignature({
      loaded,
      mapping,
      projectId,
      payloadHash: parkComfyTrustedImportPayloadHash(request),
    });
    if (
      this.wiring !== undefined &&
      this.wiringSignature === signature &&
      this.projection !== undefined &&
      this.importedProjectId === projectId &&
      this.importedPlan !== undefined
    ) {
      return {
        ok: true,
        data: this.statusFromProjection(this.projection, this.importedPlan),
      };
    }
    const auth = createParkComfyOperatorAuth(loaded.config, this.env);
    const importPort =
      this.importPort ??
      createLocalDramaImportHttpClient({
        endpoint: loaded.config.endpoint,
        auth,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      });
    const r1Port =
      this.r1Port ??
      createLocalDramaR1HttpClient({
        endpoint: loaded.config.endpoint,
        auth,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      });
    let projection: ParkComfyImportProjection;
    let coordinator: ParkComfyTrustedImportCoordinator;
    try {
      coordinator = createParkComfyTrustedImportCoordinator(request, {
        port: importPort,
        hostProjectId: mapping.hostProjectId,
        ...(this.journal !== undefined
          ? { journal: this.journal }
          : { journalFile: loaded.config.importJournalFile }),
        ...(this.now === undefined ? {} : { now: this.now }),
      });
      projection = await coordinator.ensure();
      await this.mountRemoteService({
        loaded,
        mapping,
        projection,
        coordinator,
        importPort,
        r1Port,
        signature,
      });
    } catch (error) {
      return this.mutationFailure(error, loaded.plan, projectId);
    }
    return {
      ok: true,
      data: this.statusFromProjection(projection, loaded.plan),
    };
  }

  /**
   * Validate the durable import journal selector. The explicit injected journal
   * (focused tests only) bypasses the file requirement; the product path must
   * name an absolute private file.
   */
  private assertDurableImportJournal(
    config: ParkComfyRemoteOperatorConfig,
  ): void {
    if (this.journal !== undefined) return;
    const file = config.importJournalFile;
    if (
      typeof file !== "string" ||
      file.trim() === "" ||
      !path.isAbsolute(file)
    ) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message:
          "远程导入必须显式配置绝对路径的持久导入日志文件；未联系私有主机。",
      });
    }
    assertPrivateOperatorPath(file, "import journal");
  }

  private importSignature(input: {
    readonly loaded: LoadedRemoteSelection;
    readonly mapping: ParkComfyRemoteProjectMapping;
    readonly projectId: number;
    readonly payloadHash: string;
  }): string {
    return sha256HexValue({
      plan: input.loaded.planFingerprint,
      payloadHash: input.payloadHash,
      projectId: input.projectId,
      mappingRevision: input.mapping.mappingRevision,
      hostProjectId: input.mapping.hostProjectId,
    });
  }

  /**
   * Single remote-service mount shared by the explicit import and the read-only
   * restart reconcile. The run repository is the controller's one object and
   * the authority is the donor-derived one for the dynamic path.
   */
  private async mountRemoteService(input: {
    readonly loaded: LoadedRemoteSelection;
    readonly mapping: ParkComfyRemoteProjectMapping;
    readonly projection: ParkComfyImportProjection;
    readonly coordinator: ParkComfyTrustedImportCoordinator;
    readonly importPort: LocalDramaImportPort;
    readonly r1Port: LocalDramaR1Port;
    readonly signature: string;
  }): Promise<void> {
    const config = input.loaded.config;
    const auth = createParkComfyOperatorAuth(config, this.env);
    const reviewPort =
      this.reviewPort ??
      createLocalDramaReviewHttpClient({
        endpoint: config.endpoint,
        auth,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      });
    const reviewCoordinator =
      input.projection.status === "needs_confirmation" &&
      input.projection.productionId !== null
        ? createParkComfyReviewCoordinator({
            projectId: input.mapping.projectId,
            externalProjectId: input.mapping.externalProjectId,
            hostProjectId: input.mapping.hostProjectId,
            projection: input.projection,
            plan: input.loaded.plan,
            port: reviewPort,
            ledger:
              this.reviewLedger ??
              createParkComfyReviewLedger(
                resolveParkComfyReviewLedgerFileFromEnv(this.env),
              ),
            ...(this.now === undefined ? {} : { now: this.now }),
          })
        : undefined;
    const adoption =
      this.injectedAdoption ?? resolveParkComfyArtifactAdopterFromEnv(this.env);
    const wiring = await createLocalMiniDramaParkComfyRemoteService({
      repository: this.runRepository(),
      authority: input.loaded.authority ?? this.createAuthority(this.env),
      config,
      mapping: input.mapping,
      projection: input.projection,
      coordinator: input.coordinator,
      importPort: input.importPort,
      r1Port: input.r1Port,
      ...(reviewCoordinator === undefined ? {} : { reviewCoordinator }),
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      ...(adoption === undefined ? {} : { artifactAdoption: adoption }),
      ...(this.now === undefined ? {} : { now: this.now }),
      ...(this.verifyOperatorScope === undefined
        ? {}
        : { verifyOperatorScope: this.verifyOperatorScope }),
    });
    this.wiring = wiring;
    this.wiringSignature = input.signature;
    this.projection = input.projection;
    this.importedPlan = input.loaded.plan;
    this.importedSource = input.loaded.source;
    this.importedProjectId = input.mapping.projectId;
    this.failedStatus = undefined;
  }

  private statusFromProjection(
    projection: ParkComfyImportProjection,
    plan: ParkComfyTrustedImportPlan,
  ): ParkComfyPublicImportStatus {
    return publicImportStatus({
      state: projection.status,
      configured: true,
      available: true,
      source: this.importedSource,
      shotCount: projection.shots.length,
      sourceRevisionLabel: String(plan.sourceRevision),
      sourceRevisionHash: sha256HexValue(plan.sourceRevision),
      shots: plan.shots.map((shot, index) => ({
        sourceShotId: shot.sourceShotId,
        order: index + 1,
        label: shot.sourceShotId,
        referenceState: "ready" as const,
      })),
      blockers: parkComfyTrustedImportBlockers(projection),
    });
  }

  private preImportCapability(
    base: LocalMiniDramaParkComfyCapability,
    loaded: boolean,
    failedStatus?: ParkComfyPublicImportStatus,
  ): LocalMiniDramaParkComfyCapability {
    // A prior explicit import failure keeps the same redacted blockers; it never
    // reuses or reveals a plan/path/host identity beyond that public status.
    const trustedImport =
      failedStatus === undefined
        ? capabilityPart("not_configured", [
            notStartedBlocker(
              loaded ? NOT_STARTED_MESSAGE : NOT_CONFIGURED_MESSAGE,
            ),
          ])
        : capabilityPart("blocked", dedupeBlockers(failedStatus.blockers));
    const blockers = dedupeBlockers([
      ...base.video.blockers,
      ...base.composition.blockers,
      ...trustedImport.blockers,
    ]);
    return Object.freeze({
      ...base,
      available: false,
      trustedImport,
      blockers: Object.freeze(blockers),
    });
  }

  /**
   * Private operator config only. Project provisioning/status is independent of
   * trusted import, so this never reads or requires the trusted import plan. A
   * config-only selector is explicit provisioning input; a plan-only selector
   * is still not.
   */
  private async loadOperatorConfig(): Promise<ParkComfyRemoteOperatorConfig> {
    const selection = resolveParkComfyRemoteEnvSelection(this.env);
    if (selection.state === "absent") {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "未提供显式远程操作员配置。",
      });
    }
    if (selection.configFile === undefined) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "只提供了受信任导入计划；缺少显式远程操作员配置。",
      });
    }
    const configFile = assertPrivateOperatorPath(
      selection.configFile,
      "operator config",
    );
    const config = await this.loadConfig(configFile);
    if (config.importJournalFile !== undefined) {
      assertPrivateOperatorPath(config.importJournalFile, "import journal");
    }
    return config;
  }

  private async loadSelection(): Promise<LoadedRemoteSelection> {
    const selection = resolveParkComfyRemoteEnvSelection(this.env);
    if (selection.state === "absent") {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "未提供显式远程操作员配置与受信任导入计划。",
      });
    }
    if (selection.state === "partial") {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "显式远程操作员配置与受信任导入计划必须同时提供。",
      });
    }
    const planFile = assertPrivateOperatorPath(
      selection.planFile,
      "trusted import plan",
    );
    const config = await this.loadOperatorConfig();
    const plan = await this.loadPlan(planFile);
    const mapping = config.projectMapping;
    if (mapping !== undefined) {
      // A static mapping remains authoritative and must match the plan.
      if (plan.projectId !== mapping.projectId) {
        throw new LocalMiniDramaParkComfyError("invalid_request", {
          message: "受信任导入计划与私有项目映射不一致。",
        });
      }
      if (plan.externalProjectId !== mapping.externalProjectId) {
        throw new LocalMiniDramaParkComfyError("invalid_request", {
          message: "受信任导入计划与私有外部项目映射不一致。",
        });
      }
    }
    if (mapping === undefined && config.projectProvisioning === undefined) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "既无静态项目映射，也未显式启用项目注册。",
      });
    }
    return {
      config,
      plan,
      planFingerprint: parkComfyTrustedImportPlanFingerprint(plan),
      mapping,
      source: "operator_plan" as const,
    };
  }

  private donorPlanOptions(projectId: number) {
    return {
      projectId,
      ...(this.readDonorDrama === undefined
        ? {}
        : { readDrama: this.readDonorDrama }),
      ...(this.listDonorAssets === undefined
        ? {}
        : { listAssets: this.listDonorAssets }),
    } as const;
  }

  /**
   * The server-authored source is selected only when the operator config is
   * present, no explicit plan file is configured, and dynamic project
   * registration is explicitly enabled. An explicit plan file always wins.
   */
  private async dynamicSelection(): Promise<
    | {
        readonly state: "dynamic";
        readonly config: ParkComfyRemoteOperatorConfig;
      }
    | { readonly state: "other" }
  > {
    const selection = resolveParkComfyRemoteEnvSelection(this.env);
    if (
      selection.state !== "partial" ||
      selection.configFile === undefined ||
      selection.planFile !== undefined
    ) {
      return { state: "other" };
    }
    const config = await this.loadOperatorConfig();
    if (
      config.projectMapping !== undefined ||
      config.projectProvisioning?.enabled !== true
    ) {
      return { state: "other" };
    }
    return { state: "dynamic", config };
  }

  private async loadSelectionForProject(
    projectId: number,
    evidence: ParkComfyProvisionEvidence | undefined,
  ): Promise<LoadedRemoteSelection> {
    const dynamic = await this.dynamicSelection();
    if (dynamic.state === "other") return this.loadSelection();
    if (evidence === undefined || evidence.binding.projectId !== projectId) {
      throw new LocalMiniDramaParkComfyError("project_unavailable", {
        message: "缺少当前所有者的项目证据；未联系私有主机。",
      });
    }
    const bundle = await buildParkComfyDonorImportBundle({
      ...this.donorPlanOptions(projectId),
      evidence,
    });
    return {
      config: dynamic.config,
      plan: bundle.plan,
      planFingerprint: parkComfyTrustedImportPlanFingerprint(bundle.plan),
      mapping: dynamic.config.projectMapping,
      source: "donor_snapshot" as const,
      authority: bundle.authority,
    };
  }

  /**
   * Read-only restart reconciliation of the durable phase. It rechecks the
   * current owner evidence, operator config, mapping and (when injected) the
   * operator scope, then reads the provision record and the import journal and
   * issues only the original import-id GET. It never POSTs, never creates a new
   * import/upload id, never approves and never starts a job.
   */
  private async reconcileFromDurableState(
    projectId: number,
    evidence: ParkComfyProvisionEvidence | undefined,
  ): Promise<ParkComfyImportProjection | undefined> {
    if (this.wiring !== undefined) {
      return this.importedProjectId === projectId ? this.projection : undefined;
    }
    if (
      this.importInFlight !== undefined &&
      this.importInFlightProject === projectId
    ) {
      return undefined;
    }
    if (resolveParkComfyRemoteEnvSelection(this.env).state === "absent") {
      return undefined;
    }
    let loaded: LoadedRemoteSelection;
    try {
      loaded = await this.loadSelectionForProject(projectId, evidence);
    } catch {
      return undefined;
    }
    if (loaded.plan.projectId !== projectId) return undefined;
    try {
      this.assertDurableImportJournal(loaded.config);
    } catch {
      return undefined;
    }
    // A read-only reconcile is retried on every authorized GET. Transient host,
    // query, store or ACL failures and a journaled import that is temporarily
    // unavailable must never be cached as a permanent miss: the documented
    // phase could otherwise only recover through a restart or plan change.
    const mapping = await this.reconcileMapping(loaded, projectId, evidence);
    if (mapping === undefined) return undefined;
    if (
      mapping.projectId !== projectId ||
      mapping.externalProjectId !== loaded.plan.externalProjectId
    ) {
      return undefined;
    }
    if (this.verifyOperatorScope !== undefined) {
      try {
        await this.verifyOperatorScope(mapping);
      } catch {
        return undefined;
      }
    }
    let request: ParkComfyTrustedImportRequest;
    try {
      request = await this.buildRequest({ plan: loaded.plan, projectId });
    } catch {
      return undefined;
    }
    const signature = this.importSignature({
      loaded,
      mapping,
      projectId,
      payloadHash: parkComfyTrustedImportPayloadHash(request),
    });
    if (this.wiring !== undefined && this.wiringSignature === signature) {
      return this.projection;
    }
    const auth = createParkComfyOperatorAuth(loaded.config, this.env);
    const importPort =
      this.importPort ??
      createLocalDramaImportHttpClient({
        endpoint: loaded.config.endpoint,
        auth,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      });
    const r1Port =
      this.r1Port ??
      createLocalDramaR1HttpClient({
        endpoint: loaded.config.endpoint,
        auth,
        ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      });
    let projection: ParkComfyImportProjection | undefined;
    try {
      const coordinator = createParkComfyTrustedImportCoordinator(request, {
        port: importPort,
        hostProjectId: mapping.hostProjectId,
        ...(this.journal !== undefined
          ? { journal: this.journal }
          : { journalFile: loaded.config.importJournalFile }),
        ...(this.now === undefined ? {} : { now: this.now }),
      });
      projection = await coordinator.recover();
      if (projection === undefined) return undefined;
      await this.mountRemoteService({
        loaded,
        mapping,
        projection,
        coordinator,
        importPort,
        r1Port,
        signature,
      });
    } catch {
      return undefined;
    }
    return projection;
  }

  /**
   * Read-only mapping recovery for the reconcile path. A static mapping is
   * authoritative; the dynamic path requires an already pinned provision
   * receipt and never submits/queries the original provision request.
   */
  private async reconcileMapping(
    loaded: LoadedRemoteSelection,
    projectId: number,
    evidence: ParkComfyProvisionEvidence | undefined,
  ): Promise<ParkComfyRemoteProjectMapping | undefined> {
    if (loaded.config.projectMapping !== undefined) {
      return loaded.config.projectMapping;
    }
    if (loaded.config.projectProvisioning === undefined) return undefined;
    if (evidence === undefined || evidence.binding.projectId !== projectId) {
      return undefined;
    }
    let record: ParkComfyProvisionRecord | undefined;
    try {
      const read = await readParkComfyProvisionStatus(
        this.provisionStoreFor(undefined),
        evidence,
      );
      if (read.kind !== "existing" || read.state !== "ready") return undefined;
      record = read.record;
    } catch {
      return undefined;
    }
    if (record.receipt === undefined) return undefined;
    return parkComfyProvisionMapping(record.receipt, projectId);
  }

  private recordFailedStatus(
    projectId: number,
    plan: ParkComfyTrustedImportPlan,
    code: ParkComfyBlockerCode,
    message: string,
  ): void {
    this.failedStatus = {
      projectId,
      status: publicImportStatus({
        state: "failed",
        configured: true,
        available: true,
        shotCount: plan.shots.length,
        sourceRevisionLabel: String(plan.sourceRevision),
        sourceRevisionHash: sha256HexValue(plan.sourceRevision),
        blockers: [{ code, message }],
      }),
    };
  }

  private mutationFailure(
    error: unknown,
    plan?: ParkComfyTrustedImportPlan,
    projectId?: number,
  ): ParkComfyImportMutationResult {
    if (error instanceof LocalMiniDramaParkComfyError) {
      return {
        ok: false,
        status: parkComfyFailureStatus(error.code),
        code: error.code,
        message: error.message,
      };
    }
    if (isLocalDramaImportError(error)) {
      if (
        error.code === "import_conflict" ||
        error.code === "conflict" ||
        error.code === "request_conflict"
      ) {
        if (plan !== undefined && projectId !== undefined) {
          this.recordFailedStatus(
            projectId,
            plan,
            "trusted_import_conflict",
            "同一受信任导入身份已绑定不同内容；未上传素材，也未创建新导入。",
          );
        }
        return {
          ok: false,
          status: 409,
          code: "run_identity_conflict",
          message:
            "同一受信任导入身份已绑定不同内容；未上传素材，也未创建新导入。",
        };
      }
      if (
        error.code === "auth_invalid" ||
        error.code === "unauthenticated" ||
        error.code === "forbidden"
      ) {
        if (plan !== undefined && projectId !== undefined) {
          this.recordFailedStatus(
            projectId,
            plan,
            "trusted_import_failed",
            "私有主机认证失败；未开始任何生成。",
          );
        }
        return {
          ok: false,
          status: 403,
          code: "provider_unavailable",
          message: "私有主机认证失败；未开始任何生成。",
        };
      }
      if (plan !== undefined && projectId !== undefined) {
        this.recordFailedStatus(
          projectId,
          plan,
          "trusted_import_failed",
          "受信任导入未完成；未开始任何生成。",
        );
      }
      return {
        ok: false,
        status: 502,
        code: "provider_unavailable",
        message: "受信任导入未完成；未开始任何生成。",
      };
    }
    return {
      ok: false,
      status: 500,
      code: "internal_error",
      message: "受信任导入边界 fail-closed。",
    };
  }
}

let defaultController: ParkComfyRemoteRuntimeController | undefined;

export function getParkComfyRemoteRuntimeController(): ParkComfyRemoteRuntimeController {
  defaultController ??= new ParkComfyRemoteRuntimeController();
  return defaultController;
}
