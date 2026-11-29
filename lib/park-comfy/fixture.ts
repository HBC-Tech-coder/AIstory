import { ParkComfyError } from "./errors";
import {
  isLoopbackHostname,
  isPlainObject,
  integerInRange,
  rejectUnknownKeys,
} from "./guards";
import {
  PARK_COMFY_FIXTURE_VERSION,
  PARK_COMFY_PROVIDER,
  PARK_COMFY_PROTOCOL,
  type ParkComfyEndpointFixture,
  type ParkComfyEndpointKey,
  type ParkComfyEndpointPaths,
  type ParkComfyEnvelopeKeys,
} from "./types";

const ENVELOPE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]*)\}/g;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const MAX_PATH_LENGTH = 512;

const FIXTURE_KEYS = [
  "fixtureVersion",
  "provider",
  "protocol",
  "baseUrl",
  "endpoints",
  "envelope",
  "requestTimeoutMs",
  "contextTtlMs",
  "limits",
] as const;
const ENDPOINT_KEYS = [
  "capabilities",
  "submit",
  "query",
  "cancel",
  "artifact",
] as const;
const ENVELOPE_KEYS = [
  "dataKey",
  "errorKey",
  "codeKey",
  "messageKey",
  "retryableKey",
] as const;
const LIMIT_KEYS = ["maxArtifactBytes", "maxJsonBytes"] as const;

function invalid(message: string): never {
  throw new ParkComfyError("fixture_invalid", { message });
}

function requireObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) invalid(`Invalid ${label}.`);
  return value;
}

function validateEnvelope(raw: unknown): ParkComfyEnvelopeKeys {
  const envelope = requireObject(raw, "fixture envelope");
  rejectUnknownKeys(envelope, ENVELOPE_KEYS, "fixture envelope");
  const keys: ParkComfyEnvelopeKeys = {
    dataKey: envelope.dataKey as string,
    errorKey: envelope.errorKey as string,
    codeKey: envelope.codeKey as string,
    messageKey: envelope.messageKey as string,
    retryableKey: envelope.retryableKey as string,
  };
  for (const key of ENVELOPE_KEYS) {
    if (
      typeof envelope[key] !== "string" ||
      !ENVELOPE_KEY.test(envelope[key] as string)
    ) {
      invalid("Invalid fixture envelope key.");
    }
  }
  if (new Set(Object.values(keys)).size !== ENVELOPE_KEYS.length) {
    invalid("Fixture envelope keys must be distinct.");
  }
  return Object.freeze(keys);
}

function placeholders(template: string): string[] {
  const names: string[] = [];
  for (const match of template.matchAll(PLACEHOLDER)) {
    names.push(match[1]!);
  }
  return names;
}

function validatePathTemplate(
  raw: unknown,
  label: string,
  requiredPlaceholders: readonly string[],
): string {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > MAX_PATH_LENGTH ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    CONTROL_CHARACTERS.test(raw) ||
    raw.includes("?") ||
    raw.includes("#") ||
    raw.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    invalid(`Invalid ${label} endpoint path.`);
  }
  const names = placeholders(raw);
  if (
    names.length !== requiredPlaceholders.length ||
    requiredPlaceholders.some((name) => !names.includes(name)) ||
    new Set(names).size !== names.length
  ) {
    invalid(`Invalid ${label} endpoint placeholders.`);
  }
  const withoutPlaceholders = raw.replace(PLACEHOLDER, "");
  if (withoutPlaceholders.includes("{") || withoutPlaceholders.includes("}")) {
    invalid(`Invalid ${label} endpoint placeholders.`);
  }
  return raw;
}

function validateEndpoints(raw: unknown): ParkComfyEndpointPaths {
  const endpoints = requireObject(raw, "fixture endpoints");
  rejectUnknownKeys(endpoints, ENDPOINT_KEYS, "fixture endpoints");
  const paths: ParkComfyEndpointPaths = {
    capabilities: validatePathTemplate(
      endpoints.capabilities,
      "capabilities",
      [],
    ),
    submit: validatePathTemplate(endpoints.submit, "submit", []),
    query: validatePathTemplate(endpoints.query, "query", ["requestId"]),
    cancel: validatePathTemplate(endpoints.cancel, "cancel", ["requestId"]),
    artifact: validatePathTemplate(endpoints.artifact, "artifact", [
      "requestId",
      "artifactId",
    ]),
  };
  if (new Set(Object.values(paths)).size !== ENDPOINT_KEYS.length) {
    invalid("Fixture endpoint paths must be distinct.");
  }
  return Object.freeze(paths);
}

function validateBaseUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || CONTROL_CHARACTERS.test(raw)) {
    invalid("Invalid fixture base URL.");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    invalid("Invalid fixture base URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    invalid("Fixture base URL must use HTTP or HTTPS.");
  }
  if (url.username || url.password) {
    invalid("Fixture base URL must not contain credentials.");
  }
  if (url.search || url.hash) {
    invalid("Fixture base URL must not contain a query or fragment.");
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    invalid("Plain HTTP fixtures are restricted to loopback.");
  }
  const pathname = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  const normalized = `${url.origin}${pathname}`;
  if (CONTROL_CHARACTERS.test(normalized)) {
    invalid("Invalid fixture base URL.");
  }
  return normalized;
}

export function validateParkComfyFixture(raw: unknown): ParkComfyEndpointFixture {
  const fixture = requireObject(raw, "park-comfy fixture");
  rejectUnknownKeys(fixture, FIXTURE_KEYS, "park-comfy fixture");
  if (fixture.fixtureVersion !== PARK_COMFY_FIXTURE_VERSION) {
    invalid("Unsupported fixture version.");
  }
  if (fixture.provider !== PARK_COMFY_PROVIDER) {
    invalid("Unsupported fixture provider.");
  }
  if (fixture.protocol !== PARK_COMFY_PROTOCOL) {
    invalid("Unsupported fixture protocol.");
  }
  const limits = requireObject(fixture.limits, "fixture limits");
  rejectUnknownKeys(limits, LIMIT_KEYS, "fixture limits");
  const normalized: ParkComfyEndpointFixture = {
    fixtureVersion: PARK_COMFY_FIXTURE_VERSION,
    provider: PARK_COMFY_PROVIDER,
    protocol: PARK_COMFY_PROTOCOL,
    baseUrl: validateBaseUrl(fixture.baseUrl),
    endpoints: validateEndpoints(fixture.endpoints),
    envelope: validateEnvelope(fixture.envelope),
    requestTimeoutMs: integerInRange(
      fixture.requestTimeoutMs,
      "fixture request timeout",
      100,
      120_000,
    ),
    contextTtlMs: integerInRange(
      fixture.contextTtlMs,
      "fixture context TTL",
      1_000,
      86_400_000,
    ),
    limits: Object.freeze({
      maxArtifactBytes: integerInRange(
        limits.maxArtifactBytes,
        "fixture artifact limit",
        1,
        1_073_741_824,
      ),
      maxJsonBytes: integerInRange(
        limits.maxJsonBytes,
        "fixture JSON limit",
        1_024,
        8_388_608,
      ),
    }),
  };
  return Object.freeze(normalized);
}

export type ParkComfyEndpointParams = {
  requestId?: string;
  artifactId?: string;
};

export function resolveParkComfyEndpointPath(
  fixture: ParkComfyEndpointFixture,
  key: ParkComfyEndpointKey,
  params: ParkComfyEndpointParams = {},
): string {
  return fixture.endpoints[key].replace(
    PLACEHOLDER,
    (_match, name: string) => {
      const value =
        name === "requestId"
          ? params.requestId
          : name === "artifactId"
            ? params.artifactId
            : undefined;
      if (value === undefined) {
        throw new ParkComfyError("internal_error", {
          message: `Endpoint ${key} requires ${name}.`,
        });
      }
      return encodeURIComponent(value);
    },
  );
}
