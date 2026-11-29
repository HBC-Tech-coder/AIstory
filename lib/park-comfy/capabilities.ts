import { ParkComfyError, type ParkComfyErrorCode } from "./errors";
import {
  boundedIdentifier,
  boundedReason,
  integerInRange,
  isPlainObject,
  rejectUnknownKeys,
  sha256HexString,
} from "./guards";
import type {
  ParkComfyAudioPolicy,
  ParkComfyCapability,
  ParkComfyTrustedContext,
  ParkComfyWorkflowPin,
} from "./types";

const SLOT = /^[a-z][a-z0-9_]{0,31}(?::[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;
const WILDCARD_SLOT = /^[a-z][a-z0-9_]{0,31}:\*$/;
const AUDIO_POLICIES = new Set<ParkComfyAudioPolicy>(["silent", "native"]);
const MAX_LIST_ENTRIES = 64;

const CAPABILITY_KEYS = [
  "workflowId",
  "workflowVersion",
  "workflowSha256",
  "available",
  "unavailableReason",
  "supportsNegativePrompt",
  "negativePromptUnavailableReason",
  "referenceSlots",
  "maxReferences",
  "referencesUnavailableReason",
  "widths",
  "heights",
  "fps",
  "frameCounts",
  "audioPolicies",
  "cancelPending",
  "cancelPendingUnavailableReason",
  "cancelRunning",
  "cancelRunningUnavailableReason",
] as const;

function invalid(message: string): never {
  throw new ParkComfyError("invalid_response", { message });
}

function requireObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(`Invalid ${label}.`);
  return value;
}

function reasonOrNull(
  value: unknown,
  label: string,
  required: boolean,
): string | null {
  if (value === null || value === undefined) {
    if (required) invalid(`Missing ${label}.`);
    return null;
  }
  if (required === false) invalid(`Unexpected ${label}.`);
  return boundedReason(value, label);
}

function numberList(
  value: unknown,
  label: string,
  min: number,
  max: number,
  allowEmpty: boolean,
): readonly number[] {
  if (!Array.isArray(value) || value.length > MAX_LIST_ENTRIES) {
    invalid(`Invalid ${label}.`);
  }
  if (!allowEmpty && value.length === 0) invalid(`Invalid ${label}.`);
  const out = value.map((entry) => integerInRange(entry, label, min, max));
  if (new Set(out).size !== out.length) invalid(`Duplicate ${label}.`);
  return Object.freeze(out);
}

function capabilitySlot(value: unknown): string {
  if (
    typeof value !== "string" ||
    (!SLOT.test(value) && !WILDCARD_SLOT.test(value))
  ) {
    invalid("Invalid capability reference slot.");
  }
  return value;
}

function slotMatches(declared: string, actual: string): boolean {
  if (declared.endsWith(":*")) return actual.startsWith(declared.slice(0, -1));
  return declared === actual;
}

function parseCapability(raw: unknown): ParkComfyCapability {
  const capability = requireObject(raw, "capability");
  rejectUnknownKeys(capability, CAPABILITY_KEYS, "capability");
  if (typeof capability.available !== "boolean") {
    invalid("Invalid capability availability.");
  }
  if (typeof capability.supportsNegativePrompt !== "boolean") {
    invalid("Invalid negative prompt capability.");
  }
  if (typeof capability.cancelPending !== "boolean") {
    invalid("Invalid pending-cancel capability.");
  }
  if (typeof capability.cancelRunning !== "boolean") {
    invalid("Invalid running-cancel capability.");
  }
  if (!Array.isArray(capability.referenceSlots)) {
    invalid("Invalid capability reference slots.");
  }
  if (capability.referenceSlots.length > 16) {
    invalid("Invalid capability reference slots.");
  }
  const referenceSlots = capability.referenceSlots.map(capabilitySlot);
  if (new Set(referenceSlots).size !== referenceSlots.length) {
    invalid("Duplicate capability reference slot.");
  }
  const maxReferences = integerInRange(
    capability.maxReferences,
    "capability reference count",
    0,
    16,
  );
  if (!Array.isArray(capability.audioPolicies)) {
    invalid("Invalid capability audio policies.");
  }
  const audioPolicies = capability.audioPolicies.map((entry) => {
    if (
      typeof entry !== "string" ||
      !AUDIO_POLICIES.has(entry as ParkComfyAudioPolicy)
    ) {
      invalid("Invalid capability audio policy.");
    }
    return entry as ParkComfyAudioPolicy;
  });
  if (new Set(audioPolicies).size !== audioPolicies.length) {
    invalid("Duplicate capability audio policy.");
  }
  const available = capability.available;
  const referencesUnavailable = maxReferences === 0 || referenceSlots.length === 0;
  const parsed: ParkComfyCapability = {
    workflowId: boundedIdentifier(capability.workflowId, "capability workflow id"),
    workflowVersion: boundedIdentifier(
      capability.workflowVersion,
      "capability workflow version",
    ),
    workflowSha256: sha256HexString(
      capability.workflowSha256,
      "capability workflow hash",
    ),
    available,
    unavailableReason: reasonOrNull(
      capability.unavailableReason,
      "capability unavailable reason",
      !available,
    ),
    supportsNegativePrompt: capability.supportsNegativePrompt,
    negativePromptUnavailableReason: reasonOrNull(
      capability.negativePromptUnavailableReason,
      "negative prompt unavailable reason",
      !capability.supportsNegativePrompt,
    ),
    referenceSlots: Object.freeze(referenceSlots),
    maxReferences,
    referencesUnavailableReason: reasonOrNull(
      capability.referencesUnavailableReason,
      "references unavailable reason",
      referencesUnavailable,
    ),
    widths: numberList(capability.widths, "capability width", 16, 16_384, !available),
    heights: numberList(
      capability.heights,
      "capability height",
      16,
      16_384,
      !available,
    ),
    fps: numberList(capability.fps, "capability fps", 1, 240, !available),
    frameCounts: numberList(
      capability.frameCounts,
      "capability frame count",
      1,
      100_000,
      !available,
    ),
    audioPolicies: Object.freeze(audioPolicies),
    cancelPending: capability.cancelPending,
    cancelPendingUnavailableReason: reasonOrNull(
      capability.cancelPendingUnavailableReason,
      "pending cancel unavailable reason",
      !capability.cancelPending,
    ),
    cancelRunning: capability.cancelRunning,
    cancelRunningUnavailableReason: reasonOrNull(
      capability.cancelRunningUnavailableReason,
      "running cancel unavailable reason",
      !capability.cancelRunning,
    ),
  };
  if (available && parsed.audioPolicies.length === 0) {
    invalid("Available capability must declare an audio policy.");
  }
  return Object.freeze(parsed);
}

export function validateParkComfyCapabilityList(
  raw: unknown,
): readonly ParkComfyCapability[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32) {
    invalid("Invalid capability list.");
  }
  const capabilities = raw.map(parseCapability);
  const identities = new Set<string>();
  for (const capability of capabilities) {
    const identity = `${capability.workflowId}\0${capability.workflowVersion}\0${capability.workflowSha256}`;
    if (identities.has(identity)) invalid("Duplicate capability declaration.");
    identities.add(identity);
  }
  return Object.freeze(capabilities);
}

export function findParkComfyCapability(
  capabilities: readonly ParkComfyCapability[],
  workflow: ParkComfyWorkflowPin,
): ParkComfyCapability | undefined {
  return capabilities.find(
    (capability) =>
      capability.workflowId === workflow.id &&
      capability.workflowVersion === workflow.version &&
      capability.workflowSha256 === workflow.sha256,
  );
}

function capabilityFailure(
  code: ParkComfyErrorCode,
  reason: string | null,
  message: string,
): ParkComfyError {
  return new ParkComfyError(code, {
    ...(reason === null ? {} : { reason }),
    message: reason === null ? message : `${message} ${reason}`,
  });
}

/**
 * Reject every unsupported input before a submit request is sent. Capability
 * reasons are factory-provided and surfaced verbatim only after validation.
 */
export function assertParkComfyContextSupported(
  context: ParkComfyTrustedContext,
  capability: ParkComfyCapability,
): void {
  if (!capability.available) {
    throw capabilityFailure(
      "capability_unavailable",
      capability.unavailableReason,
      "park-comfy workflow is unavailable.",
    );
  }
  if (
    context.parameters.negativePrompt !== undefined &&
    !capability.supportsNegativePrompt
  ) {
    throw capabilityFailure(
      "negative_prompt_unsupported",
      capability.negativePromptUnavailableReason,
      "park-comfy workflow does not support a negative prompt.",
    );
  }
  if (context.references.length > capability.maxReferences) {
    throw capabilityFailure(
      "reference_count_unsupported",
      capability.referencesUnavailableReason,
      "park-comfy workflow does not support the requested reference count.",
    );
  }
  if (context.references.length > 0 && capability.referenceSlots.length === 0) {
    throw capabilityFailure(
      "reference_slot_unsupported",
      capability.referencesUnavailableReason,
      "park-comfy workflow does not support references.",
    );
  }
  for (const reference of context.references) {
    if (
      !capability.referenceSlots.some((slot) =>
        slotMatches(slot, reference.slot),
      )
    ) {
      throw capabilityFailure(
        "reference_slot_unsupported",
        capability.referencesUnavailableReason,
        `park-comfy workflow does not support reference slot ${reference.slot}.`,
      );
    }
  }
  if (!capability.widths.includes(context.parameters.width)) {
    throw capabilityFailure(
      "dimensions_unsupported",
      null,
      "park-comfy workflow does not support the requested width.",
    );
  }
  if (!capability.heights.includes(context.parameters.height)) {
    throw capabilityFailure(
      "dimensions_unsupported",
      null,
      "park-comfy workflow does not support the requested height.",
    );
  }
  if (!capability.fps.includes(context.parameters.fps)) {
    throw capabilityFailure(
      "fps_unsupported",
      null,
      "park-comfy workflow does not support the requested fps.",
    );
  }
  if (!capability.frameCounts.includes(context.parameters.frames)) {
    throw capabilityFailure(
      "frames_unsupported",
      null,
      "park-comfy workflow does not support the requested frame count.",
    );
  }
  if (!capability.audioPolicies.includes(context.parameters.audioPolicy)) {
    throw capabilityFailure(
      "audio_policy_unsupported",
      null,
      "park-comfy workflow does not support the requested audio policy.",
    );
  }
}
