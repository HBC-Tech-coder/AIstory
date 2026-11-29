import "server-only";

import {
  localMiniDramaOwnerFailure,
  type LocalMiniDramaOwnerBoundaryDependencies,
} from "@/lib/localminidrama/owner";

import {
  getParkComfyRemoteRuntimeController,
  type ParkComfyRemoteRuntimeController,
} from "./remoteRuntime";
import type { ParkComfyProvisionStore } from "./projectProvision";

/**
 * Shared route seam for the park-comfy LocalMiniDrama private operations.
 *
 * The production controller is the existing default controller. The optional
 * `controller`/owner/provision-store dependency injection exists only for
 * in-process focused tests; no HTTP request can select it.
 */
export type ParkComfyRouteDependencies =
  LocalMiniDramaOwnerBoundaryDependencies &
    Readonly<{
      controller?: ParkComfyRemoteRuntimeController;
      provisionStore?: ParkComfyProvisionStore;
    }>;

export function resolveParkComfyController(
  dependencies: ParkComfyRouteDependencies,
): ParkComfyRemoteRuntimeController {
  return dependencies.controller ?? getParkComfyRemoteRuntimeController();
}

export type ParkComfyRouteFailure = Readonly<{
  status: number;
  code: string;
  error: string;
}>;

export function parkComfyRouteFailure(error: unknown): ParkComfyRouteFailure {
  const failure = localMiniDramaOwnerFailure(error);
  return {
    status: failure.status,
    code: failure.code,
    error: failure.message,
  };
}
