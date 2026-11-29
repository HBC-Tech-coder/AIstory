import "server-only";

import { LocalMiniDramaParkComfyError } from "./errors";
import {
  assertBoundedId,
  assertNoBrowserMappingFields,
  assertPositiveInteger,
  canonicalJson,
  deriveRequestId,
  isBoundedId,
  isPlainObject,
  isSha256Hex,
  sha256HexValue,
} from "./identity";
import type { LocalMiniDramaProjectContext } from "../types";
import {
  LOCAL_MINIDRAMA_PARK_COMFY_MAX_SHOTS,
  LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
  type ParkComfyActionInput,
  type ParkComfyShotManifest,
  type ParkComfyShotManifestEntry,
  type ParkComfyStartInput,
  type ParkComfyTrustedMapping,
  type ParkComfyTrustedReferenceAsset,
  type ParkComfyTrustedShot,
  type ParkComfyTrustedShotMapping,
} from "./types";

/**
 * Browser start input may select an AIstory project and authorized shot ids.
 * Owner, actor, ACL, provider, workflow, reference and filesystem mappings are
 * rejected before any repository or provider call.
 */
export function parseParkComfyStartInput(raw: unknown): ParkComfyStartInput {
  if (!isPlainObject(raw)) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "park-comfy 本地制作请求必须是 JSON 对象。",
    });
  }
  assertNoBrowserMappingFields(
    raw,
    ["projectId", "shotIds", "idempotencyKey"],
    "park-comfy start input",
  );
  const projectId = assertPositiveInteger(
    raw.projectId,
    "project id",
    2_147_483_647,
  );
  let shotIds: readonly string[] | undefined;
  if (raw.shotIds !== undefined) {
    if (!Array.isArray(raw.shotIds) || raw.shotIds.length > LOCAL_MINIDRAMA_PARK_COMFY_MAX_SHOTS) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "Invalid shot selection.",
      });
    }
    const normalized = raw.shotIds.map((value) =>
      assertBoundedId(value, "shot id"),
    );
    if (new Set(normalized).size !== normalized.length) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "Duplicate shot selection.",
      });
    }
    shotIds = Object.freeze(normalized);
  }
  let idempotencyKey: string | undefined;
  if (raw.idempotencyKey !== undefined) {
    if (
      typeof raw.idempotencyKey !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(raw.idempotencyKey)
    ) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "Invalid idempotency key.",
      });
    }
    idempotencyKey = raw.idempotencyKey;
  }
  return Object.freeze({
    projectId,
    ...(shotIds === undefined ? {} : { shotIds }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  });
}

/** Browser resume/cancel input never carries a trusted identity mapping. */
export function parseParkComfyActionInput(raw: unknown): ParkComfyActionInput {
  if (!isPlainObject(raw)) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "park-comfy 本地制作动作必须是 JSON 对象。",
    });
  }
  assertNoBrowserMappingFields(
    raw,
    ["action", "shotId", "cancelRequestId"],
    "park-comfy action input",
  );
  if (raw.action === "resume") {
    if ("shotId" in raw || "cancelRequestId" in raw) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "Resume does not accept a shot or cancel identity.",
      });
    }
    return Object.freeze({ action: "resume" as const });
  }
  if (raw.action !== "cancel") {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "Unsupported park-comfy action.",
    });
  }
  const shotId =
    raw.shotId === undefined ? undefined : assertBoundedId(raw.shotId, "shot id");
  let cancelRequestId: string | undefined;
  if (raw.cancelRequestId !== undefined) {
    cancelRequestId = assertBoundedId(raw.cancelRequestId, "cancel request id");
  }
  return Object.freeze({
    action: "cancel" as const,
    ...(shotId === undefined ? {} : { shotId }),
    ...(cancelRequestId === undefined ? {} : { cancelRequestId }),
  });
}

function manifestFailure(message: string): never {
  throw new LocalMiniDramaParkComfyError("invalid_request", { message });
}

function manifestExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) manifestFailure(`Unknown field in ${label}.`);
  }
  for (const key of keys) {
    if (!(key in value)) manifestFailure(`Missing field in ${label}.`);
  }
}

function parseManifestEntry(raw: unknown, index: number): ParkComfyShotManifestEntry {
  if (!isPlainObject(raw)) manifestFailure(`Invalid shot manifest entry ${index}.`);
  manifestExactKeys(
    raw,
    ["shotId", "revision", "order", "approved", "referenceAssetIds"],
    "shot manifest entry",
  );
  if (!isBoundedId(raw.shotId)) manifestFailure("Invalid manifest shot id.");
  if (
    typeof raw.revision !== "number" ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision <= 0
  ) {
    manifestFailure("Invalid manifest shot revision.");
  }
  if (
    typeof raw.order !== "number" ||
    !Number.isSafeInteger(raw.order) ||
    raw.order <= 0
  ) {
    manifestFailure("Invalid manifest shot order.");
  }
  if (typeof raw.approved !== "boolean") {
    manifestFailure("Invalid manifest approval flag.");
  }
  if (!Array.isArray(raw.referenceAssetIds) || raw.referenceAssetIds.length > 16) {
    manifestFailure("Invalid manifest reference assets.");
  }
  const referenceAssetIds = raw.referenceAssetIds.map((value) => {
    if (!isBoundedId(value)) manifestFailure("Invalid manifest reference asset id.");
    return value;
  });
  if (new Set(referenceAssetIds).size !== referenceAssetIds.length) {
    manifestFailure("Duplicate manifest reference asset id.");
  }
  return Object.freeze({
    shotId: raw.shotId,
    revision: raw.revision,
    order: raw.order,
    approved: raw.approved,
    referenceAssetIds: Object.freeze(referenceAssetIds),
  });
}

/**
 * Strict server-only shot manifest. The browser cannot submit this document;
 * it is loaded from an explicit loopback server file only.
 */
export function parseParkComfyShotManifest(raw: unknown): ParkComfyShotManifest {
  if (!isPlainObject(raw)) manifestFailure("Invalid shot manifest.");
  manifestExactKeys(raw, ["schemaVersion", "projects"], "shot manifest");
  if (raw.schemaVersion !== 1) manifestFailure("Unsupported shot manifest version.");
  if (!isPlainObject(raw.projects)) manifestFailure("Invalid shot manifest projects.");
  const projectKeys = Object.keys(raw.projects);
  if (projectKeys.length === 0 || projectKeys.length > 100) {
    manifestFailure("Invalid shot manifest project count.");
  }
  const projects: Record<string, { shots: readonly ParkComfyShotManifestEntry[] }> = {};
  for (const key of projectKeys) {
    if (!/^[1-9][0-9]{0,9}$/.test(key)) {
      manifestFailure("Invalid shot manifest project id.");
    }
    const projectId = Number(key);
    if (!Number.isSafeInteger(projectId) || projectId <= 0) {
      manifestFailure("Invalid shot manifest project id.");
    }
    const value = raw.projects[key];
    if (!isPlainObject(value)) manifestFailure("Invalid shot manifest project.");
    manifestExactKeys(value, ["shots"], "shot manifest project");
    if (
      !Array.isArray(value.shots) ||
      value.shots.length === 0 ||
      value.shots.length > LOCAL_MINIDRAMA_PARK_COMFY_MAX_SHOTS
    ) {
      manifestFailure("Invalid shot manifest shot count.");
    }
    const shots = value.shots.map((entry, index) => parseManifestEntry(entry, index));
    if (new Set(shots.map((shot) => shot.shotId)).size !== shots.length) {
      manifestFailure("Duplicate shot manifest shot id.");
    }
    if (new Set(shots.map((shot) => shot.order)).size !== shots.length) {
      manifestFailure("Duplicate shot manifest shot order.");
    }
    projects[key] = Object.freeze({ shots: Object.freeze(shots) });
  }
  return Object.freeze({ schemaVersion: 1 as const, projects: Object.freeze(projects) });
}

type BaseShotMapping = Omit<ParkComfyTrustedShotMapping, "requestId">;

function normalizeReference(
  raw: ParkComfyTrustedReferenceAsset,
): ParkComfyTrustedReferenceAsset {
  if (!isPlainObject(raw)) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "Invalid trusted reference asset.",
    });
  }
  assertNoBrowserMappingFields(
    raw as unknown as Record<string, unknown>,
    ["assetId", "contentHash", "bytes", "contentType"],
    "trusted reference asset",
  );
  const assetId = assertBoundedId(raw.assetId, "reference asset id");
  if (!isSha256Hex(raw.contentHash)) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "Invalid reference asset content hash.",
    });
  }
  const bytes = assertPositiveInteger(raw.bytes, "reference asset bytes", 1_073_741_824);
  const contentType =
    typeof raw.contentType === "string"
      ? raw.contentType.toLowerCase().trim()
      : "";
  if (!/^(image|video)\/[a-z0-9.+-]{1,80}$/.test(contentType)) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "Reference asset MIME type is not allowed.",
    });
  }
  return Object.freeze({ assetId, contentHash: raw.contentHash, bytes, contentType });
}

/**
 * Build the server-only trusted mapping from existing LocalMiniDrama project
 * context plus the authorized shot manifest and approved reference assets.
 * The source revision and per-shot snapshot hash keep the exact revision
 * identity across reloads and restarts.
 */
export function buildTrustedProductionMapping(input: {
  runId: string;
  projectContext: LocalMiniDramaProjectContext;
  shots: readonly ParkComfyTrustedShot[];
  references: readonly ParkComfyTrustedReferenceAsset[];
  selectedShotIds?: readonly string[];
}): ParkComfyTrustedMapping {
  const context = input.projectContext;
  if (!context || typeof context !== "object") {
    throw new LocalMiniDramaParkComfyError("project_unavailable");
  }
  const projectId = assertPositiveInteger(
    context.project?.id,
    "project context id",
    2_147_483_647,
  );
  const dramaId = assertPositiveInteger(
    context.project?.id,
    "drama context id",
    2_147_483_647,
  );
  if (!Number.isSafeInteger(context.project.episodeCount) || context.project.episodeCount < 0) {
    throw new LocalMiniDramaParkComfyError("project_unavailable");
  }
  const projectRef = `lmproject:${projectId}`;
  const dramaRef = `lmdrama:${dramaId}`;
  const sourceRevision = sha256HexValue({
    projectId,
    dramaId,
    title: typeof context.project.title === "string" ? context.project.title : "",
    status: typeof context.project.status === "string" ? context.project.status : "",
    genre: context.project.genre ?? null,
    style: context.project.style ?? null,
    episodeCount: context.project.episodeCount,
    updatedAt: context.project.updatedAt ?? null,
    lastUpdatedAt: context.lastUpdatedAt ?? null,
    counts: context.counts,
  });
  const productionRef = `lmproduction:${projectId}:${sourceRevision.slice(0, 24)}`;

  const referenceMap = new Map<string, ParkComfyTrustedReferenceAsset>();
  for (const reference of input.references) {
    const normalized = normalizeReference(reference);
    if (referenceMap.has(normalized.assetId)) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "Duplicate trusted reference asset.",
      });
    }
    referenceMap.set(normalized.assetId, normalized);
  }

  if (
    input.shots.length === 0 ||
    input.shots.length > LOCAL_MINIDRAMA_PARK_COMFY_MAX_SHOTS
  ) {
    throw new LocalMiniDramaParkComfyError("shot_not_authorized", {
      blockers: [
        {
          code: "shot_not_authorized",
          message: "服务端未授权任何镜头，或镜头数量超出限制。",
        },
      ],
    });
  }
  const authorized: ParkComfyTrustedShot[] = [];
  for (const shot of input.shots) {
    if (!isPlainObject(shot)) {
      throw new LocalMiniDramaParkComfyError("shot_not_authorized");
    }
    assertNoBrowserMappingFields(
      shot as unknown as Record<string, unknown>,
      ["shotId", "shotRevision", "order", "approved", "referenceAssetIds"],
      "trusted shot",
    );
    const shotId = assertBoundedId(shot.shotId, "shot id");
    const shotRevision = assertPositiveInteger(shot.shotRevision, "shot revision");
    const order = assertPositiveInteger(shot.order, "shot order");
    if (typeof shot.approved !== "boolean") {
      throw new LocalMiniDramaParkComfyError("shot_not_authorized");
    }
    if (!Array.isArray(shot.referenceAssetIds) || shot.referenceAssetIds.length > 16) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "Invalid shot reference assets.",
      });
    }
    const referenceAssetIds = shot.referenceAssetIds.map((value) =>
      assertBoundedId(value, "shot reference asset id"),
    );
    if (new Set(referenceAssetIds).size !== referenceAssetIds.length) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "Duplicate shot reference asset id.",
      });
    }
    authorized.push(
      Object.freeze({
        shotId,
        shotRevision,
        order,
        approved: shot.approved,
        referenceAssetIds: Object.freeze(referenceAssetIds),
      }),
    );
  }
  if (authorized.length === 0) {
    throw new LocalMiniDramaParkComfyError("shot_not_authorized", {
      blockers: [
        {
          code: "shot_not_authorized",
          message: "服务端未授权任何镜头。",
        },
      ],
    });
  }
  if (new Set(authorized.map((shot) => shot.shotId)).size !== authorized.length) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "Duplicate authorized shot id.",
    });
  }
  if (new Set(authorized.map((shot) => shot.order)).size !== authorized.length) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "Duplicate authorized shot order.",
    });
  }

  const selected = input.selectedShotIds;
  if (selected !== undefined) {
    if (selected.length === 0 || selected.length > LOCAL_MINIDRAMA_PARK_COMFY_MAX_SHOTS) {
      throw new LocalMiniDramaParkComfyError("shot_not_authorized");
    }
    for (const shotId of selected) {
      if (!authorized.some((shot) => shot.shotId === shotId)) {
        throw new LocalMiniDramaParkComfyError("shot_not_authorized", {
          blockers: [
            {
              code: "shot_not_authorized",
              message: "所选镜头未被服务端授权。",
            },
          ],
        });
      }
    }
  }
  const selectedSet = selected === undefined ? null : new Set(selected);
  const ordered = authorized
    .filter((shot) => selectedSet === null || selectedSet.has(shot.shotId))
    .sort((a, b) => a.order - b.order);

  const baseShots: BaseShotMapping[] = ordered.map((shot) => {
    const references = shot.referenceAssetIds.map((assetId) => {
      const reference = referenceMap.get(assetId);
      if (!reference) {
        throw new LocalMiniDramaParkComfyError("invalid_request", {
          blockers: [
            {
              code: "reference_asset_unavailable",
              message: "已批准参考素材缺失或不可用。",
            },
          ],
        });
      }
      return reference;
    });
    const shotRef = `lmshot:${shot.shotId}`;
    const snapshot = Object.freeze({
      namespace: LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
      projectRef,
      dramaRef,
      productionRef,
      sourceRevision,
      shotRef,
      shotRevision: shot.shotRevision,
      shotOrder: shot.order,
      references: references.map((reference) => ({
        assetId: reference.assetId,
        contentHash: reference.contentHash,
        bytes: reference.bytes,
        contentType: reference.contentType,
      })),
    });
    return {
      shotId: shot.shotId,
      shotRef,
      shotRevision: shot.shotRevision,
      order: shot.order,
      approved: shot.approved,
      references: Object.freeze(references),
      snapshot,
      snapshotHash: sha256HexValue(snapshot),
    };
  });

  const contextRevision = sha256HexValue({
    namespace: LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
    projectRef,
    dramaRef,
    sourceRevision,
    shots: baseShots.map((shot) => ({
      shotRef: shot.shotRef,
      shotRevision: shot.shotRevision,
      snapshotHash: shot.snapshotHash,
      approved: shot.approved,
    })),
  });
  const runFingerprint = sha256HexValue({
    namespace: LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
    projectRef,
    dramaRef,
    productionRef,
    sourceRevision,
    contextRevision,
    shots: baseShots.map((shot) => ({
      shotRef: shot.shotRef,
      shotRevision: shot.shotRevision,
      snapshotHash: shot.snapshotHash,
      approved: shot.approved,
      references: shot.references.map((reference) => reference.assetId),
    })),
  });

  const shots: ParkComfyTrustedShotMapping[] = baseShots.map((shot) =>
    Object.freeze({
      ...shot,
      requestId: deriveRequestId({
        runId: input.runId,
        shotRef: shot.shotRef,
        shotRevision: shot.shotRevision,
        snapshotHash: shot.snapshotHash,
      }),
    }),
  );

  return Object.freeze({
    projectId,
    projectRef,
    dramaRef,
    productionRef,
    sourceRevision,
    contextRevision,
    runFingerprint,
    shots: Object.freeze(shots),
  });
}

/** Deterministic cache key for the private mapping (diagnostics/tests only). */
export function trustedMappingFingerprint(mapping: ParkComfyTrustedMapping): string {
  return canonicalJson({
    projectRef: mapping.projectRef,
    dramaRef: mapping.dramaRef,
    productionRef: mapping.productionRef,
    sourceRevision: mapping.sourceRevision,
    contextRevision: mapping.contextRevision,
    shots: mapping.shots.map((shot) => ({
      shotRef: shot.shotRef,
      shotRevision: shot.shotRevision,
      snapshotHash: shot.snapshotHash,
      requestId: shot.requestId,
    })),
  });
}
