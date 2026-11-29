import "server-only";

import type { LocalMiniDramaProjectContext } from "../types";
import type {
  LocalDramaR1Port,
  LocalDramaR1VerifiedContent,
} from "./localDramaR1/types";
import type {
  LocalMiniDramaParkComfyCapability,
  ParkComfyBlocker,
  ParkComfyCapabilityPart,
  ParkComfyCapabilityState,
  ParkComfyComposeVerificationInput,
  ParkComfyComposeVerificationOutcome,
  ParkComfyOperation,
  ParkComfyPerShotBindingResolution,
  ParkComfyPersistedArtifactMetadata,
  ParkComfyTrustedReferenceAsset,
  ParkComfyTrustedShot,
} from "./types";
import {
  LOCAL_MINIDRAMA_LOCAL_DRAMA_R1_CONTRACT,
  LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER,
  LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER_LABEL,
} from "./types";

/** The typed server-only `local-drama-r1` port. Owns `video` and `compose`. */
export type ParkComfyLocalDramaR1Port = LocalDramaR1Port;

/**
 * Server-only bridge from verified host bytes into the AIstory project asset
 * registry. Adoption is optional at this slice because the host that owns the
 * real Domain/Assets store is not mounted yet.
 */
export type ParkComfyArtifactAdoptionOutcome =
  | { readonly outcome: "adopted"; readonly projectAssetId?: string }
  | { readonly outcome: "blocked"; readonly code: string; readonly message: string };

export interface ParkComfyArtifactAdopter {
  adopt(input: {
    /** Server-owned project scope; never browser supplied. */
    readonly projectId: number;
    readonly runId: string;
    /** `null` for the final composed film. */
    readonly shotId: string | null;
    readonly requestId: string;
    readonly metadata: ParkComfyPersistedArtifactMetadata;
    readonly content: LocalDramaR1VerifiedContent;
  }): Promise<ParkComfyArtifactAdoptionOutcome>;
}

export interface ParkComfyProjectAuthority {
  resolve(input: {
    readonly projectId: number;
    readonly shotIds?: readonly string[];
  }): Promise<
    | {
        readonly outcome: "ready";
        readonly projectContext: LocalMiniDramaProjectContext;
        readonly shots: readonly ParkComfyTrustedShot[];
        readonly references: readonly ParkComfyTrustedReferenceAsset[];
      }
    | {
        readonly outcome: "not_configured" | "unavailable" | "shot_not_authorized";
        readonly blockers: readonly ParkComfyBlocker[];
      }
  >;
}

/**
 * Server-only per-shot binding port. It maps one stable AIstory shot identity
 * to the exact host registration/source context and expected host shot
 * identity. It is the production replacement for the legacy single static
 * video binding, which is retained only as an explicit single-shot path.
 */
export interface ParkComfyPerShotBindingResolver {
  resolve(input: {
    readonly runId: string;
    readonly projectId: number;
    readonly shotId: string;
    readonly shotRevision: number;
    readonly shotOrder: number;
    readonly contextRevision: string;
  }): Promise<ParkComfyPerShotBindingResolution>;
}

/**
 * Server-only compose-input verifier seam. It is called after the host compose
 * context is prepared and before `createRequest`, with the prepared context
 * identity plus the ordered local adopted clips. It must return `ready` before
 * a compose request is submitted. The future factory frozen-snapshot endpoint
 * attaches here; this slice implements no HTTP transport for it.
 */
export interface ParkComfyComposeInputVerifier {
  verify(
    input: ParkComfyComposeVerificationInput,
  ): Promise<ParkComfyComposeVerificationOutcome>;
}

export type ParkComfyCapabilityProvider = () =>
  | LocalMiniDramaParkComfyCapability
  | Promise<LocalMiniDramaParkComfyCapability>;

export function capabilityPart(
  state: ParkComfyCapabilityState,
  blockers: readonly ParkComfyBlocker[] = [],
): ParkComfyCapabilityPart {
  return Object.freeze({ state, blockers: Object.freeze([...blockers]) });
}

export function dedupeBlockers(
  blockers: readonly ParkComfyBlocker[],
): ParkComfyBlocker[] {
  const seen = new Set<string>();
  const output: ParkComfyBlocker[] = [];
  for (const blocker of blockers) {
    const key = `${blocker.code}\0${blocker.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(Object.freeze({ code: blocker.code, message: blocker.message }));
  }
  return output;
}

const ALL_OPERATIONS: readonly ParkComfyOperation[] = Object.freeze([
  "video",
  "compose",
]);

export function buildParkComfyCapability(input: {
  readonly video: ParkComfyCapabilityPart;
  readonly composition: ParkComfyCapabilityPart;
  readonly trustedImport: ParkComfyCapabilityPart;
  readonly availableOperations?: readonly ParkComfyOperation[];
  readonly artifactMode?: "authenticated-bytes" | null;
  readonly observeAdmittedAfterExpiry?: boolean | null;
  /** Explicit override; a trusted-import gate may keep this false. */
  readonly available?: boolean;
  readonly checkedAt: string;
}): LocalMiniDramaParkComfyCapability {
  const blockers = dedupeBlockers([
    ...input.video.blockers,
    ...input.composition.blockers,
    ...input.trustedImport.blockers,
  ]);
  const available = input.available ?? input.video.state === "ready";
  return Object.freeze({
    provider: LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER,
    providerLabel: LOCAL_MINIDRAMA_PARK_COMFY_PROVIDER_LABEL,
    providerFamily: "local_comfy" as const,
    contract: LOCAL_MINIDRAMA_LOCAL_DRAMA_R1_CONTRACT,
    available,
    checkedAt: input.checkedAt,
    cancelSupported: false as const,
    operations: ALL_OPERATIONS,
    availableOperations: Object.freeze([
      ...(input.availableOperations ?? []),
    ]),
    artifactMode: input.artifactMode ?? null,
    observeAdmittedAfterExpiry: input.observeAdmittedAfterExpiry ?? null,
    video: input.video,
    composition: input.composition,
    trustedImport: input.trustedImport,
    blockers: Object.freeze(blockers),
  });
}

/**
 * Production default capability. It deliberately has no endpoint, token,
 * recipe, source binding, adoption or trusted import: the capability stays
 * `not_configured` and no provider request can be sent.
 */
export function resolveLocalMiniDramaParkComfyCapabilityFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
): LocalMiniDramaParkComfyCapability {
  void env;
  return buildParkComfyCapability({
    video: capabilityPart("not_configured", [
      {
        code: "local_drama_r1_not_configured",
        message:
          "local-drama-r1 私有主机、Bearer 回调与受信任来源绑定尚未由服务端注入。",
      },
      {
        code: "recipe_not_configured",
        message: "缺少已购买的本地 recipe 显式配置，未发出任何视频请求。",
      },
      {
        code: "source_binding_not_configured",
        message: "缺少 host-owned 视频 sourceContextId 绑定。",
      },
    ]),
    composition: capabilityPart("not_configured", [
      {
        code: "local_drama_r1_not_configured",
        message:
          "local-drama-r1 私有主机、Bearer 回调与受信任来源绑定尚未由服务端注入。",
      },
      {
        code: "compose_source_binding_not_configured",
        message: "缺少 host-owned 合成 sourceContextId 绑定。",
      },
      {
        code: "artifact_adoption_not_configured",
        message: "视频产物尚不能安全写入 ProjectAsset 注册表，合成保持阻塞。",
      },
    ]),
    trustedImport: capabilityPart("not_configured", [
      {
        code: "trusted_source_import_not_configured",
        message:
          "受信任新剧本/素材导入尚未实现；Studio 不能从浏览器项目推断来源授权。",
      },
    ]),
    availableOperations: [],
    artifactMode: null,
    observeAdmittedAfterExpiry: null,
    checkedAt: new Date(now()).toISOString(),
  });
}
