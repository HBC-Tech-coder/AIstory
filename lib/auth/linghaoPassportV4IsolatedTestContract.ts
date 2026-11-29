import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";

import {
  LINGHAO_PASSPORT_V4_PRODUCTION_MODE,
  LINGHAO_PASSPORT_V4_PRODUCTION_MODE_ENV,
  linghaoPassportV4ProductionModeRequested,
} from "./linghaoPassportV4ProductionContract";
import {
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_POST_LOGOUT,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
} from "./linghaoPassportV4IsolatedTestPublic";

/**
 * Exact, default-off isolated test registration. The only public values a host
 * may use are these six tuple members plus the fixed metadata below; nothing
 * here is derived from the production registration.
 */
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION = Object.freeze({
  schema: "aistory.linghao-passport-v4-isolated-test-registration.v1" as const,
  version: "isolated-test-v1" as const,
  productId: "aistory" as const,
  publicOrigin: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN,
  issuer: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
  clientId: LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
  redirectUri: LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
  postLogoutRedirectUri: LINGHAO_PASSPORT_V4_ISOLATED_TEST_POST_LOGOUT,
  clientType: "confidential_web" as const,
  responseType: "code" as const,
  pkceMethod: "S256" as const,
  tokenEndpointAuthMethod: "client_secret_basic" as const,
  idTokenSigningAlgorithm: "RS256" as const,
  idTokenAudience: LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
  accessResource: null,
  scopes: LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
  credentialReference: Object.freeze({
    kind: "protected_file" as const,
    referenceId: "ref_aistory_linghao_passport_v4_isolated_test_v1" as const,
  }),
  effects: Object.freeze({
    legacyAccountRead: "none" as const,
    legacyAccountLink: "none" as const,
    administratorGrant: "none" as const,
    creditGrant: "none" as const,
    membershipGrant: "none" as const,
  }),
});

export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION_SHA256 = createHash(
  "sha256",
)
  .update(
    JSON.stringify(LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION),
    "utf8",
  )
  .digest("hex");

export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE_ENV =
  "AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE";
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE =
  "aistory-linghao-passport-v4-isolated-test-v1:enabled";
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_CONFIG_FILE_ENV =
  "AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_CONFIG_FILE";
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_PROXY_URL_ENV =
  "AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_PROXY_URL";

/**
 * The isolated Windows test profile may use one explicit loopback HTTP proxy.
 * It never discovers system proxy settings and never accepts credentials,
 * paths, queries, fragments, alternate loopback spellings or remote hosts.
 */
export function linghaoPassportV4IsolatedTestOidcProxyUrl(
  environment: LinghaoPassportV4IsolatedTestEnvironment,
): string | null {
  const value = environment[LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_PROXY_URL_ENV];
  if (typeof value !== "string" || value.length > 64) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  const port = Number(parsed.port);
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    !/^[1-9][0-9]{0,4}$/.test(parsed.port) ||
    !Number.isSafeInteger(port) ||
    port > 65535 ||
    value !== `http://127.0.0.1:${port}`
  ) {
    return null;
  }
  return value;
}

/**
 * One exact protected config reference. Every material leaf below is a fixed
 * canonical absolute Windows path; the protected config may only echo them,
 * never choose different ones.
 */
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS = Object.freeze({
  configFile:
    "C:\\ProgramData\\AIstory\\linghao-passport-v4\\isolated-test-v1.json" as const,
  rootDirectory:
    "C:\\ProgramData\\AIstory\\linghao-passport-v4\\isolated-test-v1" as const,
  clientSecretFile:
    "C:\\ProgramData\\AIstory\\linghao-passport-v4\\isolated-test-v1\\client-secret.v1" as const,
  stateSealKeyFile:
    "C:\\ProgramData\\AIstory\\linghao-passport-v4\\isolated-test-v1\\state-seal-key.v1" as const,
  registryReceiptFile:
    "C:\\ProgramData\\AIstory\\linghao-passport-v4\\isolated-test-v1\\registry-receipt-v1.json" as const,
  hostReceiptFile:
    "C:\\ProgramData\\AIstory\\linghao-passport-v4\\isolated-test-v1\\host-acceptance-v1.json" as const,
  stateDirectory:
    "C:\\ProgramData\\AIstory\\linghao-passport-v4\\isolated-test-v1\\state-v1" as const,
});

export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_STATE_SEAL_KEY_REF =
  "ref_aistory_linghao_passport_v4_isolated_test_state_seal_v1" as const;
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_PROXY_ORIGIN =
  "https://127.0.0.1:4312" as const;

export type LinghaoPassportV4IsolatedTestBlocker =
  | "selector_not_requested"
  | "posture_not_isolated_windows_development"
  | "selector_conflict"
  | "protected_config_reference_invalid"
  | "oidc_proxy_unavailable"
  | "protected_material_unavailable"
  | "windows_acl_validation_unavailable"
  | "database_gate_unavailable";

export class LinghaoPassportV4IsolatedTestError extends Error {
  readonly blocker: LinghaoPassportV4IsolatedTestBlocker;

  constructor(blocker: LinghaoPassportV4IsolatedTestBlocker) {
    // The message carries only the typed blocker code. No path, SID, hash or
    // secret value may ever be interpolated here.
    super(`linghao_passport_v4_isolated_test_blocked:${blocker}`);
    this.name = "LinghaoPassportV4IsolatedTestError";
    this.blocker = blocker;
  }
}

function reject(): never {
  throw new LinghaoPassportV4IsolatedTestError("protected_material_unavailable");
}

export function isolatedTestBlocker(
  blocker: LinghaoPassportV4IsolatedTestBlocker,
): never {
  throw new LinghaoPassportV4IsolatedTestError(blocker);
}

export type LinghaoPassportV4IsolatedTestEnvironment = Readonly<
  Record<string, string | undefined>
>;

export type LinghaoPassportV4RuntimeProfile =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "production" }>
  | Readonly<{ kind: "isolated_test" }>
  | Readonly<{
      kind: "isolated_test_blocked";
      blocker: LinghaoPassportV4IsolatedTestBlocker;
    }>
  | Readonly<{ kind: "selector_conflict" }>;

/**
 * True only for the exact opt-in selector value, a Windows development
 * runtime, and Windows. The real host for this profile is the Next.js dev
 * server on `https://localhost:4312`, so `NODE_ENV=production` can never select
 * it. This function performs no filesystem operation.
 */
export function linghaoPassportV4IsolatedTestModeRequested(
  environment: LinghaoPassportV4IsolatedTestEnvironment,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    platform === "win32" &&
    environment.NODE_ENV === "development" &&
    environment[LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE_ENV] ===
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE
  );
}

/** The exact config reference, or null. Performs no filesystem operation. */
export function linghaoPassportV4IsolatedTestConfigFileReference(
  environment: LinghaoPassportV4IsolatedTestEnvironment,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!linghaoPassportV4IsolatedTestModeRequested(environment, platform)) {
    return null;
  }
  return environment[LINGHAO_PASSPORT_V4_ISOLATED_TEST_CONFIG_FILE_ENV] ===
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile
    ? LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile
    : null;
}

/**
 * Single mutually exclusive profile decision.
 *
 * - Both exact selector values present: conflict, fail closed.
 * - The isolated test selector value present but posture wrong for Windows
 *   development: blocked, never the legacy local authority.
 * - Production selector: unchanged selection semantics.
 * - Otherwise: the existing none path (legacy local development behavior).
 */
export function resolveLinghaoPassportV4RuntimeProfile(
  environment: LinghaoPassportV4IsolatedTestEnvironment,
  platform: NodeJS.Platform = process.platform,
): LinghaoPassportV4RuntimeProfile {
  const productionSelected =
    environment[LINGHAO_PASSPORT_V4_PRODUCTION_MODE_ENV] ===
    LINGHAO_PASSPORT_V4_PRODUCTION_MODE;
  const isolatedTestSelected =
    environment[LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE_ENV] ===
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE;
  if (productionSelected && isolatedTestSelected) {
    return Object.freeze({ kind: "selector_conflict" });
  }
  if (isolatedTestSelected) {
    if (!linghaoPassportV4IsolatedTestModeRequested(environment, platform)) {
      return Object.freeze({
        kind: "isolated_test_blocked",
        blocker: "posture_not_isolated_windows_development",
      } as const);
    }
    return Object.freeze({ kind: "isolated_test" });
  }
  if (linghaoPassportV4ProductionModeRequested(environment, platform)) {
    return Object.freeze({ kind: "production" });
  }
  return Object.freeze({ kind: "none" });
}

export type LinghaoPassportV4IsolatedTestCapability = Readonly<{
  enabled: boolean;
  mode: "isolated-test" | "unavailable";
  publicEntry: boolean;
  blocker?: LinghaoPassportV4IsolatedTestBlocker;
}>;

/**
 * Public capability projection. It contains only the enabled flag, the fixed
 * mode spelling, the public-entry flag and a typed blocker code. It never
 * contains paths, SIDs, hashes, credential references or secret material.
 */
export function projectLinghaoPassportV4IsolatedTestCapability(
  blocker: LinghaoPassportV4IsolatedTestBlocker | null,
): LinghaoPassportV4IsolatedTestCapability {
  if (blocker === null) {
    return Object.freeze({
      enabled: true,
      mode: "isolated-test",
      publicEntry: true,
    });
  }
  return Object.freeze({
    enabled: false,
    mode: "isolated-test",
    publicEntry: false,
    blocker,
  });
}

export function projectLinghaoPassportV4SelectorConflictCapability(): LinghaoPassportV4IsolatedTestCapability {
  return Object.freeze({
    enabled: false,
    mode: "unavailable",
    publicEntry: false,
    blocker: "selector_conflict",
  });
}

export type LinghaoPassportV4IsolatedTestConfiguration = Readonly<{
  schema: "aistory.linghao-passport-v4-isolated-test-config.v1";
  registrationSha256: string;
  secretRef: string;
  secretFile: string;
  stateSealKeyRef: string;
  stateSealKeyFile: string;
  registryReceiptFile: string;
  registryReceiptSha256: string;
  hostReceiptFile: string;
  hostReceiptSha256: string;
  stateDirectory: string;
  recipientSid: string;
  proxyRequestOrigin: string;
  authRepository: "supabase";
  authDatabaseGateVersion: "20261119120000";
  ingressRateBucketHeader: "x-aistory-passport-rate-bucket";
}>;

const HASH = /^[a-f0-9]{64}$/;
const SID = /^S-1-(?:[0-9]{1,10}-){1,14}[0-9]{1,10}$/;
const WELL_KNOWN_SIDS = new Set([
  "S-1-0-0",
  "S-1-1-0",
  "S-1-2-0",
  "S-1-3-0",
  "S-1-5-2",
  "S-1-5-3",
  "S-1-5-4",
  "S-1-5-6",
  "S-1-5-7",
  "S-1-5-9",
  "S-1-5-10",
  "S-1-5-11",
  "S-1-5-18",
  "S-1-5-19",
  "S-1-5-20",
  "S-1-5-32-544",
  "S-1-5-32-545",
  "S-1-5-32-546",
  "S-1-5-32-555",
  "S-1-5-32-562",
]);

function inertValue(value: unknown, depth = 0): unknown {
  if (depth > 8) reject();
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!value || typeof value !== "object") reject();

  const array = Array.isArray(value);
  if (
    Object.getPrototypeOf(value) !==
    (array ? Array.prototype : Object.prototype)
  ) {
    reject();
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > 64) reject();
  const output: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (array && key === "length") continue;
    if (
      typeof key !== "string" ||
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype"
    ) {
      reject();
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      reject();
    }
    output[key] = inertValue(descriptor.value, depth + 1);
  }
  if (!array) return Object.fromEntries(Object.entries(output));
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (
    !Number.isSafeInteger(length) ||
    (length as number) < 0 ||
    (length as number) > 16 ||
    keys.length !== (length as number) + 1
  ) {
    reject();
  }
  return Array.from({ length: length as number }, (_, index) => {
    const key = String(index);
    return Object.hasOwn(output, key) ? output[key] : reject();
  });
}

function exactRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  const data = inertValue(value);
  if (!data || typeof data !== "object" || Array.isArray(data)) reject();
  const record = data as Record<string, unknown>;
  if (
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(record, key))
  ) {
    reject();
  }
  return record;
}

function safeEqual(left: unknown, right: string): boolean {
  if (typeof left !== "string" || left.length > 4096) return false;
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  if (leftBytes.length !== rightBytes.length) {
    timingSafeEqual(leftBytes, leftBytes);
    return false;
  }
  return timingSafeEqual(leftBytes, rightBytes);
}

function exactHash(value: unknown): string {
  if (typeof value !== "string" || !HASH.test(value)) reject();
  return value;
}

export function assertLinghaoPassportV4WindowsRecipientSid(
  value: unknown,
): string {
  if (
    typeof value !== "string" ||
    value.length > 184 ||
    !SID.test(value) ||
    WELL_KNOWN_SIDS.has(value)
  ) {
    reject();
  }
  return value;
}

export function validateLinghaoPassportV4IsolatedTestConfiguration(
  value: unknown,
): LinghaoPassportV4IsolatedTestConfiguration {
  const data = exactRecord(value, [
    "schema",
    "registrationSha256",
    "secretRef",
    "secretFile",
    "stateSealKeyRef",
    "stateSealKeyFile",
    "registryReceiptFile",
    "registryReceiptSha256",
    "hostReceiptFile",
    "hostReceiptSha256",
    "stateDirectory",
    "recipientSid",
    "proxyRequestOrigin",
    "authRepository",
    "authDatabaseGateVersion",
    "ingressRateBucketHeader",
  ]);
  if (
    data.schema !== "aistory.linghao-passport-v4-isolated-test-config.v1" ||
    !safeEqual(
      data.registrationSha256,
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION_SHA256,
    ) ||
    !safeEqual(
      data.secretRef,
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.credentialReference
        .referenceId,
    ) ||
    data.secretFile !== LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.clientSecretFile ||
    data.stateSealKeyRef !==
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_STATE_SEAL_KEY_REF ||
    data.stateSealKeyFile !==
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.stateSealKeyFile ||
    data.registryReceiptFile !==
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.registryReceiptFile ||
    data.hostReceiptFile !==
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.hostReceiptFile ||
    data.stateDirectory !==
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.stateDirectory ||
    data.proxyRequestOrigin !== LINGHAO_PASSPORT_V4_ISOLATED_TEST_PROXY_ORIGIN ||
    data.authRepository !== "supabase" ||
    data.authDatabaseGateVersion !== "20261119120000" ||
    data.ingressRateBucketHeader !== "x-aistory-passport-rate-bucket"
  ) {
    reject();
  }
  exactHash(data.registryReceiptSha256);
  exactHash(data.hostReceiptSha256);
  assertLinghaoPassportV4WindowsRecipientSid(data.recipientSid);
  return Object.freeze(data) as LinghaoPassportV4IsolatedTestConfiguration;
}

export function validateLinghaoPassportV4IsolatedTestRegistryReceipt(
  value: unknown,
): void {
  const data = exactRecord(value, [
    "schema",
    "registrationSha256",
    "issuer",
    "clientId",
    "redirectUri",
    "postLogoutRedirectUri",
    "tokenEndpointAuthMethod",
    "idTokenSigningAlgorithm",
    "scopes",
    "registered",
    "issuerLiveVerified",
    "discoveryIssuerVerified",
    "jwksVerified",
    "wrongRedirectRejected",
    "wrongLogoutRedirectRejected",
  ]);
  const registration = LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION;
  if (
    data.schema !==
      "aistory.linghao-passport-v4-isolated-test-registry-receipt.v1" ||
    !safeEqual(
      data.registrationSha256,
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION_SHA256,
    ) ||
    !safeEqual(data.issuer, registration.issuer) ||
    !safeEqual(data.clientId, registration.clientId) ||
    !safeEqual(data.redirectUri, registration.redirectUri) ||
    !safeEqual(data.postLogoutRedirectUri, registration.postLogoutRedirectUri) ||
    data.tokenEndpointAuthMethod !== registration.tokenEndpointAuthMethod ||
    data.idTokenSigningAlgorithm !== registration.idTokenSigningAlgorithm ||
    !Array.isArray(data.scopes) ||
    data.scopes.length !== registration.scopes.length ||
    data.scopes.some((scope, index) => scope !== registration.scopes[index])
  ) {
    reject();
  }
  for (const key of [
    "registered",
    "issuerLiveVerified",
    "discoveryIssuerVerified",
    "jwksVerified",
    "wrongRedirectRejected",
    "wrongLogoutRedirectRejected",
  ]) {
    if (data[key] !== true) reject();
  }
}

export function validateLinghaoPassportV4IsolatedTestHostReceipt(
  value: unknown,
  configuration: LinghaoPassportV4IsolatedTestConfiguration,
): void {
  const data = exactRecord(value, [
    "schema",
    "registrationSha256",
    "registryReceiptSha256",
    "secretRef",
    "secretFile",
    "stateSealKeyRef",
    "stateSealKeyFile",
    "registryReceiptFile",
    "hostReceiptFile",
    "stateDirectory",
    "recipientSid",
    "proxyRequestOrigin",
    "authRepository",
    "authDatabaseGateVersion",
    "ingressRateBucketHeader",
    "distinctSecretDelivered",
    "clientAndStateKeysDistinctVerified",
    "recipientAclVerified",
    "reparsePointRejectedVerified",
    "sizeBoundVerified",
    "stateDirectoryAclVerified",
    "databasePostureVerified",
    "restartPersistenceVerified",
    "ingressRedactionVerified",
    "startRateLimitVerified",
    "forwardedHeaderScrubbingVerified",
    "noLegacyAuthorityVerified",
    "noLegacyMigrationVerified",
  ]);
  if (
    data.schema !==
      "aistory.linghao-passport-v4-isolated-test-host-acceptance.v1" ||
    !safeEqual(data.registrationSha256, configuration.registrationSha256) ||
    !safeEqual(
      data.registryReceiptSha256,
      configuration.registryReceiptSha256,
    ) ||
    !safeEqual(data.secretRef, configuration.secretRef) ||
    data.secretFile !== configuration.secretFile ||
    data.stateSealKeyRef !== configuration.stateSealKeyRef ||
    data.stateSealKeyFile !== configuration.stateSealKeyFile ||
    data.registryReceiptFile !== configuration.registryReceiptFile ||
    data.hostReceiptFile !== configuration.hostReceiptFile ||
    data.stateDirectory !== configuration.stateDirectory ||
    data.recipientSid !== configuration.recipientSid ||
    data.proxyRequestOrigin !== configuration.proxyRequestOrigin ||
    data.authRepository !== configuration.authRepository ||
    data.authDatabaseGateVersion !== configuration.authDatabaseGateVersion ||
    data.ingressRateBucketHeader !== configuration.ingressRateBucketHeader
  ) {
    reject();
  }
  for (const key of [
    "distinctSecretDelivered",
    "clientAndStateKeysDistinctVerified",
    "recipientAclVerified",
    "reparsePointRejectedVerified",
    "sizeBoundVerified",
    "stateDirectoryAclVerified",
    "databasePostureVerified",
    "restartPersistenceVerified",
    "ingressRedactionVerified",
    "startRateLimitVerified",
    "forwardedHeaderScrubbingVerified",
    "noLegacyAuthorityVerified",
    "noLegacyMigrationVerified",
  ]) {
    if (data[key] !== true) reject();
  }
}

// ---------------------------------------------------------------------------
// Windows protected material posture (path, reparse point, ACL, size bound)
// ---------------------------------------------------------------------------

/** FILE_GENERIC_READ plus read attributes/control/synchronize. */
const WINDOWS_READ_RIGHTS =
  0x1 | 0x8 | 0x80 | 0x20000 | 0x100000;
const WINDOWS_FILE_READ_DATA = 0x1;

export type LinghaoPassportV4WindowsAclEntry = Readonly<{
  sid: string;
  access: "allow" | "deny";
  rights: number;
}>;

export type LinghaoPassportV4WindowsAcl = Readonly<{
  ownerSid: string;
  entries: readonly LinghaoPassportV4WindowsAclEntry[];
}>;

export type LinghaoPassportV4WindowsAclInspector = (
  file: string,
) => Promise<LinghaoPassportV4WindowsAcl>;

/**
 * Validates one canonical absolute local Windows path. Rejects relative paths,
 * forward slashes, UNC and extended prefixes, dot segments, alternate data
 * streams and trailing dot/space segments. It performs no filesystem read.
 */
export function assertLinghaoPassportV4WindowsProtectedPath(file: unknown): string {
  if (
    typeof file !== "string" ||
    file.length < 4 ||
    file.length > 240 ||
    !path.win32.isAbsolute(file) ||
    path.win32.normalize(file) !== file ||
    !/^[A-Za-z]:\\/.test(file) ||
    file.startsWith("\\\\")
  ) {
    reject();
  }
  const rest = file.slice(2);
  if (rest.includes(":") || rest.includes("/")) reject();
  for (const segment of rest.split("\\").slice(1)) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(".") ||
      segment.endsWith(" ")
    ) {
      reject();
    }
  }
  return file;
}

/**
 * Validates one owner-only read DACL. Any entry for another principal, any
 * deny entry, and any right outside read-only access is rejected. The owner is
 * either the expected SID or, for the bootstrap config file, the trust anchor
 * returned to the caller.
 */
export function assertLinghaoPassportV4WindowsProtectedAcl(
  acl: unknown,
  expectedOwnerSid: string | null,
): string {
  if (!acl || typeof acl !== "object" || Array.isArray(acl)) reject();
  const record = acl as Record<string, unknown>;
  if (
    Object.getPrototypeOf(acl) !== Object.prototype &&
    Object.getPrototypeOf(acl) !== null
  ) {
    reject();
  }
  const keys = Object.keys(record);
  if (
    keys.length !== 2 ||
    !Object.hasOwn(record, "ownerSid") ||
    !Object.hasOwn(record, "entries")
  ) {
    reject();
  }
  const ownerSid = assertLinghaoPassportV4WindowsRecipientSid(record.ownerSid);
  if (expectedOwnerSid !== null) {
    if (!safeEqual(ownerSid, expectedOwnerSid)) reject();
  }
  const entries = record.entries;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 4) {
    reject();
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) reject();
    const candidate = entry as Record<string, unknown>;
    if (Object.keys(candidate).length !== 3) reject();
    const sid = assertLinghaoPassportV4WindowsRecipientSid(candidate.sid);
    if (!safeEqual(sid, ownerSid)) reject();
    if (candidate.access !== "allow") reject();
    const rights = candidate.rights;
    if (
      typeof rights !== "number" ||
      !Number.isSafeInteger(rights) ||
      rights <= 0 ||
      (rights & ~WINDOWS_READ_RIGHTS) !== 0 ||
      (rights & WINDOWS_FILE_READ_DATA) === 0
    ) {
      reject();
    }
  }
  return ownerSid;
}
