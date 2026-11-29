import "server-only";

import {
  LOCAL_DRAMA_R1_ARTIFACT_MODE,
  LOCAL_DRAMA_R1_CONTRACT,
  isLocalDramaR1JobStatus,
  isLocalDramaR1Operation,
  type LocalDramaR1JobStatus,
  type LocalDramaR1Operation,
} from "./contract";
import { isLocalDramaR1ContractErrorCode, LocalDramaR1Error } from "./errors";
import type {
  LocalDramaR1ArtifactMetadata,
  LocalDramaR1ArtifactResponse,
  LocalDramaR1Capability,
  LocalDramaR1Job,
  LocalDramaR1PreparedContext,
} from "./types";

const BOUNDED_REMOTE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function invalid(label: string): never {
  throw new LocalDramaR1Error("response_invalid", {
    message: `Invalid local-drama-r1 ${label}.`,
  });
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

export function isBoundedRemoteId(value: unknown): value is string {
  return typeof value === "string" && BOUNDED_REMOTE_ID.test(value);
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalid(label);
  }
  for (const key of required) {
    if (!(key in value)) invalid(label);
  }
}

function positiveInteger(
  value: unknown,
  label: string,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > max
  ) {
    invalid(label);
  }
  return value;
}

function positiveNumber(value: unknown, label: string, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > max
  ) {
    invalid(label);
  }
  return value;
}

function remoteId(value: unknown, label: string): string {
  if (!isBoundedRemoteId(value)) invalid(label);
  return value;
}

function sha256(value: unknown, label: string): string {
  if (!isSha256Hex(value)) invalid(label);
  return value;
}

function operation(value: unknown, label: string): LocalDramaR1Operation {
  if (!isLocalDramaR1Operation(value)) invalid(label);
  return value;
}

function operations(
  value: unknown,
  label: string,
): readonly LocalDramaR1Operation[] {
  if (!Array.isArray(value) || value.length > 2) invalid(label);
  const output = value.map((entry) => operation(entry, label));
  if (new Set(output).size !== output.length) invalid(label);
  return Object.freeze(output);
}

function jobStatus(value: unknown): LocalDramaR1JobStatus {
  if (!isLocalDramaR1JobStatus(value)) invalid("job status");
  return value;
}

function safeErrorMessage(value: unknown): string {
  if (typeof value !== "string" || value.length > 500) invalid("error message");
  if (CONTROL_CHARACTERS.test(value)) invalid("error message");
  return value;
}

/** Exact naked capability DTO. */
export function parseLocalDramaR1Capability(
  raw: unknown,
): LocalDramaR1Capability {
  if (!isPlainObject(raw)) invalid("capability");
  exactKeys(
    raw,
    [
      "contract",
      "operations",
      "availableOperations",
      "cancelSupported",
      "artifactMode",
      "observeAdmittedAfterExpiry",
    ],
    [],
    "capability",
  );
  if (raw.contract !== LOCAL_DRAMA_R1_CONTRACT) invalid("capability contract");
  const declared = operations(raw.operations, "capability operations");
  if (
    declared.length !== 2 ||
    declared[0] !== "video" ||
    declared[1] !== "compose"
  ) {
    invalid("capability operations");
  }
  const available = operations(
    raw.availableOperations,
    "capability available operations",
  );
  for (const entry of available) {
    if (!declared.includes(entry)) invalid("capability available operations");
  }
  if (raw.cancelSupported !== false) invalid("capability cancelSupported");
  if (raw.artifactMode !== LOCAL_DRAMA_R1_ARTIFACT_MODE) {
    invalid("capability artifactMode");
  }
  if (raw.observeAdmittedAfterExpiry !== true) {
    invalid("capability observeAdmittedAfterExpiry");
  }
  return Object.freeze({
    contract: LOCAL_DRAMA_R1_CONTRACT,
    operations: Object.freeze([...declared]),
    availableOperations: Object.freeze([...available]),
    cancelSupported: false,
    artifactMode: LOCAL_DRAMA_R1_ARTIFACT_MODE,
    observeAdmittedAfterExpiry: true,
  });
}

/** Exact naked prepared-context DTO. */
export function parseLocalDramaR1PreparedContext(
  raw: unknown,
): LocalDramaR1PreparedContext {
  if (!isPlainObject(raw)) invalid("prepared context");
  exactKeys(
    raw,
    ["contextId", "expiresAt", "snapshotHash", "allowedOperations"],
    [],
    "prepared context",
  );
  const allowed = operations(
    raw.allowedOperations,
    "prepared context allowed operations",
  );
  if (allowed.length !== 1) invalid("prepared context allowed operations");
  return Object.freeze({
    contextId: remoteId(raw.contextId, "context id"),
    expiresAt: positiveInteger(raw.expiresAt, "context expiresAt"),
    snapshotHash: sha256(raw.snapshotHash, "context snapshot hash"),
    allowedOperations: Object.freeze([...allowed]),
  });
}

/** Exact naked create/query job DTO. */
export function parseLocalDramaR1Job(raw: unknown): LocalDramaR1Job {
  if (!isPlainObject(raw)) invalid("job");
  exactKeys(
    raw,
    [
      "contextId",
      "requestId",
      "operation",
      "status",
      "inputHash",
      "cancelRequested",
    ],
    ["jobId"],
    "job",
  );
  if (raw.cancelRequested !== false) invalid("job cancelRequested");
  return Object.freeze({
    contextId: remoteId(raw.contextId, "job context id"),
    requestId: remoteId(raw.requestId, "job request id"),
    operation: operation(raw.operation, "job operation"),
    status: jobStatus(raw.status),
    inputHash: sha256(raw.inputHash, "job input hash"),
    ...(raw.jobId === undefined
      ? {}
      : { jobId: remoteId(raw.jobId, "job id") }),
    cancelRequested: false,
  });
}

/** Exact naked artifact metadata DTO. `url` is validated for shape only here. */
export function parseLocalDramaR1ArtifactMetadata(
  raw: unknown,
): LocalDramaR1ArtifactMetadata {
  if (!isPlainObject(raw)) invalid("artifact metadata");
  exactKeys(
    raw,
    [
      "assetId",
      "mime",
      "bytes",
      "sha256",
      "width",
      "height",
      "fps",
      "frames",
      "durationSeconds",
      "hasAudio",
      "url",
    ],
    [],
    "artifact metadata",
  );
  if (raw.mime !== "video/mp4") invalid("artifact mime");
  if (typeof raw.hasAudio !== "boolean") invalid("artifact hasAudio");
  if (typeof raw.url !== "string" || raw.url.length > 2048) invalid("artifact url");
  let parsed: URL;
  try {
    parsed = new URL(raw.url);
  } catch {
    invalid("artifact url");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    invalid("artifact url");
  }
  return Object.freeze({
    assetId: remoteId(raw.assetId, "artifact asset id"),
    mime: "video/mp4",
    bytes: positiveInteger(raw.bytes, "artifact bytes"),
    sha256: sha256(raw.sha256, "artifact sha256"),
    width: positiveInteger(raw.width, "artifact width", 32_768),
    height: positiveInteger(raw.height, "artifact height", 32_768),
    fps: positiveNumber(raw.fps, "artifact fps", 240),
    frames: positiveInteger(raw.frames, "artifact frames"),
    durationSeconds: positiveNumber(
      raw.durationSeconds,
      "artifact duration",
      86_400,
    ),
    hasAudio: raw.hasAudio,
    url: raw.url,
  });
}

/** Exact naked artifact response DTO. */
export function parseLocalDramaR1ArtifactResponse(
  raw: unknown,
): LocalDramaR1ArtifactResponse {
  if (!isPlainObject(raw)) invalid("artifact response");
  exactKeys(
    raw,
    [
      "contextId",
      "requestId",
      "operation",
      "status",
      "inputHash",
      "cancelRequested",
      "projectId",
      "productionId",
      "shotId",
      "artifact",
    ],
    ["jobId"],
    "artifact response",
  );
  if (raw.cancelRequested !== false) invalid("artifact response cancelRequested");
  if (raw.shotId !== null && typeof raw.shotId !== "string") {
    invalid("artifact response shotId");
  }
  return Object.freeze({
    job: parseLocalDramaR1Job({
      contextId: raw.contextId,
      requestId: raw.requestId,
      operation: raw.operation,
      status: raw.status,
      inputHash: raw.inputHash,
      cancelRequested: raw.cancelRequested,
      ...(raw.jobId === undefined ? {} : { jobId: raw.jobId }),
    }),
    projectId: remoteId(raw.projectId, "artifact project id"),
    productionId: remoteId(raw.productionId, "artifact production id"),
    shotId:
      raw.shotId === null
        ? null
        : remoteId(raw.shotId, "artifact shot id"),
    artifact: parseLocalDramaR1ArtifactMetadata(raw.artifact),
  });
}

/**
 * Exact stable error body. Unknown status/code combinations fail closed rather
 * than being coerced into a success or an invented code.
 */
export function parseLocalDramaR1ErrorBody(
  raw: unknown,
): { readonly code: string; readonly message: string } {
  if (!isPlainObject(raw)) invalid("error body");
  exactKeys(raw, ["error"], [], "error body");
  if (!isPlainObject(raw.error)) invalid("error body");
  exactKeys(raw.error, ["code", "message"], [], "error body");
  if (!isLocalDramaR1ContractErrorCode(raw.error.code)) {
    throw new LocalDramaR1Error("response_invalid", {
      message: "Unknown local-drama-r1 error code.",
    });
  }
  return Object.freeze({
    code: raw.error.code,
    message: safeErrorMessage(raw.error.message),
  });
}
