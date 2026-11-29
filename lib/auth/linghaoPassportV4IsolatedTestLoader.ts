import "server-only";

import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";

import { createProductionSupabaseServiceClient } from "@/lib/production/databaseGate";
import {
  assertLinghaoPassportV4DurableAuthorityGate,
  type LinghaoPassportV4DurableAuthority,
} from "./linghaoPassportV4DurableAuthority";
import { createLinghaoPassportV4DurableAuthority } from "./linghaoPassportV4DurableRepository";
import {
  LinghaoPassportV4IsolatedTestError,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS,
  assertLinghaoPassportV4WindowsProtectedAcl,
  assertLinghaoPassportV4WindowsProtectedPath,
  isolatedTestBlocker,
  linghaoPassportV4IsolatedTestConfigFileReference,
  linghaoPassportV4IsolatedTestOidcProxyUrl,
  linghaoPassportV4IsolatedTestModeRequested,
  validateLinghaoPassportV4IsolatedTestConfiguration,
  validateLinghaoPassportV4IsolatedTestHostReceipt,
  validateLinghaoPassportV4IsolatedTestRegistryReceipt,
  type LinghaoPassportV4IsolatedTestBlocker,
  type LinghaoPassportV4IsolatedTestConfiguration,
  type LinghaoPassportV4IsolatedTestEnvironment,
  type LinghaoPassportV4WindowsAcl,
  type LinghaoPassportV4WindowsAclEntry,
  type LinghaoPassportV4WindowsAclInspector,
} from "./linghaoPassportV4IsolatedTestContract";
import { decodeLinghaoPassportV4StateSealKey } from "./linghaoPassportV4ProductionLoader";

/**
 * The isolated test profile reuses the exact durable Supabase RPC authority.
 * It never resolves the legacy local authority, a file authority or in-memory
 * durable state.
 */
export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_AUTHORITY_SOURCE =
  "supabase_durable_rpc" as const;

const CONFIG_MAXIMUM_BYTES = 32 * 1024;
const RECEIPT_MAXIMUM_BYTES = 64 * 1024;
const CLIENT_SECRET_MAXIMUM_BYTES = 512;
const STATE_SEAL_KEY_MAXIMUM_BYTES = 128;

export type LinghaoPassportV4WindowsProtectedEntry = Readonly<{
  symbolicLink: boolean;
  directory: boolean;
  regularFile: boolean;
  size: number;
  device: number;
  inode: number;
  modifiedMs: number;
}>;

/**
 * Bounded regular-file check. Reparse points (`symbolicLink`) and directories
 * are rejected, and files must be between 1 byte and the explicit bound. No
 * secret value is read by this function.
 */
export function assertLinghaoPassportV4WindowsProtectedEntry(
  entry: LinghaoPassportV4WindowsProtectedEntry,
  maximumBytes: number,
): void {
  if (
    entry.symbolicLink ||
    entry.directory ||
    !entry.regularFile ||
    !Number.isSafeInteger(entry.size) ||
    entry.size < 1 ||
    entry.size > maximumBytes
  ) {
    isolatedTestBlocker("protected_material_unavailable");
  }
}

function entryOf(info: Awaited<ReturnType<typeof lstat>>): LinghaoPassportV4WindowsProtectedEntry {
  return {
    symbolicLink: info.isSymbolicLink(),
    directory: info.isDirectory(),
    regularFile: info.isFile(),
    size: Number(info.size),
    device: Number(info.dev),
    inode: Number(info.ino),
    modifiedMs: Number(info.mtimeMs),
  };
}

/**
 * Fixed in-box Windows PowerShell executable. It is the only process the
 * default inspector may spawn; no PATH lookup, shell or alias resolution is
 * permitted.
 */
export const LINGHAO_PASSPORT_V4_WINDOWS_POWERSHELL_EXECUTABLE =
  "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" as const;

/**
 * Dedicated child environment variable. The canonical target path travels only
 * here and is never interpolated into PowerShell source or a command string.
 */
export const LINGHAO_PASSPORT_V4_WINDOWS_ACL_TARGET_ENV =
  "AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_ACL_TARGET" as const;

export const LINGHAO_PASSPORT_V4_WINDOWS_ACL_TIMEOUT_MS = 5000 as const;
export const LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_STDOUT_BYTES = 4096 as const;
export const LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_STDERR_BYTES = 2048 as const;
export const LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_ENTRIES = 16 as const;

/**
 * Constant, encoded, no-profile, noninteractive inspection script. It reads the
 * canonical target from the dedicated child environment variable, uses the
 * Windows ACL API (`Get-Acl`), translates the owner and every access identity to
 * a SID, and writes exactly one compressed JSON line
 * `{ownerSid,entries:[{sid,access,rights}]}`. It never reads file contents, and
 * every failure exits nonzero without writing a path, SID or error detail.
 */
const WINDOWS_ACL_INSPECTION_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$WarningPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "$InformationPreference = 'SilentlyContinue'",
  "$VerbosePreference = 'SilentlyContinue'",
  "$DebugPreference = 'SilentlyContinue'",
  "$target = $env:AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_ACL_TARGET",
  "if ([string]::IsNullOrEmpty($target)) { exit 2 }",
  "try {",
  "  $acl = Get-Acl -LiteralPath $target -ErrorAction Stop",
  "  $ownerAccount = New-Object System.Security.Principal.NTAccount($acl.Owner)",
  "  $ownerSid = $ownerAccount.Translate([System.Security.Principal.SecurityIdentifier]).Value",
  "  $entries = @()",
  "  foreach ($rule in $acl.Access) {",
  "    $account = New-Object System.Security.Principal.NTAccount($rule.IdentityReference.Value)",
  "    $sid = $account.Translate([System.Security.Principal.SecurityIdentifier]).Value",
  "    if ($rule.AccessControlType -eq 'Allow') { $access = 'allow' }",
  "    elseif ($rule.AccessControlType -eq 'Deny') { $access = 'deny' }",
  "    else { exit 3 }",
  "    $rights = [int64]$rule.FileSystemRights",
  "    $entries += [pscustomobject][ordered]@{ sid = $sid; access = $access; rights = $rights }",
  "  }",
  "  $projection = [pscustomobject][ordered]@{ ownerSid = $ownerSid; entries = @($entries) }",
  "  $json = ConvertTo-Json -InputObject $projection -Compress -Depth 4",
  "  [Console]::Out.WriteLine($json)",
  "} catch {",
  "  exit 1",
  "}",
].join("\n");

export const LINGHAO_PASSPORT_V4_WINDOWS_ACL_ENCODED_COMMAND =
  Buffer.from(WINDOWS_ACL_INSPECTION_SCRIPT, "utf16le").toString("base64");

export const LINGHAO_PASSPORT_V4_WINDOWS_ACL_ARGUMENTS = Object.freeze([
  "-NoLogo",
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-EncodedCommand",
  LINGHAO_PASSPORT_V4_WINDOWS_ACL_ENCODED_COMMAND,
] as const);

export type LinghaoPassportV4WindowsAclProcessTermination =
  | "timeout"
  | "output_limit"
  | "spawn_failed"
  | null;

export type LinghaoPassportV4WindowsAclProcessRequest = Readonly<{
  executable: string;
  args: readonly string[];
  environment: Readonly<Record<string, string>>;
  timeoutMs: number;
  maximumStdoutBytes: number;
  maximumStderrBytes: number;
}>;

export type LinghaoPassportV4WindowsAclProcessResult = Readonly<{
  status: number | null;
  termination: LinghaoPassportV4WindowsAclProcessTermination;
  stdout: string;
  stderr: string;
}>;

/**
 * Narrow process seam. The default implementation spawns the fixed executable
 * with `shell:false`; deterministic tests inject a fake instead of running a
 * real ACL read.
 */
export type LinghaoPassportV4WindowsAclProcessRunner = (
  request: LinghaoPassportV4WindowsAclProcessRequest,
) => Promise<LinghaoPassportV4WindowsAclProcessResult>;

function runLinghaoPassportV4WindowsAclProcess(
  request: LinghaoPassportV4WindowsAclProcessRequest,
): Promise<LinghaoPassportV4WindowsAclProcessResult> {
  return new Promise((resolve) => {
    execFile(
      request.executable,
      [...request.args],
      {
        // A fixed absolute executable plus an argument vector: no shell, no
        // command string, no interpolation of the target path.
        shell: false,
        windowsHide: true,
        timeout: request.timeoutMs,
        maxBuffer: request.maximumStdoutBytes + request.maximumStderrBytes,
        encoding: "utf8",
        env: { NODE_ENV: "development", ...request.environment },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ status: 0, termination: null, stdout, stderr });
          return;
        }
        const candidate = error as NodeJS.ErrnoException & {
          code?: number | string;
          signal?: NodeJS.Signals | null;
          killed?: boolean;
        };
        if (candidate.killed || candidate.signal) {
          resolve({ status: null, termination: "timeout", stdout, stderr });
          return;
        }
        if (typeof candidate.code === "number") {
          resolve({ status: candidate.code, termination: null, stdout, stderr });
          return;
        }
        if (candidate.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({ status: null, termination: "output_limit", stdout, stderr });
          return;
        }
        resolve({ status: null, termination: "spawn_failed", stdout, stderr });
      },
    );
  });
}

function windowsAclChildEnvironment(
  file: string,
): Readonly<Record<string, string>> {
  const environment: Record<string, string> = {
    [LINGHAO_PASSPORT_V4_WINDOWS_ACL_TARGET_ENV]: file,
  };
  // Only the system variables the fixed in-box host needs. No parent secret or
  // application configuration is inherited by the inspector child.
  for (const name of [
    "SystemRoot",
    "windir",
    "SystemDrive",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "COMSPEC",
    "PATHEXT",
  ]) {
    const value = process.env[name];
    if (typeof value === "string" && value.length > 0) environment[name] = value;
  }
  return environment;
}

function aclBlocker(): never {
  isolatedTestBlocker("windows_acl_validation_unavailable");
}

/**
 * Strict parser for the single JSON line the inspector emits. It rejects
 * multiple outputs, malformed JSON, extra fields and non-typed values; the
 * ownership/DACL semantics are then checked by the existing exact validator.
 */
export function parseLinghaoPassportV4WindowsAclProjection(
  stdout: unknown,
): LinghaoPassportV4WindowsAcl {
  if (typeof stdout !== "string" || stdout.length === 0) aclBlocker();
  if (
    Buffer.byteLength(stdout, "utf8") >
    LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_STDOUT_BYTES
  ) {
    aclBlocker();
  }
  let line = stdout;
  if (line.startsWith("\uFEFF")) line = line.slice(1);
  if (line.endsWith("\r\n")) line = line.slice(0, -2);
  else if (line.endsWith("\n")) line = line.slice(0, -1);
  if (
    line.length === 0 ||
    line.includes("\n") ||
    line.includes("\r") ||
    line.includes("\0")
  ) {
    aclBlocker();
  }
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    aclBlocker();
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) aclBlocker();
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).length !== 2 ||
    !Object.hasOwn(record, "ownerSid") ||
    !Object.hasOwn(record, "entries")
  ) {
    aclBlocker();
  }
  if (typeof record.ownerSid !== "string") aclBlocker();
  const rawEntries = record.entries;
  if (
    !Array.isArray(rawEntries) ||
    rawEntries.length > LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_ENTRIES
  ) {
    aclBlocker();
  }
  const entries: LinghaoPassportV4WindowsAclEntry[] = [];
  for (const rawEntry of rawEntries) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      aclBlocker();
    }
    const entry = rawEntry as Record<string, unknown>;
    if (
      Object.keys(entry).length !== 3 ||
      typeof entry.sid !== "string" ||
      (entry.access !== "allow" && entry.access !== "deny") ||
      typeof entry.rights !== "number" ||
      !Number.isSafeInteger(entry.rights)
    ) {
      aclBlocker();
    }
    entries.push(
      Object.freeze({
        sid: entry.sid,
        access: entry.access,
        rights: entry.rights,
      }),
    );
  }
  return Object.freeze({
    ownerSid: record.ownerSid,
    entries: Object.freeze(entries),
  });
}

export type LinghaoPassportV4WindowsAclInspectorOptions = Readonly<{
  platform?: NodeJS.Platform;
  processRunner?: LinghaoPassportV4WindowsAclProcessRunner;
  executableExists?: (file: string) => boolean;
  timeoutMs?: number;
}>;

/**
 * Safe default inspector: fixed in-box Windows PowerShell, constant encoded
 * script, target only through the child environment, bounded subprocess. On
 * non-Windows, a missing fixed executable or any anomaly it raises the typed
 * `windows_acl_validation_unavailable` blocker.
 */
export function createLinghaoPassportV4WindowsAclInspector(
  options: LinghaoPassportV4WindowsAclInspectorOptions = {},
): LinghaoPassportV4WindowsAclInspector {
  const platform = options.platform ?? process.platform;
  const processRunner =
    options.processRunner ?? runLinghaoPassportV4WindowsAclProcess;
  const executableExists = options.executableExists ?? existsSync;
  const timeoutMs =
    options.timeoutMs ?? LINGHAO_PASSPORT_V4_WINDOWS_ACL_TIMEOUT_MS;

  return async (file: string): Promise<LinghaoPassportV4WindowsAcl> => {
    // The canonical absolute path is validated before any process is spawned.
    assertLinghaoPassportV4WindowsProtectedPath(file);
    if (
      platform !== "win32" ||
      !executableExists(LINGHAO_PASSPORT_V4_WINDOWS_POWERSHELL_EXECUTABLE)
    ) {
      aclBlocker();
    }
    let result: LinghaoPassportV4WindowsAclProcessResult;
    try {
      result = await processRunner({
        executable: LINGHAO_PASSPORT_V4_WINDOWS_POWERSHELL_EXECUTABLE,
        args: LINGHAO_PASSPORT_V4_WINDOWS_ACL_ARGUMENTS,
        environment: Object.freeze(windowsAclChildEnvironment(file)),
        timeoutMs,
        maximumStdoutBytes: LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_STDOUT_BYTES,
        maximumStderrBytes: LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_STDERR_BYTES,
      });
    } catch (error) {
      if (error instanceof LinghaoPassportV4IsolatedTestError) throw error;
      aclBlocker();
    }
    if (
      result.termination !== null ||
      result.status !== 0 ||
      result.stderr.length !== 0 ||
      Buffer.byteLength(result.stderr, "utf8") >
        LINGHAO_PASSPORT_V4_WINDOWS_ACL_MAX_STDERR_BYTES
    ) {
      aclBlocker();
    }
    const acl = parseLinghaoPassportV4WindowsAclProjection(result.stdout);
    // Semantics go through the one exact validator: owner-only, allow-only,
    // read-only. The reader re-checks with the expected owner SID.
    assertLinghaoPassportV4WindowsProtectedAcl(acl, null);
    return acl;
  };
}

export interface LinghaoPassportV4WindowsProtectedReader {
  read(
    file: string,
    maximumBytes: number,
    expectedOwnerSid: string | null,
  ): Promise<Readonly<{ bytes: Buffer; ownerSid: string }>>;
  assertDirectory(directory: string, expectedOwnerSid: string): Promise<void>;
}

export type LinghaoPassportV4WindowsProtectedReaderOptions = Readonly<{
  /** Test seam only; the default is the safe OS ACL inspector. */
  aclInspector?: LinghaoPassportV4WindowsAclInspector;
  /** Test seam only; the default spawns the fixed in-box PowerShell. */
  processRunner?: LinghaoPassportV4WindowsAclProcessRunner;
  platform?: NodeJS.Platform;
}>;

export function createLinghaoPassportV4WindowsProtectedReader(
  options: LinghaoPassportV4WindowsProtectedReaderOptions = {},
): LinghaoPassportV4WindowsProtectedReader {
  const aclInspector =
    options.aclInspector ??
    createLinghaoPassportV4WindowsAclInspector({
      processRunner: options.processRunner,
      platform: options.platform,
    });

  async function read(
    file: string,
    maximumBytes: number,
    expectedOwnerSid: string | null,
  ): Promise<Readonly<{ bytes: Buffer; ownerSid: string }>> {
    assertLinghaoPassportV4WindowsProtectedPath(file);
    // The DACL must be validated before the leaf is opened or stat'd. An
    // unverifiable leaf is never trusted, even for read-only inspection.
    const ownerSid = assertLinghaoPassportV4WindowsProtectedAcl(
      await aclInspector(file),
      expectedOwnerSid,
    );
    const before = await lstat(file);
    const beforeEntry = entryOf(before);
    assertLinghaoPassportV4WindowsProtectedEntry(beforeEntry, maximumBytes);
    if ((await realpath(file)) !== file) {
      isolatedTestBlocker("protected_material_unavailable");
    }
    const handle = await open(file, "r");
    try {
      const opened = await handle.stat();
      const openedEntry = entryOf(opened);
      assertLinghaoPassportV4WindowsProtectedEntry(openedEntry, maximumBytes);
      if (opened.dev !== before.dev || opened.ino !== before.ino) {
        isolatedTestBlocker("protected_material_unavailable");
      }
      const bytes = Buffer.alloc(maximumBytes + 1);
      let size = 0;
      for (;;) {
        const result = await handle.read(bytes, size, bytes.length - size, size);
        if (result.bytesRead === 0) break;
        size += result.bytesRead;
        if (size > maximumBytes) {
          bytes.fill(0);
          isolatedTestBlocker("protected_material_unavailable");
        }
      }
      const after = await handle.stat();
      const leaf = await lstat(file);
      const afterEntry = entryOf(after);
      const leafEntry = entryOf(leaf);
      assertLinghaoPassportV4WindowsProtectedEntry(afterEntry, maximumBytes);
      assertLinghaoPassportV4WindowsProtectedEntry(leafEntry, maximumBytes);
      if (
        size !== beforeEntry.size ||
        afterEntry.size !== size ||
        afterEntry.modifiedMs !== beforeEntry.modifiedMs ||
        afterEntry.inode !== beforeEntry.inode ||
        leafEntry.inode !== beforeEntry.inode ||
        leafEntry.symbolicLink
      ) {
        bytes.fill(0);
        isolatedTestBlocker("protected_material_unavailable");
      }
      return Object.freeze({ bytes: bytes.subarray(0, size), ownerSid });
    } finally {
      await handle.close();
    }
  }

  async function assertDirectory(
    directory: string,
    expectedOwnerSid: string,
  ): Promise<void> {
    assertLinghaoPassportV4WindowsProtectedPath(directory);
    assertLinghaoPassportV4WindowsProtectedAcl(
      await aclInspector(directory),
      expectedOwnerSid,
    );
    const info = await lstat(directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      (await realpath(directory)) !== directory
    ) {
      isolatedTestBlocker("protected_material_unavailable");
    }
  }

  return Object.freeze({ read, assertDirectory });
}

export type LinghaoPassportV4IsolatedTestAuthorityFactory = (
  environment: LinghaoPassportV4IsolatedTestEnvironment,
) => LinghaoPassportV4DurableAuthority;

export type LinghaoPassportV4IsolatedTestMaterials = Readonly<{
  configuration: LinghaoPassportV4IsolatedTestConfiguration;
  oidcProxyUrl: string;
  clientSecret: string;
  stateSealKey: Uint8Array;
  authority: LinghaoPassportV4DurableAuthority;
}>;

export type LinghaoPassportV4IsolatedTestLoadResult =
  | Readonly<{
      status: "ready";
      materials: LinghaoPassportV4IsolatedTestMaterials;
    }>
  | Readonly<{
      status: "unavailable";
      blocker: LinghaoPassportV4IsolatedTestBlocker;
    }>;

export type LinghaoPassportV4IsolatedTestLoaderOptions = Readonly<{
  environment?: LinghaoPassportV4IsolatedTestEnvironment;
  platform?: NodeJS.Platform;
  reader?: LinghaoPassportV4WindowsProtectedReader;
  /** Test seam only; the default is the safe OS ACL inspector. */
  aclInspector?: LinghaoPassportV4WindowsAclInspector;
  /** Test seam only; the default spawns the fixed in-box PowerShell. */
  processRunner?: LinghaoPassportV4WindowsAclProcessRunner;
  /** Test seam only; the default is the exact durable Supabase RPC authority. */
  authorityFactory?: LinghaoPassportV4IsolatedTestAuthorityFactory;
}>;

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return isolatedTestBlocker("protected_material_unavailable");
  }
}

function verifyHash(bytes: Buffer, expected: string): void {
  const actual = createHash("sha256").update(bytes).digest();
  const expectedBytes = Buffer.from(expected, "hex");
  if (
    expectedBytes.byteLength !== actual.byteLength ||
    !timingSafeEqual(actual, expectedBytes)
  ) {
    isolatedTestBlocker("protected_material_unavailable");
  }
}

function createDefaultAuthority(
  environment: LinghaoPassportV4IsolatedTestEnvironment,
): LinghaoPassportV4DurableAuthority {
  return createLinghaoPassportV4DurableAuthority(
    createProductionSupabaseServiceClient(environment),
    environment,
  );
}

/**
 * Loads the isolated Windows test profile's protected material. It is
 * default-off: the exact selector, Windows development posture, exact config
 * reference, receipts, hashes, state directory, the Supabase gate
 * `20261119120000` and the database-owned posture must all pass before a
 * single secret byte is read. Every failure returns a typed blocker and never
 * a partial material set.
 */
export async function loadLinghaoPassportV4IsolatedTestMaterials(
  options: LinghaoPassportV4IsolatedTestLoaderOptions = {},
): Promise<LinghaoPassportV4IsolatedTestLoadResult> {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  try {
    if (!linghaoPassportV4IsolatedTestModeRequested(environment, platform)) {
      isolatedTestBlocker("selector_not_requested");
    }
    const configFile = linghaoPassportV4IsolatedTestConfigFileReference(
      environment,
      platform,
    );
    if (configFile === null) {
      isolatedTestBlocker("protected_config_reference_invalid");
    }
    const oidcProxyUrl = linghaoPassportV4IsolatedTestOidcProxyUrl(environment);
    if (oidcProxyUrl === null) {
      isolatedTestBlocker("oidc_proxy_unavailable");
    }
    const reader =
      options.reader ??
      createLinghaoPassportV4WindowsProtectedReader({
        aclInspector: options.aclInspector,
        processRunner: options.processRunner,
        platform,
      });

    // The protected config leaf is the trust anchor: its validated owner-only
    // DACL names the exact recipient SID used for every other leaf.
    const configRead = await reader.read(configFile, CONFIG_MAXIMUM_BYTES, null);
    const configuration = (() => {
      try {
        return validateLinghaoPassportV4IsolatedTestConfiguration(
          parseJson(configRead.bytes),
        );
      } finally {
        configRead.bytes.fill(0);
      }
    })();
    if (configuration.recipientSid !== configRead.ownerSid) {
      isolatedTestBlocker("protected_material_unavailable");
    }

    // Non-secret receipts are read and hash-bound before any authority or
    // secret work.
    const registryRead = await reader.read(
      configuration.registryReceiptFile,
      RECEIPT_MAXIMUM_BYTES,
      configuration.recipientSid,
    );
    try {
      verifyHash(registryRead.bytes, configuration.registryReceiptSha256);
      validateLinghaoPassportV4IsolatedTestRegistryReceipt(
        parseJson(registryRead.bytes),
      );
    } finally {
      registryRead.bytes.fill(0);
    }

    const hostRead = await reader.read(
      configuration.hostReceiptFile,
      RECEIPT_MAXIMUM_BYTES,
      configuration.recipientSid,
    );
    try {
      verifyHash(hostRead.bytes, configuration.hostReceiptSha256);
      validateLinghaoPassportV4IsolatedTestHostReceipt(
        parseJson(hostRead.bytes),
        configuration,
      );
    } finally {
      hostRead.bytes.fill(0);
    }

    await reader.assertDirectory(
      configuration.stateDirectory,
      configuration.recipientSid,
    );

    try {
      assertLinghaoPassportV4DurableAuthorityGate(environment);
    } catch {
      isolatedTestBlocker("database_gate_unavailable");
    }

    const authority = await (async (): Promise<LinghaoPassportV4DurableAuthority> => {
      try {
        const created = (
          options.authorityFactory ?? createDefaultAuthority
        )(environment);
        await created.assertReady();
        return created;
      } catch (error) {
        if (error instanceof LinghaoPassportV4IsolatedTestError) throw error;
        return isolatedTestBlocker("database_gate_unavailable");
      }
    })();

    const secretRead = await reader.read(
      configuration.secretFile,
      CLIENT_SECRET_MAXIMUM_BYTES,
      configuration.recipientSid,
    );
    const stateKeyRead = await reader.read(
      configuration.stateSealKeyFile,
      STATE_SEAL_KEY_MAXIMUM_BYTES,
      configuration.recipientSid,
    );
    try {
      const clientSecret = new TextDecoder("utf-8", { fatal: true })
        .decode(secretRead.bytes)
        .replace(/\n$/, "");
      const encodedStateKey = new TextDecoder("utf-8", { fatal: true })
        .decode(stateKeyRead.bytes)
        .replace(/\n$/, "");
      if (
        clientSecret.length < 32 ||
        clientSecret.length > 256 ||
        !/^[\x21-\x7e]+$/.test(clientSecret) ||
        clientSecret === encodedStateKey
      ) {
        isolatedTestBlocker("protected_material_unavailable");
      }
      return Object.freeze({
        status: "ready" as const,
        materials: Object.freeze({
          configuration,
          oidcProxyUrl,
          clientSecret,
          stateSealKey: decodeLinghaoPassportV4StateSealKey(encodedStateKey),
          authority,
        }),
      });
    } catch (error) {
      if (error instanceof LinghaoPassportV4IsolatedTestError) throw error;
      return isolatedTestBlocker("protected_material_unavailable");
    } finally {
      secretRead.bytes.fill(0);
      stateKeyRead.bytes.fill(0);
    }
  } catch (error) {
    if (error instanceof LinghaoPassportV4IsolatedTestError) {
      return Object.freeze({ status: "unavailable" as const, blocker: error.blocker });
    }
    return Object.freeze({
      status: "unavailable" as const,
      blocker: "protected_material_unavailable" as const,
    });
  }
}

export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_EXPECTED_STATE_KEY_FILE =
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_PATHS.stateSealKeyFile;
