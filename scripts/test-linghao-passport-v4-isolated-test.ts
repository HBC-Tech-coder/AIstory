/**
 * Focused, zero-network qualification for the default-off Windows isolated
 * Linghao Passport v4 test profile.
 *
 * It uses synthetic protected material, a synthetic protected-material reader,
 * an injected in-memory durable-authority double and a synthetic IdP fetch.
 * It never reads a real secret, creates files, modifies ACLs, contacts the IdP,
 * touches the production database, starts a service or deploys anything.
 *
 * Run with:
 *   node --conditions=react-server --import tsx \
 *     scripts/test-linghao-passport-v4-isolated-test.ts
 */

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { getEventListeners } from "node:events";
import { readFile } from "node:fs/promises";

import {
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_POST_LOGOUT,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
} from "../lib/auth/linghaoPassportV4IsolatedTestPublic";
import {
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CONFIG_FILE_ENV,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE_ENV,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_PROXY_URL_ENV,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_PROXY_ORIGIN,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION_SHA256,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_STATE_SEAL_KEY_REF,
  LinghaoPassportV4IsolatedTestError,
  assertLinghaoPassportV4WindowsProtectedAcl,
  assertLinghaoPassportV4WindowsProtectedPath,
  linghaoPassportV4IsolatedTestModeRequested,
  linghaoPassportV4IsolatedTestOidcProxyUrl,
  projectLinghaoPassportV4IsolatedTestCapability,
  projectLinghaoPassportV4SelectorConflictCapability,
  resolveLinghaoPassportV4RuntimeProfile,
  validateLinghaoPassportV4IsolatedTestConfiguration,
  validateLinghaoPassportV4IsolatedTestHostReceipt,
  validateLinghaoPassportV4IsolatedTestRegistryReceipt,
  type LinghaoPassportV4IsolatedTestConfiguration,
} from "../lib/auth/linghaoPassportV4IsolatedTestContract";
import {
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_AUTHORITY_SOURCE,
  LINGHAO_PASSPORT_V4_WINDOWS_ACL_ARGUMENTS,
  LINGHAO_PASSPORT_V4_WINDOWS_ACL_ENCODED_COMMAND,
  LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_STDOUT_BYTES,
  LINGHAO_PASSPORT_V4_WINDOWS_ACL_TARGET_ENV,
  LINGHAO_PASSPORT_V4_WINDOWS_POWERSHELL_EXECUTABLE,
  assertLinghaoPassportV4WindowsProtectedEntry,
  createLinghaoPassportV4WindowsAclInspector,
  loadLinghaoPassportV4IsolatedTestMaterials,
  type LinghaoPassportV4IsolatedTestLoadResult,
  type LinghaoPassportV4IsolatedTestMaterials,
  type LinghaoPassportV4WindowsAclProcessRequest,
  type LinghaoPassportV4WindowsAclProcessResult,
  type LinghaoPassportV4WindowsAclProcessRunner,
  type LinghaoPassportV4WindowsProtectedEntry,
  type LinghaoPassportV4WindowsProtectedReader,
} from "../lib/auth/linghaoPassportV4IsolatedTestLoader";
import {
  LINGHAO_PASSPORT_V4_PRODUCTION_MODE,
  LINGHAO_PASSPORT_V4_PRODUCTION_MODE_ENV,
  LINGHAO_PASSPORT_V4_PRODUCTION_REGISTRATION,
  LINGHAO_PASSPORT_V4_PRODUCTION_REGISTRATION_SHA256,
  linghaoPassportV4ProductionModeRequested,
  validateLinghaoPassportV4ProductionConfiguration,
} from "../lib/auth/linghaoPassportV4ProductionContract";
import {
  LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK,
  LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID,
  LINGHAO_PASSPORT_V4_PRODUCTION_ISSUER,
  LINGHAO_PASSPORT_V4_PRODUCTION_ORIGIN,
  LINGHAO_PASSPORT_V4_PRODUCTION_POST_LOGOUT,
} from "../lib/auth/linghaoPassportV4ProductionPublic";
import {
  LINGHAO_PASSPORT_V4_FAMILY_COOKIE,
  LINGHAO_PASSPORT_V4_PRODUCT_SESSION_COOKIE,
  LINGHAO_PASSPORT_V4_TRANSACTION_COOKIE,
} from "../lib/auth/linghaoPassportV4ProductionCookies";
import {
  LinghaoPassportV4ProductionServer,
  type LinghaoPassportV4ServerRegistration,
} from "../lib/auth/linghaoPassportV4ProductionServer";
import {
  fetchLinghaoPassportV4IsolatedTestOidc,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_INGRESS_RATE_BUCKET,
  withLinghaoPassportV4IsolatedTestIngress,
  type LinghaoPassportV4IsolatedTestOidcDiagnostic,
} from "../lib/auth/linghaoPassportV4Boundary";
import type {
  LinghaoPassportV4BeginLogoutResult,
  LinghaoPassportV4CommitCallbackInput,
  LinghaoPassportV4CommitCallbackResult,
  LinghaoPassportV4CommitRefreshResult,
  LinghaoPassportV4ConsumeCallbackResult,
  LinghaoPassportV4DurableAuthority,
  LinghaoPassportV4LogoutInspection,
  LinghaoPassportV4LogoutResult,
  LinghaoPassportV4ReserveStartInput,
  LinghaoPassportV4ReserveStartResult,
  LinghaoPassportV4RevocationWork,
  LinghaoPassportV4SessionRead,
} from "../lib/auth/linghaoPassportV4DurableAuthority";
import type { LinghaoPassportV4Fetch } from "../lib/auth/linghaoPassportV4Oidc";

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);
const CLIENT_SECRET = "isolated-test-passport-client-secret-0123456789";
const STATE_SEAL_KEY = Buffer.alloc(32, 11);
const ENCODED_STATE_SEAL_KEY = STATE_SEAL_KEY.toString("base64url");
const RECIPIENT_SID = "S-1-5-21-1234567890-1234567890-1234567890-1001";
const OTHER_SID = "S-1-5-21-1234567890-1234567890-1234567890-1002";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "isolated-test-signing-key-1";

const ISOLATED_ENVIRONMENT = Object.freeze({
  NODE_ENV: "development",
  [LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE_ENV]:
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE,
  [LINGHAO_PASSPORT_V4_ISOLATED_TEST_CONFIG_FILE_ENV]:
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile,
  [LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_PROXY_URL_ENV]:
    "http://127.0.0.1:10808",
  AISTORY_LINGHAO_PASSPORT_V4_AUTH_REPOSITORY: "supabase",
  AISTORY_LINGHAO_PASSPORT_V4_AUTH_DATABASE_GATE_VERSION: "20261119120000",
});

const PRODUCTION_ENVIRONMENT = Object.freeze({
  NODE_ENV: "production",
  [LINGHAO_PASSPORT_V4_PRODUCTION_MODE_ENV]:
    LINGHAO_PASSPORT_V4_PRODUCTION_MODE,
  AISTORY_LINGHAO_PASSPORT_V4_AUTH_REPOSITORY: "supabase",
  AISTORY_LINGHAO_PASSPORT_V4_AUTH_DATABASE_GATE_VERSION: "20261119120000",
});

function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

function expectBlocker(operation: () => unknown, blocker: string): void {
  assert.throws(operation, (error: unknown) => {
    assert.ok(
      error instanceof LinghaoPassportV4IsolatedTestError,
      `expected typed blocker, saw ${String(error)}`,
    );
    assert.equal(error.blocker, blocker);
    assert.doesNotMatch(error.message, /secret|C:\\|S-1-5-21/);
    return true;
  });
}

function assertRejected(operation: () => unknown, pattern: RegExp): void {
  assert.throws(operation, pattern);
}

// ---------------------------------------------------------------------------
// 1. Exact public tuple
// ---------------------------------------------------------------------------
{
  const registration = LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION;
  assert.equal(registration.publicOrigin, "https://localhost:4312");
  assert.equal(
    registration.redirectUri,
    "https://localhost:4312/api/auth/linghao-passport-v4/callback",
  );
  assert.equal(
    registration.postLogoutRedirectUri,
    "https://localhost:4312/auth/linghao-passport-v4",
  );
  assert.equal(
    registration.clientId,
    "aistory-isolated-test-passport-v4-web",
  );
  assert.equal(registration.issuer, "https://passport.hibcglobal.com");
  assert.equal(registration.clientType, "confidential_web");
  assert.equal(registration.responseType, "code");
  assert.equal(registration.pkceMethod, "S256");
  assert.equal(registration.tokenEndpointAuthMethod, "client_secret_basic");
  assert.equal(registration.idTokenSigningAlgorithm, "RS256");
  assert.deepEqual(registration.scopes, ["openid", "profile", "email"]);
  assert.equal(registration.idTokenAudience, registration.clientId);
  assert.equal(registration.accessResource, null);
  for (const effect of Object.values(registration.effects)) {
    assert.equal(effect, "none");
  }
  assert.equal(
    registration.credentialReference.referenceId,
    "ref_aistory_linghao_passport_v4_isolated_test_v1",
  );
  assert.match(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION_SHA256,
    /^[a-f0-9]{64}$/,
  );
  assert.notEqual(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION_SHA256,
    LINGHAO_PASSPORT_V4_PRODUCTION_REGISTRATION_SHA256,
  );
  assert.equal(
    LINGHAO_PASSPORT_V4_PRODUCTION_REGISTRATION_SHA256,
    "7d97d64ac570d66e996e89033ad5061fbed3330cf026d70201bbf0cbfd13bd05",
    "production-v1 registration fingerprint must stay byte-for-byte frozen",
  );
  const projected = JSON.stringify(registration);
  assert.doesNotMatch(projected, /play\.hibcglobal\.com/);
  assert.doesNotMatch(projected, /aistory-production-passport-v4-web/);
  assert.equal(LINGHAO_PASSPORT_V4_ISOLATED_TEST_AUTHORITY_SOURCE, "supabase_durable_rpc");
  assert.equal(LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN, "https://localhost:4312");
  assert.equal(LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER, "https://passport.hibcglobal.com");
  assert.equal(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
    "aistory-isolated-test-passport-v4-web",
  );
  assert.equal(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
    "https://localhost:4312/api/auth/linghao-passport-v4/callback",
  );
  assert.equal(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_POST_LOGOUT,
    "https://localhost:4312/auth/linghao-passport-v4",
  );
  assert.deepEqual([...LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES], [
    "openid",
    "profile",
    "email",
  ]);
}

// ---------------------------------------------------------------------------
// 2. Default-off selector and mutually exclusive profiles
// ---------------------------------------------------------------------------
{
  assert.deepEqual(resolveLinghaoPassportV4RuntimeProfile({}, "win32"), {
    kind: "none",
  });
  assert.deepEqual(resolveLinghaoPassportV4RuntimeProfile({}, "linux"), {
    kind: "none",
  });
  assert.equal(linghaoPassportV4IsolatedTestModeRequested({}, "win32"), false);
  assert.equal(
    linghaoPassportV4IsolatedTestModeRequested(ISOLATED_ENVIRONMENT, "win32"),
    true,
  );
  assert.equal(
    linghaoPassportV4IsolatedTestModeRequested(ISOLATED_ENVIRONMENT, "linux"),
    false,
  );
  assert.deepEqual(
    resolveLinghaoPassportV4RuntimeProfile(ISOLATED_ENVIRONMENT, "win32"),
    { kind: "isolated_test" },
  );
  assert.equal(
    linghaoPassportV4IsolatedTestModeRequested(
      {
        ...ISOLATED_ENVIRONMENT,
        [LINGHAO_PASSPORT_V4_ISOLATED_TEST_MODE_ENV]: "enabled",
      },
      "win32",
    ),
    false,
  );
  // Wrong platform must never fall through to the legacy local authority.
  assert.deepEqual(
    resolveLinghaoPassportV4RuntimeProfile(ISOLATED_ENVIRONMENT, "linux"),
    {
      kind: "isolated_test_blocked",
      blocker: "posture_not_isolated_windows_development",
    },
  );
  // Development-only selection: the real host is the Next.js dev server.
  assert.equal(
    linghaoPassportV4IsolatedTestModeRequested(
      { ...ISOLATED_ENVIRONMENT, NODE_ENV: "development" },
      "win32",
    ),
    true,
  );
  // Production can never select the test profile, and never the legacy server.
  assert.equal(
    linghaoPassportV4IsolatedTestModeRequested(
      { ...ISOLATED_ENVIRONMENT, NODE_ENV: "production" },
      "win32",
    ),
    false,
  );
  assert.deepEqual(
    resolveLinghaoPassportV4RuntimeProfile(
      { ...ISOLATED_ENVIRONMENT, NODE_ENV: "production" },
      "win32",
    ),
    {
      kind: "isolated_test_blocked",
      blocker: "posture_not_isolated_windows_development",
    },
  );
  assert.equal(
    resolveLinghaoPassportV4RuntimeProfile(
      { ...ISOLATED_ENVIRONMENT, NODE_ENV: undefined },
      "win32",
    ).kind,
    "isolated_test_blocked",
  );
  assert.equal(
    resolveLinghaoPassportV4RuntimeProfile(
      { ...ISOLATED_ENVIRONMENT, NODE_ENV: "test" },
      "win32",
    ).kind,
    "isolated_test_blocked",
  );
  // Production selector semantics are unchanged (Linux production only).
  assert.deepEqual(
    resolveLinghaoPassportV4RuntimeProfile(PRODUCTION_ENVIRONMENT, "linux"),
    { kind: "production" },
  );
  assert.deepEqual(
    resolveLinghaoPassportV4RuntimeProfile(PRODUCTION_ENVIRONMENT, "win32"),
    { kind: "none" },
  );
  assert.equal(
    linghaoPassportV4ProductionModeRequested(PRODUCTION_ENVIRONMENT, "linux"),
    true,
  );
  // Both exact selectors must be rejected, never merged.
  const both = {
    ...PRODUCTION_ENVIRONMENT,
    ...ISOLATED_ENVIRONMENT,
  };
  assert.deepEqual(resolveLinghaoPassportV4RuntimeProfile(both, "linux"), {
    kind: "selector_conflict",
  });
  assert.deepEqual(resolveLinghaoPassportV4RuntimeProfile(both, "win32"), {
    kind: "selector_conflict",
  });
  // Exact config reference only.
  assert.equal(
    linghaoPassportV4IsolatedTestModeRequested(
      {
        ...ISOLATED_ENVIRONMENT,
        [LINGHAO_PASSPORT_V4_ISOLATED_TEST_CONFIG_FILE_ENV]:
          "C:\\ProgramData\\AIstory\\linghao-passport-v4\\other.json",
      },
      "win32",
    ),
    true,
  );
}

// ---------------------------------------------------------------------------
// 3. Capability projection is default-off and secret-free
// ---------------------------------------------------------------------------
{
  const unavailable = projectLinghaoPassportV4IsolatedTestCapability(
    "selector_not_requested",
  );
  assert.deepEqual(unavailable, {
    enabled: false,
    mode: "isolated-test",
    publicEntry: false,
    blocker: "selector_not_requested",
  });
  assert.deepEqual(projectLinghaoPassportV4IsolatedTestCapability(null), {
    enabled: true,
    mode: "isolated-test",
    publicEntry: true,
  });
  assert.deepEqual(projectLinghaoPassportV4SelectorConflictCapability(), {
    enabled: false,
    mode: "unavailable",
    publicEntry: false,
    blocker: "selector_conflict",
  });
  const forbidden = [
    CLIENT_SECRET,
    ENCODED_STATE_SEAL_KEY,
    RECIPIENT_SID,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.credentialReference
      .referenceId,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION_SHA256,
  ];
  for (const value of forbidden) {
    const serialized: string = JSON.stringify([
      unavailable,
      projectLinghaoPassportV4IsolatedTestCapability(null),
      projectLinghaoPassportV4SelectorConflictCapability(),
    ]);
    assert.equal(serialized.includes(value), false);
  }
}

// ---------------------------------------------------------------------------
// 4. Windows path, entry and ACL posture
// ---------------------------------------------------------------------------
{
  assert.equal(
    assertLinghaoPassportV4WindowsProtectedPath(
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.clientSecretFile,
    ),
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.clientSecretFile,
  );
  for (const hostile of [
    "relative\\client-secret.v1",
    "C:/ProgramData/AIstory/linghao-passport-v4/isolated-test-v1/client-secret.v1",
    "\\\\server\\share\\client-secret.v1",
    "\\\\?\\C:\\ProgramData\\x",
    "C:\\ProgramData\\..\\client-secret.v1",
    "C:\\ProgramData\\dir.\\client-secret.v1",
    "C:\\ProgramData\\dir \\client-secret.v1",
    "C:\\ProgramData\\stream.v1:secret",
    "C:\\",
    "",
  ]) {
    expectBlocker(
      () => assertLinghaoPassportV4WindowsProtectedPath(hostile),
      "protected_material_unavailable",
    );
  }

  const entry: LinghaoPassportV4WindowsProtectedEntry = {
    symbolicLink: false,
    directory: false,
    regularFile: true,
    size: 64,
    device: 1,
    inode: 2,
    modifiedMs: 3,
  };
  assert.doesNotThrow(() =>
    assertLinghaoPassportV4WindowsProtectedEntry(entry, 128),
  );
  for (const hostile of [
    { ...entry, symbolicLink: true },
    { ...entry, directory: true },
    { ...entry, regularFile: false },
    { ...entry, size: 0 },
    { ...entry, size: 129 },
  ]) {
    expectBlocker(
      () => assertLinghaoPassportV4WindowsProtectedEntry(hostile, 128),
      "protected_material_unavailable",
    );
  }

  const ownerOnly = {
    ownerSid: RECIPIENT_SID,
    entries: [{ sid: RECIPIENT_SID, access: "allow" as const, rights: 0x00120089 }],
  };
  assert.equal(
    assertLinghaoPassportV4WindowsProtectedAcl(ownerOnly, RECIPIENT_SID),
    RECIPIENT_SID,
  );
  assert.equal(
    assertLinghaoPassportV4WindowsProtectedAcl(ownerOnly, null),
    RECIPIENT_SID,
  );
  for (const hostile of [
    { ...ownerOnly, ownerSid: OTHER_SID, entries: [{ sid: OTHER_SID, access: "allow", rights: 0x00120089 }] },
    { ...ownerOnly, entries: [{ sid: RECIPIENT_SID, access: "allow", rights: 0x00120089 }, { sid: "S-1-1-0", access: "allow", rights: 0x00120089 }] },
    { ...ownerOnly, entries: [{ sid: RECIPIENT_SID, access: "allow", rights: 0x001f01ff }] },
    { ...ownerOnly, entries: [{ sid: RECIPIENT_SID, access: "deny", rights: 0x00120089 }] },
    { ...ownerOnly, entries: [{ sid: RECIPIENT_SID, access: "allow", rights: 0x00100000 }] },
    { ...ownerOnly, entries: [] },
  ]) {
    expectBlocker(
      () => assertLinghaoPassportV4WindowsProtectedAcl(hostile, RECIPIENT_SID),
      "protected_material_unavailable",
    );
  }
  expectBlocker(
    () => assertLinghaoPassportV4WindowsProtectedAcl(ownerOnly, OTHER_SID),
    "protected_material_unavailable",
  );
  // A typical inherited broad DACL is rejected by the same exact validator.
  expectBlocker(
    () =>
      assertLinghaoPassportV4WindowsProtectedAcl(
        {
          ownerSid: RECIPIENT_SID,
          entries: [
            { sid: RECIPIENT_SID, access: "allow", rights: 0x00120089 },
            { sid: "S-1-5-18", access: "allow", rights: 0x001f01ff },
            { sid: "S-1-5-32-544", access: "allow", rights: 0x001f01ff },
          ],
        },
        RECIPIENT_SID,
      ),
    "protected_material_unavailable",
  );
}

// ---------------------------------------------------------------------------
// 4b. Safe default ACL inspector over the fixed in-box PowerShell
// ---------------------------------------------------------------------------
{
  const target = LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.clientSecretFile;
  const VALID_ACL_JSON = JSON.stringify({
    ownerSid: RECIPIENT_SID,
    entries: [{ sid: RECIPIENT_SID, access: "allow", rights: 0x00120089 }],
  });
  const validResult: LinghaoPassportV4WindowsAclProcessResult = {
    status: 0,
    termination: null,
    stdout: VALID_ACL_JSON,
    stderr: "",
  };

  function runnerReturning(
    result: LinghaoPassportV4WindowsAclProcessResult | Error,
    captured?: LinghaoPassportV4WindowsAclProcessRequest[],
  ): LinghaoPassportV4WindowsAclProcessRunner {
    return async (request) => {
      captured?.push({
        executable: request.executable,
        args: [...request.args],
        environment: { ...request.environment },
        timeoutMs: request.timeoutMs,
        maximumStdoutBytes: request.maximumStdoutBytes,
        maximumStderrBytes: request.maximumStderrBytes,
      });
      if (result instanceof Error) throw result;
      return result;
    };
  }

  async function expectAclBlocker(
    operation: () => Promise<unknown>,
    blocker:
      | "windows_acl_validation_unavailable"
      | "protected_material_unavailable",
  ): Promise<void> {
    await assert.rejects(operation, (error: unknown) => {
      assert.ok(error instanceof LinghaoPassportV4IsolatedTestError);
      assert.equal(error.blocker, blocker);
      assert.doesNotMatch(error.message, /client-secret|C:\\|S-1-5-21/);
      return true;
    });
  }

  // A valid owner-only OS ACL projection parses and passes the exact validator.
  const captured: LinghaoPassportV4WindowsAclProcessRequest[] = [];
  const inspector = createLinghaoPassportV4WindowsAclInspector({
    platform: "win32",
    executableExists: () => true,
    processRunner: runnerReturning(validResult, captured),
  });
  const acl = await inspector(target);
  assert.equal(
    assertLinghaoPassportV4WindowsProtectedAcl(acl, RECIPIENT_SID),
    RECIPIENT_SID,
  );
  assert.equal(acl.ownerSid, RECIPIENT_SID);
  assert.deepEqual(acl.entries, [
    { sid: RECIPIENT_SID, access: "allow", rights: 0x00120089 },
  ]);

  // No shell and no path interpolation: the exact executable and the constant
  // encoded argument vector are used, and the target travels only in the
  // dedicated child environment variable.
  assert.equal(captured.length, 1);
  const request = captured[0]!;
  assert.equal(
    request.executable,
    LINGHAO_PASSPORT_V4_WINDOWS_POWERSHELL_EXECUTABLE,
  );
  assert.equal(
    request.executable,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  assert.deepEqual(
    [...request.args],
    [...LINGHAO_PASSPORT_V4_WINDOWS_ACL_ARGUMENTS],
  );
  assert.ok(request.args.includes("-NoProfile"));
  assert.ok(request.args.includes("-NonInteractive"));
  assert.ok(request.args.includes("-EncodedCommand"));
  for (const argument of request.args) {
    assert.equal(argument.includes(target), false);
    assert.equal(argument.includes("client-secret.v1"), false);
    assert.equal(argument.includes("ProgramData"), false);
  }
  assert.equal(
    request.environment[LINGHAO_PASSPORT_V4_WINDOWS_ACL_TARGET_ENV],
    target,
  );
  for (const [name, value] of Object.entries(request.environment)) {
    if (name === LINGHAO_PASSPORT_V4_WINDOWS_ACL_TARGET_ENV) continue;
    assert.notEqual(value, target);
  }
  assert.ok(request.timeoutMs > 0 && request.timeoutMs <= 30_000);
  assert.equal(
    request.maximumStdoutBytes,
    LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_STDOUT_BYTES,
  );
  const decodedScript = Buffer.from(
    LINGHAO_PASSPORT_V4_WINDOWS_ACL_ENCODED_COMMAND,
    "base64",
  ).toString("utf16le");
  assert.equal(decodedScript.includes(target), false);
  assert.equal(decodedScript.includes("client-secret.v1"), false);
  assert.match(decodedScript, /Get-Acl -LiteralPath \$target/);
  assert.match(
    decodedScript,
    /AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_ACL_TARGET/,
  );
  assert.match(
    decodedScript,
    /Translate\(\[System\.Security\.Principal\.SecurityIdentifier\]\)/,
  );
  assert.doesNotMatch(decodedScript, /icacls/i);
  assert.doesNotMatch(decodedScript, /Get-Content/i);
  // The default runner is a shell:false spawn of the exact executable.
  const loaderSource = await readFile(
    "lib/auth/linghaoPassportV4IsolatedTestLoader.ts",
    "utf8",
  );
  assert.match(loaderSource, /shell: false/);
  assert.match(loaderSource, /execFile\(/);
  assert.match(loaderSource, /windowsHide: true/);
  assert.match(
    loaderSource,
    /C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1\.0\\\\powershell\.exe/,
  );

  // Non-Windows and a missing fixed executable fail closed.
  await expectAclBlocker(
    () =>
      createLinghaoPassportV4WindowsAclInspector({
        platform: "linux",
        executableExists: () => true,
        processRunner: runnerReturning(validResult),
      })(target),
    "windows_acl_validation_unavailable",
  );
  await expectAclBlocker(
    () =>
      createLinghaoPassportV4WindowsAclInspector({
        platform: "win32",
        executableExists: () => false,
        processRunner: runnerReturning(validResult),
      })(target),
    "windows_acl_validation_unavailable",
  );

  // Malformed, oversized, timeout, nonzero-exit, stderr and multi-output
  // subprocess results are rejected.
  const hostileResults: LinghaoPassportV4WindowsAclProcessResult[] = [
    { status: 1, termination: null, stdout: "", stderr: "" },
    { status: null, termination: "timeout", stdout: "", stderr: "" },
    { status: null, termination: "output_limit", stdout: "", stderr: "" },
    { status: null, termination: "spawn_failed", stdout: "", stderr: "" },
    { status: 0, termination: null, stdout: VALID_ACL_JSON, stderr: "warning" },
    { status: 0, termination: null, stdout: `warning\r\n${VALID_ACL_JSON}`, stderr: "" },
    { status: 0, termination: null, stdout: `${VALID_ACL_JSON}\r\n${VALID_ACL_JSON}`, stderr: "" },
    { status: 0, termination: null, stdout: "{not-json", stderr: "" },
    { status: 0, termination: null, stdout: "", stderr: "" },
    { status: 0, termination: null, stdout: " ".repeat(8), stderr: "" },
    { status: 0, termination: null, stdout: "[]", stderr: "" },
    {
      status: 0,
      termination: null,
      stdout: JSON.stringify({ ownerSid: RECIPIENT_SID }),
      stderr: "",
    },
    {
      status: 0,
      termination: null,
      stdout: JSON.stringify({ ...JSON.parse(VALID_ACL_JSON), extra: true }),
      stderr: "",
    },
    {
      status: 0,
      termination: null,
      stdout: JSON.stringify({
        ownerSid: RECIPIENT_SID,
        entries: [
          { sid: RECIPIENT_SID, access: "allow", rights: 0x00120089, inherited: true },
        ],
      }),
      stderr: "",
    },
    {
      status: 0,
      termination: null,
      stdout: JSON.stringify({
        ownerSid: RECIPIENT_SID,
        entries: [{ sid: RECIPIENT_SID, access: "allow", rights: "0x1" }],
      }),
      stderr: "",
    },
    {
      status: 0,
      termination: null,
      stdout: "x".repeat(LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_STDOUT_BYTES + 1),
      stderr: "",
    },
  ];
  for (const hostile of hostileResults) {
    await expectAclBlocker(
      () =>
        createLinghaoPassportV4WindowsAclInspector({
          platform: "win32",
          executableExists: () => true,
          processRunner: runnerReturning(hostile),
        })(target),
      "windows_acl_validation_unavailable",
    );
  }
  // A thrown runner failure is a typed blocker, not a leaked error.
  await expectAclBlocker(
    () =>
      createLinghaoPassportV4WindowsAclInspector({
        platform: "win32",
        executableExists: () => true,
        processRunner: runnerReturning(new Error("synthetic spawn failure")),
      })(target),
    "windows_acl_validation_unavailable",
  );

  // Inherited/broad, deny, write and any SID other than the owner are rejected
  // by the existing exact validator even through the inspector.
  for (const hostileProjection of [
    {
      ownerSid: RECIPIENT_SID,
      entries: [
        { sid: RECIPIENT_SID, access: "allow", rights: 0x00120089 },
        { sid: "S-1-5-18", access: "allow", rights: 0x001f01ff },
      ],
    },
    {
      ownerSid: RECIPIENT_SID,
      entries: [{ sid: "S-1-5-32-544", access: "allow", rights: 0x00120089 }],
    },
    {
      ownerSid: RECIPIENT_SID,
      entries: [{ sid: RECIPIENT_SID, access: "deny", rights: 0x00120089 }],
    },
    {
      ownerSid: RECIPIENT_SID,
      entries: [{ sid: RECIPIENT_SID, access: "allow", rights: 0x001f01ff }],
    },
    {
      ownerSid: RECIPIENT_SID,
      entries: [{ sid: RECIPIENT_SID, access: "allow", rights: 0x00100000 }],
    },
    { ownerSid: RECIPIENT_SID, entries: [] },
  ]) {
    await expectAclBlocker(
      () =>
        createLinghaoPassportV4WindowsAclInspector({
          platform: "win32",
          executableExists: () => true,
          processRunner: runnerReturning({
            status: 0,
            termination: null,
            stdout: JSON.stringify(hostileProjection),
            stderr: "",
          }),
        })(target),
      "protected_material_unavailable",
    );
  }

  // The path validator runs before any spawn.
  let spawnCalls = 0;
  const neverSpawn = createLinghaoPassportV4WindowsAclInspector({
    platform: "win32",
    executableExists: () => true,
    processRunner: async () => {
      spawnCalls += 1;
      return validResult;
    },
  });
  await expectAclBlocker(
    () => neverSpawn("relative\\client-secret.v1"),
    "protected_material_unavailable",
  );
  assert.equal(spawnCalls, 0);
}

// ---------------------------------------------------------------------------
// 5. Protected config and receipt validators
// ---------------------------------------------------------------------------
const registryReceipt = () => ({
  schema: "aistory.linghao-passport-v4-isolated-test-registry-receipt.v1",
  registrationSha256: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION_SHA256,
  issuer: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.issuer,
  clientId: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.clientId,
  redirectUri: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.redirectUri,
  postLogoutRedirectUri:
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.postLogoutRedirectUri,
  tokenEndpointAuthMethod: "client_secret_basic",
  idTokenSigningAlgorithm: "RS256",
  scopes: ["openid", "profile", "email"],
  registered: true,
  issuerLiveVerified: true,
  discoveryIssuerVerified: true,
  jwksVerified: true,
  wrongRedirectRejected: true,
  wrongLogoutRedirectRejected: true,
});
const REGISTRY_BYTES = Buffer.from(JSON.stringify(registryReceipt()), "utf8");
const REGISTRY_SHA256 = sha256(REGISTRY_BYTES);

function configuration(
  overrides: Record<string, unknown> = {},
): LinghaoPassportV4IsolatedTestConfiguration & Record<string, unknown> {
  return {
    schema: "aistory.linghao-passport-v4-isolated-test-config.v1",
    registrationSha256: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION_SHA256,
    secretRef:
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.credentialReference
        .referenceId,
    secretFile: LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.clientSecretFile,
    stateSealKeyRef: LINGHAO_PASSPORT_V4_ISOLATED_TEST_STATE_SEAL_KEY_REF,
    stateSealKeyFile: LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.stateSealKeyFile,
    registryReceiptFile:
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.registryReceiptFile,
    registryReceiptSha256: REGISTRY_SHA256,
    hostReceiptFile: LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.hostReceiptFile,
    hostReceiptSha256: HASH_A,
    stateDirectory: LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.stateDirectory,
    recipientSid: RECIPIENT_SID,
    proxyRequestOrigin: LINGHAO_PASSPORT_V4_ISOLATED_TEST_PROXY_ORIGIN,
    authRepository: "supabase",
    authDatabaseGateVersion: "20261119120000",
    ingressRateBucketHeader: "x-aistory-passport-rate-bucket",
    ...overrides,
  };
}

function hostReceipt(source: Record<string, unknown>) {
  return {
    schema: "aistory.linghao-passport-v4-isolated-test-host-acceptance.v1",
    registrationSha256: source.registrationSha256,
    registryReceiptSha256: source.registryReceiptSha256,
    secretRef: source.secretRef,
    secretFile: source.secretFile,
    stateSealKeyRef: source.stateSealKeyRef,
    stateSealKeyFile: source.stateSealKeyFile,
    registryReceiptFile: source.registryReceiptFile,
    hostReceiptFile: source.hostReceiptFile,
    stateDirectory: source.stateDirectory,
    recipientSid: source.recipientSid,
    proxyRequestOrigin: source.proxyRequestOrigin,
    authRepository: source.authRepository,
    authDatabaseGateVersion: source.authDatabaseGateVersion,
    ingressRateBucketHeader: source.ingressRateBucketHeader,
    distinctSecretDelivered: true,
    clientAndStateKeysDistinctVerified: true,
    recipientAclVerified: true,
    reparsePointRejectedVerified: true,
    sizeBoundVerified: true,
    stateDirectoryAclVerified: true,
    databasePostureVerified: true,
    restartPersistenceVerified: true,
    ingressRedactionVerified: true,
    startRateLimitVerified: true,
    forwardedHeaderScrubbingVerified: true,
    noLegacyAuthorityVerified: true,
    noLegacyMigrationVerified: true,
  };
}

const HOST_BYTES = Buffer.from(JSON.stringify(hostReceipt(configuration())), "utf8");
const HOST_SHA256 = sha256(HOST_BYTES);
const ACCEPTED_CONFIGURATION = configuration({ hostReceiptSha256: HOST_SHA256 });

{
  const accepted = validateLinghaoPassportV4IsolatedTestConfiguration(
    ACCEPTED_CONFIGURATION,
  );
  validateLinghaoPassportV4IsolatedTestRegistryReceipt(registryReceipt());
  validateLinghaoPassportV4IsolatedTestHostReceipt(
    hostReceipt(ACCEPTED_CONFIGURATION),
    accepted,
  );
  for (const mutation of [
    { registrationSha256: HASH_B },
    { secretRef: "ref_aistory_linghao_passport_v4_production_v1" },
    {
      secretFile:
        "C:\\ProgramData\\AIstory\\linghao-passport-v4\\production\\client-secret.v1",
    },
    { stateSealKeyRef: "ref_aistory_linghao_passport_v4_state_seal_v1" },
    { stateSealKeyFile: LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile },
    {
      registryReceiptFile:
        "C:\\ProgramData\\AIstory\\linghao-passport-v4\\production\\registry-receipt.json",
    },
    { stateDirectory: "C:\\ProgramData\\AIstory\\state" },
    { recipientSid: "S-1-1-0" },
    { recipientSid: "not-a-sid" },
    { proxyRequestOrigin: "https://play.hibcglobal.com" },
    { proxyRequestOrigin: "https://localhost:4312" },
    { proxyRequestOrigin: "http://localhost:4312" },
    { authDatabaseGateVersion: "20260811193000" },
    { authRepository: "file" },
    { extra: true },
  ]) {
    expectBlocker(
      () =>
        validateLinghaoPassportV4IsolatedTestConfiguration({
          ...ACCEPTED_CONFIGURATION,
          ...mutation,
        }),
      "protected_material_unavailable",
    );
  }
  const getter = { ...ACCEPTED_CONFIGURATION } as Record<string, unknown>;
  Object.defineProperty(getter, "secretFile", {
    enumerable: true,
    get() {
      throw new Error("getter must not run");
    },
  });
  expectBlocker(
    () => validateLinghaoPassportV4IsolatedTestConfiguration(getter),
    "protected_material_unavailable",
  );
  // Production registration values never satisfy the test profile receipt.
  expectBlocker(
    () =>
      validateLinghaoPassportV4IsolatedTestRegistryReceipt({
        ...registryReceipt(),
        clientId: LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID,
      }),
    "protected_material_unavailable",
  );
  expectBlocker(
    () =>
      validateLinghaoPassportV4IsolatedTestRegistryReceipt({
        ...registryReceipt(),
        registrationSha256: LINGHAO_PASSPORT_V4_PRODUCTION_REGISTRATION_SHA256,
      }),
    "protected_material_unavailable",
  );
  expectBlocker(
    () =>
      validateLinghaoPassportV4IsolatedTestRegistryReceipt({
        ...registryReceipt(),
        issuerLiveVerified: false,
      }),
    "protected_material_unavailable",
  );
  expectBlocker(
    () =>
      validateLinghaoPassportV4IsolatedTestRegistryReceipt({
        ...registryReceipt(),
        scopes: ["openid", "profile", "email", "offline_access"],
      }),
    "protected_material_unavailable",
  );
  for (const key of [
    "recipientAclVerified",
    "reparsePointRejectedVerified",
    "sizeBoundVerified",
    "stateDirectoryAclVerified",
    "databasePostureVerified",
    "noLegacyAuthorityVerified",
    "noLegacyMigrationVerified",
  ]) {
    expectBlocker(
      () =>
        validateLinghaoPassportV4IsolatedTestHostReceipt(
          { ...hostReceipt(ACCEPTED_CONFIGURATION), [key]: false },
          accepted,
        ),
      "protected_material_unavailable",
    );
  }
  expectBlocker(
    () =>
      validateLinghaoPassportV4IsolatedTestHostReceipt(
        {
          ...hostReceipt(ACCEPTED_CONFIGURATION),
          recipientSid: OTHER_SID,
        },
        accepted,
      ),
    "protected_material_unavailable",
  );
  expectBlocker(
    () =>
      validateLinghaoPassportV4IsolatedTestHostReceipt(
        {
          ...hostReceipt(ACCEPTED_CONFIGURATION),
          authDatabaseGateVersion: "20260811193000",
        },
        accepted,
      ),
    "protected_material_unavailable",
  );
}

// ---------------------------------------------------------------------------
// 6. Loader pipeline: fail closed and then a synthetic exact success
// ---------------------------------------------------------------------------
type MaterialRow = Readonly<{ bytes: Buffer; ownerSid: string }>;

class FakeMaterialStore implements LinghaoPassportV4WindowsProtectedReader {
  readonly rows = new Map<string, MaterialRow>();
  readonly readLog: string[] = [];
  readonly directoryLog: string[] = [];

  put(file: string, bytes: string | Buffer, ownerSid = RECIPIENT_SID): void {
    this.rows.set(file, {
      bytes: Buffer.from(bytes),
      ownerSid,
    });
  }

  async read(
    file: string,
    maximumBytes: number,
    expectedOwnerSid: string | null,
  ): Promise<Readonly<{ bytes: Buffer; ownerSid: string }>> {
    this.readLog.push(file);
    const row = this.rows.get(file);
    if (!row) throw new Error("synthetic material missing");
    if (row.bytes.byteLength > maximumBytes) {
      throw new Error("synthetic material exceeds bound");
    }
    if (expectedOwnerSid !== null && row.ownerSid !== expectedOwnerSid) {
      throw new Error("synthetic owner mismatch");
    }
    return { bytes: Buffer.from(row.bytes), ownerSid: row.ownerSid };
  }

  async assertDirectory(directory: string): Promise<void> {
    this.directoryLog.push(directory);
  }
}

type Transaction = {
  input: LinghaoPassportV4ReserveStartInput;
  status: "pending" | "consumed" | "completed" | "terminal";
};
type SessionRow = {
  familyHash: string;
  sessionHash: string;
  principalKey: string;
  authenticatedAtMs: number;
  expiresAtMs: number;
  idTokenHintEnvelope: string | null;
  active: boolean;
};
type LogoutRow = { stateHash: string; consumed: boolean; confirmed: boolean };
type RevocationRow = Extract<LinghaoPassportV4RevocationWork, { status: "claimed" }>;

class RecordingAuthority implements LinghaoPassportV4DurableAuthority {
  readonly transactions = new Map<string, Transaction>();
  readonly sessions = new Map<string, SessionRow>();
  readonly logoutResults = new Map<string, LogoutRow>();
  readonly revocations: RevocationRow[] = [];
  readyCalls = 0;
  revokeCalls = 0;

  async assertReady(): Promise<void> {
    this.readyCalls += 1;
  }
  async reserveStart(
    input: LinghaoPassportV4ReserveStartInput,
  ): Promise<LinghaoPassportV4ReserveStartResult> {
    this.transactions.set(input.transactionHash, { input, status: "pending" });
    return { status: "reserved", expiresAtMs: NOW + 600_000 };
  }
  async cancelStart(transactionHash: string): Promise<void> {
    const row = this.transactions.get(transactionHash);
    if (row) row.status = "terminal";
  }
  async consumeCallback(
    transactionHash: string,
    stateHash: string,
  ): Promise<LinghaoPassportV4ConsumeCallbackResult> {
    const row = this.transactions.get(transactionHash);
    if (!row) return { status: "rejected", reason: "missing" };
    if (row.input.stateHash !== stateHash) {
      row.status = "terminal";
      return { status: "rejected", reason: "state_mismatch" };
    }
    if (row.status !== "pending") return { status: "rejected", reason: "terminal" };
    row.status = "consumed";
    return {
      status: "accepted",
      familyHash: row.input.familyHash,
      transactionHash,
      nonceHash: row.input.nonceHash,
      verifierEnvelope: row.input.verifierEnvelope,
    };
  }
  async commitCallback(
    input: LinghaoPassportV4CommitCallbackInput,
  ): Promise<LinghaoPassportV4CommitCallbackResult> {
    const row = this.transactions.get(input.transactionHash);
    if (!row || row.input.familyHash !== input.familyHash || row.status !== "consumed") {
      return { status: "rejected" };
    }
    row.status = "completed";
    this.sessions.set(input.sessionHash, {
      familyHash: input.familyHash,
      sessionHash: input.sessionHash,
      principalKey: input.principalKey,
      authenticatedAtMs: NOW,
      expiresAtMs: input.providerExpiresAtMs,
      idTokenHintEnvelope: input.idTokenHintEnvelope,
      active: true,
    });
    this.revocations.push({
      status: "claimed",
      outboxHash: input.accessTokenFingerprint,
      tokenContextHash: input.accessTokenFingerprint,
      tokenKind: "access_token",
      tokenEnvelope: input.accessTokenEnvelope,
    });
    return {
      status: "committed",
      sessionResultEnvelope: input.sessionResultEnvelope,
      absoluteExpiresAtMs: input.providerExpiresAtMs,
    };
  }
  async readSession(sessionHash: string): Promise<LinghaoPassportV4SessionRead> {
    const row = this.sessions.get(sessionHash);
    if (!row?.active || row.expiresAtMs <= NOW) return { status: "invalid" };
    return {
      status: "authenticated",
      principalKey: row.principalKey,
      familyHash: row.familyHash,
      sessionHash: row.sessionHash,
      generation: 1,
      authenticatedAtMs: row.authenticatedAtMs,
      expiresAtMs: row.expiresAtMs,
    };
  }
  async beginRefresh() {
    return { status: "rejected" } as const;
  }
  async commitRefresh(): Promise<LinghaoPassportV4CommitRefreshResult> {
    return { status: "rejected" };
  }
  async failRefresh(): Promise<void> {}
  async beginLogout(input: {
    familyHash: string;
    sessionHash: string;
    receiptHash: string;
    stateHash: string;
    upstreamReturnExpected: boolean;
  }): Promise<LinghaoPassportV4BeginLogoutResult> {
    const session = this.sessions.get(input.sessionHash);
    if (!session?.active || session.familyHash !== input.familyHash) {
      return {
        status: "missing",
        localLoggedOut: true,
        revocationPending: false,
        idTokenHintEnvelope: null,
      };
    }
    session.active = false;
    this.logoutResults.set(input.receiptHash, {
      stateHash: input.stateHash,
      consumed: false,
      confirmed: true,
    });
    return {
      status: "revoked",
      localLoggedOut: true,
      revocationPending: false,
      resultExpiresAtMs: NOW + 600_000,
      idTokenHintEnvelope: session.idTokenHintEnvelope,
    };
  }
  async claimRevocation(): Promise<LinghaoPassportV4RevocationWork> {
    return this.revocations.shift() ?? { status: "empty" };
  }
  async completeRevocation(): Promise<void> {
    this.revokeCalls += 1;
  }
  async inspectLogoutResult(
    receiptHash: string,
  ): Promise<LinghaoPassportV4LogoutInspection> {
    const row = this.logoutResults.get(receiptHash);
    return row && !row.consumed
      ? { status: "ready", revocationConfirmed: row.confirmed }
      : { status: "invalid" };
  }
  async consumeLogoutResult(
    receiptHash: string,
    stateHash: string,
    upstreamReturnConfirmed: boolean,
  ): Promise<LinghaoPassportV4LogoutResult> {
    const row = this.logoutResults.get(receiptHash);
    if (!row || row.consumed || row.stateHash !== stateHash) {
      if (row) row.consumed = true;
      return { status: "invalid" };
    }
    row.consumed = true;
    return {
      status: "consumed",
      localLoggedOut: true,
      revocationConfirmed: row.confirmed,
      upstreamReturnConfirmed,
    };
  }
}

{
  assert.equal(
    linghaoPassportV4IsolatedTestOidcProxyUrl(ISOLATED_ENVIRONMENT),
    "http://127.0.0.1:10808",
  );
  for (const invalid of [
    undefined,
    "",
    "https://127.0.0.1:10808",
    "http://localhost:10808",
    "http://127.0.0.2:10808",
    "http://user@127.0.0.1:10808",
    "http://127.0.0.1:10808/path",
    "http://127.0.0.1:10808?query=1",
    "http://127.0.0.1:10808#fragment",
    "http://127.0.0.1",
    "http://127.0.0.1:0",
  ]) {
    assert.equal(
      linghaoPassportV4IsolatedTestOidcProxyUrl({
        [LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_PROXY_URL_ENV]: invalid,
      }),
      null,
    );
  }

  // Default off: no selector must not even open the protected store.
  const idleStore = new FakeMaterialStore();
  assert.deepEqual(
    await loadLinghaoPassportV4IsolatedTestMaterials({
      environment: {},
      platform: "win32",
      reader: idleStore,
      authorityFactory: () => new RecordingAuthority(),
    }),
    { status: "unavailable", blocker: "selector_not_requested" },
  );
  assert.equal(idleStore.readLog.length, 0);

  assert.deepEqual(
    await loadLinghaoPassportV4IsolatedTestMaterials({
      environment: {
        ...ISOLATED_ENVIRONMENT,
        [LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_PROXY_URL_ENV]: undefined,
      },
      platform: "win32",
      reader: idleStore,
      authorityFactory: () => new RecordingAuthority(),
    }),
    { status: "unavailable", blocker: "oidc_proxy_unavailable" },
  );
  assert.equal(idleStore.readLog.length, 0);

  // Wrong platform: blocked, no read, no legacy authority.
  assert.deepEqual(
    await loadLinghaoPassportV4IsolatedTestMaterials({
      environment: ISOLATED_ENVIRONMENT,
      platform: "linux",
      reader: idleStore,
      authorityFactory: () => new RecordingAuthority(),
    }),
    { status: "unavailable", blocker: "selector_not_requested" },
  );
  assert.equal(idleStore.readLog.length, 0);

  // Wrong (non-exact) config reference.
  assert.deepEqual(
    await loadLinghaoPassportV4IsolatedTestMaterials({
      environment: {
        ...ISOLATED_ENVIRONMENT,
        [LINGHAO_PASSPORT_V4_ISOLATED_TEST_CONFIG_FILE_ENV]:
          "C:\\ProgramData\\AIstory\\linghao-passport-v4\\other.json",
      },
      platform: "win32",
      reader: idleStore,
      authorityFactory: () => new RecordingAuthority(),
    }),
    { status: "unavailable", blocker: "protected_config_reference_invalid" },
  );
  assert.equal(idleStore.readLog.length, 0);

  // Real default inspector wiring: a subprocess anomaly keeps the profile
  // unavailable with the typed blocker. The injected fake runner means no real
  // ACL read or machine mutation occurs, and no secret is read.
  let aclSpawnAttempts = 0;
  assert.deepEqual(
    await loadLinghaoPassportV4IsolatedTestMaterials({
      environment: ISOLATED_ENVIRONMENT,
      platform: "win32",
      processRunner: async () => {
        aclSpawnAttempts += 1;
        return {
          status: null,
          termination: "spawn_failed",
          stdout: "",
          stderr: "",
        };
      },
      authorityFactory: () => new RecordingAuthority(),
    }),
    { status: "unavailable", blocker: "windows_acl_validation_unavailable" },
  );
  // On a Windows host the fixed executable exists and the runner is reached; on
  // any other host the missing-executable guard fires first. Both fail closed.
  assert.ok(aclSpawnAttempts <= 1);
}

function seededStore(configurationValue: Record<string, unknown>): FakeMaterialStore {
  const store = new FakeMaterialStore();
  store.put(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile,
    JSON.stringify(configurationValue),
  );
  store.put(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.registryReceiptFile,
    REGISTRY_BYTES,
  );
  store.put(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.hostReceiptFile,
    Buffer.from(JSON.stringify(hostReceipt(configurationValue)), "utf8"),
  );
  store.put(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.clientSecretFile,
    CLIENT_SECRET,
  );
  store.put(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.stateSealKeyFile,
    ENCODED_STATE_SEAL_KEY,
  );
  return store;
}

{
  // Missing Supabase gate: fail closed before any authority or secret read.
  const gateStore = seededStore({
    ...ACCEPTED_CONFIGURATION,
    hostReceiptSha256: HOST_SHA256,
  });
  const authorityFactory = () => new RecordingAuthority();
  const gateEnvironment = { ...ISOLATED_ENVIRONMENT };
  delete (gateEnvironment as Record<string, string | undefined>)
    .AISTORY_LINGHAO_PASSPORT_V4_AUTH_DATABASE_GATE_VERSION;
  const result = await loadLinghaoPassportV4IsolatedTestMaterials({
    environment: gateEnvironment,
    platform: "win32",
    reader: gateStore,
    authorityFactory,
  });
  assert.deepEqual(result, {
    status: "unavailable",
    blocker: "database_gate_unavailable",
  });
  assert.equal(
    gateStore.readLog.includes(
      LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.clientSecretFile,
    ),
    false,
  );

  // Registry hash mismatch.
  const mismatched = seededStore({
    ...ACCEPTED_CONFIGURATION,
    hostReceiptSha256: HOST_SHA256,
    registryReceiptSha256: HASH_B,
  });
  assert.deepEqual(
    await loadLinghaoPassportV4IsolatedTestMaterials({
      environment: ISOLATED_ENVIRONMENT,
      platform: "win32",
      reader: mismatched,
      authorityFactory,
    }),
    { status: "unavailable", blocker: "protected_material_unavailable" },
  );

  // Config recipient SID must match the config file owner SID trust anchor.
  const ownerMismatch = new FakeMaterialStore();
  const trusted = {
    ...ACCEPTED_CONFIGURATION,
    hostReceiptSha256: HOST_SHA256,
  };
  ownerMismatch.put(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile,
    JSON.stringify(trusted),
    OTHER_SID,
  );
  assert.deepEqual(
    await loadLinghaoPassportV4IsolatedTestMaterials({
      environment: ISOLATED_ENVIRONMENT,
      platform: "win32",
      reader: ownerMismatch,
      authorityFactory,
    }),
    { status: "unavailable", blocker: "protected_material_unavailable" },
  );

  // A receipt for another registration is rejected.
  const foreign = seededStore(trusted);
  foreign.put(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.registryReceiptFile,
    JSON.stringify({
      ...registryReceipt(),
      clientId: LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID,
    }),
  );
  assert.deepEqual(
    await loadLinghaoPassportV4IsolatedTestMaterials({
      environment: ISOLATED_ENVIRONMENT,
      platform: "win32",
      reader: foreign,
      authorityFactory,
    }),
    { status: "unavailable", blocker: "protected_material_unavailable" },
  );

  // Unready durable authority fails closed with the database blocker.
  const unready = new RecordingAuthority();
  unready.assertReady = async () => {
    throw new Error("synthetic posture failure");
  };
  assert.deepEqual(
    await loadLinghaoPassportV4IsolatedTestMaterials({
      environment: ISOLATED_ENVIRONMENT,
      platform: "win32",
      reader: seededStore(trusted),
      authorityFactory: () => unready,
    }),
    { status: "unavailable", blocker: "database_gate_unavailable" },
  );
}

const successfulAuthority = new RecordingAuthority();
const successfulStore = seededStore({
  ...ACCEPTED_CONFIGURATION,
  hostReceiptSha256: HOST_SHA256,
});
const loaded = await loadLinghaoPassportV4IsolatedTestMaterials({
  environment: ISOLATED_ENVIRONMENT,
  platform: "win32",
  reader: successfulStore,
  authorityFactory: () => successfulAuthority,
});
assert.equal(loaded.status, "ready");
if (loaded.status !== "ready") throw new Error("isolated materials must load");
const materials: LinghaoPassportV4IsolatedTestMaterials = loaded.materials;
assert.equal(materials.clientSecret, CLIENT_SECRET);
assert.equal(materials.stateSealKey.byteLength, 32);
assert.equal(successfulAuthority.readyCalls, 1);
assert.equal(
  successfulStore.directoryLog[0],
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.stateDirectory,
);
assert.equal(
  successfulStore.readLog.includes(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile,
  ),
  true,
);

// The public capability projection after a successful load is still the only
// outward shape; it carries no material.
{
  const serialized = JSON.stringify(projectLinghaoPassportV4IsolatedTestCapability(null));
  for (const value of [
    CLIENT_SECRET,
    ENCODED_STATE_SEAL_KEY,
    RECIPIENT_SID,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile,
    materials.configuration.registryReceiptSha256,
    materials.configuration.hostReceiptSha256,
  ]) {
    assert.equal(serialized.includes(value), false);
  }
  const failure: LinghaoPassportV4IsolatedTestLoadResult = {
    status: "unavailable",
    blocker: "protected_material_unavailable",
  };
  assert.doesNotMatch(JSON.stringify(failure), /secret|S-1-5-21|C:\\\\/);
}

// ---------------------------------------------------------------------------
// 7. Injected test tuple drives authorization, callback and logout
// ---------------------------------------------------------------------------
class SyntheticProvider {
  readonly prepared = new Map<string, { nonce: string; subject: string }>();
  readonly revoked: string[] = [];
  fetchCalls = 0;
  jwksCalls = 0;

  prepare(code: string, nonce: string, subject: string): void {
    this.prepared.set(code, { nonce, subject });
  }

  signIdToken(nonce: string, subject: string): string {
    const header = base64url(JSON.stringify({ alg: "RS256", kid: KID, typ: "JWT" }));
    const payload = base64url(
      JSON.stringify({
        iss: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
        sub: subject,
        aud: LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
        iat: Math.floor(NOW / 1000),
        exp: Math.floor(NOW / 1000) + 1800,
        nonce,
        name: "private-name-must-not-project",
        email: "private@example.invalid",
      }),
    );
    const input = `${header}.${payload}`;
    return `${input}.${base64url(cryptoSign("RSA-SHA256", Buffer.from(input), keyPair.privateKey))}`;
  }

  readonly fetch: LinghaoPassportV4Fetch = async (input, init) => {
    this.fetchCalls += 1;
    const url = new URL(String(input));
    assert.equal(url.origin, LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER);
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
        authorization_endpoint: `${LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER}/login/oauth/authorize`,
        token_endpoint: `${LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER}/api/login/oauth/access_token`,
        jwks_uri: `${LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER}/.well-known/jwks`,
        end_session_endpoint: `${LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER}/logout`,
        revocation_endpoint: `${LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER}/api/revoke`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        scopes_supported: ["openid", "profile", "email"],
        grant_types_supported: ["authorization_code", "refresh_token"],
      });
    }
    if (url.pathname === "/.well-known/jwks") {
      this.jwksCalls += 1;
      return Response.json({
        keys: [
          {
            ...keyPair.publicKey.export({ format: "jwk" }),
            kid: KID,
            use: "sig",
            alg: "RS256",
            key_ops: ["verify"],
          },
        ],
      });
    }
    if (url.pathname === "/api/login/oauth/access_token") {
      const basic = new Headers(init?.headers).get("authorization") ?? "";
      assert.match(basic, /^Basic /);
      assert.equal(
        Buffer.from(basic.slice("Basic ".length), "base64").toString("utf8"),
        `${LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID}:${CLIENT_SECRET}`,
      );
      const form = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(
        form.get("redirect_uri"),
        LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
      );
      const code = form.get("code") ?? "";
      const prepared = this.prepared.get(code);
      if (!prepared) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({
        token_type: "Bearer",
        expires_in: 1800,
        access_token: `access-${code}`,
        id_token: this.signIdToken(prepared.nonce, prepared.subject),
      });
    }
    if (url.pathname === "/api/revoke") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const token = form.get("token");
      if (token) this.revoked.push(token);
      return new Response("", { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected provider path: ${url.pathname}`);
  };
}

function request(
  pathnameAndQuery: string,
  init: RequestInit & { cookie?: string } = {},
): Request {
  const headers = new Headers(init.headers);
  headers.set("host", "localhost:4312");
  if (init.cookie) headers.set("cookie", init.cookie);
  return new Request(
    `${LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN}${pathnameAndQuery}`,
    { ...init, headers },
  );
}

function post(pathname: string, cookie?: string): Request {
  return request(pathname, {
    method: "POST",
    cookie,
    headers: {
      origin: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "content-length": "2",
      "x-aistory-passport-rate-bucket": "c".repeat(64),
    },
    body: "{}",
  });
}

const isolatedIngressHeader = "x-aistory-passport-rate-bucket";
const withoutClientBucket = request("/api/auth/linghao-passport-v4/start", {
  method: "POST",
  headers: {
    origin: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
    "content-length": "2",
  },
  body: "{}",
});
const adaptedWithoutClientBucket = withLinghaoPassportV4IsolatedTestIngress(
  withoutClientBucket,
  isolatedIngressHeader,
);
assert.equal(
  adaptedWithoutClientBucket.headers.get(isolatedIngressHeader),
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_INGRESS_RATE_BUCKET,
);
assert.equal(await adaptedWithoutClientBucket.text(), "{}");

const hostileClientBucket = post("/api/auth/linghao-passport-v4/start");
assert.equal(hostileClientBucket.headers.get(isolatedIngressHeader), "c".repeat(64));
const adaptedHostileClientBucket = withLinghaoPassportV4IsolatedTestIngress(
  hostileClientBucket,
  isolatedIngressHeader,
);
assert.equal(
  adaptedHostileClientBucket.headers.get(isolatedIngressHeader),
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_INGRESS_RATE_BUCKET,
);
assert.notEqual(
  adaptedHostileClientBucket.headers.get(isolatedIngressHeader),
  hostileClientBucket.headers.get(isolatedIngressHeader),
);

let isolatedMetadataAttempts = 0;
const retriedMetadata = await fetchLinghaoPassportV4IsolatedTestOidc(
  "https://passport.hibcglobal.com/.well-known/openid-configuration",
  { method: "GET" },
  async () => {
    isolatedMetadataAttempts += 1;
    if (isolatedMetadataAttempts === 1) throw new TypeError("synthetic first connect failure");
    return Response.json({ issuer: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER });
  },
  () => undefined,
);
assert.equal(retriedMetadata.status, 200);
assert.equal(isolatedMetadataAttempts, 2);

let isolatedPostAttempts = 0;
await assert.rejects(
  fetchLinghaoPassportV4IsolatedTestOidc(
    "https://passport.hibcglobal.com/api/login/oauth/access_token",
    { method: "POST", body: "code=synthetic" },
    async () => {
      isolatedPostAttempts += 1;
      throw new TypeError("synthetic post failure");
    },
  ),
  /synthetic post failure/,
);
assert.equal(isolatedPostAttempts, 1);

// A GET that keeps throwing is capped at the fixed bounded attempt count and
// then surfaces the last transport error. Production never uses this wrapper.
{
  const transportEvents: LinghaoPassportV4IsolatedTestOidcDiagnostic[] = [];
  let isolatedRetryFailureAttempts = 0;
  await assert.rejects(
    fetchLinghaoPassportV4IsolatedTestOidc(
      "https://passport.hibcglobal.com/.well-known/jwks",
      { method: "GET" },
      async () => {
        isolatedRetryFailureAttempts += 1;
        throw new TypeError("synthetic repeated connect failure");
      },
      (event) => transportEvents.push(event),
    ),
    /synthetic repeated connect failure/,
  );
  assert.equal(isolatedRetryFailureAttempts, 3);
  assert.deepEqual(
    transportEvents.map((event) => [
      event.event,
      event.stage,
      event.attempts,
      event.maxAttempts,
      event.retryableStatus,
    ]),
    [
      [
        "linghao_passport_v4_isolated_test_oidc",
        "idempotent_get_transport_retry",
        1,
        3,
        null,
      ],
      [
        "linghao_passport_v4_isolated_test_oidc",
        "idempotent_get_transport_retry",
        2,
        3,
        null,
      ],
      [
        "linghao_passport_v4_isolated_test_oidc",
        "idempotent_get_transport_exhausted",
        3,
        3,
        null,
      ],
    ],
  );
}

// A transient transport failure that clears after more than one failure still
// recovers inside the bounded budget, with bounded backoff and no leaked abort
// listener.
{
  const events: LinghaoPassportV4IsolatedTestOidcDiagnostic[] = [];
  const controller = new AbortController();
  let transientAttempts = 0;
  const startedAt = Date.now();
  const recoveredAfterTwoFailures = await fetchLinghaoPassportV4IsolatedTestOidc(
    "https://passport.hibcglobal.com/.well-known/openid-configuration",
    { method: "GET", signal: controller.signal },
    async () => {
      transientAttempts += 1;
      if (transientAttempts < 3) {
        throw new TypeError("synthetic transient proxy connect failure");
      }
      return Response.json({ issuer: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER });
    },
    (event) => events.push(event),
  );
  const elapsedMs = Date.now() - startedAt;
  assert.equal(recoveredAfterTwoFailures.status, 200);
  assert.deepEqual(await recoveredAfterTwoFailures.json(), {
    issuer: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
  });
  assert.equal(transientAttempts, 3);
  assert.deepEqual(
    events.map((event) => [event.stage, event.attempts]),
    [
      ["idempotent_get_transport_retry", 1],
      ["idempotent_get_transport_retry", 2],
    ],
  );
  // 150 ms + 300 ms of bounded backoff elapsed, and the whole call stayed far
  // inside the existing 30-second OIDC deadline.
  assert.ok(elapsedMs >= 450, `bounded backoff must delay retries (saw ${elapsedMs}ms)`);
  assert.ok(elapsedMs < 10_000, `bounded backoff must stay bounded (saw ${elapsedMs}ms)`);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
}

// A proxy-generated 502/503/504 on an idempotent GET is retried. Every
// retryable body must be cancelled before the next attempt so the proxy socket
// is released, and the ordering is observable at attempt start.
for (const retryableStatus of [502, 503, 504]) {
  const statusEvents: LinghaoPassportV4IsolatedTestOidcDiagnostic[] = [];
  let attempts = 0;
  const cancelledBodies: boolean[] = [];
  const recovered = await fetchLinghaoPassportV4IsolatedTestOidc(
    "https://passport.hibcglobal.com/.well-known/jwks",
    { method: "GET" },
    async () => {
      attempts += 1;
      if (attempts > 1) {
        // The previous retryable body was already cancelled before this attempt.
        assert.deepEqual(cancelledBodies, Array(attempts - 1).fill(true));
        return Response.json({ keys: [] });
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x7b, 0x7d]));
          },
          cancel() {
            cancelledBodies.push(true);
          },
        }),
        {
          status: retryableStatus,
          headers: { "content-type": "application/json" },
        },
      );
    },
    (event) => statusEvents.push(event),
  );
  assert.equal(recovered.status, 200);
  assert.equal(attempts, 2);
  assert.deepEqual(
    cancelledBodies,
    [true],
    `first ${retryableStatus} body must be cancelled before the retry`,
  );
  assert.deepEqual(
    statusEvents.map((event) => [event.stage, event.attempts, event.retryableStatus]),
    [["idempotent_get_status_retry", 1, retryableStatus]],
  );
  assert.deepEqual(await recovered.json(), { keys: [] });
}

// A repeated retryable status is capped at three total attempts; the final
// response is returned unchanged rather than drained, and exactly one bounded
// exhaustion diagnostic is emitted.
for (const retryableStatus of [502, 503, 504]) {
  const cappedEvents: LinghaoPassportV4IsolatedTestOidcDiagnostic[] = [];
  let isolatedCappedAttempts = 0;
  const cancelledBodies: boolean[] = [];
  const exhausted = await fetchLinghaoPassportV4IsolatedTestOidc(
    "https://passport.hibcglobal.com/.well-known/openid-configuration",
    { method: "GET" },
    async () => {
      isolatedCappedAttempts += 1;
      if (isolatedCappedAttempts > 2) {
        assert.deepEqual(cancelledBodies, [true, true]);
        return new Response(JSON.stringify({ error: "synthetic" }), {
          status: retryableStatus,
        });
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x7b, 0x7d]));
          },
          cancel() {
            cancelledBodies.push(true);
          },
        }),
        { status: retryableStatus },
      );
    },
    (event) => cappedEvents.push(event),
  );
  assert.equal(exhausted.status, retryableStatus);
  assert.equal(isolatedCappedAttempts, 3);
  assert.deepEqual(cancelledBodies, [true, true]);
  assert.deepEqual(
    cappedEvents.map((event) => [event.stage, event.attempts, event.maxAttempts, event.retryableStatus]),
    [
      ["idempotent_get_status_retry", 1, 3, retryableStatus],
      ["idempotent_get_status_retry", 2, 3, retryableStatus],
      ["idempotent_get_status_exhausted", 3, 3, retryableStatus],
    ],
  );
  assert.equal(await exhausted.text(), JSON.stringify({ error: "synthetic" }));
}

// A 4xx, a 500, a success and a 204 are returned immediately without a retry.
for (const immediateStatus of [200, 204, 400, 401, 404, 500]) {
  const immediateEvents: LinghaoPassportV4IsolatedTestOidcDiagnostic[] = [];
  let isolatedImmediateAttempts = 0;
  const immediate = await fetchLinghaoPassportV4IsolatedTestOidc(
    "https://passport.hibcglobal.com/.well-known/jwks",
    { method: "GET" },
    async () => {
      isolatedImmediateAttempts += 1;
      return new Response(null, { status: immediateStatus });
    },
    (event) => immediateEvents.push(event),
  );
  assert.equal(immediate.status, immediateStatus);
  assert.equal(isolatedImmediateAttempts, 1);
  assert.deepEqual(immediateEvents, []);
}

// Token/refresh/revocation POSTs are never retried, even on 502/503/504.
for (const retryableStatus of [502, 503, 504]) {
  let isolatedPostStatusAttempts = 0;
  const rejected = await fetchLinghaoPassportV4IsolatedTestOidc(
    "https://passport.hibcglobal.com/api/login/oauth/access_token",
    { method: "POST", body: "grant_type=authorization_code&code=synthetic" },
    async () => {
      isolatedPostStatusAttempts += 1;
      return new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
        status: retryableStatus,
      });
    },
  );
  assert.equal(rejected.status, retryableStatus);
  assert.equal(isolatedPostStatusAttempts, 1);
}

// An aborted GET is never retried.
{
  const isolatedAbortController = new AbortController();
  isolatedAbortController.abort();
  let isolatedAbortedAttempts = 0;
  const aborted = await fetchLinghaoPassportV4IsolatedTestOidc(
    "https://passport.hibcglobal.com/.well-known/jwks",
    { method: "GET", signal: isolatedAbortController.signal },
    async () => {
      isolatedAbortedAttempts += 1;
      return new Response(null, { status: 503 });
    },
  );
  assert.equal(aborted.status, 503);
  assert.equal(isolatedAbortedAttempts, 1);
}

// An already-aborted signal also surfaces a thrown transport error immediately.
{
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  let alreadyAbortedAttempts = 0;
  await assert.rejects(
    fetchLinghaoPassportV4IsolatedTestOidc(
      "https://passport.hibcglobal.com/.well-known/jwks",
      { method: "GET", signal: alreadyAborted.signal },
      async () => {
        alreadyAbortedAttempts += 1;
        throw new TypeError("synthetic aborted connect failure");
      },
      () => undefined,
    ),
    /synthetic aborted connect failure/,
  );
  assert.equal(alreadyAbortedAttempts, 1);
}

// A GET carrying a body is not treated as idempotent and is forwarded once.
{
  let getWithBodyAttempts = 0;
  const getWithBody = await fetchLinghaoPassportV4IsolatedTestOidc(
    "https://passport.hibcglobal.com/.well-known/jwks",
    { method: "GET", body: "synthetic" },
    async () => {
      getWithBodyAttempts += 1;
      return new Response(null, { status: 503 });
    },
    () => undefined,
  );
  assert.equal(getWithBody.status, 503);
  assert.equal(getWithBodyAttempts, 1);
}

// Aborting during the bounded backoff after a thrown transport error stops the
// retry immediately, surfaces the original error and leaves no abort listener.
{
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 30);
  let abortedBackoffAttempts = 0;
  const startedAt = Date.now();
  await assert.rejects(
    fetchLinghaoPassportV4IsolatedTestOidc(
      "https://passport.hibcglobal.com/.well-known/jwks",
      { method: "GET", signal: controller.signal },
      async () => {
        abortedBackoffAttempts += 1;
        throw new TypeError("synthetic aborted backoff failure");
      },
      (event) => {
        assert.equal(event.stage, "idempotent_get_transport_retry");
      },
    ),
    /synthetic aborted backoff failure/,
  );
  clearTimeout(abortTimer);
  const elapsedMs = Date.now() - startedAt;
  assert.equal(abortedBackoffAttempts, 1);
  // The 450 ms backoff budget was cut short by the abort (attempts === 1 above
  // is the definitive proof; the elapsed bound guards coarse timer scheduling).
  assert.ok(elapsedMs < 1500, `abort must cut the backoff short (saw ${elapsedMs}ms)`);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
}

// Aborting during the bounded backoff after a retryable status cancels the body
// and surfaces an abort instead of issuing another attempt.
{
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 30);
  let abortedStatusAttempts = 0;
  let abortedStatusBodyCancelled = false;
  await assert.rejects(
    fetchLinghaoPassportV4IsolatedTestOidc(
      "https://passport.hibcglobal.com/.well-known/jwks",
      { method: "GET", signal: controller.signal },
      async () => {
        abortedStatusAttempts += 1;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              stream.enqueue(new Uint8Array([0x7b, 0x7d]));
            },
            cancel() {
              abortedStatusBodyCancelled = true;
            },
          }),
          { status: 502 },
        );
      },
      () => undefined,
    ),
    (error: unknown) =>
      error instanceof Error && error.name === "AbortError",
  );
  clearTimeout(abortTimer);
  assert.equal(abortedStatusAttempts, 1);
  assert.equal(abortedStatusBodyCancelled, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
}

// A failing injected diagnostics sink never changes request behavior.
{
  const failed = await fetchLinghaoPassportV4IsolatedTestOidc(
    "https://passport.hibcglobal.com/.well-known/openid-configuration",
    { method: "GET" },
    async () => new Response("synthetic", { status: 503 }),
    () => {
      throw new Error("synthetic diagnostics sink failure");
    },
  );
  assert.equal(failed.status, 503);
}

// The default server-side sink emits only fixed, bounded records (one per
// completed attempt) and never the URL, query, response body or any credential
// material.
{
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((argument) => String(argument)).join(" "));
  };
  try {
    let defaultSinkAttempts = 0;
    const exhausted = await fetchLinghaoPassportV4IsolatedTestOidc(
      "https://passport.hibcglobal.com/.well-known/openid-configuration?code=private-authorization-code",
      { method: "GET" },
      async () => {
        defaultSinkAttempts += 1;
        return new Response("private proxy failure detail", { status: 503 });
      },
    );
    assert.equal(exhausted.status, 503);
    assert.equal(defaultSinkAttempts, 3);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 3);
  const records = warnings.map((line) => {
    assert.match(line, /^\[aistory\] \{/);
    const record = JSON.parse(line.slice("[aistory] ".length)) as Record<string, unknown>;
    assert.deepEqual(Object.keys(record).sort(), [
      "attempts",
      "event",
      "maxAttempts",
      "retryableStatus",
      "stage",
    ]);
    assert.equal(record.event, "linghao_passport_v4_isolated_test_oidc");
    assert.equal(record.maxAttempts, 3);
    assert.equal(record.retryableStatus, 503);
    for (const forbidden of [
      "passport.hibcglobal.com",
      "well-known",
      "private-authorization-code",
      "private proxy failure detail",
      "Bearer",
    ]) {
      assert.equal(
        line.includes(forbidden),
        false,
        `diagnostics must not include ${forbidden}`,
      );
    }
    return record;
  });
  assert.deepEqual(
    records.map((record) => [record.stage, record.attempts]),
    [
      ["idempotent_get_status_retry", 1],
      ["idempotent_get_status_retry", 2],
      ["idempotent_get_status_exhausted", 3],
    ],
  );
}

function responseCookies(response: Response): Map<string, string> {
  const lines = (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
  const output = new Map<string, string>();
  for (const line of lines) {
    const match = /^([^=]+)=([^;]*)/.exec(line);
    if (match) output.set(match[1]!, match[2]!);
  }
  return output;
}

function cookieHeader(values: Map<string, string>, names: readonly string[]): string {
  return names.map((name) => `${name}=${values.get(name) ?? ""}`).join("; ");
}

const provider = new SyntheticProvider();
const server = new LinghaoPassportV4ProductionServer({
  materials,
  registration: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION,
  publicEntry: true,
  fetch: provider.fetch,
  now: () => NOW,
});

{
  const capability = await server.handle(
    "capabilities",
    request("/api/auth/linghao-passport-v4/capabilities"),
  );
  assert.deepEqual(await capability.json(), {
    enabled: true,
    mode: "isolated-test",
    publicEntry: true,
  });

  // The production host is never accepted by the isolated test server.
  const productionHost = new Request(
    `${LINGHAO_PASSPORT_V4_PRODUCTION_ORIGIN}/api/auth/linghao-passport-v4/capabilities`,
    { headers: { host: "play.hibcglobal.com" } },
  );
  assert.equal((await server.handle("capabilities", productionHost)).status, 404);
  const unknownHost = new Request(
    `${LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN}/api/auth/linghao-passport-v4/capabilities`,
    { headers: { host: "evil.invalid" } },
  );
  assert.equal((await server.handle("capabilities", unknownHost)).status, 404);

  const start = await server.handle("start", post("/api/auth/linghao-passport-v4/start"));
  assert.equal(start.status, 200);
  const startBody = (await start.json()) as { authorizationUrl: string };
  const authorization = new URL(startBody.authorizationUrl);
  assert.equal(authorization.origin, LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER);
  assert.equal(authorization.searchParams.get("client_id"), LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID);
  assert.equal(
    authorization.searchParams.get("redirect_uri"),
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
  );
  assert.equal(authorization.searchParams.get("scope"), "openid profile email");
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  assert.match(authorization.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
  const state = authorization.searchParams.get("state")!;
  const nonce = authorization.searchParams.get("nonce")!;
  provider.prepare("isolated-code-one", nonce, "isolated-subject-one");
  const startCookies = responseCookies(start);
  const callbackCookie = cookieHeader(startCookies, [
    LINGHAO_PASSPORT_V4_FAMILY_COOKIE,
    LINGHAO_PASSPORT_V4_TRANSACTION_COOKIE,
  ]);
  const callbackPath = `/api/auth/linghao-passport-v4/callback?code=isolated-code-one&state=${state}&iss=${encodeURIComponent(LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER)}`;
  const callback = await server.handle("callback", request(callbackPath, { cookie: callbackCookie }));
  assert.equal(callback.status, 303);
  const location = callback.headers.get("location") ?? "";
  assert.ok(
    location.startsWith(`${LINGHAO_PASSPORT_V4_ISOLATED_TEST_POST_LOGOUT}?status=authenticated`),
    location,
  );
  const productCookie = responseCookies(callback).get(LINGHAO_PASSPORT_V4_PRODUCT_SESSION_COOKIE)!;
  assert.match(productCookie, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(provider.revoked.includes("access-isolated-code-one"));

  const session = await server.handle(
    "session",
    request("/api/auth/linghao-passport-v4/session", {
      cookie: `${LINGHAO_PASSPORT_V4_PRODUCT_SESSION_COOKIE}=${productCookie}`,
    }),
  );
  assert.equal(session.status, 200);
  const account = (await session.json()) as { account: Record<string, unknown> };
  assert.equal(account.account.authType, "passport_v4");
  assert.equal(Object.hasOwn(account.account, "userId"), false);

  const familyCookie = startCookies.get(LINGHAO_PASSPORT_V4_FAMILY_COOKIE)!;
  const logout = await server.handle(
    "logout",
    request("/api/auth/linghao-passport-v4/logout", {
      method: "POST",
      cookie: `${LINGHAO_PASSPORT_V4_FAMILY_COOKIE}=${familyCookie}; ${LINGHAO_PASSPORT_V4_PRODUCT_SESSION_COOKIE}=${productCookie}`,
      headers: {
        origin: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/x-www-form-urlencoded",
        "content-length": "0",
      },
      body: "",
    }),
  );
  assert.equal(logout.status, 303);
  const endSession = new URL(logout.headers.get("location")!);
  assert.equal(endSession.origin, LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER);
  assert.equal(
    endSession.searchParams.get("post_logout_redirect_uri"),
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_POST_LOGOUT,
  );
  assert.equal(
    endSession.searchParams.get("client_id"),
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
  );

  // Public error projections never echo material.
  const leaky = JSON.stringify([
    await (await server.handle("start", request("/api/auth/linghao-passport-v4/start", { method: "POST" }))).json(),
    await (
      await server.handle(
        "callback",
        request("/api/auth/linghao-passport-v4/callback?code=x&state=y"),
      )
    ).text(),
  ]);
  for (const value of [
    CLIENT_SECRET,
    ENCODED_STATE_SEAL_KEY,
    RECIPIENT_SID,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.configFile,
    "STACK",
    "token",
  ]) {
    assert.equal(leaky.includes(value), false);
  }
}

// ---------------------------------------------------------------------------
// 8. Registration mismatch is rejected before the OIDC client exists
// ---------------------------------------------------------------------------
{
  const before = provider.fetchCalls;
  for (const mutation of [
    { publicOrigin: LINGHAO_PASSPORT_V4_PRODUCTION_ORIGIN },
    { issuer: "https://id.hibcglobal.com" },
    { clientId: LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID },
    { redirectUri: LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK },
    { postLogoutRedirectUri: LINGHAO_PASSPORT_V4_PRODUCTION_POST_LOGOUT },
    { redirectUri: "https://localhost:4312/api/auth/linghao-passport-v4/other" },
    { version: "production-v2" },
    { scopes: ["openid", "profile"] },
    { scopes: ["openid", "profile", "email", "offline_access"] },
  ] as ReadonlyArray<Record<string, unknown>>) {
    const mutatedTuple: LinghaoPassportV4ServerRegistration = {
      version: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.version,
      publicOrigin: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.publicOrigin,
      issuer: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.issuer,
      clientId: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.clientId,
      redirectUri: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.redirectUri,
      postLogoutRedirectUri:
        LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION.postLogoutRedirectUri,
      scopes: [...LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES],
      ...mutation,
    } as LinghaoPassportV4ServerRegistration;
    assertRejected(
      () =>
        new LinghaoPassportV4ProductionServer({
          materials,
          publicEntry: true,
          registration: mutatedTuple,
        }),
      /linghao_passport_v4_registration_rejected/,
    );
  }
  assertRejected(
    () =>
      new LinghaoPassportV4ProductionServer({
        materials,
        publicEntry: true,
        registration: { ...LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION, issuer: "" },
      }),
    /linghao_passport_v4_registration_rejected/,
  );
  assert.equal(provider.fetchCalls, before, "rejected tuples never reach the IdP");
}

// ---------------------------------------------------------------------------
// 9. FakeAuthority cannot be selected for the test profile
// ---------------------------------------------------------------------------
{
  const profileSources = [
    "lib/auth/linghaoPassportV4IsolatedTestLoader.ts",
    "lib/auth/linghaoPassportV4IsolatedTestContract.ts",
  ];
  for (const source of profileSources) {
    const content = await readFile(source, "utf8");
    assert.doesNotMatch(
      content,
      /linghaoPassportV4Server|FakeAuthority|getLinghaoPassportV4Server/,
    );
  }
  const loaderSource = await readFile(
    "lib/auth/linghaoPassportV4IsolatedTestLoader.ts",
    "utf8",
  );
  assert.match(loaderSource, /createLinghaoPassportV4DurableAuthority/);
  assert.match(loaderSource, /createProductionSupabaseServiceClient/);
  assert.match(loaderSource, /assertLinghaoPassportV4DurableAuthorityGate/);
  const boundarySource = await readFile("lib/auth/linghaoPassportV4Boundary.ts", "utf8");
  assert.match(boundarySource, /resolveLinghaoPassportV4RuntimeProfile/);
  assert.match(boundarySource, /LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION/);
  assert.match(boundarySource, /oidcRequestTimeoutMs:\s*30_000/);
  const isolatedBranch = boundarySource.indexOf('profile.kind === "isolated_test"');
  const isolatedIngressCall = boundarySource.indexOf(
    "withLinghaoPassportV4IsolatedTestIngress(",
    isolatedBranch,
  );
  const productionBranch = boundarySource.indexOf(
    'if (action === "draft") return unavailable();',
    isolatedIngressCall,
  );
  assert.ok(isolatedBranch >= 0 && isolatedIngressCall > isolatedBranch);
  assert.ok(productionBranch > isolatedIngressCall);
  assert.equal(
    boundarySource.indexOf("withLinghaoPassportV4IsolatedTestIngress(", isolatedIngressCall + 1),
    -1,
  );
  // The legacy server is reachable only from the explicit `none` profile.
  assert.match(
    boundarySource,
    /profile\.kind === "none"[\s\S]*getLinghaoPassportV4Server\(\)\.handle/,
  );
}

// ---------------------------------------------------------------------------
// 10. Production regression: tuple, validator and selector unchanged
// ---------------------------------------------------------------------------
{
  const productionRegistration = LINGHAO_PASSPORT_V4_PRODUCTION_REGISTRATION;
  assert.equal(productionRegistration.publicOrigin, LINGHAO_PASSPORT_V4_PRODUCTION_ORIGIN);
  assert.equal(productionRegistration.issuer, LINGHAO_PASSPORT_V4_PRODUCTION_ISSUER);
  assert.equal(productionRegistration.clientId, LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID);
  assert.equal(productionRegistration.redirectUri, LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK);
  assert.equal(
    productionRegistration.postLogoutRedirectUri,
    LINGHAO_PASSPORT_V4_PRODUCTION_POST_LOGOUT,
  );
  assert.deepEqual([...productionRegistration.scopes], ["openid", "profile", "email"]);
  assert.equal(validateLinghaoPassportV4ProductionConfiguration({
    schema: "aistory.linghao-passport-v4-production-config.v1",
    registrationSha256: LINGHAO_PASSPORT_V4_PRODUCTION_REGISTRATION_SHA256,
    secretRef: productionRegistration.credentialReference.referenceId,
    secretFile: "/etc/aistory/linghao-passport-v4/client-secret.v1",
    stateSealKeyRef: "ref_aistory_linghao_passport_v4_state_seal_v1",
    stateSealKeyFile: "/etc/aistory/linghao-passport-v4/state-seal-key.v1",
    registryReceiptFile: "/etc/aistory/linghao-passport-v4/registry-receipt-v1.json",
    registryReceiptSha256: HASH_A,
    hostReceiptFile: "/etc/aistory/linghao-passport-v4/host-acceptance-v1.json",
    hostReceiptSha256: HASH_B,
    stateDirectory: "/var/lib/aistory/linghao-passport-v4/state-v1",
    recipientUid: 1001,
    recipientGid: 1001,
    proxyRequestOrigin: "https://127.0.0.1:4200",
    authRepository: "supabase",
    authDatabaseGateVersion: "20261119120000",
    ingressRateBucketHeader: "x-aistory-passport-rate-bucket",
  }).registrationSha256, LINGHAO_PASSPORT_V4_PRODUCTION_REGISTRATION_SHA256);

  // Default constructor still selects production-v1 and reports the exact
  // historical capability tuple.
  const productionDefault = new LinghaoPassportV4ProductionServer({
    materials,
    publicEntry: false,
    now: () => NOW,
  });
  const defaultCapability = await productionDefault.handle(
    "capabilities",
    new Request(`${LINGHAO_PASSPORT_V4_PRODUCTION_ORIGIN}/api/auth/linghao-passport-v4/capabilities`, {
      headers: { host: "play.hibcglobal.com" },
    }),
  );
  assert.deepEqual(await defaultCapability.json(), {
    enabled: true,
    mode: "production",
    publicEntry: false,
  });
  // Explicit production registration injection is accepted and unchanged.
  const productionExplicit = new LinghaoPassportV4ProductionServer({
    materials,
    publicEntry: true,
    registration: productionRegistration,
    now: () => NOW,
  });
  assert.deepEqual(
    await (
      await productionExplicit.handle(
        "capabilities",
        new Request(
          `${LINGHAO_PASSPORT_V4_PRODUCTION_ORIGIN}/api/auth/linghao-passport-v4/capabilities`,
          { headers: { host: "play.hibcglobal.com" } },
        ),
      )
    ).json(),
    { enabled: true, mode: "production", publicEntry: true },
  );
  // The production server never accepts the isolated test host.
  assert.equal(
    (
      await productionExplicit.handle(
        "capabilities",
        request("/api/auth/linghao-passport-v4/capabilities"),
      )
    ).status,
    404,
  );
  assertRejected(
    () =>
      new LinghaoPassportV4ProductionServer({
        materials,
        publicEntry: true,
        registration: {
          version: "production-v1",
          publicOrigin: "https://localhost:4312",
          issuer: LINGHAO_PASSPORT_V4_PRODUCTION_ISSUER,
          clientId: LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID,
          redirectUri: LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK,
          postLogoutRedirectUri: LINGHAO_PASSPORT_V4_PRODUCTION_POST_LOGOUT,
          scopes: ["openid", "profile", "email"],
        },
      }),
    /linghao_passport_v4_registration_rejected/,
  );
}

console.log("PASS_LINGHAO_PASSPORT_V4_ISOLATED_TEST");
console.log(
  JSON.stringify({
    defaultOff: true,
    windowsSelectorExact: true,
    productionSelectorUnchanged: true,
    selectorsMutuallyExclusive: true,
    injectedTestTupleVerified: true,
    fakeAuthoritySelectable: false,
    windowsAclDefault: "os_acl_via_fixed_inbox_powershell",
    secretsProjected: false,
    externalNetworkRequests: 0,
    credentialAccessed: false,
    secretsCreated: false,
    aclModified: false,
    certificateTrusted: false,
    serviceStarted: false,
    dockerTouched: false,
    deployed: false,
  }),
);
