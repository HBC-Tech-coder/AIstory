import "server-only";

import { readFile } from "node:fs/promises";

import { isSafeProjectAssetId } from "@/lib/project-assets/delivery";

import {
  LOCAL_DRAMA_HOST_SAFE_ID,
  LOCAL_DRAMA_IMPORT_LIMITS,
  LOCAL_DRAMA_IMPORT_REQUEST_ID,
  LOCAL_DRAMA_IMPORT_SHA256,
} from "./localDramaImport/contract";
import { LocalMiniDramaParkComfyError } from "./errors";
import { isPlainObject, sha256HexValue } from "./identity";
import { assertPrivateOperatorPath } from "./operatorPaths";

export const PARK_COMFY_TRUSTED_IMPORT_PLAN_VERSION = 1 as const;
export const PARK_COMFY_TRUSTED_IMPORT_PLAN_MAX_SHOTS = 32;

const PLAN_FIELDS = Object.freeze([
  "schemaVersion",
  "projectId",
  "externalProjectId",
  "requestId",
  "sourceRevision",
  "script",
  "shots",
] as const);
const SHOT_FIELDS = Object.freeze([
  "sourceShotId",
  "referenceProjectAssetId",
  "expectedSha256",
] as const);
const CONTROL = /[\u0000-\u001f\u007f]/;

export type ParkComfyTrustedImportPlanShot = {
  readonly sourceShotId: string;
  /** Existing AIstory ProjectAsset id inside the exact mapped project. */
  readonly referenceProjectAssetId: string;
  readonly expectedSha256: string;
};

/**
 * Strict server-only schema-v1 trusted import plan.
 *
 * It carries no browser actor/owner/project mapping, provider URL, local path
 * or arbitrary asset path. The plan is selected only by an explicit operator
 * environment path and is never derived from browser input.
 */
export type ParkComfyTrustedImportPlan = {
  readonly schemaVersion: typeof PARK_COMFY_TRUSTED_IMPORT_PLAN_VERSION;
  /** Exact AIstory project this plan may import into. */
  readonly projectId: number;
  readonly externalProjectId: string;
  readonly requestId: string;
  /** Typed stable source revision (string label or non-negative integer). */
  readonly sourceRevision: string | number;
  /** Structured factory script JSON, kept as the exact string sent to the host. */
  readonly script: string;
  readonly shots: readonly ParkComfyTrustedImportPlanShot[];
};

function invalidPlan(message: string): never {
  throw new LocalMiniDramaParkComfyError("invalid_request", { message });
}

function positiveProjectId(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > 2_147_483_647
  ) {
    invalidPlan("The trusted import plan project id is invalid.");
  }
  return value;
}

function boundedSafeId(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !LOCAL_DRAMA_HOST_SAFE_ID.test(value)
  ) {
    invalidPlan(`The trusted import plan ${label} is invalid.`);
  }
  return value;
}

function sourceRevision(value: unknown): string | number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      invalidPlan("The trusted import plan source revision is invalid.");
    }
    return value;
  }
  if (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 200 &&
    !CONTROL.test(value)
  ) {
    return value;
  }
  invalidPlan("The trusted import plan source revision is invalid.");
}

function factoryScript(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > LOCAL_DRAMA_IMPORT_LIMITS.scriptUtf8Bytes
  ) {
    invalidPlan("The trusted import plan script is invalid.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    invalidPlan("The trusted import plan script is not valid JSON.");
  }
  if (!isPlainObject(parsed)) {
    invalidPlan("The trusted import plan script must be a JSON object.");
  }
  return value;
}

function parseShot(raw: unknown): ParkComfyTrustedImportPlanShot {
  if (!isPlainObject(raw)) {
    invalidPlan("The trusted import plan shot is invalid.");
  }
  const keys = Object.keys(raw);
  if (
    keys.length !== SHOT_FIELDS.length ||
    keys.some((key) => !(SHOT_FIELDS as readonly string[]).includes(key))
  ) {
    invalidPlan("The trusted import plan shot has an unknown or missing field.");
  }
  const sourceShotId = boundedSafeId(raw.sourceShotId, "shot id");
  const referenceProjectAssetId = raw.referenceProjectAssetId;
  if (!isSafeProjectAssetId(referenceProjectAssetId)) {
    invalidPlan("The trusted import plan reference asset id is invalid.");
  }
  const expectedSha256 = raw.expectedSha256;
  if (
    typeof expectedSha256 !== "string" ||
    !LOCAL_DRAMA_IMPORT_SHA256.test(expectedSha256)
  ) {
    invalidPlan("The trusted import plan reference hash is invalid.");
  }
  return Object.freeze({
    sourceShotId,
    referenceProjectAssetId,
    expectedSha256,
  });
}

/**
 * Strict plan parser. Unknown fields are rejected, so a plan can never smuggle
 * a browser actor/owner mapping, provider URL, local path or extra asset path.
 */
export function parseParkComfyTrustedImportPlan(
  raw: unknown,
): ParkComfyTrustedImportPlan {
  if (!isPlainObject(raw)) {
    invalidPlan("The trusted import plan must be a JSON object.");
  }
  const keys = Object.keys(raw);
  if (
    keys.length !== PLAN_FIELDS.length ||
    keys.some((key) => !(PLAN_FIELDS as readonly string[]).includes(key))
  ) {
    invalidPlan("The trusted import plan has an unknown or missing field.");
  }
  if (raw.schemaVersion !== PARK_COMFY_TRUSTED_IMPORT_PLAN_VERSION) {
    invalidPlan("Unsupported trusted import plan schema version.");
  }
  const externalProjectId = boundedSafeId(
    raw.externalProjectId,
    "external project id",
  );
  const requestId = raw.requestId;
  if (
    typeof requestId !== "string" ||
    !LOCAL_DRAMA_IMPORT_REQUEST_ID.test(requestId)
  ) {
    invalidPlan("The trusted import plan request id is invalid.");
  }
  if (!Array.isArray(raw.shots)) {
    invalidPlan("The trusted import plan shots are invalid.");
  }
  if (
    raw.shots.length < 1 ||
    raw.shots.length > PARK_COMFY_TRUSTED_IMPORT_PLAN_MAX_SHOTS
  ) {
    invalidPlan("The trusted import plan shot count is outside the supported range.");
  }
  const shots = raw.shots.map((shot) => parseShot(shot));
  const seen = new Set<string>();
  for (const shot of shots) {
    if (seen.has(shot.sourceShotId)) {
      invalidPlan("The trusted import plan shot ids must be unique.");
    }
    seen.add(shot.sourceShotId);
  }
  return Object.freeze({
    schemaVersion: PARK_COMFY_TRUSTED_IMPORT_PLAN_VERSION,
    projectId: positiveProjectId(raw.projectId),
    externalProjectId,
    requestId,
    sourceRevision: sourceRevision(raw.sourceRevision),
    script: factoryScript(raw.script),
    shots: Object.freeze(shots),
  });
}

/** Load an explicitly supplied server-only trusted import plan file. */
export async function loadParkComfyTrustedImportPlanFile(
  filePath: unknown,
): Promise<ParkComfyTrustedImportPlan> {
  const resolved = assertPrivateOperatorPath(filePath, "trusted import plan");
  let text: string;
  try {
    text = await readFile(resolved, "utf8");
  } catch {
    throw new LocalMiniDramaParkComfyError("state_store_unavailable", {
      message: "The trusted import plan file is unavailable.",
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    invalidPlan("The trusted import plan file is not valid JSON.");
  }
  return parseParkComfyTrustedImportPlan(parsed);
}

/**
 * Deterministic server-only plan identity. It never includes a path, token,
 * host id or media id.
 */
export function parkComfyTrustedImportPlanFingerprint(
  plan: ParkComfyTrustedImportPlan,
): string {
  return sha256HexValue({
    schemaVersion: plan.schemaVersion,
    projectId: plan.projectId,
    externalProjectId: plan.externalProjectId,
    requestId: plan.requestId,
    sourceRevision: plan.sourceRevision,
    script: plan.script,
    shots: plan.shots.map((shot) => ({
      sourceShotId: shot.sourceShotId,
      referenceProjectAssetId: shot.referenceProjectAssetId,
      expectedSha256: shot.expectedSha256,
    })),
  });
}
