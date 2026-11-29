import { ParkComfyError } from "./errors";
import {
  boundedIdentifier,
  boundedText,
  integerInRange,
  isPlainObject,
  rejectUnknownKeys,
  safeRemoteMessage,
  sha256HexString,
} from "./guards";
import { validateParkComfyCapabilityList } from "./capabilities";
import {
  PARK_COMFY_PROVIDER,
  PARK_COMFY_PROTOCOL,
  type ParkComfyArtifactMetadata,
  type ParkComfyCancelInput,
  type ParkComfyCapability,
  type ParkComfyEndpointFixture,
  type ParkComfyOperation,
  type ParkComfyOperationState,
  type ParkComfyOperationStatus,
  type ParkComfyTrustedContext,
} from "./types";

const OPERATION_STATES = new Set<ParkComfyOperationState>([
  "accepted",
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
]);

const STATUS_KEYS = [
  "provider",
  "protocol",
  "requestId",
  "projectRef",
  "jobId",
  "requestHash",
  "status",
  "cancelRequested",
  "artifacts",
  "error",
  "createdAt",
  "updatedAt",
] as const;
const ARTIFACT_KEYS = [
  "artifactId",
  "sha256",
  "bytes",
  "contentType",
  "width",
  "height",
  "fps",
  "frames",
  "durationSeconds",
  "hasAudio",
] as const;
const STATUS_ERROR_KEYS = ["code", "message"] as const;
const CAPABILITY_ENVELOPE_KEYS = [
  "provider",
  "protocol",
  "capabilities",
] as const;

function invalidResponse(message: string): never {
  throw new ParkComfyError("invalid_response", { message });
}

function requireObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) invalidResponse(`Invalid ${label}.`);
  return value;
}

function isoTimestamp(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    !Number.isFinite(Date.parse(value))
  ) {
    invalidResponse(`Invalid ${label}.`);
  }
  return value;
}

function parseArtifactMetadata(raw: unknown): ParkComfyArtifactMetadata {
  const artifact = requireObject(raw, "artifact metadata");
  rejectUnknownKeys(artifact, ARTIFACT_KEYS, "artifact metadata");
  if (typeof artifact.hasAudio !== "boolean") {
    invalidResponse("Invalid artifact audio flag.");
  }
  const durationSeconds = artifact.durationSeconds;
  if (
    typeof durationSeconds !== "number" ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds < 0 ||
    durationSeconds > 86_400
  ) {
    invalidResponse("Invalid artifact duration.");
  }
  return Object.freeze({
    artifactId: boundedIdentifier(artifact.artifactId, "artifact id"),
    sha256: sha256HexString(artifact.sha256, "artifact hash"),
    bytes: integerInRange(
      artifact.bytes,
      "artifact byte length",
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    contentType: boundedText(
      artifact.contentType,
      "artifact content type",
      1,
      128,
    ),
    width: integerInRange(artifact.width, "artifact width", 1, 1_000_000),
    height: integerInRange(artifact.height, "artifact height", 1, 1_000_000),
    fps: integerInRange(artifact.fps, "artifact fps", 1, 240),
    frames: integerInRange(artifact.frames, "artifact frames", 1, 1_000_000),
    durationSeconds,
    hasAudio: artifact.hasAudio,
  });
}

export function parseParkComfyStatusData(
  raw: unknown,
  expected: { requestId: string; projectId: string },
): ParkComfyOperationStatus {
  const data = requireObject(raw, "operation status");
  rejectUnknownKeys(data, STATUS_KEYS, "operation status");
  if (data.provider !== PARK_COMFY_PROVIDER) {
    invalidResponse("Unexpected status provider.");
  }
  if (data.protocol !== PARK_COMFY_PROTOCOL) {
    invalidResponse("Unexpected status protocol.");
  }
  const requestId = boundedIdentifier(data.requestId, "status request id");
  if (requestId !== expected.requestId) {
    invalidResponse("Status request id does not match the query.");
  }
  if (data.projectRef !== undefined) {
    const projectRef = boundedIdentifier(data.projectRef, "status project ref");
    if (projectRef !== expected.projectId) {
      invalidResponse("Status project ref does not match the trusted context.");
    }
  }
  if (data.jobId !== undefined) {
    // Factory job ids are validated but never projected to public status.
    boundedIdentifier(data.jobId, "factory job id");
  }
  if (data.requestHash !== undefined) {
    // The canonical request-hash format is still fixture-pending; consume it
    // only as bounded opaque metadata and never recompute a production hash.
    boundedIdentifier(data.requestHash, "request hash");
  }
  if (typeof data.status !== "string" || !OPERATION_STATES.has(data.status as ParkComfyOperationState)) {
    invalidResponse("Invalid operation status.");
  }
  if (typeof data.cancelRequested !== "boolean") {
    invalidResponse("Invalid cancel-requested flag.");
  }
  if (!Array.isArray(data.artifacts) || data.artifacts.length > 16) {
    invalidResponse("Invalid artifact list.");
  }
  const artifacts = data.artifacts.map(parseArtifactMetadata);
  const artifactIds = new Set<string>();
  for (const artifact of artifacts) {
    if (artifactIds.has(artifact.artifactId)) {
      invalidResponse("Duplicate artifact id.");
    }
    artifactIds.add(artifact.artifactId);
  }
  let error: { code: string; message: string } | undefined;
  if (data.error !== undefined) {
    const rawError = requireObject(data.error, "operation error");
    rejectUnknownKeys(rawError, STATUS_ERROR_KEYS, "operation error");
    const code = boundedIdentifier(rawError.code, "operation error code");
    const message = safeRemoteMessage(rawError.message);
    if (!message) invalidResponse("Invalid operation error message.");
    error = Object.freeze({ code, message });
  }
  return Object.freeze({
    requestId,
    status: data.status as ParkComfyOperationState,
    cancelRequested: data.cancelRequested,
    artifacts: Object.freeze(artifacts),
    ...(error === undefined ? {} : { error }),
    createdAt: isoTimestamp(data.createdAt, "status createdAt"),
    updatedAt: isoTimestamp(data.updatedAt, "status updatedAt"),
  });
}

export function parseParkComfyCapabilitiesData(
  raw: unknown,
): readonly ParkComfyCapability[] {
  const data = requireObject(raw, "capabilities");
  rejectUnknownKeys(data, CAPABILITY_ENVELOPE_KEYS, "capabilities");
  if (data.provider !== PARK_COMFY_PROVIDER) {
    invalidResponse("Unexpected capabilities provider.");
  }
  if (data.protocol !== PARK_COMFY_PROTOCOL) {
    invalidResponse("Unexpected capabilities protocol.");
  }
  return validateParkComfyCapabilityList(data.capabilities);
}

export function buildParkComfySubmitRequestBody(
  context: ParkComfyTrustedContext,
  contextId: string,
  requestId: string,
  operation: ParkComfyOperation,
): Record<string, unknown> {
  return {
    provider: PARK_COMFY_PROVIDER,
    protocol: PARK_COMFY_PROTOCOL,
    contextId,
    requestId,
    operation,
    context,
  };
}

export function buildParkComfyCancelRequestBody(
  input: ParkComfyCancelInput,
): Record<string, unknown> {
  return {
    provider: PARK_COMFY_PROVIDER,
    protocol: PARK_COMFY_PROTOCOL,
    contextId: input.contextId,
    requestId: input.requestId,
    cancelRequestId: input.cancelRequestId,
  };
}

export type ParkComfyEnvelopeResult =
  | { readonly kind: "data"; readonly data: unknown }
  | {
      readonly kind: "error";
      readonly code?: string;
      readonly message?: string;
      readonly retryable?: boolean;
    }
  | { readonly kind: "invalid" };

export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  onExceed: () => ParkComfyError,
): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw onExceed();
  }
  if (!response.body) throw onExceed();
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel("park-comfy-size-limit").catch(() => undefined);
      throw onExceed();
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

export async function parseParkComfyEnvelope(
  response: Response,
  fixture: ParkComfyEndpointFixture,
): Promise<ParkComfyEnvelopeResult> {
  let bytes: Buffer;
  try {
    bytes = await readBoundedResponseBody(
      response,
      fixture.limits.maxJsonBytes,
      () =>
        new ParkComfyError("invalid_response", {
          message: "park-comfy response exceeds the configured JSON limit.",
        }),
    );
  } catch {
    return { kind: "invalid" };
  }
  const text = bytes.toString("utf8").trim();
  if (!text) return { kind: "invalid" };
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  if (!isPlainObject(payload)) return { kind: "invalid" };
  const dataKey = fixture.envelope.dataKey;
  const errorKey = fixture.envelope.errorKey;
  if (response.ok) {
    if (!(dataKey in payload) || errorKey in payload) return { kind: "invalid" };
    return { kind: "data", data: payload[dataKey] };
  }
  if (!(errorKey in payload) || dataKey in payload) {
    return { kind: "error" };
  }
  const error = payload[errorKey];
  if (!isPlainObject(error)) return { kind: "error" };
  const rawCode = error[fixture.envelope.codeKey];
  const rawMessage = error[fixture.envelope.messageKey];
  const rawRetryable = error[fixture.envelope.retryableKey];
  if (rawCode !== undefined && typeof rawCode !== "string") {
    return { kind: "error" };
  }
  return {
    kind: "error",
    ...(rawCode === undefined ? {} : { code: rawCode.slice(0, 64) }),
    ...(safeRemoteMessage(rawMessage) === undefined
      ? {}
      : { message: safeRemoteMessage(rawMessage) }),
    ...(typeof rawRetryable === "boolean" ? { retryable: rawRetryable } : {}),
  };
}
