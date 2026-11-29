/**
 * Pure selection helpers for understanding defaults.
 *
 * These helpers intentionally contain no runtime import of the type-only
 * contracts module, so they can be exercised by Node's type-stripping test
 * runner without a bundler. They perform no ranking: the server-provided
 * default is merely a preference, never a "best model" claim.
 */

import type {
  StudioMediaSelection,
  UnderstandingDefaults,
  UnderstandingOperation,
} from "./contracts";

const UNDERSTANDING_OPERATIONS: readonly UnderstandingOperation[] = [
  "understand-text",
  "understand-image",
  "understand-video",
  "understand-audio",
];

function hasOwnProperty(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export function isUnderstandingOperation(value: unknown): value is UnderstandingOperation {
  return (
    value === "understand-text" ||
    value === "understand-image" ||
    value === "understand-video" ||
    value === "understand-audio"
  );
}

function readOwnOperationId(record: unknown, operation: UnderstandingOperation): string | null {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return null;
  if (!hasOwnProperty(record, operation)) return null;
  const value = (record as Record<string, unknown>)[operation];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Sanitize an untrusted `defaults` value. Only the four exact understanding
 * operation names are accepted, only as own properties, and only with a
 * non-empty string value. Everything else is ignored.
 */
export function parseUnderstandingDefaults(value: unknown): UnderstandingDefaults {
  const parsed: UnderstandingDefaults = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return parsed;
  for (const operation of UNDERSTANDING_OPERATIONS) {
    const id = readOwnOperationId(value, operation);
    if (id !== null) parsed[operation] = id;
  }
  return parsed;
}

/**
 * Select the understanding model for one operation.
 *
 * Priority: a valid manual choice, then a verified configured default, then
 * the first verified candidate. Only when none is verified do we fall back to
 * the configured default or first candidate as an explicit test choice.
 */
export function selectUnderstandingModel(
  operation: UnderstandingOperation,
  candidates: readonly StudioMediaSelection[],
  defaults?: UnderstandingDefaults | null,
  manualSelections?: Partial<Record<UnderstandingOperation, string>> | null,
): StudioMediaSelection | null {
  if (!isUnderstandingOperation(operation)) return null;

  const matching = candidates.filter(
    (candidate) =>
      candidate !== null &&
      typeof candidate === "object" &&
      typeof candidate.id === "string" &&
      candidate.id.trim().length > 0 &&
      Array.isArray(candidate.operations) &&
      candidate.operations.includes(operation),
  );
  if (matching.length === 0) return null;

  const manualId = readOwnOperationId(manualSelections, operation);
  if (manualId !== null) {
    const manual = matching.find((candidate) => candidate.id === manualId);
    if (manual) return manual;
  }

  const defaultId = parseUnderstandingDefaults(defaults)[operation];
  const verified = matching.filter((candidate) => candidate.verifiedOperations?.includes(operation));
  if (typeof defaultId === "string") {
    const configured = matching.find((candidate) => candidate.id === defaultId);
    if (configured && (verified.length === 0 || configured.verifiedOperations?.includes(operation))) return configured;
  }

  return verified[0] ?? matching[0] ?? null;
}
