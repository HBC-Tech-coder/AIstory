import "server-only";

import { createHash, randomUUID } from "node:crypto";

import { ParkComfyError } from "./errors";
import {
  boundedIdentifier,
  boundedText,
  integerInRange,
  isPlainObject,
  rejectUnknownKeys,
  sha256HexString,
  stableRequestIdentifier,
} from "./guards";
import {
  PARK_COMFY_OPERATION_KIND,
  PARK_COMFY_PROVIDER,
  PARK_COMFY_PROTOCOL,
  type ParkComfyArtifactInput,
  type ParkComfyAudioPolicy,
  type ParkComfyCancelInput,
  type ParkComfyGenerationParameters,
  type ParkComfyOperation,
  type ParkComfyQueryInput,
  type ParkComfySubmitInput,
  type ParkComfyTrustedContext,
  type ParkComfyTrustedReference,
  type ParkComfyWorkflowPin,
} from "./types";

const SLOT = /^[a-z][a-z0-9_]{0,31}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;
const REFERENCE_TYPES = new Set([
  "image/avif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const AUDIO_POLICIES = new Set<ParkComfyAudioPolicy>(["silent", "native"]);
const MAX_REFERENCES = 8;
const MAX_REFERENCE_BYTES = 50 * 1024 * 1024;

const CONTEXT_KEYS = [
  "provider",
  "protocol",
  "principalId",
  "projectId",
  "productionRef",
  "shotRef",
  "revision",
  "references",
  "workflow",
  "parameters",
] as const;
const REFERENCE_KEYS = [
  "slot",
  "assetId",
  "sha256",
  "bytes",
  "contentType",
  "reviewed",
] as const;
const WORKFLOW_KEYS = ["id", "version", "sha256"] as const;
const PARAMETER_KEYS = [
  "prompt",
  "negativePrompt",
  "seed",
  "width",
  "height",
  "fps",
  "frames",
  "audioPolicy",
] as const;
const OPERATION_KEYS = ["kind", "revision"] as const;
const SUBMIT_KEYS = ["contextId", "operation", "requestId"] as const;
const QUERY_KEYS = ["contextId", "requestId"] as const;
const CANCEL_KEYS = ["contextId", "requestId", "cancelRequestId"] as const;
const ARTIFACT_KEYS = ["contextId", "requestId", "artifactId"] as const;

function invalid(label: string): never {
  throw new ParkComfyError("invalid_input", { message: `Invalid ${label}.` });
}

function requireObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(label);
  return value;
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return Object.freeze(value);
}

function validateReference(raw: unknown): ParkComfyTrustedReference {
  const reference = requireObject(raw, "trusted reference");
  rejectUnknownKeys(reference, REFERENCE_KEYS, "trusted reference");
  if (reference.reviewed !== true) {
    throw new ParkComfyError("invalid_input", {
      message: "Only reviewed references may enter a trusted context.",
    });
  }
  if (typeof reference.slot !== "string" || !SLOT.test(reference.slot)) {
    invalid("trusted reference slot");
  }
  if (
    typeof reference.contentType !== "string" ||
    !REFERENCE_TYPES.has(reference.contentType.toLowerCase())
  ) {
    invalid("trusted reference content type");
  }
  return Object.freeze({
    slot: reference.slot,
    assetId: boundedIdentifier(reference.assetId, "trusted reference asset id"),
    sha256: sha256HexString(reference.sha256, "trusted reference hash"),
    bytes: integerInRange(
      reference.bytes,
      "trusted reference byte length",
      1,
      MAX_REFERENCE_BYTES,
    ),
    contentType: reference.contentType.toLowerCase(),
    reviewed: true,
  });
}

function validateWorkflow(raw: unknown): ParkComfyWorkflowPin {
  const workflow = requireObject(raw, "trusted workflow");
  rejectUnknownKeys(workflow, WORKFLOW_KEYS, "trusted workflow");
  return Object.freeze({
    id: boundedIdentifier(workflow.id, "workflow id"),
    version: boundedIdentifier(workflow.version, "workflow version"),
    sha256: sha256HexString(workflow.sha256, "workflow hash"),
  });
}

function validateParameters(raw: unknown): ParkComfyGenerationParameters {
  const parameters = requireObject(raw, "trusted parameters");
  rejectUnknownKeys(parameters, PARAMETER_KEYS, "trusted parameters");
  const audioPolicy = parameters.audioPolicy;
  if (
    typeof audioPolicy !== "string" ||
    !AUDIO_POLICIES.has(audioPolicy as ParkComfyAudioPolicy)
  ) {
    invalid("trusted audio policy");
  }
  const negativePrompt =
    parameters.negativePrompt === undefined
      ? undefined
      : boundedText(parameters.negativePrompt, "negative prompt", 1, 2_000);
  return Object.freeze({
    prompt: boundedText(parameters.prompt, "prompt", 1, 8_000),
    ...(negativePrompt === undefined ? {} : { negativePrompt }),
    seed: integerInRange(parameters.seed, "seed", 0, Number.MAX_SAFE_INTEGER),
    width: integerInRange(parameters.width, "width", 16, 16_384),
    height: integerInRange(parameters.height, "height", 16, 16_384),
    fps: integerInRange(parameters.fps, "fps", 1, 240),
    frames: integerInRange(parameters.frames, "frames", 1, 100_000),
    audioPolicy: audioPolicy as ParkComfyAudioPolicy,
  });
}

/**
 * Validate and freeze authenticated server authority. A browser-supplied
 * drama id is rejected as an unknown field rather than mapped to a project.
 */
export function validateTrustedContext(raw: unknown): ParkComfyTrustedContext {
  const context = requireObject(raw, "trusted context");
  rejectUnknownKeys(context, CONTEXT_KEYS, "trusted context");
  if (context.provider !== PARK_COMFY_PROVIDER) {
    throw new ParkComfyError("unsupported_protocol", {
      message: "Trusted context provider is not park-comfy.",
    });
  }
  if (context.protocol !== PARK_COMFY_PROTOCOL) {
    throw new ParkComfyError("unsupported_protocol", {
      message: "Trusted context protocol is not park-comfy-v1.1.",
    });
  }
  if (!Array.isArray(context.references)) invalid("trusted references");
  if (context.references.length > MAX_REFERENCES) {
    throw new ParkComfyError("invalid_input", {
      message: "Trusted context contains too many references.",
    });
  }
  const references = context.references.map(validateReference);
  const slots = new Set<string>();
  for (const reference of references) {
    if (slots.has(reference.slot)) {
      throw new ParkComfyError("invalid_input", {
        message: "Trusted context contains a duplicate reference slot.",
      });
    }
    slots.add(reference.slot);
  }
  return deepFreeze({
    provider: PARK_COMFY_PROVIDER,
    protocol: PARK_COMFY_PROTOCOL,
    principalId: boundedIdentifier(context.principalId, "principal id"),
    projectId: boundedIdentifier(context.projectId, "project id"),
    productionRef: boundedIdentifier(context.productionRef, "production ref"),
    shotRef: boundedIdentifier(context.shotRef, "shot ref"),
    revision: boundedIdentifier(context.revision, "revision"),
    references: Object.freeze(references),
    workflow: validateWorkflow(context.workflow),
    parameters: validateParameters(context.parameters),
  });
}

export function validateOperation(
  raw: unknown,
  context: ParkComfyTrustedContext,
): ParkComfyOperation {
  const operation = requireObject(raw, "operation");
  rejectUnknownKeys(operation, OPERATION_KEYS, "operation");
  if (operation.kind !== PARK_COMFY_OPERATION_KIND) {
    invalid("operation kind");
  }
  const revision = boundedIdentifier(operation.revision, "operation revision");
  if (revision !== context.revision) {
    throw new ParkComfyError("operation_context_mismatch");
  }
  return Object.freeze({ kind: PARK_COMFY_OPERATION_KIND, revision });
}

export function validateSubmitInput(raw: unknown): ParkComfySubmitInput {
  const input = requireObject(raw, "submit input");
  rejectUnknownKeys(input, SUBMIT_KEYS, "submit input");
  return Object.freeze({
    contextId: boundedIdentifier(input.contextId, "context id"),
    operation: input.operation as ParkComfyOperation,
    requestId: stableRequestIdentifier(input.requestId, "request id"),
  });
}

export function validateQueryInput(raw: unknown): ParkComfyQueryInput {
  const input = requireObject(raw, "query input");
  rejectUnknownKeys(input, QUERY_KEYS, "query input");
  return Object.freeze({
    contextId: boundedIdentifier(input.contextId, "context id"),
    requestId: stableRequestIdentifier(input.requestId, "request id"),
  });
}

export function validateCancelInput(raw: unknown): ParkComfyCancelInput {
  const input = requireObject(raw, "cancel input");
  rejectUnknownKeys(input, CANCEL_KEYS, "cancel input");
  return Object.freeze({
    contextId: boundedIdentifier(input.contextId, "context id"),
    requestId: stableRequestIdentifier(input.requestId, "request id"),
    cancelRequestId: stableRequestIdentifier(
      input.cancelRequestId,
      "cancel request id",
    ),
  });
}

export function validateArtifactInput(raw: unknown): ParkComfyArtifactInput {
  const input = requireObject(raw, "artifact input");
  rejectUnknownKeys(input, ARTIFACT_KEYS, "artifact input");
  return Object.freeze({
    contextId: boundedIdentifier(input.contextId, "context id"),
    requestId: stableRequestIdentifier(input.requestId, "request id"),
    artifactId: boundedIdentifier(input.artifactId, "artifact id"),
  });
}

export function createParkComfyContextId(): string {
  return `park_comfy_ctx_${randomUUID()}`;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = stableValue(source[key]);
    }
    return out;
  }
  return value;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

/**
 * Local idempotency binding only. It is not the factory contract requestHash;
 * the canonical hash fixture is still pending and must not be guessed here.
 */
export function computeParkComfyRequestBinding(
  contextId: string,
  context: ParkComfyTrustedContext,
  operation: ParkComfyOperation,
): string {
  const references = [...context.references]
    .sort((left, right) => {
      const slot = left.slot.localeCompare(right.slot);
      return slot !== 0 ? slot : left.assetId.localeCompare(right.assetId);
    })
    .map((reference) => ({
      slot: reference.slot,
      assetId: reference.assetId,
      sha256: reference.sha256,
      bytes: reference.bytes,
      contentType: reference.contentType,
    }));
  const payload = {
    contextId,
    principalId: context.principalId,
    projectId: context.projectId,
    productionRef: context.productionRef,
    shotRef: context.shotRef,
    revision: context.revision,
    references,
    workflow: context.workflow,
    parameters: context.parameters,
    operation,
  };
  return createHash("sha256").update(stableStringify(payload), "utf8").digest("hex");
}
