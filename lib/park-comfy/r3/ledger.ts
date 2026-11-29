import "server-only";

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { ParkComfyError } from "../errors";
import { isPlainObject } from "../guards";
import type { ParkComfyUnknownReason } from "../types";
import type { ParkComfyR3OperationState, ParkComfyR3Status } from "./types";

/**
 * Durable park-comfy R3 operation ledger.
 *
 * The ledger is the stable-request authority: a submit persists `sending` and
 * the immutable binding before the POST, a restart coerces `sending` to
 * `unknown`, and every material transition is written before its method
 * returns. The file-backed implementation serializes writes inside one process
 * and uses atomic replace; it deliberately does NOT claim multi-process writer
 * safety. Run exactly one writer per state file.
 *
 * The context snapshot contains private AIstory prompt/reference metadata, so
 * the file must live under a server-only, gitignored, protected local directory
 * (for example `.aistory-park-comfy/`). It is never a browser artifact.
 */
export const PARK_COMFY_LEDGER_VERSION = 1 as const;
export const PARK_COMFY_STATE_FILENAME =
  "park-comfy-operation-ledger.json" as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const BOUNDED_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const REQUEST_STATES = new Set([
  "sending",
  "known",
  "unknown",
  "terminal",
  "rejected",
  "conflict",
]);
const UNKNOWN_REASONS = new Set<ParkComfyUnknownReason>([
  "network_error",
  "timeout",
  "in_flight",
  "not_found",
  "invalid_response",
  "remote_unknown",
  "server_error",
]);
const OPERATION_STATES = new Set<ParkComfyR3OperationState>([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
]);

export type ParkComfyRequestState =
  | "sending"
  | "known"
  | "unknown"
  | "terminal"
  | "rejected"
  | "conflict";

export type ParkComfyPersistedContext = {
  contextId: string;
  registrationId: string;
  sourceContextId: string;
  snapshotHash: string;
  allowedOperations: ["keyframe"];
  /** Private host-resolved source snapshot; server-only, never a browser DTO. */
  snapshot: Readonly<Record<string, unknown>>;
  /** Factory expiry in epoch seconds. */
  expiresAt: number;
  createdAt: string;
  updatedAt: string;
};

export type ParkComfyPersistedStatus = ParkComfyR3Status;

export type ParkComfyPersistedCancel = {
  cancelRequestId: string;
  originalRequestId: string;
  contextId: string;
  cancelOutcome: string;
  terminal: boolean;
  cancelled: boolean;
  status?: ParkComfyPersistedStatus;
  unknownReason?: ParkComfyUnknownReason;
  updatedAt: string;
};

export type ParkComfyPersistedRequest = {
  requestId: string;
  contextId: string;
  fingerprint: string;
  operation: "keyframe";
  state: ParkComfyRequestState;
  lastStatus?: ParkComfyPersistedStatus;
  /** Internal factory job id; never projected to public DTOs or logs. */
  jobId?: string;
  unknownReason?: ParkComfyUnknownReason;
  /** Internal safe reason code; never projected to public DTOs. */
  errorCode?: string;
  cancels: Record<string, ParkComfyPersistedCancel>;
  createdAt: string;
  updatedAt: string;
};

export type ParkComfyLedgerState = {
  version: typeof PARK_COMFY_LEDGER_VERSION;
  contexts: Record<string, ParkComfyPersistedContext>;
  requests: Record<string, ParkComfyPersistedRequest>;
};

export type ParkComfyLedgerOpenResult = {
  /** Request ids that were persisted `sending` and recovered to `unknown`. */
  readonly recoveredSending: readonly string[];
};

export interface ParkComfyOperationLedger {
  readonly kind: "memory" | "file";
  /** Load, validate and persist recovery. Safe to call repeatedly. */
  open(): Promise<ParkComfyLedgerOpenResult>;
  /** Snapshot of the current durable state. Requires `open()` first. */
  read(): ParkComfyLedgerState;
  /**
   * Serialized read-modify-write. The mutator receives a draft clone; the
   * draft is persisted atomically before the mutator's result is returned.
   */
  update<T>(mutator: (draft: ParkComfyLedgerState) => T): Promise<T>;
  /** The protected server-only state file, when file-backed. */
  stateFile(): string | null;
}

export function emptyParkComfyLedgerState(): ParkComfyLedgerState {
  return {
    version: PARK_COMFY_LEDGER_VERSION,
    contexts: {},
    requests: {},
  };
}

function corrupt(): never {
  throw new ParkComfyError("state_store_corrupt");
}

function cloneState(state: ParkComfyLedgerState): ParkComfyLedgerState {
  return JSON.parse(JSON.stringify(state)) as ParkComfyLedgerState;
}

function assertExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) corrupt();
  }
  for (const key of required) {
    if (!(key in value)) corrupt();
  }
  void label;
}

function assertBoundedId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !BOUNDED_ID.test(value)) corrupt();
}

function assertSha256(value: unknown): asserts value is string {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) corrupt();
}

function assertTimestamp(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    !Number.isFinite(Date.parse(value))
  ) {
    corrupt();
  }
}

function assertStatus(value: unknown): asserts value is ParkComfyPersistedStatus {
  if (!isPlainObject(value)) corrupt();
  assertExactKeys(
    value,
    [
      "requestId",
      "contextId",
      "projectId",
      "productionId",
      "shotId",
      "taskId",
      "shotRevision",
      "operation",
      "inputHash",
      "status",
      "cancelRequested",
    ],
    ["errorCode"],
    "persisted status",
  );
  assertBoundedId(value.requestId);
  assertBoundedId(value.contextId);
  assertBoundedId(value.projectId);
  assertBoundedId(value.productionId);
  assertBoundedId(value.shotId);
  assertBoundedId(value.taskId);
  if (
    typeof value.shotRevision !== "number" ||
    !Number.isSafeInteger(value.shotRevision) ||
    value.shotRevision <= 0
  ) {
    corrupt();
  }
  if (value.operation !== "keyframe") corrupt();
  assertSha256(value.inputHash);
  if (typeof value.status !== "string" || !OPERATION_STATES.has(value.status as ParkComfyR3OperationState)) {
    corrupt();
  }
  if (typeof value.cancelRequested !== "boolean") corrupt();
  if ("errorCode" in value) assertBoundedId(value.errorCode);
}

function assertCancel(value: unknown): asserts value is ParkComfyPersistedCancel {
  if (!isPlainObject(value)) corrupt();
  assertExactKeys(
    value,
    [
      "cancelRequestId",
      "originalRequestId",
      "contextId",
      "cancelOutcome",
      "terminal",
      "cancelled",
      "updatedAt",
    ],
    ["status", "unknownReason"],
    "persisted cancel",
  );  assertBoundedId(value.cancelRequestId);
  assertBoundedId(value.originalRequestId);
  assertBoundedId(value.contextId);
  if (
    typeof value.cancelOutcome !== "string" ||
    value.cancelOutcome.length < 1 ||
    value.cancelOutcome.length > 64 ||
    CONTROL_CHARACTERS.test(value.cancelOutcome)
  ) {
    corrupt();
  }
  if (typeof value.terminal !== "boolean" || typeof value.cancelled !== "boolean") {
    corrupt();
  }
  if ("status" in value && value.status !== undefined) assertStatus(value.status);
  if ("unknownReason" in value && value.unknownReason !== undefined) {
    if (
      typeof value.unknownReason !== "string" ||
      !UNKNOWN_REASONS.has(value.unknownReason as ParkComfyUnknownReason)
    ) {
      corrupt();
    }
  }
  assertTimestamp(value.updatedAt);
}

function assertContext(value: unknown): asserts value is ParkComfyPersistedContext {
  if (!isPlainObject(value)) corrupt();
  assertExactKeys(
    value,
    [
      "contextId",
      "registrationId",
      "sourceContextId",
      "snapshotHash",
      "allowedOperations",
      "snapshot",
      "expiresAt",
      "createdAt",
      "updatedAt",
    ],
    [],
    "persisted context",
  );
  if (typeof value.contextId !== "string" || !/^ctx_[0-9a-f]{64}$/.test(value.contextId)) {
    corrupt();
  }
  assertBoundedId(value.registrationId);
  assertBoundedId(value.sourceContextId);
  assertSha256(value.snapshotHash);
  if (
    !Array.isArray(value.allowedOperations) ||
    value.allowedOperations.length !== 1 ||
    value.allowedOperations[0] !== "keyframe"
  ) {
    corrupt();
  }
  if (!isPlainObject(value.snapshot)) corrupt();
  if (
    typeof value.expiresAt !== "number" ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= 0
  ) {
    corrupt();
  }
  assertTimestamp(value.createdAt);
  assertTimestamp(value.updatedAt);
}

function assertRequest(value: unknown): asserts value is ParkComfyPersistedRequest {
  if (!isPlainObject(value)) corrupt();
  assertExactKeys(
    value,
    [
      "requestId",
      "contextId",
      "fingerprint",
      "operation",
      "state",
      "cancels",
      "createdAt",
      "updatedAt",
    ],
    ["lastStatus", "jobId", "unknownReason", "errorCode"],
    "persisted request",
  );
  assertBoundedId(value.requestId);
  assertBoundedId(value.contextId);
  assertSha256(value.fingerprint);
  if (value.operation !== "keyframe") corrupt();
  if (
    typeof value.state !== "string" ||
    !REQUEST_STATES.has(value.state)
  ) {
    corrupt();
  }
  if ("lastStatus" in value && value.lastStatus !== undefined) {
    assertStatus(value.lastStatus);
  }
  if ("jobId" in value && value.jobId !== undefined) assertBoundedId(value.jobId);
  if ("unknownReason" in value && value.unknownReason !== undefined) {
    if (
      typeof value.unknownReason !== "string" ||
      !UNKNOWN_REASONS.has(value.unknownReason as ParkComfyUnknownReason)
    ) {
      corrupt();
    }
  }
  if ("errorCode" in value && value.errorCode !== undefined) {
    assertBoundedId(value.errorCode);
  }
  if (!isPlainObject(value.cancels)) corrupt();
  for (const cancel of Object.values(value.cancels)) {
    assertCancel(cancel);
    if (cancel.originalRequestId !== value.requestId) corrupt();
  }
  assertTimestamp(value.createdAt);
  assertTimestamp(value.updatedAt);
}

function assertLedgerState(value: unknown): asserts value is ParkComfyLedgerState {
  if (!isPlainObject(value)) corrupt();
  if (value.version !== PARK_COMFY_LEDGER_VERSION) {
    throw new ParkComfyError("state_store_unsupported_version");
  }
  assertExactKeys(
    value,
    ["version", "contexts", "requests"],
    [],
    "ledger state",
  );
  if (!isPlainObject(value.contexts) || !isPlainObject(value.requests)) {
    corrupt();
  }
  for (const [key, context] of Object.entries(value.contexts)) {
    assertContext(context);
    if (context.contextId !== key) corrupt();
  }
  for (const [key, request] of Object.entries(value.requests)) {
    assertRequest(request);
    if (request.requestId !== key) corrupt();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch {
    // Directory fsync is not supported on every platform, notably Windows.
    // Process-restart durability is still covered by the file fsync + rename.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function validateStateFile(stateFile: unknown): string {
  if (
    typeof stateFile !== "string" ||
    !stateFile.trim() ||
    stateFile.includes("\0")
  ) {
    throw new ParkComfyError("state_store_missing");
  }
  const resolved = path.resolve(stateFile);
  if (!path.isAbsolute(resolved)) {
    throw new ParkComfyError("state_store_path_unsafe");
  }
  const segments = resolved.split(path.sep).map((segment) => segment.toLowerCase());
  if (segments.includes("public")) {
    throw new ParkComfyError("state_store_path_unsafe", {
      message:
        "The park-comfy operation ledger must not live under a public directory.",
    });
  }
  return resolved;
}

/**
 * Resolve an explicit production ledger file. Exactly one of `stateFile` or
 * `stateDir` must be supplied; there is no hard-coded default location.
 */
export function resolveParkComfyStateFile(options: {
  stateFile?: unknown;
  stateDir?: unknown;
}): string {
  const hasFile = options.stateFile !== undefined && options.stateFile !== null;
  const hasDir = options.stateDir !== undefined && options.stateDir !== null;
  if (hasFile && hasDir) {
    throw new ParkComfyError("state_store_path_unsafe", {
      message:
        "Supply exactly one park-comfy state file or state directory, not both.",
    });
  }
  if (!hasFile && !hasDir) {
    throw new ParkComfyError("state_store_missing");
  }
  if (hasDir) {
    if (
      typeof options.stateDir !== "string" ||
      !options.stateDir.trim() ||
      options.stateDir.includes("\0")
    ) {
      throw new ParkComfyError("state_store_missing");
    }
    return validateStateFile(
      path.join(options.stateDir, PARK_COMFY_STATE_FILENAME),
    );
  }
  return validateStateFile(options.stateFile);
}

export class FileParkComfyOperationLedger implements ParkComfyOperationLedger {
  readonly kind = "file" as const;

  private readonly filePath: string;
  private state: ParkComfyLedgerState | undefined;
  private openResult: ParkComfyLedgerOpenResult | undefined;
  private openPromise: Promise<ParkComfyLedgerOpenResult> | undefined;
  private tail: Promise<void> = Promise.resolve();

  constructor(stateFile: unknown) {
    this.filePath = validateStateFile(stateFile);
  }

  stateFile(): string {
    return this.filePath;
  }

  async open(): Promise<ParkComfyLedgerOpenResult> {
    if (this.openResult !== undefined) return this.openResult;
    if (this.openPromise === undefined) {
      this.openPromise = this.loadAndRecover();
    }
    return this.openPromise;
  }

  read(): ParkComfyLedgerState {
    if (this.state === undefined) {
      throw new ParkComfyError("state_store_unavailable", {
        message: "The park-comfy operation ledger has not been opened.",
      });
    }
    return cloneState(this.state);
  }

  async update<T>(
    mutator: (draft: ParkComfyLedgerState) => T,
  ): Promise<T> {
    await this.open();
    const previous = this.tail;
    let release: () => void = () => undefined;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    try {
      if (this.state === undefined) {
        throw new ParkComfyError("state_store_unavailable");
      }
      const draft = cloneState(this.state);
      const result = mutator(draft);
      const next = cloneState(draft);
      assertLedgerState(next);
      await this.writeState(next);
      this.state = next;
      return result;
    } finally {
      release();
    }
  }

  private async loadAndRecover(): Promise<ParkComfyLedgerOpenResult> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        const empty = emptyParkComfyLedgerState();
        this.state = empty;
        this.openResult = { recoveredSending: [] };
        return this.openResult;
      }
      throw new ParkComfyError("state_store_unavailable");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ParkComfyError("state_store_corrupt");
    }
    assertLedgerState(parsed);
    const recovered: string[] = [];
    const now = new Date().toISOString();
    for (const request of Object.values(parsed.requests)) {
      if (request.state === "sending") {
        request.state = "unknown";
        if (request.unknownReason === undefined) {
          request.unknownReason = "in_flight";
        }
        request.updatedAt = now;
        recovered.push(request.requestId);
      }
    }
    if (recovered.length > 0) {
      await this.writeState(parsed);
    }
    this.state = parsed;
    this.openResult = { recoveredSending: recovered };
    return this.openResult;
  }

  private async writeState(state: ParkComfyLedgerState): Promise<void> {
    const directory = path.dirname(this.filePath);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    } catch {
      throw new ParkComfyError("state_store_unavailable");
    }
    const temp = path.join(
      directory,
      `.park-comfy-ledger-${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}.tmp`,
    );
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temp, "wx", 0o600);
      await handle.writeFile(JSON.stringify(state, null, 2) + "\n", "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temp, this.filePath);
    } catch {
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      throw new ParkComfyError("state_store_unavailable");
    }
    await syncDirectory(directory);
  }
}

/**
 * Explicit in-memory ledger for isolated tests only. Production construction
 * never falls back to it, and it does not survive a process restart.
 */
export class InMemoryParkComfyOperationLedger
  implements ParkComfyOperationLedger
{
  readonly kind = "memory" as const;

  private state: ParkComfyLedgerState = emptyParkComfyLedgerState();
  private opened = false;
  private tail: Promise<void> = Promise.resolve();

  async open(): Promise<ParkComfyLedgerOpenResult> {
    this.opened = true;
    return { recoveredSending: [] };
  }

  read(): ParkComfyLedgerState {
    if (!this.opened) {
      throw new ParkComfyError("state_store_unavailable");
    }
    return cloneState(this.state);
  }

  async update<T>(
    mutator: (draft: ParkComfyLedgerState) => T,
  ): Promise<T> {
    await this.open();
    const previous = this.tail;
    let release: () => void = () => undefined;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    try {
      const draft = cloneState(this.state);
      const result = mutator(draft);
      const next = cloneState(draft);
      assertLedgerState(next);
      this.state = next;
      return result;
    } finally {
      release();
    }
  }

  stateFile(): string | null {
    return null;
  }
}
