import "server-only";

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { LocalMiniDramaParkComfyError } from "./errors";
import {
  assertSha256Hex,
  assertTimestamp,
  canonicalJson,
  isBoundedId,
  isPlainObject,
  isSha256Hex,
} from "./identity";
import { recomputeRun } from "./state";
import {
  LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_FILENAME,
  LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_VERSION,
  type ParkComfyRunStoreOpenResult,
  type ParkComfyRunStoreState,
  type ParkComfyPersistedRun,
  type ParkComfyPersistedShot,
} from "./types";

type Mutable<T> = {
  -readonly [K in keyof T]: T[K] extends ReadonlyArray<infer U>
    ? Mutable<U>[]
    : T[K] extends object
      ? Mutable<T[K]>
      : T[K];
};

export type ParkComfyMutableRun = Mutable<ParkComfyPersistedRun>;
export type ParkComfyMutableShot = Mutable<ParkComfyPersistedShot>;
type MutableRun = ParkComfyMutableRun;
type MutableStore = { version: 1; runs: Record<string, MutableRun> };

export type ParkComfyRunSaveResult = {
  readonly created: boolean;
  readonly run: ParkComfyPersistedRun;
};

export interface ParkComfyRunRepository {
  readonly kind: "memory" | "file";
  /** Load, validate and recover interrupted transitions. Safe to repeat. */
  open(): Promise<ParkComfyRunStoreOpenResult>;
  read(): ParkComfyRunStoreState;
  saveIfAbsent(run: ParkComfyPersistedRun): Promise<ParkComfyRunSaveResult>;
  update(
    runId: string,
    mutator: (run: MutableRun) => void,
  ): Promise<ParkComfyPersistedRun>;
  list(): ParkComfyPersistedRun[];
  stateFile(): string | null;
}

const CONTEXT_STATES = new Set([
  "none",
  "preparing",
  "prepared",
  "expired",
  "unknown",
  "failed",
]);
const REQUEST_STATES = new Set([
  "none",
  "submitting",
  "queued",
  "running",
  "succeeded",
  "unknown",
  "failed",
]);
const ARTIFACT_STATES = new Set([
  "none",
  "fetching",
  "verified",
  "adopted",
  "unknown",
  "failed",
  "blocked",
]);
const APPROVAL_STATES = new Set(["pending", "approved", "rejected"]);
const RUN_STATUSES = new Set([
  "queued",
  "running",
  "awaiting_query",
  "awaiting_approval",
  "ready_to_compose",
  "composing",
  "succeeded",
  "failed",
  "cancelled",
  "blocked",
]);
const COMPOSITION_STATES = new Set([
  "not_attempted",
  "blocked",
  "preparing",
  "submitting",
  "queued",
  "running",
  "verified",
  "succeeded",
  "unknown",
  "failed",
]);
const BLOCKER_CODE = /^[a-z][a-z0-9_]{1,63}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function corrupt(message = "The production run store is invalid."): never {
  throw new LocalMiniDramaParkComfyError("state_store_corrupt", { message });
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) corrupt(`Unknown field in ${label}.`);
  }
  for (const key of required) {
    if (!(key in value)) corrupt(`Missing field in ${label}.`);
  }
}

function optionalString(
  value: Record<string, unknown>,
  key: string,
  max = 200,
): string | undefined {
  if (!(key in value) || value[key] === undefined) return undefined;
  const entry = value[key];
  if (
    typeof entry !== "string" ||
    entry.length < 1 ||
    entry.length > max ||
    CONTROL_CHARACTERS.test(entry)
  ) {
    corrupt();
  }
  return entry;
}

function assertBlockers(value: unknown): void {
  if (!Array.isArray(value) || value.length > 64) corrupt();
  for (const blocker of value) {
    if (!isPlainObject(blocker)) corrupt();
    exactKeys(blocker, ["code", "message"], [], "blocker");
    if (typeof blocker.code !== "string" || !BLOCKER_CODE.test(blocker.code)) {
      corrupt();
    }
    if (
      typeof blocker.message !== "string" ||
      blocker.message.length < 1 ||
      blocker.message.length > 240 ||
      CONTROL_CHARACTERS.test(blocker.message)
    ) {
      corrupt();
    }
  }
}

function assertReferences(value: unknown): void {
  if (!Array.isArray(value) || value.length > 16) corrupt();
  for (const reference of value) {
    if (!isPlainObject(reference)) corrupt();
    exactKeys(
      reference,
      ["assetId", "contentHash", "bytes", "contentType"],
      [],
      "reference asset",
    );
    if (!isBoundedId(reference.assetId)) corrupt();
    if (!isSha256Hex(reference.contentHash)) corrupt();
    if (
      typeof reference.bytes !== "number" ||
      !Number.isSafeInteger(reference.bytes) ||
      reference.bytes <= 0
    ) {
      corrupt();
    }
    if (
      typeof reference.contentType !== "string" ||
      !/^(image|video)\/[a-z0-9.+-]{1,80}$/.test(reference.contentType)
    ) {
      corrupt();
    }
  }
}

function assertSnapshot(value: unknown): void {
  if (!isPlainObject(value)) corrupt();
  let encoded: string;
  try {
    encoded = canonicalJson(value);
  } catch {
    corrupt();
  }
  if (Buffer.byteLength(encoded, "utf8") > 64 * 1024) corrupt();
}

function assertPersistedArtifactMetadata(value: unknown): void {
  if (!isPlainObject(value)) corrupt();
  exactKeys(
    value,
    [
      "assetId",
      "url",
      "sha256",
      "mime",
      "bytes",
      "width",
      "height",
      "fps",
      "frames",
      "durationSeconds",
      "hasAudio",
    ],
    [],
    "artifact metadata",
  );
  if (!isBoundedId(value.assetId)) corrupt();
  if (
    typeof value.url !== "string" ||
    value.url.length < 1 ||
    value.url.length > 2048 ||
    CONTROL_CHARACTERS.test(value.url)
  ) {
    corrupt();
  }
  try {
    const url = new URL(value.url);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.hash
    ) {
      corrupt();
    }
  } catch {
    corrupt();
  }
  assertSha256Hex(value.sha256, "artifact sha256");
  if (value.mime !== "video/mp4") corrupt();
  for (const key of ["bytes", "width", "height", "frames"] as const) {
    if (
      typeof value[key] !== "number" ||
      !Number.isSafeInteger(value[key]) ||
      value[key] <= 0
    ) {
      corrupt();
    }
  }
  for (const key of ["fps", "durationSeconds"] as const) {
    if (
      typeof value[key] !== "number" ||
      !Number.isFinite(value[key]) ||
      value[key] <= 0
    ) {
      corrupt();
    }
  }
  if (typeof value.hasAudio !== "boolean") corrupt();
}

function assertContext(value: unknown, label: string): void {
  if (!isPlainObject(value)) corrupt();
  exactKeys(
    value,
    ["state", "updatedAt"],
    ["contextId", "expiresAt", "snapshotHash", "unknownReason", "errorCode"],
    label,
  );
  if (typeof value.state !== "string" || !CONTEXT_STATES.has(value.state)) {
    corrupt();
  }
  optionalString(value, "contextId");
  optionalString(value, "unknownReason", 240);
  optionalString(value, "errorCode", 128);
  if (value.expiresAt !== undefined) {
    if (
      typeof value.expiresAt !== "number" ||
      !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= 0
    ) {
      corrupt();
    }
  }
  if (value.snapshotHash !== undefined) {
    assertSha256Hex(value.snapshotHash, "context snapshot hash");
  }
  if (value.state === "prepared") {
    if (
      value.contextId === undefined ||
      value.expiresAt === undefined ||
      value.snapshotHash === undefined
    ) {
      corrupt();
    }
  }
  assertTimestamp(value.updatedAt, `${label} updatedAt`);
}

function assertRequest(
  value: unknown,
  label: string,
  expectedOperation: "video" | "compose",
): void {
  if (!isPlainObject(value)) corrupt();
  exactKeys(
    value,
    ["requestId", "operation", "state", "updatedAt"],
    ["inputHash", "jobId", "unknownReason", "errorCode"],
    label,
  );
  if (!isBoundedId(value.requestId)) corrupt();
  if (value.operation !== expectedOperation) corrupt();
  if (typeof value.state !== "string" || !REQUEST_STATES.has(value.state)) {
    corrupt();
  }
  if (value.inputHash !== undefined) {
    assertSha256Hex(value.inputHash, `${label} input hash`);
  }
  optionalString(value, "jobId");
  optionalString(value, "unknownReason", 240);
  optionalString(value, "errorCode", 128);
  if (
    ["queued", "running", "succeeded"].includes(value.state as string) &&
    value.inputHash === undefined
  ) {
    corrupt();
  }
  assertTimestamp(value.updatedAt, `${label} updatedAt`);
}

function assertArtifact(value: unknown): void {
  if (!isPlainObject(value)) corrupt();
  exactKeys(
    value,
    ["state", "updatedAt"],
    [
      "metadata",
      "projectAssetId",
      "contentSha256",
      "contentBytes",
      "unknownReason",
      "errorCode",
    ],
    "artifact",
  );
  if (typeof value.state !== "string" || !ARTIFACT_STATES.has(value.state)) {
    corrupt();
  }
  if (value.metadata !== undefined) {
    assertPersistedArtifactMetadata(value.metadata);
  }
  if (value.projectAssetId !== undefined && !isBoundedId(value.projectAssetId)) {
    corrupt();
  }
  if (value.contentSha256 !== undefined) {
    assertSha256Hex(value.contentSha256, "artifact content hash");
  }
  if (value.contentBytes !== undefined) {
    if (
      typeof value.contentBytes !== "number" ||
      !Number.isSafeInteger(value.contentBytes) ||
      value.contentBytes <= 0
    ) {
      corrupt();
    }
  }
  if (
    ["verified", "adopted"].includes(value.state as string) &&
    (value.metadata === undefined || value.contentSha256 === undefined)
  ) {
    corrupt();
  }
  if (value.state === "adopted" && value.metadata === undefined) corrupt();
  optionalString(value, "unknownReason", 240);
  optionalString(value, "errorCode", 128);
  assertTimestamp(value.updatedAt, "artifact updatedAt");
}

function assertShotHostBinding(value: unknown): void {
  if (!isPlainObject(value)) corrupt();
  exactKeys(
    value,
    [
      "registrationId",
      "sourceContextId",
      "hostProjectId",
      "hostProductionId",
      "hostShotId",
    ],
    [],
    "shot host binding",
  );
  for (const key of [
    "registrationId",
    "sourceContextId",
    "hostProjectId",
    "hostProductionId",
    "hostShotId",
  ] as const) {
    if (!isBoundedId(value[key])) corrupt();
  }
}

function assertComposeHostBinding(value: unknown): void {
  if (!isPlainObject(value)) corrupt();
  exactKeys(
    value,
    [
      "registrationId",
      "sourceContextId",
      "hostProjectId",
      "hostProductionId",
    ],
    [],
    "compose host binding",
  );
  for (const key of [
    "registrationId",
    "sourceContextId",
    "hostProjectId",
    "hostProductionId",
  ] as const) {
    if (!isBoundedId(value[key])) corrupt();
  }
}

function assertShot(value: unknown): void {
  if (!isPlainObject(value)) corrupt();
  exactKeys(
    value,
    [
      "shotId",
      "shotRef",
      "shotRevision",
      "order",
      "approval",
      "requestId",
      "snapshotHash",
      "snapshot",
      "references",
      "context",
      "request",
      "artifact",
      "blockers",
      "updatedAt",
    ],
    ["hostBinding"],
    "shot",
  );
  if (!isBoundedId(value.shotId) || !isBoundedId(value.shotRef)) corrupt();
  if (
    typeof value.shotRevision !== "number" ||
    !Number.isSafeInteger(value.shotRevision) ||
    value.shotRevision <= 0
  ) {
    corrupt();
  }
  if (
    typeof value.order !== "number" ||
    !Number.isSafeInteger(value.order) ||
    value.order <= 0
  ) {
    corrupt();
  }
  if (typeof value.approval !== "string" || !APPROVAL_STATES.has(value.approval)) {
    corrupt();
  }
  if (!isBoundedId(value.requestId)) corrupt();
  if (!isSha256Hex(value.snapshotHash)) corrupt();
  assertSnapshot(value.snapshot);
  assertReferences(value.references);
  if (value.hostBinding !== undefined) assertShotHostBinding(value.hostBinding);
  assertContext(value.context, "shot context");
  assertRequest(value.request, "shot request", "video");
  if (!isPlainObject(value.request) || value.request.requestId !== value.requestId) {
    corrupt();
  }
  assertArtifact(value.artifact);
  assertBlockers(value.blockers);
  assertTimestamp(value.updatedAt, "shot updatedAt");
}

function assertComposition(value: unknown): void {
  if (!isPlainObject(value)) corrupt();
  exactKeys(
    value,
    ["state", "context", "request", "artifact", "blockers"],
    ["startedAt", "completedAt", "hostBinding"],
    "composition",
  );
  if (
    typeof value.state !== "string" ||
    !COMPOSITION_STATES.has(value.state)
  ) {
    corrupt();
  }
  if (value.hostBinding !== undefined) {
    assertComposeHostBinding(value.hostBinding);
  }
  assertContext(value.context, "composition context");
  assertRequest(value.request, "composition request", "compose");
  assertArtifact(value.artifact);
  assertBlockers(value.blockers);
  if (value.startedAt !== undefined) {
    assertTimestamp(value.startedAt, "composition startedAt");
  }
  if (value.completedAt !== undefined) {
    assertTimestamp(value.completedAt, "composition completedAt");
  }
}

function assertRun(value: unknown): void {
  if (!isPlainObject(value)) corrupt();
  exactKeys(
    value,
    [
      "runId",
      "provider",
      "projectId",
      "projectRef",
      "dramaRef",
      "productionRef",
      "sourceRevision",
      "contextRevision",
      "runFingerprint",
      "shots",
      "status",
      "blockers",
      "composition",
      "createdAt",
      "updatedAt",
    ],
    ["idempotencyKey"],
    "run",
  );
  if (!isBoundedId(value.runId)) corrupt();
  if (value.provider !== "park-comfy") corrupt();
  if (
    typeof value.projectId !== "number" ||
    !Number.isSafeInteger(value.projectId) ||
    value.projectId <= 0
  ) {
    corrupt();
  }
  for (const key of [
    "projectRef",
    "dramaRef",
    "productionRef",
    "sourceRevision",
    "contextRevision",
    "runFingerprint",
  ] as const) {
    if (!isBoundedId(value[key])) corrupt();
  }
  if (!isSha256Hex(value.sourceRevision)) corrupt();
  if (!isSha256Hex(value.contextRevision)) corrupt();
  if (!isSha256Hex(value.runFingerprint)) corrupt();
  if (!Array.isArray(value.shots) || value.shots.length === 0 || value.shots.length > 32) {
    corrupt();
  }
  value.shots.forEach(assertShot);
  if (typeof value.status !== "string" || !RUN_STATUSES.has(value.status)) {
    corrupt();
  }
  assertBlockers(value.blockers);
  assertTimestamp(value.createdAt, "run createdAt");
  assertTimestamp(value.updatedAt, "run updatedAt");
  optionalString(value, "idempotencyKey", 128);
  assertComposition(value.composition);
}

function assertStore(
  value: unknown,
): asserts value is ParkComfyRunStoreState {
  if (!isPlainObject(value)) corrupt();
  if (value.version !== LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_VERSION) {
    throw new LocalMiniDramaParkComfyError("state_store_unsupported_version");
  }
  exactKeys(value, ["version", "runs"], [], "production run store");
  if (!isPlainObject(value.runs)) corrupt();
  for (const [key, run] of Object.entries(value.runs)) {
    assertRun(run);
    if ((run as ParkComfyPersistedRun).runId !== key) corrupt();
  }
}

function emptyStore(): ParkComfyRunStoreState {
  return { version: LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_VERSION, runs: {} };
}

function cloneRun(run: ParkComfyPersistedRun): ParkComfyPersistedRun {
  return structuredClone(run);
}

function recover(
  state: ParkComfyRunStoreState,
): { state: ParkComfyRunStoreState; open: ParkComfyRunStoreOpenResult } {
  const recoveredPreparing: string[] = [];
  const recoveredSubmitting: string[] = [];
  const recoveredArtifact: string[] = [];
  const recoveredComposition: string[] = [];
  const now = new Date().toISOString();
  const runs: Record<string, ParkComfyPersistedRun> = {};
  let anyChanged = false;
  for (const [runId, run] of Object.entries(state.runs)) {
    let runChanged = false;
    const shots = run.shots.map((shot) => {
      let context = shot.context;
      let request = shot.request;
      let artifact = shot.artifact;
      const blockers = [...shot.blockers];
      let updatedAt = shot.updatedAt;
      if (context.state === "preparing") {
        context = {
          ...context,
          state: "unknown",
          unknownReason: "in_flight",
          updatedAt: now,
        };
        blockers.push({
          code: "prepare_outcome_unknown",
          message: "上下文准备在重启前未确认；不允许自动重发。",
        });
        recoveredPreparing.push(`${runId}/${shot.shotId}`);
        updatedAt = now;
      }
      if (request.state === "submitting") {
        request = {
          ...request,
          state: "unknown",
          unknownReason: "in_flight",
          updatedAt: now,
        };
        blockers.push({
          code: "submit_outcome_unknown",
          message: "提交结果在重启前未确认；只能按原请求 ID 查询。",
        });
        recoveredSubmitting.push(`${runId}/${shot.shotId}`);
        updatedAt = now;
      }
      if (artifact.state === "fetching") {
        artifact = {
          ...artifact,
          state: "none",
          projectAssetId: undefined,
          contentSha256: undefined,
          contentBytes: undefined,
          updatedAt: now,
        };
        recoveredArtifact.push(`${runId}/${shot.shotId}`);
        updatedAt = now;
      }
      if (
        context === shot.context &&
        request === shot.request &&
        artifact === shot.artifact &&
        blockers.length === shot.blockers.length
      ) {
        return shot;
      }
      runChanged = true;
      return { ...shot, context, request, artifact, blockers, updatedAt };
    });
    let composition = run.composition;
    if (
      composition.state === "preparing" ||
      composition.state === "submitting"
    ) {
      const context = {
        ...composition.context,
        ...(composition.context.state === "preparing"
          ? { state: "unknown" as const, unknownReason: "in_flight", updatedAt: now }
          : {}),
      };
      const request = {
        ...composition.request,
        ...(composition.request.state === "submitting"
          ? { state: "unknown" as const, unknownReason: "in_flight", updatedAt: now }
          : {}),
      };
      composition = {
        ...composition,
        state: "unknown",
        context,
        request,
        blockers: [
          ...composition.blockers,
          {
            code: "composition_outcome_unknown",
            message: "最终合成结果在重启前未确认；不能报告为完成。",
          },
        ],
      };
      recoveredComposition.push(runId);
      runChanged = true;
    }
    if (composition.artifact.state === "fetching") {
      composition = {
        ...composition,
        artifact: {
          ...composition.artifact,
          state: "none",
          projectAssetId: undefined,
          contentSha256: undefined,
          contentBytes: undefined,
          updatedAt: now,
        },
      };
      recoveredComposition.push(runId);
      runChanged = true;
    }
    const next = recomputeRun({
      ...run,
      shots,
      composition,
      ...(runChanged ? { updatedAt: now } : {}),
    });
    if (
      next.status !== run.status ||
      JSON.stringify(next.blockers) !== JSON.stringify(run.blockers)
    ) {
      runChanged = true;
    }
    if (runChanged) {
      anyChanged = true;
      runs[runId] = { ...next, updatedAt: now };
    } else {
      runs[runId] = run;
    }
  }
  return {
    state: anyChanged ? { version: 1, runs } : state,
    open: {
      recoveredPreparing,
      recoveredSubmitting,
      recoveredArtifact,
      recoveredComposition,
    },
  };
}

function validateStateFile(stateFile: unknown): string {
  if (
    typeof stateFile !== "string" ||
    !stateFile.trim() ||
    stateFile.includes("\0")
  ) {
    throw new LocalMiniDramaParkComfyError("state_store_missing");
  }
  const resolved = path.resolve(stateFile);
  const segments = resolved
    .split(path.sep)
    .map((segment) => segment.toLowerCase());
  if (segments.includes("public")) {
    throw new LocalMiniDramaParkComfyError("state_store_path_unsafe", {
      message: "The production run store must not live under a public directory.",
    });
  }
  return resolved;
}

/** Resolve exactly one explicit state file or state directory. */
export function resolveParkComfyRunsFile(options: {
  stateFile?: unknown;
  stateDir?: unknown;
}): string {
  const hasFile = options.stateFile !== undefined && options.stateFile !== null;
  const hasDir = options.stateDir !== undefined && options.stateDir !== null;
  if (hasFile && hasDir) {
    throw new LocalMiniDramaParkComfyError("state_store_path_unsafe", {
      message: "Supply exactly one production run state file or directory.",
    });
  }
  if (!hasFile && !hasDir) {
    throw new LocalMiniDramaParkComfyError("state_store_missing");
  }
  if (hasDir) {
    if (
      typeof options.stateDir !== "string" ||
      !options.stateDir.trim() ||
      options.stateDir.includes("\0")
    ) {
      throw new LocalMiniDramaParkComfyError("state_store_missing");
    }
    return validateStateFile(
      path.join(options.stateDir, LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_FILENAME),
    );
  }
  return validateStateFile(options.stateFile);
}

export function defaultParkComfyRunsFile(
  cwd = process.cwd(),
): string {
  return validateStateFile(
    path.join(cwd, ".aistory-park-comfy", LOCAL_MINIDRAMA_PARK_COMFY_RUN_STORE_FILENAME),
  );
}

export function resolveParkComfyRunsFileFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (env.AISTORY_PARK_COMFY_RUNS_FILE || env.AISTORY_PARK_COMFY_RUNS_DIR) {
    return resolveParkComfyRunsFile({
      stateFile: env.AISTORY_PARK_COMFY_RUNS_FILE,
      stateDir: env.AISTORY_PARK_COMFY_RUNS_DIR,
    });
  }
  return defaultParkComfyRunsFile();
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

async function writeStateFile(
  filePath: string,
  state: ParkComfyRunStoreState,
): Promise<void> {
  const directory = path.dirname(filePath);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } catch {
    throw new LocalMiniDramaParkComfyError("state_store_unavailable");
  }
  const temp = path.join(
    directory,
    `.park-comfy-runs-${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temp, "wx", 0o600);
    await handle.writeFile(JSON.stringify(state, null, 2) + "\n", "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, filePath);
  } catch {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    throw new LocalMiniDramaParkComfyError("state_store_unavailable");
  }
}

export class FileParkComfyRunRepository implements ParkComfyRunRepository {
  readonly kind = "file" as const;

  private readonly filePath: string;
  private state: ParkComfyRunStoreState | undefined;
  private openResult: ParkComfyRunStoreOpenResult | undefined;
  private openPromise: Promise<ParkComfyRunStoreOpenResult> | undefined;

  constructor(stateFile: unknown) {
    this.filePath = validateStateFile(stateFile);
  }

  stateFile(): string {
    return this.filePath;
  }

  async open(): Promise<ParkComfyRunStoreOpenResult> {
    if (this.openResult !== undefined) return this.openResult;
    if (this.openPromise === undefined) {
      this.openPromise = this.loadAndRecover();
    }
    return this.openPromise;
  }

  read(): ParkComfyRunStoreState {
    if (this.state === undefined) {
      throw new LocalMiniDramaParkComfyError("state_store_unavailable", {
        message: "The production run store has not been opened.",
      });
    }
    return structuredClone(this.state);
  }

  list(): ParkComfyPersistedRun[] {
    return Object.values(this.read().runs)
      .map(cloneRun)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveIfAbsent(run: ParkComfyPersistedRun): Promise<ParkComfyRunSaveResult> {
    await this.open();
    return serialized(this.filePath, async () => {
      const state = this.requireState();
      const existing = state.runs[run.runId];
      if (existing !== undefined) {
        if (existing.runFingerprint !== run.runFingerprint) {
          throw new LocalMiniDramaParkComfyError("run_identity_conflict");
        }
        return { created: false, run: cloneRun(existing) };
      }
      for (const candidate of Object.values(state.runs)) {
        for (const shot of candidate.shots) {
          const next = run.shots.find((entry) => entry.requestId === shot.requestId);
          if (next !== undefined && next.snapshotHash !== shot.snapshotHash) {
            throw new LocalMiniDramaParkComfyError("shot_identity_conflict");
          }
        }
      }
      const next: ParkComfyRunStoreState = {
        version: 1,
        runs: { ...state.runs, [run.runId]: cloneRun(run) },
      };
      assertStore(next);
      await writeStateFile(this.filePath, next);
      this.state = next;
      return { created: true, run: cloneRun(run) };
    });
  }

  async update(
    runId: string,
    mutator: (run: MutableRun) => void,
  ): Promise<ParkComfyPersistedRun> {
    await this.open();
    return serialized(this.filePath, async () => {
      const state = this.requireState();
      const existing = state.runs[runId];
      if (existing === undefined) {
        throw new LocalMiniDramaParkComfyError("run_not_found");
      }
      const draft = structuredClone(state) as MutableStore;
      const run = draft.runs[runId];
      if (run === undefined) {
        throw new LocalMiniDramaParkComfyError("run_not_found");
      }
      mutator(run);
      const finalized = recomputeRun(run as unknown as ParkComfyPersistedRun);
      const next: ParkComfyRunStoreState = {
        version: 1,
        runs: { ...draft.runs, [runId]: { ...finalized } } as Record<
          string,
          ParkComfyPersistedRun
        >,
      };
      assertStore(next);
      await writeStateFile(this.filePath, next);
      this.state = next;
      return cloneRun(next.runs[runId] as ParkComfyPersistedRun);
    });
  }

  private requireState(): ParkComfyRunStoreState {
    if (this.state === undefined) {
      throw new LocalMiniDramaParkComfyError("state_store_unavailable");
    }
    return this.state;
  }

  private async loadAndRecover(): Promise<ParkComfyRunStoreOpenResult> {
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
        this.state = emptyStore();
        this.openResult = {
          recoveredPreparing: [],
          recoveredSubmitting: [],
          recoveredArtifact: [],
          recoveredComposition: [],
        };
        return this.openResult;
      }
      throw new LocalMiniDramaParkComfyError("state_store_unavailable");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LocalMiniDramaParkComfyError("state_store_corrupt");
    }
    assertStore(parsed);
    const recovered = recover(parsed);
    this.state = recovered.state;
    this.openResult = recovered.open;
    if (recovered.state !== parsed) {
      assertStore(recovered.state);
      await writeStateFile(this.filePath, recovered.state);
    }
    return this.openResult;
  }
}

export class InMemoryParkComfyRunRepository implements ParkComfyRunRepository {
  readonly kind = "memory" as const;

  private state: ParkComfyRunStoreState = emptyStore();
  private opened = false;

  async open(): Promise<ParkComfyRunStoreOpenResult> {
    this.opened = true;
    return {
      recoveredPreparing: [],
      recoveredSubmitting: [],
      recoveredArtifact: [],
      recoveredComposition: [],
    };
  }

  read(): ParkComfyRunStoreState {
    if (!this.opened) {
      throw new LocalMiniDramaParkComfyError("state_store_unavailable");
    }
    return structuredClone(this.state);
  }

  list(): ParkComfyPersistedRun[] {
    return Object.values(this.read().runs)
      .map(cloneRun)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async saveIfAbsent(run: ParkComfyPersistedRun): Promise<ParkComfyRunSaveResult> {
    await this.open();
    const existing = this.state.runs[run.runId];
    if (existing !== undefined) {
      if (existing.runFingerprint !== run.runFingerprint) {
        throw new LocalMiniDramaParkComfyError("run_identity_conflict");
      }
      return { created: false, run: cloneRun(existing) };
    }
    for (const candidate of Object.values(this.state.runs)) {
      for (const shot of candidate.shots) {
        const next = run.shots.find((entry) => entry.requestId === shot.requestId);
        if (next !== undefined && next.snapshotHash !== shot.snapshotHash) {
          throw new LocalMiniDramaParkComfyError("shot_identity_conflict");
        }
      }
    }
    this.state = {
      version: 1,
      runs: { ...this.state.runs, [run.runId]: cloneRun(run) },
    };
    return { created: true, run: cloneRun(run) };
  }

  async update(
    runId: string,
    mutator: (run: MutableRun) => void,
  ): Promise<ParkComfyPersistedRun> {
    await this.open();
    const existing = this.state.runs[runId];
    if (existing === undefined) {
      throw new LocalMiniDramaParkComfyError("run_not_found");
    }
    const draft = structuredClone(this.state) as MutableStore;
    const run = draft.runs[runId];
    if (run === undefined) {
      throw new LocalMiniDramaParkComfyError("run_not_found");
    }
    mutator(run);
    const finalized = recomputeRun(run as unknown as ParkComfyPersistedRun);
    this.state = {
      version: 1,
      runs: { ...draft.runs, [runId]: { ...finalized } } as Record<
        string,
        ParkComfyPersistedRun
      >,
    };
    return cloneRun(this.state.runs[runId] as ParkComfyPersistedRun);
  }

  stateFile(): string | null {
    return null;
  }
}

export function isParkComfyRunStoreState(
  value: unknown,
): value is ParkComfyRunStoreState {
  try {
    assertStore(value);
    return true;
  } catch {
    return false;
  }
}
