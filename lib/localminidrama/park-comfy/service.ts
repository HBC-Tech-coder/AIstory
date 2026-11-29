import "server-only";

import {
  evaluateParkComfyCompositionReadiness,
  validateParkComfyComposedArtifact,
} from "./composition";
import {
  LocalMiniDramaParkComfyError,
  type LocalMiniDramaParkComfyErrorCode,
} from "./errors";
import {
  deriveComposeRequestId,
  deriveRunId,
  isBoundedId,
} from "./identity";
import {
  isLocalDramaR1Error,
  parseLocalDramaR1Capability,
  type LocalDramaR1ArtifactMetadata,
  type LocalDramaR1ArtifactResponse,
  type LocalDramaR1Capability,
  type LocalDramaR1Job,
  type LocalDramaR1Port,
  type LocalDramaR1PreparedContext,
  type LocalDramaR1VerifiedContent,
} from "./localDramaR1";
import {
  buildParkComfyCapability,
  capabilityPart,
  dedupeBlockers,
  type ParkComfyArtifactAdopter,
  type ParkComfyCapabilityProvider,
  type ParkComfyComposeInputVerifier,
  type ParkComfyPerShotBindingResolver,
  type ParkComfyProjectAuthority,
} from "./ports";
import type {
  ParkComfyMutableRun,
  ParkComfyMutableShot,
  ParkComfyRunRepository,
} from "./repository";
import { toPublicRunDto } from "./state";
import {
  buildTrustedProductionMapping,
  parseParkComfyActionInput,
  parseParkComfyStartInput,
} from "./trustedContext";
import type {
  LocalMiniDramaParkComfyCapability,
  ParkComfyActionInput,
  ParkComfyBlocker,
  ParkComfyBlockerCode,
  ParkComfyCapabilityPart,
  ParkComfyComposeClipIdentity,
  ParkComfyComposeHostBinding,
  ParkComfyExpectedHostIdentity,
  ParkComfyOperation,
  ParkComfyPersistedRun,
  ParkComfyPersistedShot,
  ParkComfyPublicRun,
  ParkComfyRecipeBinding,
  ParkComfyRunStatus,
  ParkComfyShotHostBinding,
  ParkComfySourceBinding,
  ParkComfyTrustedMapping,
} from "./types";

export type ParkComfyServiceFailure = {
  readonly ok: false;
  readonly code: LocalMiniDramaParkComfyErrorCode;
  readonly message: string;
  readonly blockers: readonly ParkComfyBlocker[];
};

export type ParkComfyServiceResult<T> =
  | { readonly ok: true; readonly data: T }
  | ParkComfyServiceFailure;

export type LocalMiniDramaParkComfyServiceOptions = {
  readonly repository: ParkComfyRunRepository;
  readonly authority: ParkComfyProjectAuthority;
  /** Typed server-only `local-drama-r1` port. No default endpoint/token. */
  readonly port?: LocalDramaR1Port;
  /** Explicit purchased recipe. Unavailable recipe keeps the UI blocked. */
  readonly recipe?: ParkComfyRecipeBinding;
  /** Host-owned source bindings for the two host operations. */
  readonly bindings?: {
    readonly video?: ParkComfySourceBinding;
    readonly compose?: ParkComfySourceBinding;
  };
  /**
   * Server-only per-shot binding resolver. Production video runs use this; the
   * legacy static `bindings.video` is a single-shot-only compatibility path.
   */
  readonly perShotBindings?: ParkComfyPerShotBindingResolver;
  /**
   * Server-only compose-input verifier. Composition stays blocked and no
   * compose prepare/submit happens unless this is explicitly injected.
   */
  readonly composeVerifier?: ParkComfyComposeInputVerifier;
  /**
   * Stable per-run compose registration id. The host keys a prepared compose
   * context by registration id, so a changed run must never reuse another
   * run's registration. Defaults to the static compose binding id.
   */
  readonly composeRegistrationId?: (runId: string) => string;
  /**
   * Server-only trusted-import capability seam. When supplied and not `ready`,
   * the production start button stays blocked even if video is otherwise ready.
   */
  readonly trustedImport?:
    | ParkComfyCapabilityPart
    | (() => ParkComfyCapabilityPart | Promise<ParkComfyCapabilityPart>);
  /** Server-only ProjectAsset adoption bridge; absent keeps results non-adopted. */
  readonly artifactAdoption?: ParkComfyArtifactAdopter;
  readonly capability?: ParkComfyCapabilityProvider;
  readonly now?: () => number;
};

export function createLocalMiniDramaParkComfyService(
  options: LocalMiniDramaParkComfyServiceOptions,
): LocalMiniDramaParkComfyService {
  return new LocalMiniDramaParkComfyService(options);
}

const TERMINAL_RUN_STATUSES = new Set<ParkComfyRunStatus>([
  "succeeded",
  "failed",
  "cancelled",
]);
const MAX_STEPS = 8;

function failure(
  code: LocalMiniDramaParkComfyErrorCode,
  options: {
    message?: string;
    blockers?: readonly ParkComfyBlocker[];
  } = {},
): ParkComfyServiceFailure {
  const error = new LocalMiniDramaParkComfyError(code, options);
  return {
    ok: false,
    code: error.code,
    message: error.message,
    blockers: error.blockers,
  };
}

function failureFromError(error: unknown): ParkComfyServiceFailure {
  if (error instanceof LocalMiniDramaParkComfyError) {
    return {
      ok: false,
      code: error.code,
      message: error.message,
      blockers: error.blockers,
    };
  }
  return failure("internal_error");
}

function appendBlocker(
  blockers: readonly ParkComfyBlocker[],
  blocker: ParkComfyBlocker,
): ParkComfyBlocker[] {
  return dedupeBlockers([...blockers, blocker]);
}

function withoutBlocker(
  blockers: readonly ParkComfyBlocker[],
  code: ParkComfyBlockerCode,
): ParkComfyBlocker[] {
  return blockers.filter((blocker) => blocker.code !== code);
}

function requestStateFromJob(
  status: LocalDramaR1Job["status"],
): "queued" | "running" | "succeeded" | "failed" | "unknown" {
  switch (status) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    default:
      return "unknown";
  }
}

function terminalRun(status: ParkComfyRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

function sameShotHostBinding(
  left: ParkComfyShotHostBinding,
  right: ParkComfyShotHostBinding,
): boolean {
  return (
    left.registrationId === right.registrationId &&
    left.sourceContextId === right.sourceContextId &&
    left.hostProjectId === right.hostProjectId &&
    left.hostProductionId === right.hostProductionId &&
    left.hostShotId === right.hostShotId
  );
}

function hostShotKey(binding: ParkComfyShotHostBinding): string {
  return [
    binding.hostProjectId,
    binding.hostProductionId,
    binding.hostShotId,
  ].join("\0");
}

const RUN_LOCKS = new Map<string, Promise<void>>();

async function withRunLock<T>(
  runId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = RUN_LOCKS.get(runId) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  RUN_LOCKS.set(runId, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (RUN_LOCKS.get(runId) === tail) RUN_LOCKS.delete(runId);
  }
}

type PortCall<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly unknown: boolean;
      readonly code: string;
    };

function missingConfigBlocker(
  code: ParkComfyBlockerCode,
  message: string,
): ParkComfyBlocker {
  return { code, message };
}

export class LocalMiniDramaParkComfyService {
  private readonly repository: ParkComfyRunRepository;
  private readonly authority: ParkComfyProjectAuthority;
  private readonly port: LocalDramaR1Port | undefined;
  private readonly recipe: ParkComfyRecipeBinding | undefined;
  private readonly videoBinding: ParkComfySourceBinding | undefined;
  private readonly composeBinding: ParkComfySourceBinding | undefined;
  private readonly perShotBindings: ParkComfyPerShotBindingResolver | undefined;
  private readonly composeVerifier: ParkComfyComposeInputVerifier | undefined;
  private readonly composeRegistrationSeed:
    | ((runId: string) => string)
    | undefined;
  private readonly trustedImportProvider:
    | ParkComfyCapabilityPart
    | (() => ParkComfyCapabilityPart | Promise<ParkComfyCapabilityPart>)
    | undefined;
  private readonly adoption: ParkComfyArtifactAdopter | undefined;
  private readonly capabilityProvider: ParkComfyCapabilityProvider | undefined;
  private readonly now: () => number;

  constructor(options: LocalMiniDramaParkComfyServiceOptions) {
    if (!options || typeof options !== "object" || options.repository === undefined) {
      throw new LocalMiniDramaParkComfyError("internal_error");
    }
    this.repository = options.repository;
    this.authority = options.authority;
    this.port = options.port;
    this.recipe = options.recipe;
    this.videoBinding = options.bindings?.video;
    this.composeBinding = options.bindings?.compose;
    this.perShotBindings = options.perShotBindings;
    this.composeVerifier = options.composeVerifier;
    this.composeRegistrationSeed = options.composeRegistrationId;
    this.trustedImportProvider = options.trustedImport;
    this.adoption = options.artifactAdoption;
    this.capabilityProvider = options.capability;
    this.now = options.now ?? Date.now;
  }

  async getCapability(): Promise<LocalMiniDramaParkComfyCapability> {
    if (this.capabilityProvider !== undefined) {
      return await this.capabilityProvider();
    }
    return this.evaluateCapability();
  }

  private checkedAt(): string {
    return new Date(this.now()).toISOString();
  }

  /**
   * Honest trusted-import capability. An imported project is never `ready`
   * until the later human approval relay exists; a browser flag, service
   * identity or a successful upload/import never counts as approval.
   */
  private async resolveTrustedImportPart(): Promise<ParkComfyCapabilityPart> {
    const provider = this.trustedImportProvider;
    if (provider === undefined) {
      return capabilityPart("not_configured", [
        missingConfigBlocker(
          "trusted_source_import_not_configured",
          "受信任新剧本/素材导入尚未实现；浏览器项目 ID 不能推断来源授权。",
        ),
      ]);
    }
    if (typeof provider !== "function") {
      return provider;
    }
    try {
      return await provider();
    } catch {
      return capabilityPart("blocked", [
        missingConfigBlocker(
          "trusted_source_import_not_configured",
          "受信任导入状态不可用；不会开始生成，也不会把失败当作批准。",
        ),
      ]);
    }
  }

  /** Legacy static video binding is valid only when it names one host shot. */
  private legacyVideoHost(): ParkComfyExpectedHostIdentity | undefined {
    const host = this.videoBinding?.host;
    return host !== undefined && typeof host.hostShotId === "string"
      ? host
      : undefined;
  }

  private hasVideoBinding(): boolean {
    return this.perShotBindings !== undefined || this.legacyVideoHost() !== undefined;
  }

  /** Compose source binding must name one host production and no host shot. */
  private composeHost(): ParkComfyExpectedHostIdentity | undefined {
    const host = this.composeBinding?.host;
    return host !== undefined && host.hostShotId === null ? host : undefined;
  }

  private hasComposeBinding(): boolean {
    return this.composeBinding !== undefined && this.composeHost() !== undefined;
  }

  private async evaluateCapability(): Promise<LocalMiniDramaParkComfyCapability> {
    const checkedAt = this.checkedAt();
    const trustedImport = await this.resolveTrustedImportPart();
    const importReady =
      this.trustedImportProvider === undefined ||
      trustedImport.state === "ready";
    const notConfigured = (
      videoMessage: string,
      composeMessage: string,
    ): LocalMiniDramaParkComfyCapability =>
      buildParkComfyCapability({
        video: capabilityPart("not_configured", [
          {
            code: "local_drama_r1_not_configured",
            message: videoMessage,
          },
        ]),
        composition: capabilityPart("not_configured", [
          {
            code: "local_drama_r1_not_configured",
            message: composeMessage,
          },
        ]),
        trustedImport,
        availableOperations: [],
        artifactMode: null,
        observeAdmittedAfterExpiry: null,
        checkedAt,
      });

    if (this.port === undefined) {
      return notConfigured(
        "local-drama-r1 私有主机与 Bearer 回调尚未由服务端注入。",
        "local-drama-r1 私有主机与 Bearer 回调尚未由服务端注入。",
      );
    }
    if (this.recipe === undefined) {
      return buildParkComfyCapability({
        video: capabilityPart("not_configured", [
          {
            code: "recipe_not_configured",
            message: "缺少已购买的本地 recipe 显式配置；不会回退到 H3/Qwen。",
          },
        ]),
        composition: capabilityPart("not_configured", [
          {
            code: "recipe_not_configured",
            message: "缺少已购买的本地 recipe 显式配置；不会回退到 H3/Qwen。",
          },
        ]),
        trustedImport,
        availableOperations: [],
        artifactMode: null,
        observeAdmittedAfterExpiry: null,
        checkedAt,
      });
    }
    if (!this.recipe.available) {
      return buildParkComfyCapability({
        video: capabilityPart("blocked", [
          {
            code: "recipe_unavailable",
            message: "已购买的本地 recipe 当前不可用；提交保持阻塞，不回退到 H3/Qwen。",
          },
        ]),
        composition: capabilityPart("blocked", [
          {
            code: "recipe_unavailable",
            message: "已购买的本地 recipe 当前不可用；合成保持阻塞，不回退到 H3/Qwen。",
          },
        ]),
        trustedImport,
        availableOperations: [],
        artifactMode: null,
        observeAdmittedAfterExpiry: null,
        checkedAt,
      });
    }
    const videoConfigured = this.hasVideoBinding();
    const composeConfigured = this.hasComposeBinding();
    const verifierConfigured = this.composeVerifier !== undefined;
    if (!videoConfigured || !composeConfigured || !verifierConfigured) {
      return buildParkComfyCapability({
        video: videoConfigured
          ? capabilityPart("ready", [])
          : capabilityPart("not_configured", [
              {
                code: "source_binding_not_configured",
                message:
                  "缺少服务端逐镜头 host 绑定解析器；旧版静态视频绑定仅允许显式单镜头。",
              },
            ]),
        composition: !verifierConfigured
          ? capabilityPart("blocked", [
              {
                code: "compose_input_verifier_not_configured",
                message:
                  "缺少服务端合成输入校验器；合成上下文不会准备或提交。",
              },
            ])
          : composeConfigured
            ? capabilityPart("ready", [])
            : capabilityPart("not_configured", [
                {
                  code: "compose_source_binding_not_configured",
                  message:
                    "缺少 host-owned 合成 sourceContextId 与预期 host 项目/制作身份绑定。",
                },
              ]),
        trustedImport,
        availableOperations: [],
        artifactMode: null,
        observeAdmittedAfterExpiry: null,
        available: importReady && videoConfigured,
        checkedAt,
      });
    }
    return this.evaluateHostCapability(checkedAt, trustedImport, importReady);
  }

  private async evaluateHostCapability(
    checkedAt: string,
    trustedImport: ReturnType<typeof capabilityPart>,
    importReady: boolean,
  ): Promise<LocalMiniDramaParkComfyCapability> {
    const port = this.port;
    if (port === undefined) {
      return buildParkComfyCapability({
        video: capabilityPart("not_configured", [
          {
            code: "local_drama_r1_not_configured",
            message: "local-drama-r1 私有主机与 Bearer 回调尚未由服务端注入。",
          },
        ]),
        composition: capabilityPart("not_configured", [
          {
            code: "local_drama_r1_not_configured",
            message: "local-drama-r1 私有主机与 Bearer 回调尚未由服务端注入。",
          },
        ]),
        trustedImport,
        availableOperations: [],
        artifactMode: null,
        observeAdmittedAfterExpiry: null,
        checkedAt,
      });
    }
    let host: LocalDramaR1Capability;
    try {
      host = parseLocalDramaR1Capability(await port.capability());
    } catch {
      return buildParkComfyCapability({
        video: capabilityPart("contract_unavailable", [
          {
            code: "local_drama_r1_contract_unavailable",
            message: "local-drama-r1 主机能力契约校验失败，未提交任何请求。",
          },
        ]),
        composition: capabilityPart("contract_unavailable", [
          {
            code: "local_drama_r1_contract_unavailable",
            message: "local-drama-r1 主机能力契约校验失败，未提交任何请求。",
          },
        ]),
        trustedImport,
        availableOperations: [],
        artifactMode: null,
        observeAdmittedAfterExpiry: null,
        checkedAt,
      });
    }

    const videoReady = host.availableOperations.includes("video");
    const adoptionAvailable = this.adoption !== undefined;
    const verifierAvailable = this.composeVerifier !== undefined;
    const composeReady =
      adoptionAvailable &&
      verifierAvailable &&
      host.availableOperations.includes("compose");
    const unavailable = (label: string): ParkComfyBlocker => ({
      code: "recipe_unavailable",
      message: `主机 availableOperations 未包含 ${label}；已购买 recipe 仍视为不可用。`,
    });
    return buildParkComfyCapability({
      video: videoReady
        ? capabilityPart("ready", [])
        : capabilityPart("blocked", [unavailable("video")]),
      composition: !adoptionAvailable
        ? capabilityPart("blocked", [
            {
              code: "artifact_adoption_not_configured",
              message:
                "视频字节可校验但 ProjectAsset 采用桥尚未挂载；合成保持阻塞。",
            },
          ])
        : composeReady
          ? capabilityPart("ready", [])
          : capabilityPart("blocked", [unavailable("compose")]),
      trustedImport,
      availableOperations: host.availableOperations,
      artifactMode: host.artifactMode,
      observeAdmittedAfterExpiry: host.observeAdmittedAfterExpiry,
      available: importReady && videoReady,
      checkedAt,
    });
  }

  async start(raw: unknown): Promise<ParkComfyServiceResult<ParkComfyPublicRun>> {
    let input;
    try {
      input = parseParkComfyStartInput(raw);
    } catch (error) {
      return failureFromError(error);
    }
    const capability = await this.getCapability();
    if (!capability.available) {
      return failure("provider_unavailable", {
        message: "park-comfy 本地视频制作能力尚未就绪，未发出任何 provider 请求。",
        blockers: capability.blockers,
      });
    }
    let authorityOutcome;
    try {
      authorityOutcome = await this.authority.resolve({
        projectId: input.projectId,
        ...(input.shotIds === undefined ? {} : { shotIds: input.shotIds }),
      });
    } catch {
      return failure("project_unavailable");
    }
    if (authorityOutcome.outcome !== "ready") {
      if (authorityOutcome.outcome === "not_configured") {
        return failure("project_authority_not_configured", {
          blockers: authorityOutcome.blockers,
        });
      }
      if (authorityOutcome.outcome === "shot_not_authorized") {
        return failure("shot_not_authorized", {
          blockers: authorityOutcome.blockers,
        });
      }
      return failure("project_unavailable", {
        blockers: authorityOutcome.blockers,
      });
    }

    let mapping: ParkComfyTrustedMapping;
    let runId: string;
    try {
      const draft = buildTrustedProductionMapping({
        runId: "lmrun_pending",
        projectContext: authorityOutcome.projectContext,
        shots: authorityOutcome.shots,
        references: authorityOutcome.references,
        ...(input.shotIds === undefined ? {} : { selectedShotIds: input.shotIds }),
      });
      runId = deriveRunId({
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey }),
        runFingerprint: draft.runFingerprint,
      });
      mapping = buildTrustedProductionMapping({
        runId,
        projectContext: authorityOutcome.projectContext,
        shots: authorityOutcome.shots,
        references: authorityOutcome.references,
        ...(input.shotIds === undefined ? {} : { selectedShotIds: input.shotIds }),
      });
    } catch (error) {
      return failureFromError(error);
    }

    try {
      await this.repository.open();
    } catch (error) {
      return failureFromError(error);
    }
    const nowIso = new Date(this.now()).toISOString();
    const run = createPersistedRun({
      runId,
      mapping,
      idempotencyKey: input.idempotencyKey,
      nowIso,
    });
    let saved;
    try {
      saved = await this.repository.saveIfAbsent(run);
    } catch (error) {
      return failureFromError(error);
    }
    if (!saved.created) {
      // A replay of the same trusted input returns the durable run without
      // sending any provider request.
      return { ok: true, data: toPublicRunDto(saved.run) };
    }
    return this.advance(runId);
  }

  async resume(runId: unknown): Promise<ParkComfyServiceResult<ParkComfyPublicRun>> {
    if (!isBoundedId(runId)) return failure("invalid_request");
    try {
      await this.repository.open();
    } catch (error) {
      return failureFromError(error);
    }
    if (this.findRun(runId) === undefined) {
      return failure("run_not_found");
    }
    return this.advance(runId);
  }

  /**
   * Cancellation is unsupported by the frozen contract
   * (`cancelSupported:false`). This returns an honest failure before any
   * repository or network work and never calls a R3 cancel route.
   */
  async cancel(
    runId: unknown,
    raw: unknown,
  ): Promise<ParkComfyServiceResult<ParkComfyPublicRun>> {
    if (!isBoundedId(runId)) return failure("invalid_request");
    let input: ParkComfyActionInput;
    try {
      input = parseParkComfyActionInput(raw);
    } catch (error) {
      return failureFromError(error);
    }
    if (input.action !== "cancel") return failure("invalid_request");
    return failure("cancel_not_supported", {
      blockers: [
        {
          code: "cancel_not_supported",
          message:
            "local-drama-r1 的 cancelSupported 为 false；不发送取消请求，也不中断 GPU 任务。",
        },
      ],
    });
  }

  async getRun(runId: unknown): Promise<ParkComfyServiceResult<ParkComfyPublicRun>> {
    if (!isBoundedId(runId)) return failure("invalid_request");
    try {
      await this.repository.open();
    } catch (error) {
      return failureFromError(error);
    }
    const run = this.findRun(runId);
    if (run === undefined) return failure("run_not_found");
    return { ok: true, data: toPublicRunDto(run) };
  }

  async listRuns(
    projectId?: number,
  ): Promise<ParkComfyServiceResult<ParkComfyPublicRun[]>> {
    try {
      await this.repository.open();
    } catch (error) {
      return failureFromError(error);
    }
    const runs = this.repository.list();
    const filtered =
      projectId === undefined
        ? runs
        : runs.filter((run) => run.projectId === projectId);
    return { ok: true, data: filtered.map(toPublicRunDto) };
  }

  /**
   * Server-only composition. It requests exactly one host `compose` operation
   * only after every shot has a byte-verified, adopted video. There is no local
   * FFmpeg port, no first-clip fallback and no partial completion.
   */
  async compose(runId: unknown): Promise<ParkComfyServiceResult<ParkComfyPublicRun>> {
    if (!isBoundedId(runId)) return failure("invalid_request");
    try {
      await this.repository.open();
    } catch (error) {
      return failureFromError(error);
    }
    return withRunLock(runId, async () => {
      const initial = this.findRun(runId);
      if (initial === undefined) return failure("run_not_found");
      if (initial.composition.state === "succeeded") {
        return { ok: true, data: toPublicRunDto(initial) };
      }
      const capability = await this.getCapability();
      if (capability.composition.state !== "ready") {
        return failure("composition_not_configured", {
          blockers: capability.composition.blockers,
        });
      }
      const nothingStarted =
        initial.composition.context.state === "none" &&
        initial.composition.request.state === "none";
      if (nothingStarted) {
        const gate = evaluateParkComfyCompositionReadiness(initial);
        if (!gate.ready) {
          const nowIso = new Date(this.now()).toISOString();
          await this.repository.update(runId, (draft) => {
            draft.composition.state = "blocked";
            draft.composition.blockers = [...gate.blockers];
            draft.updatedAt = nowIso;
          });
          return failure("composition_blocked", { blockers: gate.blockers });
        }
      } else if (initial.composition.state === "failed") {
        return failure("composition_failed", {
          blockers: initial.composition.blockers,
        });
      }
      for (let step = 0; step < MAX_STEPS; step += 1) {
        const before = JSON.stringify(this.findRun(runId)?.composition);
        const result = await this.advanceComposition(runId);
        if (!result.ok) return result;
        const after = JSON.stringify(this.findRun(runId)?.composition);
        if (before === after) break;
      }
      const latest = this.findRun(runId);
      if (latest === undefined) return failure("run_not_found");
      if (latest.composition.state === "failed") {
        return failure("composition_failed", {
          blockers: latest.composition.blockers,
        });
      }
      if (latest.composition.state === "blocked") {
        return failure("composition_blocked", {
          blockers: latest.composition.blockers,
        });
      }
      return { ok: true, data: toPublicRunDto(latest) };
    });
  }

  private findRun(runId: string): ParkComfyPersistedRun | undefined {
    return this.repository.read().runs[runId];
  }

  private findRunShot(
    runId: string,
    shotId: string,
  ): ParkComfyPersistedShot | undefined {
    return this.findRun(runId)?.shots.find((shot) => shot.shotId === shotId);
  }

  private requireMutableShot(
    run: ParkComfyMutableRun,
    shotId: string,
  ): ParkComfyMutableShot {
    const shot = run.shots.find((entry) => entry.shotId === shotId);
    if (shot === undefined) {
      throw new LocalMiniDramaParkComfyError("internal_error");
    }
    return shot;
  }

  private async patchShot(
    runId: string,
    shotId: string,
    mutator: (shot: ParkComfyMutableShot) => void,
  ): Promise<void> {
    const updatedAt = new Date(this.now()).toISOString();
    await this.repository.update(runId, (draft) => {
      const shot = this.requireMutableShot(draft, shotId);
      mutator(shot);
      shot.updatedAt = updatedAt;
      draft.updatedAt = updatedAt;
    });
  }

  private async callPort<T>(call: () => Promise<T>): Promise<PortCall<T>> {
    try {
      return { ok: true, data: await call() };
    } catch (error) {
      if (isLocalDramaR1Error(error)) {
        return {
          ok: false,
          unknown: !error.definitive,
          code: error.code,
        };
      }
      return { ok: false, unknown: true, code: "transport_unavailable" };
    }
  }

  /**
   * Resolve and persist every not-yet-submitted per-shot host binding before
   * any host prepare/submit. A missing resolver, missing mapping, duplicate
   * host shot, changed replay mapping or multi-shot legacy use fails closed
   * here, so no earlier shot can be prepared against the wrong host identity.
   */
  private async ensureShotHostBindings(
    runId: string,
  ): Promise<ParkComfyServiceResult<null>> {
    const run = this.findRun(runId);
    if (run === undefined) return failure("run_not_found");
    const pending = run.shots.filter((shot) => shot.request.state === "none");
    if (pending.length === 0) return { ok: true, data: null };

    const blockers: ParkComfyBlocker[] = [];
    const resolved = new Map<string, ParkComfyShotHostBinding>();
    const resolver = this.perShotBindings;
    const legacyHost = this.legacyVideoHost();

    if (resolver === undefined) {
      if (this.videoBinding === undefined || legacyHost === undefined) {
        blockers.push({
          code: "per_shot_binding_not_configured",
          message:
            "缺少服务端逐镜头 host 绑定解析器；未准备或提交任何主机请求。",
        });
      } else if (run.shots.length !== 1) {
        blockers.push({
          code: "per_shot_binding_not_configured",
          message:
            "旧版静态视频绑定只允许显式单镜头运行；多镜头运行未准备或提交。",
        });
      } else if (legacyHost.hostShotId === null) {
        blockers.push({
          code: "per_shot_binding_not_configured",
          message: "旧版静态视频绑定缺少精确 host 镜头身份。",
        });
      } else {
        resolved.set(pending[0]!.shotId, {
          registrationId: this.videoBinding.registrationId,
          sourceContextId: this.videoBinding.sourceContextId,
          hostProjectId: legacyHost.hostProjectId,
          hostProductionId: legacyHost.hostProductionId,
          hostShotId: legacyHost.hostShotId,
        });
      }
    } else {
      for (const shot of pending) {
        let outcome;
        try {
          outcome = await resolver.resolve({
            runId,
            projectId: run.projectId,
            shotId: shot.shotId,
            shotRevision: shot.shotRevision,
            shotOrder: shot.order,
            contextRevision: run.contextRevision,
          });
        } catch {
          outcome = {
            outcome: "unavailable" as const,
            blocker: {
              code: "per_shot_binding_missing" as const,
              message: "逐镜头 host 绑定解析失败；未准备或提交任何主机请求。",
            },
          };
        }
        if (outcome.outcome !== "ready") {
          blockers.push(outcome.blocker);
          continue;
        }
        resolved.set(shot.shotId, outcome.binding);
      }
    }

    for (const shot of pending) {
      const next = resolved.get(shot.shotId);
      if (
        next !== undefined &&
        shot.hostBinding !== undefined &&
        !sameShotHostBinding(next, shot.hostBinding)
      ) {
        blockers.push({
          code: "per_shot_binding_changed",
          message: `镜头 ${shot.shotId} 的 host 绑定在重放时发生变化；未准备或提交。`,
        });
      }
    }

    const effective = new Map<string, ParkComfyShotHostBinding>();
    for (const shot of run.shots) {
      const candidate = resolved.get(shot.shotId) ?? shot.hostBinding;
      if (candidate !== undefined) effective.set(shot.shotId, candidate);
    }
    const seen = new Map<string, string>();
    for (const shot of run.shots) {
      const candidate = effective.get(shot.shotId);
      if (candidate === undefined) continue;
      const key = hostShotKey(candidate);
      const previous = seen.get(key);
      if (previous !== undefined && previous !== shot.shotId) {
        blockers.push({
          code: "per_shot_binding_conflict",
          message: `镜头 ${shot.shotId} 与其他镜头映射到同一 host 镜头；未准备或提交。`,
        });
      } else {
        seen.set(key, shot.shotId);
      }
    }

    if (blockers.length > 0) {
      const unique = dedupeBlockers(blockers);
      await this.blockShotBindings(
        runId,
        pending.map((shot) => shot.shotId),
        unique,
      );
      return failure("provider_unavailable", { blockers: unique });
    }

    for (const [shotId, binding] of resolved) {
      await this.patchShot(runId, shotId, (target) => {
        target.hostBinding = binding;
      });
    }
    return { ok: true, data: null };
  }

  private async blockShotBindings(
    runId: string,
    shotIds: readonly string[],
    blockers: readonly ParkComfyBlocker[],
  ): Promise<void> {
    const updatedAt = new Date(this.now()).toISOString();
    for (const shotId of shotIds) {
      await this.patchShot(runId, shotId, (target) => {
        target.context.state = "failed";
        target.context.errorCode = "host_binding_blocked";
        target.context.updatedAt = updatedAt;
        for (const blocker of blockers) {
          target.blockers = appendBlocker(target.blockers, blocker);
        }
      });
    }
  }

  private async advance(
    runId: string,
  ): Promise<ParkComfyServiceResult<ParkComfyPublicRun>> {
    return withRunLock(runId, async () => {
      let run = this.findRun(runId);
      if (run === undefined) return failure("run_not_found");
      if (terminalRun(run.status)) {
        return { ok: true, data: toPublicRunDto(run) };
      }
      const capability = await this.getCapability();
      if (capability.video.state !== "ready") {
        return failure("provider_unavailable", {
          message: "park-comfy 本地视频制作能力尚未就绪，未发出新的 provider 请求。",
          blockers: capability.video.blockers,
        });
      }
      const bindings = await this.ensureShotHostBindings(runId);
      if (!bindings.ok) return bindings;
      for (const shot of run.shots) {
        let previous = JSON.stringify(this.findRunShot(runId, shot.shotId));
        for (let step = 0; step < MAX_STEPS; step += 1) {
          const result = await this.advanceShot(runId, shot.shotId);
          if (!result.ok) return result;
          const current = JSON.stringify(this.findRunShot(runId, shot.shotId));
          if (current === previous) break;
          previous = current;
        }
        run = this.findRun(runId) ?? run;
        const current = this.findRunShot(runId, shot.shotId);
        if (current === undefined) break;
        if (
          current.request.state === "failed" ||
          current.request.state === "unknown" ||
          current.context.state === "expired" ||
          current.artifact.state === "blocked"
        ) {
          break;
        }
      }
      const latest = this.findRun(runId);
      if (latest === undefined) return failure("run_not_found");
      return { ok: true, data: toPublicRunDto(latest) };
    });
  }

  private async advanceShot(
    runId: string,
    shotId: string,
  ): Promise<ParkComfyServiceResult<null>> {
    const shot = this.findRunShot(runId, shotId);
    if (shot === undefined) return failure("internal_error");
    const port = this.port;
    if (port === undefined) {
      return failure("provider_unavailable");
    }

    if (shot.context.state === "none") {
      const hostBinding = shot.hostBinding;
      if (hostBinding === undefined) {
        return failure("provider_unavailable", {
          blockers: [
            {
              code: "per_shot_binding_missing",
              message: "缺少持久化的逐镜头 host 身份；未准备任何主机上下文。",
            },
          ],
        });
      }
      await this.patchShot(runId, shotId, (target) => {
        target.context.state = "preparing";
        target.context.updatedAt = new Date(this.now()).toISOString();
        target.blockers = [];
      });
      const prepared = await this.callPort(() =>
        port.prepareContext({
          registrationId: hostBinding.registrationId,
          sourceContextId: hostBinding.sourceContextId,
        }),
      );
      if (prepared.ok) {
        await this.applyPreparedContext(runId, shotId, prepared.data, "video");
      } else if (prepared.unknown) {
        await this.patchShot(runId, shotId, (target) => {
          target.context.state = "unknown";
          target.context.unknownReason = prepared.code;
          target.context.updatedAt = new Date(this.now()).toISOString();
          target.blockers = appendBlocker(target.blockers, {
            code: "prepare_outcome_unknown",
            message: "上下文准备结果未知；不允许自动重发。",
          });
        });
      } else {
        await this.patchShot(runId, shotId, (target) => {
          target.context.state = "failed";
          target.context.errorCode = prepared.code;
          target.context.updatedAt = new Date(this.now()).toISOString();
          target.blockers = appendBlocker(target.blockers, {
            code: "prepare_unavailable",
            message: "主机上下文准备被明确拒绝。",
          });
        });
      }
      return { ok: true, data: null };
    }

    if (shot.context.state === "preparing") {
      await this.patchShot(runId, shotId, (target) => {
        target.context.state = "unknown";
        target.context.unknownReason = "in_flight";
        target.context.updatedAt = new Date(this.now()).toISOString();
        target.blockers = appendBlocker(target.blockers, {
          code: "prepare_outcome_unknown",
          message: "上下文准备未确认；不允许自动重发。",
        });
      });
      return { ok: true, data: null };
    }

    if (
      shot.context.state === "unknown" ||
      shot.context.state === "failed"
    ) {
      return { ok: true, data: null };
    }

    if (shot.context.state === "prepared" && shot.request.state === "none") {
      if (this.isContextExpired(shot)) {
        await this.patchShot(runId, shotId, (target) => {
          target.context.state = "expired";
          target.context.updatedAt = new Date(this.now()).toISOString();
          target.blockers = appendBlocker(target.blockers, {
            code: "context_expired",
            message: "上下文已过期；新提交被拒绝，只能查询已准入的请求。",
          });
        });
        return { ok: true, data: null };
      }
      const contextId = shot.context.contextId;
      if (contextId === undefined) {
        await this.patchShot(runId, shotId, (target) => {
          target.request.state = "failed";
          target.request.errorCode = "context_missing";
          target.request.updatedAt = new Date(this.now()).toISOString();
          target.blockers = appendBlocker(target.blockers, {
            code: "prepare_unavailable",
            message: "缺少持久化上下文 ID，不能提交请求。",
          });
        });
        return { ok: true, data: null };
      }
      await this.patchShot(runId, shotId, (target) => {
        target.request.state = "submitting";
        target.request.operation = "video";
        target.request.updatedAt = new Date(this.now()).toISOString();
      });
      const created = await this.callPort(() =>
        port.createRequest({
          contextId,
          requestId: shot.requestId,
          operation: "video",
        }),
      );
      await this.applyJobOutcome(runId, shotId, created, "submit");
      return { ok: true, data: null };
    }

    return this.handleShotRequest(runId, shotId, shot, port);
  }

  private async handleShotRequest(
    runId: string,
    shotId: string,
    shot: ParkComfyPersistedShot,
    port: LocalDramaR1Port,
  ): Promise<ParkComfyServiceResult<null>> {
    switch (shot.request.state) {
      case "submitting": {
        await this.patchShot(runId, shotId, (target) => {
          target.request.state = "unknown";
          target.request.unknownReason = "in_flight";
          target.request.updatedAt = new Date(this.now()).toISOString();
          target.blockers = appendBlocker(target.blockers, {
            code: "submit_outcome_unknown",
            message: "提交结果未知；只能按原请求 ID 查询。",
          });
        });
        return { ok: true, data: null };
      }
      case "queued":
      case "running":
      case "unknown": {
        const contextId = shot.context.contextId;
        if (contextId === undefined) {
          await this.patchShot(runId, shotId, (target) => {
            target.request.state = "failed";
            target.request.errorCode = "context_missing";
            target.blockers = appendBlocker(target.blockers, {
              code: "request_failed",
              message: "缺少原上下文 ID，无法查询原请求。",
            });
          });
          return { ok: true, data: null };
        }
        const queried = await this.callPort(() =>
          port.queryRequest({ contextId, requestId: shot.requestId }),
        );
        await this.applyJobOutcome(runId, shotId, queried, "query");
        return { ok: true, data: null };
      }
      case "succeeded":
        return this.advanceShotArtifact(runId, shotId);
      default:
        return { ok: true, data: null };
    }
  }

  private isContextExpired(shot: ParkComfyPersistedShot): boolean {
    const expiresAt = shot.context.expiresAt;
    if (expiresAt === undefined) return true;
    return Math.floor(this.now() / 1000) >= expiresAt;
  }

  private async applyPreparedContext(
    runId: string,
    shotId: string,
    prepared: LocalDramaR1PreparedContext,
    operation: ParkComfyOperation,
  ): Promise<void> {
    if (!prepared.allowedOperations.includes(operation)) {
      await this.patchShot(runId, shotId, (target) => {
        target.context.state = "failed";
        target.context.errorCode = "operation_not_allowed";
        target.context.updatedAt = new Date(this.now()).toISOString();
        target.blockers = appendBlocker(target.blockers, {
          code: "prepare_unavailable",
          message: "主机上下文未允许该操作。",
        });
      });
      return;
    }
    await this.patchShot(runId, shotId, (target) => {
      target.context.state = "prepared";
      target.context.contextId = prepared.contextId;
      target.context.expiresAt = prepared.expiresAt;
      target.context.snapshotHash = prepared.snapshotHash;
      target.context.unknownReason = undefined;
      target.context.errorCode = undefined;
      target.context.updatedAt = new Date(this.now()).toISOString();
    });
  }

  private async applyJobOutcome(
    runId: string,
    shotId: string,
    outcome: PortCall<LocalDramaR1Job>,
    phase: "submit" | "query",
  ): Promise<void> {
    await this.patchShot(runId, shotId, (target) => {
      const updatedAt = new Date(this.now()).toISOString();
      target.request.updatedAt = updatedAt;
      if (!outcome.ok) {
        if (outcome.unknown) {
          target.request.state = "unknown";
          target.request.unknownReason = outcome.code;
          target.blockers = appendBlocker(target.blockers, {
            code:
              phase === "submit"
                ? "submit_outcome_unknown"
                : "query_outcome_unknown",
            message:
              phase === "submit"
                ? "提交结果未知；只能按原请求 ID 查询，绝不重发。"
                : "查询结果未知；继续查询同一请求 ID。",
          });
          return;
        }
        target.request.state = "failed";
        target.request.errorCode = outcome.code;
        target.blockers = appendBlocker(target.blockers, {
          code: "request_failed",
          message: "主机请求被明确拒绝。",
        });
        return;
      }
      const job = outcome.data;
      const contextId = target.context.contextId;
      if (
        job.requestId !== target.requestId ||
        job.operation !== "video" ||
        (contextId !== undefined && job.contextId !== contextId)
      ) {
        target.request.state = "failed";
        target.request.errorCode = "identity_mismatch";
        target.blockers = appendBlocker(target.blockers, {
          code: "shot_identity_conflict",
          message: "主机返回的请求身份与持久化身份不一致。",
        });
        return;
      }
      if (job.jobId !== undefined) target.request.jobId = job.jobId;
      target.request.inputHash = job.inputHash;
      target.request.unknownReason = undefined;
      target.request.errorCode = undefined;
      target.request.state = requestStateFromJob(job.status);
      if (job.status === "succeeded") {
        target.blockers = withoutBlocker(target.blockers, "query_outcome_unknown");
        target.blockers = withoutBlocker(target.blockers, "submit_outcome_unknown");
      } else if (job.status === "failed") {
        target.request.errorCode = "provider_failed";
        target.blockers = appendBlocker(target.blockers, {
          code: "request_failed",
          message: "主机报告请求失败。",
        });
      } else if (job.status === "unknown") {
        target.request.unknownReason = "remote_unknown";
        target.blockers = appendBlocker(target.blockers, {
          code: "query_outcome_unknown",
          message: "主机返回未知状态；继续查询同一请求 ID。",
        });
      }
    });
  }

  private async advanceShotArtifact(
    runId: string,
    shotId: string,
  ): Promise<ParkComfyServiceResult<null>> {
    const shot = this.findRunShot(runId, shotId);
    const port = this.port;
    const contextId = shot?.context.contextId;
    if (shot === undefined || port === undefined) {
      return failure("internal_error");
    }
    if (
      shot.artifact.state === "adopted" ||
      shot.artifact.state === "failed" ||
      shot.artifact.state === "blocked"
    ) {
      return { ok: true, data: null };
    }
    if (contextId === undefined) {
      await this.patchShot(runId, shotId, (target) => {
        target.artifact.state = "failed";
        target.artifact.errorCode = "context_missing";
        target.blockers = appendBlocker(target.blockers, {
          code: "artifact_unavailable",
          message: "缺少原上下文 ID，无法读取产物。",
        });
      });
      return { ok: true, data: null };
    }

    let metadata = shot.artifact.metadata;
    if (metadata === undefined) {
      const fetched = await this.callPort(() =>
        port.getArtifact({ contextId, requestId: shot.requestId }),
      );
      if (!fetched.ok) {
        await this.patchShot(runId, shotId, (target) => {
          target.artifact.updatedAt = new Date(this.now()).toISOString();
          if (fetched.unknown) {
            target.artifact.state = "unknown";
            target.artifact.unknownReason = fetched.code;
            target.blockers = appendBlocker(target.blockers, {
              code: "artifact_unknown",
              message: "产物元数据暂不可用；可重试同一只读请求，不会重发任务。",
            });
          } else {
            target.artifact.state = "failed";
            target.artifact.errorCode = fetched.code;
            target.blockers = appendBlocker(target.blockers, {
              code: "artifact_unavailable",
              message: "主机产物元数据被明确拒绝；不能合成。",
            });
          }
        });
        return { ok: true, data: null };
      }
      const validated = await this.persistArtifactMetadata(
        runId,
        shotId,
        fetched.data,
      );
      if (validated === undefined) return { ok: true, data: null };
      metadata = validated;
    }

    const downloaded = await this.callPort(() =>
      port.downloadContent({
        contextId,
        requestId: shot.requestId,
        metadata: metadata!,
      }),
    );
    if (!downloaded.ok) {
      await this.patchShot(runId, shotId, (target) => {
        target.artifact.updatedAt = new Date(this.now()).toISOString();
        if (downloaded.unknown) {
          target.artifact.state = "unknown";
          target.artifact.unknownReason = downloaded.code;
          target.blockers = appendBlocker(target.blockers, {
            code: "artifact_unknown",
            message: "产物字节读取暂时未知；只重试同一只读下载。",
          });
        } else {
          target.artifact.state = "failed";
          target.artifact.errorCode = downloaded.code;
          target.blockers = appendBlocker(target.blockers, {
            code: "artifact_integrity_failed",
            message: "产物字节校验失败；不会采用或合成。",
          });
        }
      });
      return { ok: true, data: null };
    }
    const verified = this.verifyDownload(metadata, downloaded.data);
    if (!verified) {
      await this.patchShot(runId, shotId, (target) => {
        target.artifact.state = "failed";
        target.artifact.errorCode = "content_integrity";
        target.artifact.updatedAt = new Date(this.now()).toISOString();
        target.blockers = appendBlocker(target.blockers, {
          code: "artifact_integrity_failed",
          message: "产物字节与元数据不一致；不会采用或合成。",
        });
      });
      return { ok: true, data: null };
    }

    await this.patchShot(runId, shotId, (target) => {
      target.artifact.state = "verified";
      target.artifact.contentSha256 = verified.sha256;
      target.artifact.contentBytes = verified.bytes;
      target.artifact.unknownReason = undefined;
      target.artifact.errorCode = undefined;
      target.artifact.updatedAt = new Date(this.now()).toISOString();
    });

    return this.tryAdopt(runId, shotId, {
      runId,
      shotId,
      requestId: shot.requestId,
      metadata,
      content: downloaded.data,
    });
  }

  private async persistArtifactMetadata(
    runId: string,
    shotId: string,
    response: LocalDramaR1ArtifactResponse,
  ): Promise<LocalDramaR1ArtifactMetadata | undefined> {
    const shot = this.findRunShot(runId, shotId);
    if (shot === undefined) return undefined;
    const host = shot.hostBinding;
    if (host === undefined) {
      await this.patchShot(runId, shotId, (target) => {
        target.artifact.state = "failed";
        target.artifact.errorCode = "host_binding_missing";
        target.artifact.updatedAt = new Date(this.now()).toISOString();
        target.blockers = appendBlocker(target.blockers, {
          code: "per_shot_binding_missing",
          message: "缺少持久化的逐镜头 host 身份，产物不被采用或合成。",
        });
      });
      return undefined;
    }
    if (
      response.job.requestId !== shot.requestId ||
      response.job.operation !== "video" ||
      (shot.context.contextId !== undefined &&
        response.job.contextId !== shot.context.contextId)
    ) {
      await this.patchShot(runId, shotId, (target) => {
        target.artifact.state = "failed";
        target.artifact.errorCode = "identity_mismatch";
        target.artifact.updatedAt = new Date(this.now()).toISOString();
        target.blockers = appendBlocker(target.blockers, {
          code: "shot_identity_conflict",
          message: "主机产物身份与持久化身份不一致。",
        });
      });
      return undefined;
    }
    if (
      response.projectId !== host.hostProjectId ||
      response.productionId !== host.hostProductionId ||
      response.shotId !== host.hostShotId
    ) {
      await this.patchShot(runId, shotId, (target) => {
        target.artifact.state = "failed";
        target.artifact.errorCode = "host_identity_mismatch";
        target.artifact.updatedAt = new Date(this.now()).toISOString();
        target.blockers = appendBlocker(target.blockers, {
          code: "host_identity_mismatch",
          message: "主机产物 project/production/shot 身份与受信任逐镜头绑定不一致。",
        });
      });
      return undefined;
    }
    const metadata: LocalDramaR1ArtifactMetadata = {
      assetId: response.artifact.assetId,
      url: response.artifact.url,
      sha256: response.artifact.sha256,
      mime: response.artifact.mime,
      bytes: response.artifact.bytes,
      width: response.artifact.width,
      height: response.artifact.height,
      fps: response.artifact.fps,
      frames: response.artifact.frames,
      durationSeconds: response.artifact.durationSeconds,
      hasAudio: response.artifact.hasAudio,
    };
    await this.patchShot(runId, shotId, (target) => {
      target.artifact.metadata = metadata;
      target.artifact.state = "none";
      target.artifact.unknownReason = undefined;
      target.artifact.errorCode = undefined;
      target.artifact.updatedAt = new Date(this.now()).toISOString();
    });
    return metadata;
  }

  private verifyDownload(
    metadata: LocalDramaR1ArtifactMetadata,
    content: LocalDramaR1VerifiedContent,
  ): { sha256: string; bytes: number } | undefined {
    if (
      content.bytes.byteLength !== metadata.bytes ||
      content.totalBytes !== metadata.bytes ||
      content.sha256 === null ||
      content.sha256 !== metadata.sha256
    ) {
      return undefined;
    }
    return { sha256: content.sha256, bytes: content.bytes.byteLength };
  }

  private async tryAdopt(
    runId: string,
    shotId: string,
    input: {
      runId: string;
      shotId: string | null;
      requestId: string;
      metadata: LocalDramaR1ArtifactMetadata;
      content: LocalDramaR1VerifiedContent;
    },
  ): Promise<ParkComfyServiceResult<null>> {
    const adoption = this.adoption;
    if (adoption === undefined) {
      await this.patchShot(runId, shotId, (target) => {
        target.artifact.state = "verified";
        target.artifact.projectAssetId = undefined;
        target.blockers = appendBlocker(target.blockers, {
          code: "artifact_adoption_not_configured",
          message:
            "字节已校验，但 ProjectAsset 采用桥尚未挂载；结果保持未采用且不能合成。",
        });
      });
      return { ok: true, data: null };
    }
    const run = this.findRun(runId);
    const persisted = this.findRunShot(runId, shotId)?.artifact.metadata;
    if (run === undefined || persisted === undefined) {
      return { ok: true, data: null };
    }
    let outcome;
    try {
      outcome = await adoption.adopt({
        projectId: run.projectId,
        runId: input.runId,
        shotId: input.shotId,
        requestId: input.requestId,
        metadata: persisted,
        content: input.content,
      });
    } catch {
      outcome = {
        outcome: "blocked" as const,
        code: "adoption_error",
        message: "ProjectAsset 采用过程出错；结果保持未采用。",
      };
    }
    await this.patchShot(runId, shotId, (target) => {
      target.artifact.updatedAt = new Date(this.now()).toISOString();
      if (outcome.outcome === "adopted") {
        target.artifact.state = "adopted";
        if (outcome.projectAssetId !== undefined) {
          target.artifact.projectAssetId = outcome.projectAssetId;
        }
        target.blockers = withoutBlocker(
          withoutBlocker(target.blockers, "artifact_adoption_not_configured"),
          "artifact_adoption_blocked",
        );
      } else {
        target.artifact.state = "verified";
        target.artifact.projectAssetId = undefined;
        target.blockers = appendBlocker(target.blockers, {
          code: "artifact_adoption_blocked",
          message: outcome.message.slice(0, 240),
        });
      }
    });
    return { ok: true, data: null };
  }

  /**
   * Stable registration id for this run's single compose context. A changed
   * run must never reuse another run's host registration identity.
   */
  private composeRegistrationIdFor(runId: string, fallback: string): string {
    if (this.composeRegistrationSeed === undefined) return fallback;
    const derived = this.composeRegistrationSeed(runId);
    if (!isBoundedId(derived)) {
      throw new LocalMiniDramaParkComfyError("internal_error");
    }
    return derived;
  }

  private async patchComposition(
    runId: string,
    mutator: (
      composition: ParkComfyMutableRun["composition"],
      run: ParkComfyMutableRun,
    ) => void,
  ): Promise<void> {
    const updatedAt = new Date(this.now()).toISOString();
    await this.repository.update(runId, (draft) => {
      mutator(draft.composition, draft);
      draft.updatedAt = updatedAt;
    });
  }

  private async advanceComposition(
    runId: string,
  ): Promise<ParkComfyServiceResult<null>> {
    const run = this.findRun(runId);
    const port = this.port;
    const composeBinding = this.composeBinding;
    const composeHost = this.composeHost();
    const verifier = this.composeVerifier;
    if (run === undefined) return failure("internal_error");
    if (port === undefined || composeBinding === undefined) {
      return failure("composition_not_configured");
    }
    let composeRegistrationId: string;
    try {
      composeRegistrationId = this.composeRegistrationIdFor(
        runId,
        composeBinding.registrationId,
      );
    } catch {
      await this.patchComposition(runId, (draft) => {
        draft.state = "blocked";
        draft.blockers = appendBlocker(draft.blockers, {
          code: "compose_source_binding_not_configured",
          message: "合成操作的注册身份无效；未准备或提交任何合成请求。",
        });
      });
      return { ok: true, data: null };
    }
    const composition = run.composition;
    if (composition.state === "blocked") {
      return { ok: true, data: null };
    }
    if (verifier === undefined || composeHost === undefined) {
      await this.patchComposition(runId, (draft) => {
        draft.state = "blocked";
        draft.blockers = appendBlocker(draft.blockers, {
          code:
            verifier === undefined
              ? "compose_input_verifier_not_configured"
              : "compose_source_binding_not_configured",
          message:
            verifier === undefined
              ? "缺少服务端合成输入校验器；未准备或提交任何合成请求。"
              : "缺少合成操作的受信任 host 项目/制作身份；未准备或提交。",
        });
      });
      return { ok: true, data: null };
    }

    if (
      composition.request.state === "queued" ||
      composition.request.state === "running" ||
      composition.request.state === "unknown"
    ) {
      const contextId = composition.context.contextId;
      if (contextId === undefined) {
        await this.patchComposition(runId, (draft) => {
          draft.request.state = "failed";
          draft.request.errorCode = "context_missing";
          draft.blockers = appendBlocker(draft.blockers, {
            code: "composition_failed",
            message: "缺少合成上下文 ID，无法查询原请求。",
          });
        });
        return { ok: true, data: null };
      }
      const queried = await this.callPort(() =>
        port.queryRequest({
          contextId,
          requestId: composition.request.requestId,
        }),
      );
      await this.applyCompositionJobOutcome(runId, queried, "query");
      return { ok: true, data: null };
    }

    if (composition.request.state === "succeeded") {
      return this.advanceCompositionArtifact(runId);
    }

    if (composition.request.state === "failed") {
      await this.patchComposition(runId, (draft) => {
        draft.state = "failed";
      });
      return { ok: true, data: null };
    }

    if (composition.context.state === "none") {
      const gate = evaluateParkComfyCompositionReadiness(run);
      if (!gate.ready) {
        await this.patchComposition(runId, (draft) => {
          draft.state = "blocked";
          draft.blockers = [...gate.blockers];
        });
        return { ok: true, data: null };
      }
      await this.patchComposition(runId, (draft) => {
        draft.state = "preparing";
        draft.context.state = "preparing";
        draft.context.updatedAt = new Date(this.now()).toISOString();
        draft.startedAt = new Date(this.now()).toISOString();
        draft.blockers = [];
        draft.hostBinding = {
          registrationId: composeRegistrationId,
          sourceContextId: composeBinding.sourceContextId,
          hostProjectId: composeHost.hostProjectId,
          hostProductionId: composeHost.hostProductionId,
        } satisfies ParkComfyComposeHostBinding;
      });
      const prepared = await this.callPort(() =>
        port.prepareContext({
          registrationId: composeRegistrationId,
          sourceContextId: composeBinding.sourceContextId,
        }),
      );
      if (prepared.ok) {
        await this.patchComposition(runId, (draft) => {
          if (!prepared.data.allowedOperations.includes("compose")) {
            draft.context.state = "failed";
            draft.context.errorCode = "operation_not_allowed";
            draft.context.updatedAt = new Date(this.now()).toISOString();
            draft.blockers = appendBlocker(draft.blockers, {
              code: "composition_failed",
              message: "主机合成上下文未允许 compose 操作。",
            });
            return;
          }
          draft.context.state = "prepared";
          draft.context.contextId = prepared.data.contextId;
          draft.context.expiresAt = prepared.data.expiresAt;
          draft.context.snapshotHash = prepared.data.snapshotHash;
          draft.context.updatedAt = new Date(this.now()).toISOString();
        });
      } else if (prepared.unknown) {
        await this.patchComposition(runId, (draft) => {
          draft.context.state = "unknown";
          draft.context.unknownReason = prepared.code;
          draft.context.updatedAt = new Date(this.now()).toISOString();
          draft.blockers = appendBlocker(draft.blockers, {
            code: "composition_outcome_unknown",
            message: "合成上下文准备结果未知；不允许自动重发。",
          });
        });
      } else {
        await this.patchComposition(runId, (draft) => {
          draft.context.state = "failed";
          draft.context.errorCode = prepared.code;
          draft.context.updatedAt = new Date(this.now()).toISOString();
          draft.blockers = appendBlocker(draft.blockers, {
            code: "composition_failed",
            message: "主机合成上下文准备被明确拒绝。",
          });
        });
      }
      return { ok: true, data: null };
    }

    if (composition.context.state === "preparing") {
      await this.patchComposition(runId, (draft) => {
        draft.context.state = "unknown";
        draft.context.unknownReason = "in_flight";
        draft.context.updatedAt = new Date(this.now()).toISOString();
        draft.blockers = appendBlocker(draft.blockers, {
          code: "composition_outcome_unknown",
          message: "合成上下文准备未确认；不允许自动重发。",
        });
      });
      return { ok: true, data: null };
    }

    if (
      composition.context.state === "unknown" ||
      composition.context.state === "failed"
    ) {
      return { ok: true, data: null };
    }

    if (composition.context.state === "expired") {
      return { ok: true, data: null };
    }

    // context prepared, request none -> one stable compose submission.
    const expiresAt = composition.context.expiresAt;
    if (
      expiresAt === undefined ||
      Math.floor(this.now() / 1000) >= expiresAt
    ) {
      await this.patchComposition(runId, (draft) => {
        draft.context.state = "expired";
        draft.context.updatedAt = new Date(this.now()).toISOString();
        draft.blockers = appendBlocker(draft.blockers, {
          code: "context_expired",
          message: "合成上下文已过期；新提交被拒绝。",
        });
      });
      return { ok: true, data: null };
    }
    const contextId = composition.context.contextId;
    if (contextId === undefined) {
      await this.patchComposition(runId, (draft) => {
        draft.request.state = "failed";
        draft.request.errorCode = "context_missing";
        draft.blockers = appendBlocker(draft.blockers, {
          code: "composition_failed",
          message: "缺少合成上下文 ID，不能提交。",
        });
      });
      return { ok: true, data: null };
    }
    const verified = await this.verifyComposeInputs(runId);
    if (!verified.ok) {
      await this.patchComposition(runId, (draft) => {
        draft.state = "blocked";
        draft.blockers = appendBlocker(draft.blockers, verified.blocker);
      });
      return { ok: true, data: null };
    }
    await this.patchComposition(runId, (draft) => {
      draft.state = "submitting";
      draft.request.state = "submitting";
      draft.request.updatedAt = new Date(this.now()).toISOString();
    });
    const created = await this.callPort(() =>
      port.createRequest({
        contextId,
        requestId: composition.request.requestId,
        operation: "compose",
      }),
    );
    await this.applyCompositionJobOutcome(runId, created, "submit");
    return { ok: true, data: null };
  }

  private async verifyComposeInputs(
    runId: string,
  ): Promise<{ ok: true } | { ok: false; blocker: ParkComfyBlocker }> {
    const verifier = this.composeVerifier;
    if (verifier === undefined) {
      return {
        ok: false,
        blocker: {
          code: "compose_input_verifier_not_configured",
          message: "缺少服务端合成输入校验器；未提交合成请求。",
        },
      };
    }
    const run = this.findRun(runId);
    const composition = run?.composition;
    if (run === undefined || composition === undefined) {
      return {
        ok: false,
        blocker: {
          code: "compose_input_verification_failed",
          message: "缺少持久化合成上下文身份；未提交合成请求。",
        },
      };
    }
    const contextId = composition.context.contextId;
    const snapshotHash = composition.context.snapshotHash;
    if (contextId === undefined || snapshotHash === undefined) {
      return {
        ok: false,
        blocker: {
          code: "compose_input_verification_failed",
          message: "合成上下文缺少 contextId 或 snapshotHash；未提交合成请求。",
        },
      };
    }
    const clips: ParkComfyComposeClipIdentity[] = [];
    for (const shot of [...run.shots].sort((a, b) => a.order - b.order)) {
      const host = shot.hostBinding;
      const contentSha256 = shot.artifact.contentSha256;
      const projectAssetId = shot.artifact.projectAssetId;
      if (
        host === undefined ||
        contentSha256 === undefined ||
        projectAssetId === undefined ||
        shot.artifact.state !== "adopted"
      ) {
        return {
          ok: false,
          blocker: {
            code: "compose_input_verification_failed",
            message: `镜头 ${shot.shotId} 缺少可信 host 身份或已采用资产；未提交合成请求。`,
          },
        };
      }
      clips.push({
        shotId: shot.shotId,
        hostShotId: host.hostShotId,
        contentSha256,
        projectAssetId,
      });
    }
    let outcome;
    try {
      outcome = await verifier.verify({
        runId,
        projectId: run.projectId,
        contextId,
        snapshotHash,
        clips: Object.freeze(clips),
      });
    } catch {
      return {
        ok: false,
        blocker: {
          code: "compose_input_verification_failed",
          message: "合成输入校验器不可用；未提交合成请求。",
        },
      };
    }
    if (outcome.outcome !== "ready") {
      return { ok: false, blocker: outcome.blocker };
    }
    return { ok: true };
  }

  private async applyCompositionJobOutcome(
    runId: string,
    outcome: PortCall<LocalDramaR1Job>,
    phase: "submit" | "query",
  ): Promise<void> {
    await this.patchComposition(runId, (draft) => {
      const updatedAt = new Date(this.now()).toISOString();
      draft.request.updatedAt = updatedAt;
      if (!outcome.ok) {
        if (outcome.unknown) {
          draft.state = "unknown";
          draft.request.state = "unknown";
          draft.request.unknownReason = outcome.code;
          draft.blockers = appendBlocker(draft.blockers, {
            code: "composition_outcome_unknown",
            message:
              phase === "submit"
                ? "合成提交结果未知；只能按原请求 ID 查询。"
                : "合成查询结果未知；继续查询同一请求 ID。",
          });
          return;
        }
        draft.state = "failed";
        draft.request.state = "failed";
        draft.request.errorCode = outcome.code;
        draft.blockers = appendBlocker(draft.blockers, {
          code: "composition_failed",
          message: "主机合成请求被明确拒绝。",
        });
        return;
      }
      const job = outcome.data;
      if (
        job.requestId !== draft.request.requestId ||
        job.operation !== "compose" ||
        (draft.context.contextId !== undefined &&
          job.contextId !== draft.context.contextId)
      ) {
        draft.state = "failed";
        draft.request.state = "failed";
        draft.request.errorCode = "identity_mismatch";
        draft.blockers = appendBlocker(draft.blockers, {
          code: "composition_failed",
          message: "主机合成身份与持久化身份不一致。",
        });
        return;
      }
      if (job.jobId !== undefined) draft.request.jobId = job.jobId;
      draft.request.inputHash = job.inputHash;
      draft.request.unknownReason = undefined;
      draft.request.errorCode = undefined;
      draft.request.state = requestStateFromJob(job.status);
      if (job.status === "succeeded") {
        draft.state = "running";
        draft.blockers = withoutBlocker(
          draft.blockers,
          "composition_outcome_unknown",
        );
      } else if (job.status === "failed") {
        draft.state = "failed";
        draft.blockers = appendBlocker(draft.blockers, {
          code: "composition_failed",
          message: "主机报告合成失败。",
        });
      } else if (job.status === "unknown") {
        draft.state = "unknown";
        draft.request.unknownReason = "remote_unknown";
        draft.blockers = appendBlocker(draft.blockers, {
          code: "composition_outcome_unknown",
          message: "主机返回未知合成状态；继续查询同一请求 ID。",
        });
      } else {
        draft.state = job.status;
      }
    });
  }

  private async advanceCompositionArtifact(
    runId: string,
  ): Promise<ParkComfyServiceResult<null>> {
    const run = this.findRun(runId);
    const port = this.port;
    if (run === undefined) return failure("internal_error");
    if (port === undefined) return failure("composition_not_configured");
    const composition = run.composition;
    if (
      composition.artifact.state === "adopted" ||
      composition.artifact.state === "failed" ||
      composition.artifact.state === "blocked" ||
      (composition.artifact.state === "verified" && this.adoption === undefined)
    ) {
      return { ok: true, data: null };
    }
    const contextId = composition.context.contextId;
    if (contextId === undefined) {
      await this.patchComposition(runId, (draft) => {
        draft.state = "failed";
        draft.artifact.state = "failed";
        draft.artifact.errorCode = "context_missing";
        draft.blockers = appendBlocker(draft.blockers, {
          code: "composition_failed",
          message: "缺少合成上下文 ID，无法读取产物。",
        });
      });
      return { ok: true, data: null };
    }
    const gate = evaluateParkComfyCompositionReadiness(run);
    if (!gate.ready) {
      await this.patchComposition(runId, (draft) => {
        draft.state = "blocked";
        draft.blockers = [...gate.blockers];
      });
      return { ok: true, data: null };
    }

    let metadata = composition.artifact.metadata;
    if (metadata === undefined) {
      const fetched = await this.callPort(() =>
        port.getArtifact({
          contextId,
          requestId: composition.request.requestId,
        }),
      );
      if (!fetched.ok) {
        await this.patchComposition(runId, (draft) => {
          draft.artifact.updatedAt = new Date(this.now()).toISOString();
          if (fetched.unknown) {
            draft.artifact.state = "unknown";
            draft.artifact.unknownReason = fetched.code;
            draft.blockers = appendBlocker(draft.blockers, {
              code: "composition_outcome_unknown",
              message: "合成产物元数据暂不可用；只重试同一只读请求。",
            });
          } else {
            draft.state = "failed";
            draft.artifact.state = "failed";
            draft.artifact.errorCode = fetched.code;
            draft.blockers = appendBlocker(draft.blockers, {
              code: "composition_failed",
              message: "主机合成产物元数据被明确拒绝。",
            });
          }
        });
        return { ok: true, data: null };
      }
      if (
        fetched.data.job.requestId !== composition.request.requestId ||
        fetched.data.job.operation !== "compose"
      ) {
        await this.patchComposition(runId, (draft) => {
          draft.state = "failed";
          draft.artifact.state = "failed";
          draft.artifact.errorCode = "identity_mismatch";
          draft.blockers = appendBlocker(draft.blockers, {
            code: "composition_failed",
            message: "主机合成产物身份不一致。",
          });
        });
        return { ok: true, data: null };
      }
      const composeHost = composition.hostBinding;
      if (composeHost === undefined) {
        await this.patchComposition(runId, (draft) => {
          draft.state = "failed";
          draft.artifact.state = "failed";
          draft.artifact.errorCode = "host_binding_missing";
          draft.blockers = appendBlocker(draft.blockers, {
            code: "compose_source_binding_not_configured",
            message: "缺少合成操作的受信任 host 项目/制作身份；产物不被采用。",
          });
        });
        return { ok: true, data: null };
      }
      if (
        fetched.data.projectId !== composeHost.hostProjectId ||
        fetched.data.productionId !== composeHost.hostProductionId ||
        fetched.data.shotId !== null
      ) {
        await this.patchComposition(runId, (draft) => {
          draft.state = "failed";
          draft.artifact.state = "failed";
          draft.artifact.errorCode = "host_identity_mismatch";
          draft.blockers = appendBlocker(draft.blockers, {
            code: "host_identity_mismatch",
            message:
              "合成产物 project/production 身份或 shotId 与受信任绑定不一致；不被采用。",
          });
        });
        return { ok: true, data: null };
      }
      metadata = {
        assetId: fetched.data.artifact.assetId,
        url: fetched.data.artifact.url,
        sha256: fetched.data.artifact.sha256,
        mime: fetched.data.artifact.mime,
        bytes: fetched.data.artifact.bytes,
        width: fetched.data.artifact.width,
        height: fetched.data.artifact.height,
        fps: fetched.data.artifact.fps,
        frames: fetched.data.artifact.frames,
        durationSeconds: fetched.data.artifact.durationSeconds,
        hasAudio: fetched.data.artifact.hasAudio,
      };
      await this.patchComposition(runId, (draft) => {
        draft.artifact.metadata = metadata;
        draft.artifact.state = "none";
        draft.artifact.unknownReason = undefined;
        draft.artifact.errorCode = undefined;
        draft.artifact.updatedAt = new Date(this.now()).toISOString();
      });
    }

    const downloaded = await this.callPort(() =>
      port.downloadContent({
        contextId,
        requestId: composition.request.requestId,
        metadata: metadata!,
      }),
    );
    if (!downloaded.ok) {
      await this.patchComposition(runId, (draft) => {
        draft.artifact.updatedAt = new Date(this.now()).toISOString();
        if (downloaded.unknown) {
          draft.artifact.state = "unknown";
          draft.artifact.unknownReason = downloaded.code;
          draft.blockers = appendBlocker(draft.blockers, {
            code: "composition_outcome_unknown",
            message: "合成产物字节读取暂时未知；只重试同一只读下载。",
          });
        } else {
          draft.state = "failed";
          draft.artifact.state = "failed";
          draft.artifact.errorCode = downloaded.code;
          draft.blockers = appendBlocker(draft.blockers, {
            code: "composition_failed",
            message: "合成产物字节校验失败；不报告为完成。",
          });
        }
      });
      return { ok: true, data: null };
    }
    const verified = this.verifyDownload(metadata, downloaded.data);
    const validatedComposition = verifyCompositionArtifact(
      metadata,
      verified,
      gate.clips.length,
    );
    if (validatedComposition !== undefined) {
      await this.patchComposition(runId, (draft) => {
        draft.state = "failed";
        draft.artifact.state = "failed";
        draft.artifact.errorCode = "composition_invalid_result";
        draft.artifact.updatedAt = new Date(this.now()).toISOString();
        draft.blockers = appendBlocker(draft.blockers, validatedComposition);
      });
      return { ok: true, data: null };
    }
    await this.patchComposition(runId, (draft) => {
      draft.artifact.state = "verified";
      draft.artifact.contentSha256 = verified!.sha256;
      draft.artifact.contentBytes = verified!.bytes;
      draft.artifact.unknownReason = undefined;
      draft.artifact.errorCode = undefined;
      draft.artifact.updatedAt = new Date(this.now()).toISOString();
    });

    if (this.adoption === undefined) {
      await this.patchComposition(runId, (draft) => {
        draft.state = "verified";
        draft.completedAt = new Date(this.now()).toISOString();
        draft.blockers = appendBlocker(draft.blockers, {
          code: "artifact_adoption_not_configured",
          message:
            "合成字节已校验，但 ProjectAsset 采用桥尚未挂载；结果保持未采用。",
        });
      });
      return { ok: true, data: null };
    }
    const persisted = this.findRun(runId)?.composition.artifact.metadata;
    if (persisted === undefined) return { ok: true, data: null };
    let adoptionOutcome;
    try {
      adoptionOutcome = await this.adoption.adopt({
        projectId: run.projectId,
        runId,
        shotId: null,
        requestId: composition.request.requestId,
        metadata: persisted,
        content: downloaded.data,
      });
    } catch {
      adoptionOutcome = {
        outcome: "blocked" as const,
        code: "adoption_error",
        message: "ProjectAsset 采用过程出错；结果保持未采用。",
      };
    }
    await this.patchComposition(runId, (draft) => {
      const completedAt = new Date(this.now()).toISOString();
      draft.completedAt = completedAt;
      if (adoptionOutcome.outcome === "adopted") {
        draft.state = "succeeded";
        draft.artifact.state = "adopted";
        if (adoptionOutcome.projectAssetId !== undefined) {
          draft.artifact.projectAssetId = adoptionOutcome.projectAssetId;
        }
        draft.blockers = withoutBlocker(
          withoutBlocker(draft.blockers, "artifact_adoption_not_configured"),
          "artifact_adoption_blocked",
        );
      } else {
        draft.state = "verified";
        draft.artifact.projectAssetId = undefined;
        draft.blockers = appendBlocker(draft.blockers, {
          code: "artifact_adoption_blocked",
          message: adoptionOutcome.message.slice(0, 240),
        });
      }
    });
    return { ok: true, data: null };
  }
}

type VerifiedDownload = { sha256: string; bytes: number } | undefined;

function verifyCompositionArtifact(
  metadata: LocalDramaR1ArtifactMetadata,
  verified: VerifiedDownload,
  expectedShotCount: number,
): ParkComfyBlocker | undefined {
  if (verified === undefined) {
    return {
      code: "composition_invalid_result",
      message: "合成产物字节校验失败；不能报告为完成。",
    };
  }
  const gate = validateParkComfyComposedArtifact({
    metadata,
    verifiedSha256: verified.sha256,
    expectedShotCount,
  });
  return gate.ok ? undefined : gate.blocker;
}

function createPersistedRun(input: {
  runId: string;
  mapping: ParkComfyTrustedMapping;
  idempotencyKey?: string;
  nowIso: string;
}): ParkComfyPersistedRun {
  const shots: ParkComfyPersistedShot[] = input.mapping.shots.map((shot) => ({
    shotId: shot.shotId,
    shotRef: shot.shotRef,
    shotRevision: shot.shotRevision,
    order: shot.order,
    approval: shot.approved ? "approved" : "pending",
    requestId: shot.requestId,
    snapshotHash: shot.snapshotHash,
    snapshot: shot.snapshot,
    references: shot.references,
    context: { state: "none", updatedAt: input.nowIso },
    request: {
      requestId: shot.requestId,
      operation: "video",
      state: "none",
      updatedAt: input.nowIso,
    },
    artifact: { state: "none", updatedAt: input.nowIso },
    blockers: [],
    updatedAt: input.nowIso,
  }));
  return Object.freeze({
    runId: input.runId,
    provider: "park-comfy" as const,
    projectId: input.mapping.projectId,
    projectRef: input.mapping.projectRef,
    dramaRef: input.mapping.dramaRef,
    productionRef: input.mapping.productionRef,
    sourceRevision: input.mapping.sourceRevision,
    contextRevision: input.mapping.contextRevision,
    runFingerprint: input.mapping.runFingerprint,
    ...(input.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: input.idempotencyKey }),
    shots: Object.freeze(shots),
    status: "queued",
    blockers: [],
    composition: {
      state: "not_attempted" as const,
      context: { state: "none" as const, updatedAt: input.nowIso },
      request: {
        requestId: deriveComposeRequestId(input.runId),
        operation: "compose" as const,
        state: "none" as const,
        updatedAt: input.nowIso,
      },
      artifact: { state: "none" as const, updatedAt: input.nowIso },
      blockers: [],
    },
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
  });
}

/** Test/diagnostic helper: assert a public DTO keeps the provider identity. */
export function assertParkComfyNeverSeedance(
  capability: LocalMiniDramaParkComfyCapability,
): void {
  if (
    capability.provider !== "park-comfy" ||
    capability.providerFamily !== "local_comfy" ||
    capability.providerLabel.toLowerCase().includes("seedance")
  ) {
    throw new LocalMiniDramaParkComfyError("internal_error");
  }
}
