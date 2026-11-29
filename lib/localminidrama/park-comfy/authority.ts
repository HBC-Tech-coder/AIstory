import "server-only";

import { readFile } from "node:fs/promises";

import { listProjectAssets } from "@/lib/project-assets/repository";
import type { LocalMiniDramaProjectContext } from "../types";
import { getLocalMiniDramaProjectContext } from "../server";
import { LocalMiniDramaParkComfyError } from "./errors";
import { isBoundedId, isSha256Hex } from "./identity";
import type { ParkComfyProjectAuthority } from "./ports";
import { parseParkComfyShotManifest } from "./trustedContext";
import type {
  ParkComfyBlocker,
  ParkComfyProjectAuthorityOutcome,
  ParkComfyShotManifest,
  ParkComfyTrustedReferenceAsset,
  ParkComfyTrustedShot,
} from "./types";

type ProjectAssetLike = {
  id: string;
  contentHash: string;
  bytes: number;
  contentType: string;
  status: string;
};

export type LocalMiniDramaParkComfyAuthorityOptions = {
  /** Explicit server-only manifest. Never supplied by a browser. */
  shotManifest?: ParkComfyShotManifest;
  loadShotManifest?: () => Promise<ParkComfyShotManifest>;
  loadProjectContext?: (projectId: number) => Promise<LocalMiniDramaProjectContext>;
  loadProjectAssets?: (projectId: number) => Promise<readonly ProjectAssetLike[]>;
};

function defaultLoadProjectContext(
  projectId: number,
): Promise<LocalMiniDramaProjectContext> {
  return getLocalMiniDramaProjectContext(projectId);
}

async function defaultLoadProjectAssets(
  projectId: number,
): Promise<readonly ProjectAssetLike[]> {
  const list = await listProjectAssets(projectId);
  return list.items.map((asset) => ({
    id: asset.id,
    contentHash: asset.contentHash,
    bytes: asset.bytes,
    contentType: asset.contentType,
    status: asset.status,
  }));
}

function mapProjectAssets(
  assets: readonly ProjectAssetLike[],
): readonly ParkComfyTrustedReferenceAsset[] {
  const references: ParkComfyTrustedReferenceAsset[] = [];
  for (const asset of assets) {
    if (asset.status !== "ready") continue;
    if (!isBoundedId(asset.id)) continue;
    if (!isSha256Hex(asset.contentHash)) continue;
    if (!Number.isSafeInteger(asset.bytes) || asset.bytes <= 0) continue;
    const contentType =
      typeof asset.contentType === "string"
        ? asset.contentType.toLowerCase().trim()
        : "";
    if (!/^(image|video)\/[a-z0-9.+-]{1,80}$/.test(contentType)) continue;
    references.push(
      Object.freeze({
        assetId: asset.id,
        contentHash: asset.contentHash,
        bytes: asset.bytes,
        contentType,
      }),
    );
  }
  return references;
}

function failure(
  outcome: "not_configured" | "unavailable" | "shot_not_authorized",
  blockers: readonly ParkComfyBlocker[],
): ParkComfyProjectAuthorityOutcome {
  return { outcome, blockers };
}

export function createLocalMiniDramaParkComfyAuthority(
  options: LocalMiniDramaParkComfyAuthorityOptions = {},
): ParkComfyProjectAuthority {
  const loadProjectContext =
    options.loadProjectContext ?? defaultLoadProjectContext;
  const loadProjectAssets =
    options.loadProjectAssets ?? defaultLoadProjectAssets;
  const loadShotManifest = options.loadShotManifest;

  return {
    async resolve({ projectId, shotIds }): Promise<ParkComfyProjectAuthorityOutcome> {
      let manifest = options.shotManifest;
      if (manifest === undefined && loadShotManifest !== undefined) {
        try {
          manifest = await loadShotManifest();
        } catch {
          return failure("unavailable", [
            {
              code: "shot_manifest_unavailable",
              message: "服务端镜头清单不可用。",
            },
          ]);
        }
      }
      if (manifest === undefined) {
        return failure("not_configured", [
          {
            code: "shot_manifest_not_configured",
            message: "缺少服务端受信任镜头清单，未解析项目或发出任何请求。",
          },
        ]);
      }
      const projectEntry = manifest.projects[String(projectId)];
      if (!projectEntry) {
        return failure("shot_not_authorized", [
          {
            code: "shot_not_authorized",
            message: "该项目未被服务端镜头清单授权。",
          },
        ]);
      }
      let projectContext: LocalMiniDramaProjectContext;
      try {
        projectContext = await loadProjectContext(projectId);
      } catch {
        return failure("unavailable", [
          {
            code: "project_unavailable",
            message: "AIstory 项目上下文暂不可用。",
          },
        ]);
      }
      if (projectContext.project?.id !== projectId) {
        return failure("unavailable", [
          {
            code: "project_unavailable",
            message: "AIstory 项目上下文身份不匹配。",
          },
        ]);
      }
      let assets: readonly ProjectAssetLike[];
      try {
        assets = await loadProjectAssets(projectId);
      } catch {
        return failure("unavailable", [
          {
            code: "reference_asset_unavailable",
            message: "已批准参考素材暂不可用。",
          },
        ]);
      }
      const references = mapProjectAssets(assets);
      const referenceIds = new Set(references.map((reference) => reference.assetId));
      const authorizedShotIds = new Set(projectEntry.shots.map((shot) => shot.shotId));
      if (shotIds !== undefined) {
        for (const shotId of shotIds) {
          if (!authorizedShotIds.has(shotId)) {
            return failure("shot_not_authorized", [
              {
                code: "shot_not_authorized",
                message: "所选镜头未被服务端授权。",
              },
            ]);
          }
        }
      }
      for (const shot of projectEntry.shots) {
        for (const assetId of shot.referenceAssetIds) {
          if (!referenceIds.has(assetId)) {
            return failure("unavailable", [
              {
                code: "reference_asset_unavailable",
                message: "已批准参考素材缺失或不可用。",
              },
            ]);
          }
        }
      }
      const shots: ParkComfyTrustedShot[] = projectEntry.shots.map((shot) =>
        Object.freeze({
          shotId: shot.shotId,
          shotRevision: shot.revision,
          order: shot.order,
          approved: shot.approved,
          referenceAssetIds: shot.referenceAssetIds,
        }),
      );
      return {
        outcome: "ready",
        projectContext,
        shots: Object.freeze(shots),
        references: Object.freeze(references),
      };
    },
  };
}

/** Load an explicit server-only shot manifest file. */
export async function loadParkComfyShotManifestFile(
  filePath: unknown,
): Promise<ParkComfyShotManifest> {
  if (
    typeof filePath !== "string" ||
    !filePath.trim() ||
    filePath.includes("\0")
  ) {
    throw new LocalMiniDramaParkComfyError("state_store_missing", {
      message: "The shot manifest path is missing.",
    });
  }
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    throw new LocalMiniDramaParkComfyError("state_store_unavailable", {
      message: "The shot manifest file is unavailable.",
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "The shot manifest file is not valid JSON.",
    });
  }
  return parseParkComfyShotManifest(parsed);
}

/**
 * Production authority from an explicit server-only manifest path. Missing
 * configuration fails closed at the capability/authority level; it never scans
 * disks, reads browser input or falls back to a default project.
 */
export function createLocalMiniDramaParkComfyAuthorityFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Omit<LocalMiniDramaParkComfyAuthorityOptions, "shotManifest"> = {},
): ParkComfyProjectAuthority {
  const manifestPath = env.AISTORY_PARK_COMFY_SHOT_MANIFEST_FILE;
  if (
    typeof manifestPath !== "string" ||
    !manifestPath.trim()
  ) {
    return createLocalMiniDramaParkComfyAuthority(overrides);
  }
  return createLocalMiniDramaParkComfyAuthority({
    ...overrides,
    loadShotManifest: () => loadParkComfyShotManifestFile(manifestPath),
  });
}
