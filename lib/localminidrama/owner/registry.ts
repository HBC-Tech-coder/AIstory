import "server-only";

import { randomBytes } from "node:crypto";
import {
  mkdir,
  open,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";

import { LocalMiniDramaOwnerError } from "./errors";

/**
 * Server-only LocalMiniDrama numeric project owner registry.
 *
 * This is the *only* durable mapping from a donor numeric drama id to an
 * AIstory owner. It is deliberately not a Studio project table: online Studio
 * ids are strings in another repository/domain and are never coerced into a
 * LocalMiniDrama id. No HTTP route may bind/claim arbitrary existing ids;
 * bindings are appended only by the authenticated create boundary after the
 * donor returns the numeric id.
 *
 * Version 2 adds a bounded creation-intent state machine next to the unchanged
 * bindings. The donor create is non-idempotent, so a durable `pending` intent
 * is recorded *before* the donor call, and only that intent may pin the one
 * numeric id the donor returned. If the process dies after the donor side
 * effect but before the id is pinned, every exact retry stays
 * `unknown`/orphaned and never calls the donor again or claims an arbitrary id.
 *
 * Version-1 files parse as the same bindings with an empty intent set and are
 * written forward as version 2 on the next mutation; existing bindings are
 * never discarded.
 *
 * The single AIstory process is the only writer. Writes are serialized per
 * absolute path and always re-read/merge the durable file under the in-process
 * lock. Reads re-stat the file so a second instance's binding becomes visible.
 */

export const LOCAL_MINIDRAMA_OWNER_STORE_VERSION = 2 as const;
export const LOCAL_MINIDRAMA_OWNER_LEGACY_STORE_VERSION = 1 as const;
export const LOCAL_MINIDRAMA_OWNER_STORE_FILENAME =
  "localminidrama-owners.json" as const;
export const LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS = 1_000 as const;
export const LOCAL_MINIDRAMA_OWNER_MAX_INTENTS = 512 as const;
export const LOCAL_MINIDRAMA_OWNER_MAX_STATE_BYTES = 1_048_576 as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const BINDING_FIELDS = Object.freeze([
  "version",
  "projectId",
  "ownerKey",
  "requestId",
  "creationFingerprint",
  "createdAt",
] as const);
const INTENT_BASE_FIELDS = Object.freeze([
  "version",
  "ownerKey",
  "requestId",
  "creationFingerprint",
  "status",
  "createdAt",
  "updatedAt",
] as const);
const INTENT_PINNED_FIELDS = Object.freeze([
  ...INTENT_BASE_FIELDS,
  "projectId",
] as const);

export type LocalMiniDramaOwnerBindingVersion =
  | typeof LOCAL_MINIDRAMA_OWNER_LEGACY_STORE_VERSION
  | typeof LOCAL_MINIDRAMA_OWNER_STORE_VERSION;

export type LocalMiniDramaOwnerBinding = Readonly<{
  version: LocalMiniDramaOwnerBindingVersion;
  projectId: number;
  ownerKey: string;
  requestId: string;
  creationFingerprint: string;
  createdAt: string;
}>;

export type LocalMiniDramaCreationIntentStatus =
  | "pending"
  | "pinned"
  | "unknown";

/**
 * Durable pre-donor intent. `pending` means the donor call may be in flight or
 * may already have run; `pinned` carries exactly the one numeric id the donor
 * returned; `unknown` is the terminal orphaned state and is never re-driven.
 */
export type LocalMiniDramaCreationIntent = Readonly<{
  version: typeof LOCAL_MINIDRAMA_OWNER_STORE_VERSION;
  ownerKey: string;
  requestId: string;
  creationFingerprint: string;
  status: LocalMiniDramaCreationIntentStatus;
  projectId?: number;
  createdAt: string;
  updatedAt: string;
}>;

type OwnerStoreState = {
  version: typeof LOCAL_MINIDRAMA_OWNER_STORE_VERSION;
  bindings: Record<string, LocalMiniDramaOwnerBinding>;
  intents: Record<string, LocalMiniDramaCreationIntent>;
};

export type LocalMiniDramaBindableInput = Readonly<{
  projectId: number;
  ownerKey: string;
  requestId: string;
  creationFingerprint: string;
  createdAt: string;
}>;

export type LocalMiniDramaBindResult = Readonly<{
  kind: "created" | "existing";
  binding: LocalMiniDramaOwnerBinding;
}>;

export type LocalMiniDramaReplayLookup =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "match"; binding: LocalMiniDramaOwnerBinding }>
  | Readonly<{ kind: "conflict" }>;

export type LocalMiniDramaCreateIntentBegin =
  | Readonly<{ kind: "created"; intent: LocalMiniDramaCreationIntent }>
  | Readonly<{ kind: "bound"; binding: LocalMiniDramaOwnerBinding }>
  | Readonly<{ kind: "pinned"; intent: LocalMiniDramaCreationIntent }>
  | Readonly<{ kind: "unknown"; intent: LocalMiniDramaCreationIntent }>
  | Readonly<{ kind: "conflict" }>;

export interface LocalMiniDramaOwnerRegistry {
  readonly kind: "file";
  stateFile(): string;
  ensureReady(): Promise<void>;
  findByProjectId(
    projectId: number,
  ): Promise<LocalMiniDramaOwnerBinding | undefined>;
  listOwnedProjectIds(
    ownerKey: string,
    options?: { limit?: number },
  ): Promise<number[]>;
  lookupReplay(input: {
    ownerKey: string;
    requestId: string;
    creationFingerprint: string;
  }): Promise<LocalMiniDramaReplayLookup>;
  /**
   * Atomically record a pre-donor intent. Only the caller that receives
   * `created` may call the non-idempotent donor create.
   */
  beginCreateIntent(input: {
    ownerKey: string;
    requestId: string;
    creationFingerprint: string;
    createdAt?: string;
  }): Promise<LocalMiniDramaCreateIntentBegin>;
  /**
   * Atomically pin exactly the numeric id returned by the donor. A pinned
   * intent can only ever finalize that same id.
   */
  pinCreateIntentProject(input: {
    ownerKey: string;
    requestId: string;
    creationFingerprint: string;
    projectId: number;
    updatedAt?: string;
  }): Promise<LocalMiniDramaCreationIntent>;
  /** Durably mark a pending intent as orphaned/unknown. */
  markCreateIntentUnknown(input: {
    ownerKey: string;
    requestId: string;
    updatedAt?: string;
  }): Promise<LocalMiniDramaCreationIntent>;
  /**
   * Final owner binding for the create route. Requires the exact pinned
   * project id; it never appends a different id.
   */
  finalizeCreateIntent(
    input: LocalMiniDramaBindableInput,
  ): Promise<LocalMiniDramaBindResult>;
  bindCreatedProject(
    input: LocalMiniDramaBindableInput,
  ): Promise<LocalMiniDramaBindResult>;
}

function corrupt(message: string): never {
  throw new LocalMiniDramaOwnerError("owner_registry_corrupt", { message });
}

function unavailable(message?: string): never {
  throw new LocalMiniDramaOwnerError("owner_registry_unavailable", {
    ...(message === undefined ? {} : { message }),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

export function isLocalMiniDramaProjectId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2_147_483_647
  );
}

function assertBinding(value: unknown): asserts value is LocalMiniDramaOwnerBinding {
  if (!isPlainObject(value)) corrupt("binding is not an object");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== BINDING_FIELDS.length ||
    keys.some((key) => !(BINDING_FIELDS as readonly string[]).includes(key))
  ) {
    corrupt("binding fields are not exact");
  }
  if (
    record.version !== LOCAL_MINIDRAMA_OWNER_STORE_VERSION &&
    record.version !== LOCAL_MINIDRAMA_OWNER_LEGACY_STORE_VERSION
  ) {
    corrupt("binding version is not supported");
  }
  if (!isLocalMiniDramaProjectId(record.projectId)) corrupt("binding project id is invalid");
  if (typeof record.ownerKey !== "string" || !SHA256_HEX.test(record.ownerKey)) {
    corrupt("binding owner key is invalid");
  }
  if (typeof record.requestId !== "string" || !REQUEST_ID.test(record.requestId)) {
    corrupt("binding request id is invalid");
  }
  if (
    typeof record.creationFingerprint !== "string" ||
    !SHA256_HEX.test(record.creationFingerprint)
  ) {
    corrupt("binding creation fingerprint is invalid");
  }
  const createdAt = record.createdAt;
  if (
    typeof createdAt !== "string" ||
    createdAt.length > 64 ||
    CONTROL.test(createdAt) ||
    !Number.isFinite(Date.parse(createdAt))
  ) {
    corrupt("binding creation time is invalid");
  }
}

function assertTimestamp(value: unknown, field: string): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    CONTROL.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    corrupt(`intent ${field} is invalid`);
  }
}

function assertIntent(
  key: string,
  value: unknown,
): asserts value is LocalMiniDramaCreationIntent {
  if (!isPlainObject(value)) corrupt("intent is not an object");
  const record = value as Record<string, unknown>;
  if (record.version !== LOCAL_MINIDRAMA_OWNER_STORE_VERSION) {
    corrupt("intent version is not supported");
  }
  if (typeof record.ownerKey !== "string" || !SHA256_HEX.test(record.ownerKey)) {
    corrupt("intent owner key is invalid");
  }
  if (
    typeof record.requestId !== "string" ||
    !REQUEST_ID.test(record.requestId) ||
    record.requestId !== key
  ) {
    corrupt("intent request id is invalid");
  }
  if (
    typeof record.creationFingerprint !== "string" ||
    !SHA256_HEX.test(record.creationFingerprint)
  ) {
    corrupt("intent creation fingerprint is invalid");
  }
  const status = record.status;
  if (status !== "pending" && status !== "pinned" && status !== "unknown") {
    corrupt("intent status is not supported");
  }
  assertTimestamp(record.createdAt, "createdAt");
  assertTimestamp(record.updatedAt, "updatedAt");
  const keys = Object.keys(record);
  if (status === "pinned") {
    if (
      keys.length !== INTENT_PINNED_FIELDS.length ||
      keys.some((field) => !(INTENT_PINNED_FIELDS as readonly string[]).includes(field))
    ) {
      corrupt("pinned intent fields are not exact");
    }
    if (!isLocalMiniDramaProjectId(record.projectId)) {
      corrupt("pinned intent project id is invalid");
    }
    return;
  }
  if (
    keys.length !== INTENT_BASE_FIELDS.length ||
    keys.some((field) => !(INTENT_BASE_FIELDS as readonly string[]).includes(field))
  ) {
    corrupt("intent fields are not exact");
  }
  if ("projectId" in record) corrupt("intent project id is not allowed");
}

function assertBindings(value: unknown): asserts value is Record<
  string,
  LocalMiniDramaOwnerBinding
> {
  if (!isPlainObject(value)) corrupt("owner store bindings are invalid");
  const entries = Object.entries(value);
  if (entries.length > LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS) {
    corrupt("owner store exceeds the binding limit");
  }
  for (const [key, binding] of entries) {
    assertBinding(binding);
    if (key !== String(binding.projectId)) corrupt("owner store key mismatch");
  }
}

function assertIntents(value: unknown): asserts value is Record<
  string,
  LocalMiniDramaCreationIntent
> {
  if (!isPlainObject(value)) corrupt("owner store intents are invalid");
  const entries = Object.entries(value);
  if (entries.length > LOCAL_MINIDRAMA_OWNER_MAX_INTENTS) {
    corrupt("owner store exceeds the creation-intent limit");
  }
  for (const [key, intent] of entries) {
    assertIntent(key, intent);
  }
}

function assertState(value: unknown): asserts value is OwnerStoreState {
  if (!isPlainObject(value)) corrupt("owner store is not an object");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (record.version === LOCAL_MINIDRAMA_OWNER_LEGACY_STORE_VERSION) {
    if (keys.length !== 2 || !("bindings" in record)) {
      corrupt("owner store version/fields are not supported");
    }
    assertBindings(record.bindings);
    return;
  }
  if (record.version !== LOCAL_MINIDRAMA_OWNER_STORE_VERSION) {
    corrupt("owner store version/fields are not supported");
  }
  if (keys.length !== 3 || !("bindings" in record) || !("intents" in record)) {
    corrupt("owner store version/fields are not supported");
  }
  assertBindings(record.bindings);
  assertIntents(record.intents);
}

function emptyState(): OwnerStoreState {
  return {
    version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
    bindings: {},
    intents: {},
  };
}

/** Read a version-1 file forward without mutating it or dropping bindings. */
function normalizeState(value: unknown): OwnerStoreState {
  assertState(value);
  if (value.version === LOCAL_MINIDRAMA_OWNER_STORE_VERSION) return value;
  return {
    version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
    bindings: value.bindings,
    intents: {},
  };
}

function parseStateText(text: string): OwnerStoreState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    corrupt("owner store is not valid JSON");
  }
  return normalizeState(parsed);
}

function validateStateFile(stateFile: unknown): string {
  if (
    typeof stateFile !== "string" ||
    !stateFile.trim() ||
    stateFile.includes("\0")
  ) {
    throw new LocalMiniDramaOwnerError("owner_registry_unavailable", {
      message: "本地项目所有权状态路径缺失。",
    });
  }
  const resolved = path.resolve(stateFile);
  if (
    resolved
      .split(path.sep)
      .some((segment) => segment.toLowerCase() === "public")
  ) {
    throw new LocalMiniDramaOwnerError("owner_registry_unavailable", {
      message: "本地项目所有权状态不能位于 public 目录。",
    });
  }
  return resolved;
}

/** Resolve exactly one explicit state file or state directory. */
export function resolveLocalMiniDramaOwnerStoreFile(options: {
  stateFile?: unknown;
  stateDir?: unknown;
}): string {
  const hasFile = options.stateFile !== undefined && options.stateFile !== null;
  const hasDir = options.stateDir !== undefined && options.stateDir !== null;
  if (hasFile && hasDir) {
    throw new LocalMiniDramaOwnerError("owner_registry_unavailable", {
      message: "只能提供本地项目所有权文件或目录之一。",
    });
  }
  if (!hasFile && !hasDir) {
    throw new LocalMiniDramaOwnerError("owner_registry_unavailable", {
      message: "本地项目所有权状态路径缺失。",
    });
  }
  if (hasDir) {
    if (
      typeof options.stateDir !== "string" ||
      !options.stateDir.trim() ||
      options.stateDir.includes("\0")
    ) {
      throw new LocalMiniDramaOwnerError("owner_registry_unavailable", {
        message: "本地项目所有权状态目录无效。",
      });
    }
    return validateStateFile(
      path.join(options.stateDir, LOCAL_MINIDRAMA_OWNER_STORE_FILENAME),
    );
  }
  return validateStateFile(options.stateFile);
}

export function defaultLocalMiniDramaOwnerStoreFile(
  cwd = process.cwd(),
): string {
  return validateStateFile(
    path.join(cwd, ".aistory-park-comfy", LOCAL_MINIDRAMA_OWNER_STORE_FILENAME),
  );
}

export function resolveLocalMiniDramaOwnerStoreFileFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (
    env.AISTORY_LOCALMINIDRAMA_OWNERS_FILE ||
    env.AISTORY_LOCALMINIDRAMA_OWNERS_DIR
  ) {
    return resolveLocalMiniDramaOwnerStoreFile({
      stateFile: env.AISTORY_LOCALMINIDRAMA_OWNERS_FILE,
      stateDir: env.AISTORY_LOCALMINIDRAMA_OWNERS_DIR,
    });
  }
  return defaultLocalMiniDramaOwnerStoreFile();
}

const FILE_QUEUES = new Map<string, Promise<void>>();

async function serialized<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = FILE_QUEUES.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  FILE_QUEUES.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (FILE_QUEUES.get(key) === tail) FILE_QUEUES.delete(key);
  }
}

async function fileSignature(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    return unavailable() as never;
  }
}

/** Bounded read: refuse to load an oversized owner store into memory. */
async function readBoundedText(filePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(filePath, "r");
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    return unavailable() as never;
  }
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > LOCAL_MINIDRAMA_OWNER_MAX_STATE_BYTES) {
        corrupt("owner store exceeds the byte limit");
      }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (error instanceof LocalMiniDramaOwnerError) throw error;
    return unavailable() as never;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readStateStrict(filePath: string): Promise<OwnerStoreState> {
  const text = await readBoundedText(filePath);
  return text === null ? emptyState() : parseStateText(text);
}

async function writeStateFile(
  filePath: string,
  state: OwnerStoreState,
): Promise<void> {
  const directory = path.dirname(filePath);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } catch {
    unavailable("本地项目所有权状态目录不可写。");
  }
  const text = `${JSON.stringify(state, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > LOCAL_MINIDRAMA_OWNER_MAX_STATE_BYTES) {
    unavailable("本地项目所有权状态已达容量上限。");
  }
  const temp = path.join(
    directory,
    `.localminidrama-owners-${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temp, "wx", 0o600);
    await handle.writeFile(text, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, filePath);
  } catch {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    unavailable("本地项目所有权状态写入失败。");
  }
}

function validateBindableInput(
  input: LocalMiniDramaBindableInput,
): LocalMiniDramaOwnerBinding {
  if (!isLocalMiniDramaProjectId(input.projectId)) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
  if (!SHA256_HEX.test(input.ownerKey)) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
  if (!REQUEST_ID.test(input.requestId)) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
  if (!SHA256_HEX.test(input.creationFingerprint)) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
  if (!Number.isFinite(Date.parse(input.createdAt))) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
  return {
    version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
    projectId: input.projectId,
    ownerKey: input.ownerKey,
    requestId: input.requestId,
    creationFingerprint: input.creationFingerprint,
    createdAt: input.createdAt,
  };
}

function validateIntentInput(input: {
  ownerKey: string;
  requestId: string;
  creationFingerprint: string;
}): void {
  if (!SHA256_HEX.test(input.ownerKey)) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
  if (!REQUEST_ID.test(input.requestId)) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
  if (!SHA256_HEX.test(input.creationFingerprint)) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
}

function timestamps(createdAt?: string, updatedAt?: string): {
  createdAt: string;
  updatedAt: string;
} {
  const created = createdAt ?? new Date().toISOString();
  const updated = updatedAt ?? created;
  if (
    !Number.isFinite(Date.parse(created)) ||
    !Number.isFinite(Date.parse(updated))
  ) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
  return { createdAt: created, updatedAt: updated };
}

function sameBinding(
  left: LocalMiniDramaOwnerBinding,
  right: LocalMiniDramaOwnerBinding,
): boolean {
  return (
    left.projectId === right.projectId &&
    left.ownerKey === right.ownerKey &&
    left.requestId === right.requestId &&
    left.creationFingerprint === right.creationFingerprint
  );
}

function intentMatches(
  intent: LocalMiniDramaCreationIntent,
  input: { ownerKey: string; creationFingerprint: string },
): boolean {
  return (
    intent.ownerKey === input.ownerKey &&
    intent.creationFingerprint === input.creationFingerprint
  );
}

function writeFailure(error: unknown, message: string): never {
  if (
    error instanceof LocalMiniDramaOwnerError &&
    error.code === "owner_registry_unavailable"
  ) {
    throw new LocalMiniDramaOwnerError("owner_binding_failed", { message });
  }
  throw error;
}

/** Durable, server-only, atomically written owner registry. */
export class FileLocalMiniDramaOwnerRegistry
  implements LocalMiniDramaOwnerRegistry
{
  readonly kind = "file" as const;

  private readonly filePath: string;
  private cache: { signature: string | null; state: OwnerStoreState } | undefined;

  constructor(stateFile: unknown) {
    this.filePath = validateStateFile(stateFile);
  }

  stateFile(): string {
    return this.filePath;
  }

  private async readFresh(): Promise<OwnerStoreState> {
    const signature = await fileSignature(this.filePath);
    if (signature === null) {
      const state = emptyState();
      this.cache = { signature: null, state };
      return state;
    }
    if (this.cache !== undefined && this.cache.signature === signature) {
      return this.cache.state;
    }
    const state = await readStateStrict(this.filePath);
    this.cache = { signature, state };
    return state;
  }

  async ensureReady(): Promise<void> {
    await this.readFresh();
  }

  async findByProjectId(
    projectId: number,
  ): Promise<LocalMiniDramaOwnerBinding | undefined> {
    if (!isLocalMiniDramaProjectId(projectId)) {
      throw new LocalMiniDramaOwnerError("invalid_request");
    }
    const state = await this.readFresh();
    return state.bindings[String(projectId)];
  }

  async listOwnedProjectIds(
    ownerKey: string,
    options: { limit?: number } = {},
  ): Promise<number[]> {
    if (!SHA256_HEX.test(ownerKey)) {
      throw new LocalMiniDramaOwnerError("invalid_request");
    }
    const requested = options.limit;
    const limit =
      typeof requested === "number" && Number.isFinite(requested)
        ? Math.min(
            LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS,
            Math.max(1, Math.trunc(requested)),
          )
        : LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS;
    const state = await this.readFresh();
    return Object.values(state.bindings)
      .filter((binding) => binding.ownerKey === ownerKey)
      .map((binding) => binding.projectId)
      .sort((left, right) => left - right)
      .slice(0, limit);
  }

  async lookupReplay(input: {
    ownerKey: string;
    requestId: string;
    creationFingerprint: string;
  }): Promise<LocalMiniDramaReplayLookup> {
    if (
      !SHA256_HEX.test(input.ownerKey) ||
      !REQUEST_ID.test(input.requestId) ||
      !SHA256_HEX.test(input.creationFingerprint)
    ) {
      return { kind: "conflict" };
    }
    const state = await this.readFresh();
    const matches = Object.values(state.bindings).filter(
      (binding) =>
        binding.ownerKey === input.ownerKey &&
        binding.requestId === input.requestId,
    );
    if (matches.length === 0) return { kind: "none" };
    if (
      matches.length === 1 &&
      matches[0]!.creationFingerprint === input.creationFingerprint
    ) {
      return { kind: "match", binding: matches[0]! };
    }
    return { kind: "conflict" };
  }

  async beginCreateIntent(input: {
    ownerKey: string;
    requestId: string;
    creationFingerprint: string;
    createdAt?: string;
  }): Promise<LocalMiniDramaCreateIntentBegin> {
    validateIntentInput(input);
    const { createdAt, updatedAt } = timestamps(input.createdAt);
    return serialized(this.filePath, async () => {
      const current = await readStateStrict(this.filePath);

      const requestedBindings = Object.values(current.bindings).filter(
        (binding) => binding.requestId === input.requestId,
      );
      if (requestedBindings.length > 0) {
        const exact =
          requestedBindings.length === 1
            ? requestedBindings[0]!
            : undefined;
        if (
          exact !== undefined &&
          exact.ownerKey === input.ownerKey &&
          exact.creationFingerprint === input.creationFingerprint
        ) {
          return { kind: "bound", binding: exact } as const;
        }
        return { kind: "conflict" } as const;
      }

      const existingIntent = current.intents[input.requestId];
      if (existingIntent !== undefined) {
        if (!intentMatches(existingIntent, input)) {
          return { kind: "conflict" } as const;
        }
        if (existingIntent.status === "pinned") {
          return { kind: "pinned", intent: existingIntent } as const;
        }
        return { kind: "unknown", intent: existingIntent } as const;
      }

      if (
        Object.keys(current.intents).length >= LOCAL_MINIDRAMA_OWNER_MAX_INTENTS
      ) {
        unavailable("本地项目创建意图已达容量上限。");
      }

      const intent: LocalMiniDramaCreationIntent = {
        version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
        ownerKey: input.ownerKey,
        requestId: input.requestId,
        creationFingerprint: input.creationFingerprint,
        status: "pending",
        createdAt,
        updatedAt,
      };
      const next: OwnerStoreState = {
        version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
        bindings: current.bindings,
        intents: { ...current.intents, [intent.requestId]: intent },
      };
      assertState(next);
      await writeStateFile(this.filePath, next);
      this.cache = {
        signature: await fileSignature(this.filePath),
        state: next,
      };
      return { kind: "created", intent } as const;
    });
  }

  async pinCreateIntentProject(input: {
    ownerKey: string;
    requestId: string;
    creationFingerprint: string;
    projectId: number;
    updatedAt?: string;
  }): Promise<LocalMiniDramaCreationIntent> {
    validateIntentInput(input);
    if (!isLocalMiniDramaProjectId(input.projectId)) {
      throw new LocalMiniDramaOwnerError("invalid_request");
    }
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    if (!Number.isFinite(Date.parse(updatedAt))) {
      throw new LocalMiniDramaOwnerError("invalid_request");
    }
    return serialized(this.filePath, async () => {
      const current = await readStateStrict(this.filePath);
      const intent = current.intents[input.requestId];
      if (intent === undefined || !intentMatches(intent, input)) {
        throw new LocalMiniDramaOwnerError("owner_binding_unknown", {
          message:
            "创建结果状态未知：未再次调用本地创建接口，也不会自动认领任何项目。",
        });
      }
      if (intent.status === "pinned") {
        if (intent.projectId === input.projectId) return intent;
        throw new LocalMiniDramaOwnerError("owner_binding_conflict", {
          message:
            "该创建请求已固定另一个本地项目；不会改变已固定的项目。",
        });
      }
      if (intent.status !== "pending") {
        throw new LocalMiniDramaOwnerError("owner_binding_unknown", {
          message:
            "创建结果未知：该请求已记为孤立状态，不会再次调用创建接口或认领项目。",
        });
      }

      const existingProject = current.bindings[String(input.projectId)];
      if (existingProject !== undefined) {
        if (
          existingProject.ownerKey === input.ownerKey &&
          existingProject.requestId === input.requestId &&
          existingProject.creationFingerprint === input.creationFingerprint
        ) {
          return intent;
        }
        throw new LocalMiniDramaOwnerError("owner_binding_conflict", {
          message:
            "该本地项目 ID 已绑定其他创建者或不同创建请求；未改变任何绑定。",
        });
      }
      for (const candidate of Object.values(current.bindings)) {
        if (
          candidate.ownerKey === input.ownerKey &&
          candidate.requestId === input.requestId
        ) {
          throw new LocalMiniDramaOwnerError("owner_binding_conflict", {
            message:
              "同一创建请求已绑定另一个项目；新项目保持未绑定，不会被自动认领。",
          });
        }
      }

      const pinned: LocalMiniDramaCreationIntent = {
        version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
        ownerKey: intent.ownerKey,
        requestId: intent.requestId,
        creationFingerprint: intent.creationFingerprint,
        status: "pinned",
        projectId: input.projectId,
        createdAt: intent.createdAt,
        updatedAt,
      };
      const next: OwnerStoreState = {
        version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
        bindings: current.bindings,
        intents: { ...current.intents, [pinned.requestId]: pinned },
      };
      assertState(next);
      await writeStateFile(this.filePath, next);
      this.cache = {
        signature: await fileSignature(this.filePath),
        state: next,
      };
      return pinned;
    });
  }

  async markCreateIntentUnknown(input: {
    ownerKey: string;
    requestId: string;
    updatedAt?: string;
  }): Promise<LocalMiniDramaCreationIntent> {
    if (!SHA256_HEX.test(input.ownerKey)) {
      throw new LocalMiniDramaOwnerError("invalid_request");
    }
    if (!REQUEST_ID.test(input.requestId)) {
      throw new LocalMiniDramaOwnerError("invalid_request");
    }
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    return serialized(this.filePath, async () => {
      const current = await readStateStrict(this.filePath);
      const intent = current.intents[input.requestId];
      if (intent === undefined || intent.ownerKey !== input.ownerKey) {
        throw new LocalMiniDramaOwnerError("owner_binding_unknown", {
          message:
            "创建结果状态未知：未再次调用本地创建接口，也不会自动认领任何项目。",
        });
      }
      if (intent.status !== "pending") return intent;
      const unknown: LocalMiniDramaCreationIntent = {
        version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
        ownerKey: intent.ownerKey,
        requestId: intent.requestId,
        creationFingerprint: intent.creationFingerprint,
        status: "unknown",
        createdAt: intent.createdAt,
        updatedAt,
      };
      const next: OwnerStoreState = {
        version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
        bindings: current.bindings,
        intents: { ...current.intents, [unknown.requestId]: unknown },
      };
      assertState(next);
      await writeStateFile(this.filePath, next);
      this.cache = {
        signature: await fileSignature(this.filePath),
        state: next,
      };
      return unknown;
    });
  }

  async finalizeCreateIntent(
    input: LocalMiniDramaBindableInput,
  ): Promise<LocalMiniDramaBindResult> {
    const binding = validateBindableInput(input);
    return serialized(this.filePath, async () => {
      const current = await readStateStrict(this.filePath);
      // A concurrent exact finalize may already have persisted the binding and
      // cleared the intent; returning that same binding is idempotent and never
      // returns a different project.
      const existing = current.bindings[String(binding.projectId)];
      if (existing !== undefined) {
        if (!sameBinding(existing, binding)) {
          throw new LocalMiniDramaOwnerError("owner_binding_conflict", {
            message:
              "该本地项目 ID 已绑定其他创建者或不同创建请求；未改变任何绑定。",
          });
        }
        const remaining = current.intents[binding.requestId];
        if (remaining !== undefined) {
          const next: OwnerStoreState = {
            version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
            bindings: current.bindings,
            intents: omitIntent(current.intents, binding.requestId),
          };
          try {
            await writeStateFile(this.filePath, next);
          } catch (error) {
            writeFailure(error, "项目已创建但未能持久化创建者绑定；该项目不会被自动认领。");
          }
          this.cache = {
            signature: await fileSignature(this.filePath),
            state: next,
          };
        }
        return { kind: "existing", binding: existing };
      }

      const intent = current.intents[binding.requestId];
      if (
        intent === undefined ||
        !intentMatches(intent, binding) ||
        intent.status !== "pinned"
      ) {
        throw new LocalMiniDramaOwnerError("owner_binding_unknown", {
          message:
            "创建结果未知：只有已固定的同一个本地项目才能完成绑定。",
        });
      }
      if (intent.projectId !== binding.projectId) {
        throw new LocalMiniDramaOwnerError("owner_binding_conflict", {
          message:
            "创建请求固定的本地项目与返回项目不一致；不会绑定其它项目。",
        });
      }

      for (const candidate of Object.values(current.bindings)) {
        if (
          candidate.ownerKey === binding.ownerKey &&
          candidate.requestId === binding.requestId
        ) {
          throw new LocalMiniDramaOwnerError("owner_binding_conflict", {
            message:
              "同一创建请求已绑定另一个项目；新项目保持未绑定，不会被自动认领。",
          });
        }
      }
      if (
        Object.keys(current.bindings).length >=
        LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS
      ) {
        unavailable("本地项目所有权状态已达容量上限。");
      }
      const next: OwnerStoreState = {
        version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
        bindings: {
          ...current.bindings,
          [String(binding.projectId)]: binding,
        },
        intents: omitIntent(current.intents, binding.requestId),
      };
      assertState(next);
      try {
        await writeStateFile(this.filePath, next);
      } catch (error) {
        writeFailure(error, "项目已创建但未能持久化创建者绑定；该项目不会被自动认领。");
      }
      this.cache = {
        signature: await fileSignature(this.filePath),
        state: next,
      };
      return { kind: "created", binding };
    });
  }

  async bindCreatedProject(
    input: LocalMiniDramaBindableInput,
  ): Promise<LocalMiniDramaBindResult> {
    const binding = validateBindableInput(input);
    return serialized(this.filePath, async () => {
      // Re-read and validate the durable file inside the serialized operation so
      // a second instance's binding is never silently dropped.
      const current = await readStateStrict(this.filePath);
      const existing = current.bindings[String(binding.projectId)];
      if (existing !== undefined) {
        if (sameBinding(existing, binding)) {
          return { kind: "existing", binding: existing };
        }
        throw new LocalMiniDramaOwnerError("owner_binding_conflict", {
          message:
            "该本地项目 ID 已绑定其他创建者或不同创建请求；未改变任何绑定。",
        });
      }
      for (const candidate of Object.values(current.bindings)) {
        if (
          candidate.ownerKey === binding.ownerKey &&
          candidate.requestId === binding.requestId
        ) {
          // The same request id cannot silently bind a second donor project.
          throw new LocalMiniDramaOwnerError("owner_binding_conflict", {
            message:
              "同一创建请求已绑定另一个项目；新项目保持未绑定，不会被自动认领。",
          });
        }
      }
      if (
        Object.keys(current.bindings).length >=
        LOCAL_MINIDRAMA_OWNER_MAX_BINDINGS
      ) {
        unavailable("本地项目所有权状态已达容量上限。");
      }
      const next: OwnerStoreState = {
        version: LOCAL_MINIDRAMA_OWNER_STORE_VERSION,
        bindings: {
          ...current.bindings,
          [String(binding.projectId)]: binding,
        },
        intents: omitIntent(current.intents, binding.requestId),
      };
      assertState(next);
      try {
        await writeStateFile(this.filePath, next);
      } catch (error) {
        writeFailure(error, "项目已创建但未能持久化创建者绑定；该项目不会被自动认领。");
      }
      this.cache = {
        signature: await fileSignature(this.filePath),
        state: next,
      };
      return { kind: "created", binding };
    });
  }
}

function omitIntent(
  intents: Record<string, LocalMiniDramaCreationIntent>,
  requestId: string,
): Record<string, LocalMiniDramaCreationIntent> {
  if (intents[requestId] === undefined) return intents;
  const next = { ...intents };
  delete next[requestId];
  return next;
}

const DEFAULT_REGISTRIES = new Map<string, LocalMiniDramaOwnerRegistry>();

/** Resolve the registry for the current env/path, preserving one instance. */
export function getLocalMiniDramaOwnerRegistry(
  env: NodeJS.ProcessEnv = process.env,
): LocalMiniDramaOwnerRegistry {
  const file = resolveLocalMiniDramaOwnerStoreFileFromEnv(env);
  const existing = DEFAULT_REGISTRIES.get(file);
  if (existing !== undefined) return existing;
  const created = new FileLocalMiniDramaOwnerRegistry(file);
  DEFAULT_REGISTRIES.set(file, created);
  return created;
}

/** Explicit seam for focused tests and injected boundaries. */
export function createLocalMiniDramaOwnerRegistry(
  stateFile: unknown,
): LocalMiniDramaOwnerRegistry {
  return new FileLocalMiniDramaOwnerRegistry(stateFile);
}
