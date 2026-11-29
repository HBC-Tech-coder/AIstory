import { ParkComfyError } from "./errors";

const BOUNDED_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const STABLE_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LOOPBACK_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
]);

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

export function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new ParkComfyError("unknown_field", {
        message: `Unknown field in ${label}.`,
      });
    }
  }
}

export function boundedIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !BOUNDED_ID.test(value)) {
    throw new ParkComfyError("invalid_input", { message: `Invalid ${label}.` });
  }
  return value;
}

export function stableRequestIdentifier(
  value: unknown,
  label: string,
): string {
  if (typeof value !== "string" || !STABLE_REQUEST_ID.test(value)) {
    throw new ParkComfyError("invalid_input", {
      message: `Invalid stable ${label}.`,
    });
  }
  return value;
}

export function boundedText(
  value: unknown,
  label: string,
  min: number,
  max: number,
): string {
  if (
    typeof value !== "string" ||
    value.length < min ||
    value.length > max ||
    (min > 0 && value.trim().length === 0) ||
    CONTROL_CHARACTERS.test(value)
  ) {
    throw new ParkComfyError("invalid_input", { message: `Invalid ${label}.` });
  }
  return value;
}

export function boundedReason(value: unknown, label: string): string {
  return boundedText(value, label, 1, 240);
}

export function sha256HexString(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    throw new ParkComfyError("invalid_input", { message: `Invalid ${label}.` });
  }
  return value;
}

export function integerInRange(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new ParkComfyError("invalid_input", { message: `Invalid ${label}.` });
  }
  return value;
}

export function safeRemoteMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(CONTROL_CHARACTERS, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, 240);
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    LOOPBACK_HOSTNAMES.has(normalized) || normalized.endsWith(".localhost")
  );
}
