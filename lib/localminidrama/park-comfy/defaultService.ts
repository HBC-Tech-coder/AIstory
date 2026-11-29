import "server-only";

import { createLocalMiniDramaParkComfyAuthorityFromEnv } from "./authority";
import { resolveLocalMiniDramaParkComfyCapabilityFromEnv } from "./ports";
import {
  FileParkComfyRunRepository,
  resolveParkComfyRunsFileFromEnv,
  type ParkComfyRunRepository,
} from "./repository";
import { resolveParkComfyArtifactAdopterFromEnv } from "./projectAssetAdopter";
import { LocalMiniDramaParkComfyService } from "./service";

let service: LocalMiniDramaParkComfyService | undefined;
let signature: string | undefined;

export type LocalMiniDramaParkComfyDefaultServiceOptions = {
  readonly env?: NodeJS.ProcessEnv;
  /**
   * The single run repository owned by the caller. The controller injects one
   * object for both the pre-import default service and the imported remote
   * service so the same run file has exactly one in-process repository.
   */
  readonly repository: ParkComfyRunRepository;
};

/**
 * Production-shaped default service over an explicit run repository. It still
 * injects no `local-drama-r1` endpoint, Bearer callback, purchased recipe or
 * source binding, so capability stays fail-closed (`not_configured`) and
 * `start` returns before any provider request.
 */
export function createLocalMiniDramaParkComfyDefaultService(
  options: LocalMiniDramaParkComfyDefaultServiceOptions,
): LocalMiniDramaParkComfyService {
  const env = options.env ?? process.env;
  const adoption = resolveParkComfyArtifactAdopterFromEnv(env);
  return new LocalMiniDramaParkComfyService({
    repository: options.repository,
    authority: createLocalMiniDramaParkComfyAuthorityFromEnv(env),
    capability: () => resolveLocalMiniDramaParkComfyCapabilityFromEnv(env),
    ...(adoption === undefined ? {} : { artifactAdoption: adoption }),
  });
}

/**
 * Production default. It injects the explicit durable run store, the
 * server-only shot manifest authority and the narrow local ProjectAsset
 * adopter when its local prerequisites are available.
 */
export function getLocalMiniDramaParkComfyService(
  env: NodeJS.ProcessEnv = process.env,
): LocalMiniDramaParkComfyService {
  const nextSignature = [
    env.AISTORY_PARK_COMFY_RUNS_FILE ?? "",
    env.AISTORY_PARK_COMFY_RUNS_DIR ?? "",
    env.AISTORY_PARK_COMFY_SHOT_MANIFEST_FILE ?? "",
    env.AISTORY_PARK_COMFY_PROJECT_ASSET_ADOPTION ?? "",
    env.AISTORY_PROJECT_ASSET_DIR ?? "",
    env.AISTORY_CACHE_DIR ?? "",
  ].join("\0");
  if (service !== undefined && signature === nextSignature) return service;
  service = createLocalMiniDramaParkComfyDefaultService({
    env,
    repository: new FileParkComfyRunRepository(
      resolveParkComfyRunsFileFromEnv(env),
    ),
  });
  signature = nextSignature;
  return service;
}
