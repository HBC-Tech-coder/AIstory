import "server-only";

import { createHash } from "node:crypto";

import { LocalMiniDramaParkComfyError } from "./errors";
import {
  LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
} from "./types";

/** Bounded opaque identity used by the durable run store and host requests. */
export const BOUNDED_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const SHA256_HEX = /^[0-9a-f]{64}$/;
export const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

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

export function isBoundedId(value: unknown): value is string {
  return typeof value === "string" && BOUNDED_ID.test(value);
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

export function assertBoundedId(value: unknown, label: string): string {
  if (!isBoundedId(value)) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: `Invalid ${label}.`,
    });
  }
  return value;
}

export function assertSha256Hex(value: unknown, label: string): string {
  if (!isSha256Hex(value)) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: `Invalid ${label}.`,
    });
  }
  return value;
}

export function assertPositiveInteger(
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
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: `Invalid ${label}.`,
    });
  }
  return value;
}

export function assertNonNegativeInteger(
  value: unknown,
  label: string,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > max
  ) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: `Invalid ${label}.`,
    });
  }
  return value;
}

export function assertTimestamp(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new LocalMiniDramaParkComfyError("state_store_corrupt", {
      message: `Invalid ${label}.`,
    });
  }
  return value;
}

/**
 * Canonical JSON used for every durable identity. It is deliberately strict:
 * only JSON primitives, arrays and plain objects are accepted, object keys are
 * sorted, and cycles or non-finite numbers fail closed before hashing.
 */
export function canonicalJson(value: unknown): string {
  const seen = new WeakSet<object>();
  const normalize = (input: unknown): unknown => {
    if (
      input === null ||
      typeof input === "string" ||
      typeof input === "boolean"
    ) {
      return input;
    }
    if (typeof input === "number") {
      if (!Number.isFinite(input)) {
        throw new LocalMiniDramaParkComfyError("invalid_request", {
          message: "A trusted snapshot number is not finite.",
        });
      }
      return input;
    }
    if (Array.isArray(input)) {
      return input.map(normalize);
    }
    if (isPlainObject(input)) {
      if (seen.has(input)) {
        throw new LocalMiniDramaParkComfyError("invalid_request", {
          message: "The trusted snapshot is cyclic.",
        });
      }
      seen.add(input);
      const output: Record<string, unknown> = {};
      for (const key of Object.keys(input).sort()) {
        if (input[key] === undefined) continue;
        output[key] = normalize(input[key]);
      }
      seen.delete(input);
      return output;
    }
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "The trusted snapshot must be JSON-only.",
    });
  };
  return JSON.stringify(normalize(value));
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256HexValue(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

function stableId(prefix: string, value: unknown): string {
  if (!/^[a-z][a-z0-9_]{1,15}$/.test(prefix)) {
    throw new LocalMiniDramaParkComfyError("internal_error");
  }
  return `${prefix}_${sha256HexValue(value).slice(0, 32)}`;
}

/** Deterministic run id. A supplied idempotency key is the stable authority. */
export function deriveRunId(input: {
  idempotencyKey?: string;
  runFingerprint: string;
}): string {
  if (input.idempotencyKey !== undefined) {
    return stableId("lmrun", {
      namespace: LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
      idempotencyKey: input.idempotencyKey,
    });
  }
  return stableId("lmrun", {
    namespace: LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
    runFingerprint: input.runFingerprint,
  });
}

export function deriveRequestId(input: {
  runId: string;
  shotRef: string;
  shotRevision: number;
  snapshotHash: string;
}): string {
  return stableId("lmreq", {
    namespace: LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
    runId: input.runId,
    shotRef: input.shotRef,
    shotRevision: input.shotRevision,
    snapshotHash: input.snapshotHash,
  });
}

/** A cancel intent is a distinct request identity from the original request. */
export function deriveCancelRequestId(input: {
  runId: string;
  shotRef: string;
  requestId: string;
}): string {
  return stableId("lmcancel", {
    namespace: LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
    runId: input.runId,
    shotRef: input.shotRef,
    originalRequestId: input.requestId,
    intent: "cancel",
  });
}

export function deriveCompositionCorrelationId(runId: string): string {
  return stableId("lmcompose", {
    namespace: LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
    runId,
  });
}

/** Stable host request identity for the single all-shot compose operation. */
export function deriveComposeRequestId(runId: string): string {
  return stableId("lmcreq", {
    namespace: LOCAL_MINIDRAMA_PARK_COMFY_NAMESPACE,
    runId,
    operation: "compose",
  });
}

export function assertNoBrowserMappingFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      // Deliberately do not echo the field name or value: a browser must not be
      // able to learn whether a trusted mapping field exists.
      throw new LocalMiniDramaParkComfyError("unknown_field", {
        message: `Unknown field in ${label}.`,
      });
    }
  }
}

export function safePublicMessage(value: string, fallback: string): string {
  const normalized = value.replace(CONTROL_CHARACTERS, " ").trim();
  return normalized ? normalized.slice(0, 240) : fallback;
}
