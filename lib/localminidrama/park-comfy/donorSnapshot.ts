import "server-only";

import { LOCAL_DRAMA_HOST_SAFE_ID, LOCAL_DRAMA_IMPORT_REQUEST_ID } from "./localDramaImport/contract";
import { LocalMiniDramaParkComfyError } from "./errors";
import { CONTROL_CHARACTERS, isPlainObject, sha256HexValue } from "./identity";
import {
  canonicalExternalProjectId,
  type LocalDramaProjectSubmitInput,
} from "./localDramaProjects";
import type { LocalMiniDramaOwnerIdentity } from "@/lib/localminidrama/owner/identity";
import { buildFactoryProvisionInput, type ParkComfyProvisionEvidence } from "./projectProvision";
import { PARK_COMFY_TRUSTED_IMPORT_PLAN_MAX_SHOTS } from "./trustedImportPlan";

/**
 * Versioned domain separator for the server-authored donor plan request id.
 * Bumping it is a new identity namespace, never a silent reuse.
 */
export const PARK_COMFY_DONOR_PLAN_REQUEST_DOMAIN =
  "aistory.lmd.donor-plan.request.v1" as const;

const MAX_LABEL_LENGTH = 48;
const MAX_JSON_FIELD = 4_000;

/**
 * Strict bounded safe allowlists. Only these exact keys may enter the donor
 * snapshot hash or the factory script: no local path, URL, asset id, reference
 * field, actor/owner/provider id or arbitrary donor extra key is ever read.
 */
const PROJECT_SAFE_TEXT = ["title", "description", "status"] as const;

const EPISODE_SAFE_TEXT = ["title", "description", "summary"] as const;

const STORYBOARD_SAFE_TEXT = [
  "title",
  "name",
  "label",
  "description",
  "dialogue",
  "action",
  "narration",
  "result",
  "location",
  "scene_location",
  "time",
  "scene_time",
  "duration",
  "image_prompt",
  "imagePrompt",
  "video_prompt",
  "videoPrompt",
  "universal_segment",
  "universalSegment",
  "shot_type",
  "shotType",
  "camera_angle",
  "cameraAngle",
  "camera_movement",
  "cameraMovement",
  "lighting",
  "depth",
  "creation_mode",
  "creationMode",
] as const;

export type ParkComfySafeScalar = string | number | boolean;

export type ParkComfyDonorStoryboardContent = Readonly<{
  id: number;
  storyboard_number: number;
  order: number;
  updatedAt: string | null;
  /** Exactly the allowlisted, bounded story fields; never arbitrary keys. */
  fields: Readonly<Record<string, ParkComfySafeScalar>>;
}>;

export type ParkComfyDonorEpisodeContent = Readonly<{
  id: number;
  episode_number: number;
  updatedAt: string | null;
  fields: Readonly<Record<string, ParkComfySafeScalar>>;
  storyboards: readonly ParkComfyDonorStoryboardContent[];
}>;

export type ParkComfyDonorShot = Readonly<{
  /** Deterministic, host-safe id derived only from the donor row ids. */
  sourceShotId: string;
  episodeId: number;
  episodeNumber: number;
  storyboardId: number;
  storyboardOrder: number;
  /** Short bounded donor label for the read-only preview, never a prompt. */
  label: string;
}>;

export type ParkComfyDonorSnapshot = Readonly<{
  projectId: number;
  /** Deterministic hash over the exact normalized safe donor content. */
  revision: string;
  shots: readonly ParkComfyDonorShot[];
  /** Actual normalized project content needed for a real import. */
  project: Readonly<{
    id: number;
    updatedAt: string | null;
    fields: Readonly<Record<string, ParkComfySafeScalar>>;
  }>;
  episodes: readonly ParkComfyDonorEpisodeContent[];
}>;

function invalid(message: string): never {
  throw new LocalMiniDramaParkComfyError("invalid_request", { message });
}

function positiveDonorId(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > 2_147_483_647
  ) {
    invalid(`LocalMiniDrama donor ${label} is invalid.`);
  }
  return value;
}

function boundedText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(CONTROL_CHARACTERS, " ").trim();
  if (text.length === 0) return null;
  return text.slice(0, MAX_JSON_FIELD);
}

function shortLabel(value: unknown): string | null {
  const text = boundedText(value);
  return text === null ? null : text.slice(0, MAX_LABEL_LENGTH);
}

function timestamp(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > 64) {
    invalid("LocalMiniDrama donor timestamp is invalid.");
  }
  if (CONTROL_CHARACTERS.test(value)) {
    invalid("LocalMiniDrama donor timestamp is invalid.");
  }
  if (!Number.isFinite(Date.parse(value))) {
    invalid("LocalMiniDrama donor timestamp is invalid.");
  }
  return value;
}

function safeScalar(value: unknown): ParkComfySafeScalar | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const text = value.replace(CONTROL_CHARACTERS, " ").trim();
    return text.length === 0 ? undefined : text.slice(0, MAX_JSON_FIELD);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      invalid("LocalMiniDrama donor story field is invalid.");
    }
    return value;
  }
  if (typeof value === "boolean") return value;
  // Arrays, objects, paths and nested references are never allowlisted.
  invalid("LocalMiniDrama donor story field is not a bounded safe scalar.");
}

/** Read only the exact allowlisted keys present on the record. */
function safeFields(
  record: Record<string, unknown>,
  allowlist: readonly string[],
): Readonly<Record<string, ParkComfySafeScalar>> {
  const fields: Record<string, ParkComfySafeScalar> = {};
  for (const key of allowlist) {
    const scalar = safeScalar(record[key]);
    if (scalar !== undefined) fields[key] = scalar;
  }
  return Object.freeze(fields);
}

function donorStoryboards(raw: Record<string, unknown>): unknown[] {
  const value = raw.storyboards;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    invalid("LocalMiniDrama donor storyboards are invalid.");
  }
  return value;
}

function storyboardOrder(record: Record<string, unknown>, fallback: number): number {
  for (const key of [
    "storyboard_number",
    "order",
    "sort_order",
    "sequence",
    "index",
  ]) {
    const value = record[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      invalid("LocalMiniDrama donor storyboard order is invalid.");
    }
    return value;
  }
  return fallback;
}

function storyboardLabel(record: Record<string, unknown>): string | null {
  for (const key of ["title", "name", "label"]) {
    const label = shortLabel(record[key]);
    if (label !== null) return label;
  }
  return shortLabel(record.description);
}

/**
 * Normalize one fresh owner-bound donor drama into the stable
 * episode/storyboard order. Only positive row ids, bounded safe fields and
 * current timestamps are accepted; anything ambiguous fails closed.
 */
export function normalizeParkComfyDonorSnapshot(
  raw: unknown,
  projectId: number,
): ParkComfyDonorSnapshot {
  if (!isPlainObject(raw)) {
    invalid("LocalMiniDrama donor project is invalid.");
  }
  if (positiveDonorId(raw.id, "project id") !== projectId) {
    invalid("LocalMiniDrama donor project identity does not match the selection.");
  }
  const episodes = raw.episodes;
  if (episodes !== undefined && episodes !== null && !Array.isArray(episodes)) {
    invalid("LocalMiniDrama donor episodes are invalid.");
  }
  const episodeRows = Array.isArray(episodes) ? episodes : [];
  if (episodeRows.length === 0) {
    invalid("LocalMiniDrama donor project has no episodes.");
  }

  const seenEpisodeIds = new Set<number>();
  const seenStoryboardIds = new Set<number>();
  const normalized: Array<{
    episodeId: number;
    episodeNumber: number;
    storyboardId: number;
    storyboardOrder: number;
    sourceShotId: string;
    label: string;
    content: ParkComfyDonorStoryboardContent;
  }> = [];
  const episodeContent = new Map<number, {
    id: number;
    episode_number: number;
    updatedAt: string | null;
    fields: Readonly<Record<string, ParkComfySafeScalar>>;
    storyboards: ParkComfyDonorStoryboardContent[];
  }>();

  for (const episodeRaw of episodeRows) {
    if (!isPlainObject(episodeRaw)) {
      invalid("LocalMiniDrama donor episode is invalid.");
    }
    const episodeId = positiveDonorId(episodeRaw.id, "episode id");
    const episodeNumber = positiveDonorId(
      episodeRaw.episode_number,
      "episode number",
    );
    if (seenEpisodeIds.has(episodeId)) {
      invalid("LocalMiniDrama donor episode ids must be unique.");
    }
    seenEpisodeIds.add(episodeId);
    const episodeRecord = {
      id: episodeId,
      episode_number: episodeNumber,
      updatedAt: timestamp(episodeRaw.updated_at),
      fields: safeFields(episodeRaw, EPISODE_SAFE_TEXT),
      storyboards: [] as ParkComfyDonorStoryboardContent[],
    };
    episodeContent.set(episodeId, episodeRecord);

    const storyboards = donorStoryboards(episodeRaw);
    for (let index = 0; index < storyboards.length; index += 1) {
      const storyboardRaw = storyboards[index];
      if (!isPlainObject(storyboardRaw)) {
        invalid("LocalMiniDrama donor storyboard is invalid.");
      }
      const storyboardId = positiveDonorId(
        storyboardRaw.id,
        "storyboard id",
      );
      if (seenStoryboardIds.has(storyboardId)) {
        invalid("LocalMiniDrama donor storyboard ids must be unique.");
      }
      seenStoryboardIds.add(storyboardId);
      if (
        storyboardRaw.episode_id !== undefined &&
        storyboardRaw.episode_id !== null &&
        storyboardRaw.episode_id !== episodeId
      ) {
        invalid("LocalMiniDrama donor storyboard episode binding is invalid.");
      }
      const order = storyboardOrder(storyboardRaw, index);
      const label =
        storyboardLabel(storyboardRaw) ??
        `E${episodeNumber} S${order + 1}`;
      const content: ParkComfyDonorStoryboardContent = Object.freeze({
        id: storyboardId,
        storyboard_number: order,
        order,
        updatedAt: timestamp(storyboardRaw.updated_at),
        fields: safeFields(storyboardRaw, STORYBOARD_SAFE_TEXT),
      });
      episodeRecord.storyboards.push(content);
      normalized.push({
        episodeId,
        episodeNumber,
        storyboardId,
        storyboardOrder: order,
        sourceShotId: `shot-e${episodeId}-s${storyboardId}`,
        label,
        content,
      });
    }
  }

  if (normalized.length === 0) {
    invalid("LocalMiniDrama donor project has no storyboards.");
  }
  if (normalized.length > PARK_COMFY_TRUSTED_IMPORT_PLAN_MAX_SHOTS) {
    invalid(
      "LocalMiniDrama donor storyboards exceed the supported trusted import shots.",
    );
  }

  normalized.sort(
    (left, right) =>
      left.episodeNumber - right.episodeNumber ||
      left.episodeId - right.episodeId ||
      left.storyboardOrder - right.storyboardOrder ||
      left.storyboardId - right.storyboardId,
  );

  const shots: ParkComfyDonorShot[] = normalized.map((item, index) => {
    if (!LOCAL_DRAMA_HOST_SAFE_ID.test(item.sourceShotId)) {
      invalid("LocalMiniDrama donor source shot id is invalid.");
    }
    return Object.freeze({
      sourceShotId: item.sourceShotId,
      episodeId: item.episodeId,
      episodeNumber: item.episodeNumber,
      storyboardId: item.storyboardId,
      storyboardOrder: item.storyboardOrder,
      label: `${index + 1}. ${item.label}`.slice(0, MAX_LABEL_LENGTH),
    });
  });

  // Stable episode order, independent of donor row order, so the revision is
  // deterministic while still covering every safe field emitted to the script.
  const episodesNormalized: ParkComfyDonorEpisodeContent[] = [
    ...episodeContent.values(),
  ]
    .sort(
      (left, right) =>
        left.episode_number - right.episode_number || left.id - right.id,
    )
    .map((episode) =>
      Object.freeze({
        id: episode.id,
        episode_number: episode.episode_number,
        updatedAt: episode.updatedAt,
        fields: episode.fields,
        storyboards: Object.freeze(
          [...episode.storyboards].sort(
            (left, right) =>
              left.order - right.order || left.id - right.id,
          ),
        ),
      }),
    );

  const project = Object.freeze({
    id: projectId,
    updatedAt: timestamp(raw.updated_at),
    fields: safeFields(raw, PROJECT_SAFE_TEXT),
  });

  return Object.freeze({
    projectId,
    revision: sha256HexValue({
      domain: PARK_COMFY_DONOR_PLAN_REQUEST_DOMAIN,
      projectId,
      project,
      episodes: episodesNormalized,
    }),
    shots: Object.freeze(shots),
    project,
    episodes: Object.freeze(episodesNormalized),
  });
}

/**
 * The exact factory structured script. It carries the actual normalized
 * project/episode/storyboard story content (dialogue, action, narration,
 * prompts, shot direction, ...) needed for a real import, and never a path,
 * URL, asset id, reference field or arbitrary donor extra key.
 */
export function donorSnapshotScript(snapshot: ParkComfyDonorSnapshot): string {
  const storyboardsById = new Map<number, ParkComfyDonorStoryboardContent>();
  for (const episode of snapshot.episodes) {
    for (const storyboard of episode.storyboards) {
      storyboardsById.set(storyboard.id, storyboard);
    }
  }
  const text = (
    fields: Readonly<Record<string, ParkComfySafeScalar>>,
    keys: readonly string[],
  ): string | undefined => {
    for (const key of keys) {
      const value = fields[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
    return undefined;
  };
  const duration = (
    fields: Readonly<Record<string, ParkComfySafeScalar>>,
  ): number => {
    const raw = fields.duration;
    const parsed =
      typeof raw === "number"
        ? raw
        : typeof raw === "string"
          ? Number.parseFloat(raw)
          : Number.NaN;
    return Number.isFinite(parsed) && parsed > 0
      ? Math.min(parsed, 120)
      : 5;
  };
  const projectTitle =
    text(snapshot.project.fields, ["title"]) ||
    `LocalMiniDrama ${snapshot.projectId}`;
  return JSON.stringify({
    // DraftStore's mature structured-script seam. Empty roles are deliberate:
    // donor character names are not trusted catalog bindings.
    title: projectTitle,
    role_list: [],
    contract: "local-drama-import-r1",
    source: "aistory-donor-snapshot",
    sourceRevision: snapshot.revision,
    project: {
      id: snapshot.project.id,
      ...snapshot.project.fields,
    },
    episodes: snapshot.episodes.map((episode) => ({
      id: episode.id,
      episode_number: episode.episode_number,
      ...episode.fields,
      storyboards: episode.storyboards.map((storyboard) => ({
        id: storyboard.id,
        storyboard_number: storyboard.storyboard_number,
        order: storyboard.order,
        ...storyboard.fields,
      })),
    })),
    storyboard_list: snapshot.shots.map((shot) => {
      const storyboard = storyboardsById.get(shot.storyboardId);
      if (storyboard === undefined) {
        invalid("LocalMiniDrama donor storyboard content is unavailable.");
      }
      const fields = storyboard.fields;
      const scene = [
        text(fields, ["location", "scene_location"]),
        text(fields, ["time", "scene_time"]),
        text(fields, ["title", "description"]),
      ]
        .filter((value): value is string => Boolean(value))
        .join(" · ") || shot.label;
      const camera =
        text(fields, ["video_prompt", "videoPrompt", "image_prompt", "imagePrompt"]) ||
        [
          text(fields, ["shot_type", "shotType"]),
          text(fields, ["camera_angle", "cameraAngle"]),
          text(fields, ["camera_movement", "cameraMovement"]),
        ]
          .filter((value): value is string => Boolean(value))
          .join(" · ") ||
        "固定镜头";
      return {
        id: shot.sourceShotId,
        scene,
        roles: [],
        action:
          text(fields, ["action", "description", "title"]) || shot.label,
        dialogue: text(fields, ["dialogue", "narration"]) || "",
        emotion: text(fields, ["atmosphere"]) || "克制",
        camera,
        duration: duration(fields),
        continuity: "independent",
      };
    }),
  });
}

export type ParkComfyDonorPlanReference = Readonly<{
  sourceShotId: string;
  referenceProjectAssetId: string;
  expectedSha256: string;
}>;

/**
 * Deterministic request identity from the exact owner-bound creation evidence
 * plus the current donor snapshot and the exact selected references. A
 * response-loss replay reprojects the same id; any donor content change or
 * reference change yields a different id and never reuses the old payload.
 */
export function deriveParkComfyDonorPlanRequestId(input: {
  readonly projectId: number;
  readonly evidence: ParkComfyProvisionEvidence;
  readonly snapshotRevision: string;
  readonly references: readonly ParkComfyDonorPlanReference[];
}): string {
  const { evidence, projectId } = input;
  if (
    evidence.binding.projectId !== projectId ||
    evidence.binding.ownerKey !== evidence.identity.ownerKey
  ) {
    invalid("The owner project evidence does not match the selected project.");
  }
  const externalProjectId = canonicalExternalProjectId(projectId);
  const provision: LocalDramaProjectSubmitInput = buildFactoryProvisionInput({
    evidence,
  });
  const identity: LocalMiniDramaOwnerIdentity = evidence.identity;
  const digest = sha256HexValue({
    domain: PARK_COMFY_DONOR_PLAN_REQUEST_DOMAIN,
    projectId,
    externalProjectId,
    ownerKey: identity.ownerKey,
    sourceVersion: provision.sourceBinding.version,
    creationRequestId: provision.sourceBinding.creationRequestId,
    creationFingerprint: provision.sourceBinding.creationFingerprint,
    createdAt: provision.sourceBinding.createdAt,
    snapshotRevision: input.snapshotRevision,
    references: input.references.map((reference) => ({
      sourceShotId: reference.sourceShotId,
      expectedSha256: reference.expectedSha256,
    })),
  });
  const requestId = `lmdimp1_${digest.slice(0, 48)}`;
  if (!LOCAL_DRAMA_IMPORT_REQUEST_ID.test(requestId)) {
    invalid("The derived donor plan request id is invalid.");
  }
  return requestId;
}
