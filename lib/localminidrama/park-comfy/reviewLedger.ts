import "server-only";

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { LocalMiniDramaParkComfyError } from "./errors";
import { canonicalJson, sha256HexValue } from "./identity";
import {
  LOCAL_DRAMA_REVIEW_ID,
  sameReviewSourceRevision,
  type LocalDramaReviewRecord,
  type LocalDramaReviewSourceRevision,
} from "./localDramaReview";
import { parseLocalDramaReviewRecord } from "./localDramaReview/validate";
import { resolveParkComfyRunsFileFromEnv } from "./repository";

export const PARK_COMFY_REVIEW_LEDGER_VERSION = 1 as const;
export const PARK_COMFY_REVIEW_LEDGER_FILENAME =
  "localminidrama-review-intents.json" as const;
export const PARK_COMFY_REVIEW_LEDGER_MAX_RECORDS = 256;
export const PARK_COMFY_REVIEW_LEDGER_MAX_BYTES = 2 * 1024 * 1024;
export const PARK_COMFY_REVIEW_NAMESPACE =
  "aistory.localminidrama.park-comfy.review.v1" as const;

const BOUNDED = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export type ParkComfyReviewIdentity = {
  readonly projectId: number;
  readonly externalProjectId: string;
  readonly sourceRevision: LocalDramaReviewSourceRevision;
  readonly sourceContextId: string;
  readonly sourceShotId: string;
  readonly productionId: string;
  readonly hostShotId: string;
  readonly referenceSha256: string;
  readonly reviewer: { readonly issuer: string; readonly subject: string };
};

export type ParkComfyReviewLedgerStatus =
  | "pending"
  | "approved"
  | "unknown"
  | "blocked";

/**
 * Server-only durable intent/receipt record. The browser projection never sees
 * a review id, context id, production id, host shot id, reviewer subject or
 * acting service.
 */
export type ParkComfyReviewLedgerRecord = {
  readonly reviewId: string;
  readonly projectId: number;
  readonly externalProjectId: string;
  readonly sourceRevision: LocalDramaReviewSourceRevision;
  readonly sourceContextId: string;
  readonly sourceShotId: string;
  readonly productionId: string;
  readonly hostShotId: string;
  readonly referenceSha256: string;
  readonly reviewerIssuer: string;
  readonly reviewerSubject: string;
  readonly expectedRevision: number;
  readonly payloadHash: string;
  readonly status: ParkComfyReviewLedgerStatus;
  readonly receipt?: LocalDramaReviewRecord;
  readonly errorCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
};

type LedgerState = {
  version: 1;
  records: Record<string, ParkComfyReviewLedgerRecord>;
};

export type ParkComfyReviewLedger = {
  readonly kind: "memory" | "file";
  get(reviewId: string): Promise<ParkComfyReviewLedgerRecord | undefined>;
  listForProject(projectId: number): Promise<
    readonly ParkComfyReviewLedgerRecord[]
  >;
  begin(input: {
    readonly identity: ParkComfyReviewIdentity;
    readonly expectedRevision: number;
    readonly payloadHash: string;
  }): Promise<{
    readonly record: ParkComfyReviewLedgerRecord;
    readonly created: boolean;
  }>;
  markApproved(
    reviewId: string,
    receipt: LocalDramaReviewRecord,
  ): Promise<ParkComfyReviewLedgerRecord>;
  markUnknown(
    reviewId: string,
    errorCode: string,
  ): Promise<ParkComfyReviewLedgerRecord>;
  markBlocked(
    reviewId: string,
    errorCode: string,
  ): Promise<ParkComfyReviewLedgerRecord>;
  stateFile(): string | null;
};

/**
 * Same-id/different-payload is a closed conflict. It never updates the stored
 * intent and the coordinator sends no POST after it.
 */
export class ParkComfyReviewLedgerConflictError extends Error {
  readonly code = "review_conflict" as const;

  constructor() {
    super("The same AIstory review id is bound to a different payload.");
    this.name = "ParkComfyReviewLedgerConflictError";
  }
}

/** Stable review id derived only from the exact target identity + reviewer. */
export function deriveParkComfyReviewId(
  identity: ParkComfyReviewIdentity,
): string {
  const digest = sha256HexValue({
    namespace: PARK_COMFY_REVIEW_NAMESPACE,
    kind: "review-id",
    projectId: identity.projectId,
    externalProjectId: identity.externalProjectId,
    sourceRevision: identity.sourceRevision,
    sourceContextId: identity.sourceContextId,
    sourceShotId: identity.sourceShotId,
    productionId: identity.productionId,
    hostShotId: identity.hostShotId,
    referenceSha256: identity.referenceSha256,
    reviewer: {
      issuer: identity.reviewer.issuer,
      subject: identity.reviewer.subject,
    },
  });
  return `lmrvw_${digest.slice(0, 48)}`;
}

/** Canonical conflict identity of the exact POST body (not the review id). */
export function parkComfyReviewPayloadHash(input: {
  readonly reviewId: string;
  readonly externalProjectId: string;
  readonly sourceRevision: LocalDramaReviewSourceRevision;
  readonly sourceContextId: string;
  readonly sourceShotId: string;
  readonly productionId: string;
  readonly shotId: string;
  readonly referenceSha256: string;
  readonly expectedRevision: number;
  readonly reviewer: { readonly issuer: string; readonly subject: string };
}): string {
  return sha256HexValue({
    reviewId: input.reviewId,
    externalProjectId: input.externalProjectId,
    sourceRevision: input.sourceRevision,
    sourceContextId: input.sourceContextId,
    sourceShotId: input.sourceShotId,
    productionId: input.productionId,
    shotId: input.shotId,
    referenceSha256: input.referenceSha256,
    expectedRevision: input.expectedRevision,
    action: "approve-reference",
    reviewedBy: {
      issuer: input.reviewer.issuer,
      subject: input.reviewer.subject,
    },
  });
}

export function reviewIdentityMatchesRecord(
  identity: ParkComfyReviewIdentity,
  record: ParkComfyReviewLedgerRecord,
): boolean {
  return (
    record.projectId === identity.projectId &&
    record.externalProjectId === identity.externalProjectId &&
    sameReviewSourceRevision(record.sourceRevision, identity.sourceRevision) &&
    record.sourceContextId === identity.sourceContextId &&
    record.sourceShotId === identity.sourceShotId &&
    record.productionId === identity.productionId &&
    record.hostShotId === identity.hostShotId &&
    record.referenceSha256 === identity.referenceSha256 &&
    record.reviewerIssuer === identity.reviewer.issuer &&
    record.reviewerSubject === identity.reviewer.subject
  );
}

function corrupt(message: string): never {
  throw new LocalMiniDramaParkComfyError("state_store_corrupt", { message });
}

function unavailable(message: string): never {
  throw new LocalMiniDramaParkComfyError("state_store_unavailable", { message });
}

function bounded(value: unknown, label: string): string {
  if (typeof value !== "string" || !BOUNDED.test(value)) {
    corrupt(`Invalid park-comfy review ${label}.`);
  }
  return value;
}

function text(value: unknown, label: string, max = 200): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > max ||
    CONTROL.test(value)
  ) {
    corrupt(`Invalid park-comfy review ${label}.`);
  }
  return value;
}

function timestamp(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    CONTROL.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    corrupt("Invalid park-comfy review timestamp.");
  }
  return value;
}

function sourceRevision(value: unknown): LocalDramaReviewSourceRevision {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      corrupt("Invalid park-comfy review source revision.");
    }
    return value;
  }
  if (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 200 &&
    !CONTROL.test(value)
  ) {
    return value;
  }
  corrupt("Invalid park-comfy review source revision.");
}

function assertRecord(value: unknown, key: string): asserts value is ParkComfyReviewLedgerRecord {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    corrupt("The park-comfy review record is invalid.");
  }
  const record = value as Record<string, unknown>;
  const keys = [
    "reviewId",
    "projectId",
    "externalProjectId",
    "sourceRevision",
    "sourceContextId",
    "sourceShotId",
    "productionId",
    "hostShotId",
    "referenceSha256",
    "reviewerIssuer",
    "reviewerSubject",
    "expectedRevision",
    "payloadHash",
    "status",
    "receipt",
    "errorCode",
    "createdAt",
    "updatedAt",
  ] as const;
  for (const name of Object.keys(record)) {
    if (!(keys as readonly string[]).includes(name)) {
      corrupt("The park-comfy review record has an unknown field.");
    }
  }
  for (const name of [
    "reviewId",
    "externalProjectId",
    "sourceContextId",
    "sourceShotId",
    "productionId",
    "hostShotId",
  ] as const) {
    bounded(record[name], name);
  }
  if (record.reviewId !== key) corrupt("The park-comfy review record id is invalid.");
  if (
    typeof record.projectId !== "number" ||
    !Number.isSafeInteger(record.projectId) ||
    record.projectId <= 0
  ) {
    corrupt("The park-comfy review project id is invalid.");
  }
  const recordRevision = sourceRevision(record.sourceRevision);
  if (
    typeof record.referenceSha256 !== "string" ||
    !SHA256.test(record.referenceSha256)
  ) {
    corrupt("The park-comfy review reference hash is invalid.");
  }
  text(record.reviewerIssuer, "reviewer issuer");
  text(record.reviewerSubject, "reviewer subject");
  if (
    typeof record.expectedRevision !== "number" ||
    !Number.isSafeInteger(record.expectedRevision) ||
    record.expectedRevision < 1
  ) {
    corrupt("The park-comfy review expected revision is invalid.");
  }
  if (
    typeof record.payloadHash !== "string" ||
    !SHA256.test(record.payloadHash)
  ) {
    corrupt("The park-comfy review payload hash is invalid.");
  }
  if (
    record.status !== "pending" &&
    record.status !== "approved" &&
    record.status !== "unknown" &&
    record.status !== "blocked"
  ) {
    corrupt("The park-comfy review status is invalid.");
  }
  timestamp(record.createdAt);
  timestamp(record.updatedAt);
  if (record.errorCode !== undefined) {
    text(record.errorCode, "error code", 80);
  }
  if (record.receipt !== undefined) {
    const receipt = parseLocalDramaReviewRecord(record.receipt);
    if (
      receipt.reviewId !== record.reviewId ||
      receipt.externalProjectId !== record.externalProjectId ||
      receipt.productionId !== record.productionId ||
      receipt.shotId !== record.hostShotId ||
      receipt.sourceShotId !== record.sourceShotId ||
      receipt.sourceContextId !== record.sourceContextId ||
      receipt.referenceSha256 !== record.referenceSha256 ||
      receipt.reviewedBy.issuer !== record.reviewerIssuer ||
      receipt.reviewedBy.subject !== record.reviewerSubject ||
      !sameReviewSourceRevision(receipt.sourceRevision, recordRevision)
    ) {
      corrupt("The park-comfy review receipt does not match its intent.");
    }
  } else if (record.status === "approved") {
    corrupt("The park-comfy approved review record has no receipt.");
  }
}

function assertState(value: unknown): asserts value is LedgerState {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    corrupt("The park-comfy review ledger is invalid.");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || record.version !== PARK_COMFY_REVIEW_LEDGER_VERSION) {
    corrupt("The park-comfy review ledger is invalid.");
  }
  if (
    typeof record.records !== "object" ||
    record.records === null ||
    Array.isArray(record.records) ||
    Object.getPrototypeOf(record.records) !== Object.prototype
  ) {
    corrupt("The park-comfy review ledger is invalid.");
  }
  for (const [key, entry] of Object.entries(
    record.records as Record<string, unknown>,
  )) {
    assertRecord(entry, key);
  }
}

function emptyState(): LedgerState {
  return { version: PARK_COMFY_REVIEW_LEDGER_VERSION, records: {} };
}

async function readStateFile(filePath: string): Promise<LedgerState> {
  let textValue: string;
  try {
    textValue = await readFile(filePath, "utf8");
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return emptyState();
    }
    unavailable("The park-comfy review ledger is unavailable.");
  }
  if (textValue.length > PARK_COMFY_REVIEW_LEDGER_MAX_BYTES) {
    corrupt("The park-comfy review ledger exceeds its bounded size.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(textValue) as unknown;
  } catch {
    corrupt("The park-comfy review ledger is not valid JSON.");
  }
  assertState(parsed);
  return parsed;
}

function validateFile(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new LocalMiniDramaParkComfyError("state_store_missing", {
      message: "The park-comfy review ledger path is missing.",
    });
  }
  const resolved = path.resolve(value);
  if (
    resolved
      .split(path.sep)
      .some((segment) => segment.toLowerCase() === "public")
  ) {
    throw new LocalMiniDramaParkComfyError("state_store_path_unsafe", {
      message: "The park-comfy review ledger must not live under public.",
    });
  }
  return resolved;
}

export function defaultParkComfyReviewLedgerFile(
  cwd = process.cwd(),
): string {
  return validateFile(
    path.join(cwd, ".aistory-park-comfy", PARK_COMFY_REVIEW_LEDGER_FILENAME),
  );
}

export function resolveParkComfyReviewLedgerFileFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (
    env.AISTORY_PARK_COMFY_REVIEWS_FILE ||
    env.AISTORY_PARK_COMFY_REVIEWS_DIR
  ) {
    const file = env.AISTORY_PARK_COMFY_REVIEWS_FILE;
    const dir = env.AISTORY_PARK_COMFY_REVIEWS_DIR;
    if (file && dir) {
      throw new LocalMiniDramaParkComfyError("state_store_path_unsafe", {
        message: "Supply exactly one review ledger file or directory.",
      });
    }
    if (dir) {
      return validateFile(path.join(dir, PARK_COMFY_REVIEW_LEDGER_FILENAME));
    }
    return validateFile(file);
  }
  try {
    const runsFile = resolveParkComfyRunsFileFromEnv(env);
    return validateFile(
      path.join(path.dirname(runsFile), PARK_COMFY_REVIEW_LEDGER_FILENAME),
    );
  } catch {
    return defaultParkComfyReviewLedgerFile();
  }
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
  state: LedgerState,
): Promise<void> {
  const directory = path.dirname(filePath);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } catch {
    unavailable("The park-comfy review ledger directory is unavailable.");
  }
  const temp = path.join(
    directory,
    `.park-comfy-reviews-${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}.tmp`,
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
    unavailable("The park-comfy review ledger could not be written.");
  }
}

function newRecord(input: {
  readonly identity: ParkComfyReviewIdentity;
  readonly expectedRevision: number;
  readonly payloadHash: string;
  readonly nowIso: string;
}): ParkComfyReviewLedgerRecord {
  return Object.freeze({
    reviewId: deriveParkComfyReviewId(input.identity),
    projectId: input.identity.projectId,
    externalProjectId: input.identity.externalProjectId,
    sourceRevision: input.identity.sourceRevision,
    sourceContextId: input.identity.sourceContextId,
    sourceShotId: input.identity.sourceShotId,
    productionId: input.identity.productionId,
    hostShotId: input.identity.hostShotId,
    referenceSha256: input.identity.referenceSha256,
    reviewerIssuer: input.identity.reviewer.issuer,
    reviewerSubject: input.identity.reviewer.subject,
    expectedRevision: input.expectedRevision,
    payloadHash: input.payloadHash,
    status: "pending",
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
  });
}

function compact(state: LedgerState): LedgerState {
  const entries = Object.entries(state.records);
  if (entries.length <= PARK_COMFY_REVIEW_LEDGER_MAX_RECORDS) return state;
  entries.sort((left, right) =>
    left[1].updatedAt.localeCompare(right[1].updatedAt),
  );
  const kept = entries.slice(entries.length - PARK_COMFY_REVIEW_LEDGER_MAX_RECORDS);
  return {
    version: PARK_COMFY_REVIEW_LEDGER_VERSION,
    records: Object.fromEntries(kept),
  };
}

abstract class BaseReviewLedger {
  protected abstract load(): Promise<LedgerState>;
  protected abstract commit(state: LedgerState): Promise<void>;

  async get(reviewId: string): Promise<ParkComfyReviewLedgerRecord | undefined> {
    if (!LOCAL_DRAMA_REVIEW_ID.test(reviewId)) return undefined;
    const state = await this.load();
    return state.records[reviewId];
  }

  async listForProject(
    projectId: number,
  ): Promise<readonly ParkComfyReviewLedgerRecord[]> {
    const state = await this.load();
    return Object.values(state.records)
      .filter((record) => record.projectId === projectId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async begin(input: {
    readonly identity: ParkComfyReviewIdentity;
    readonly expectedRevision: number;
    readonly payloadHash: string;
  }): Promise<{
    readonly record: ParkComfyReviewLedgerRecord;
    readonly created: boolean;
  }> {
    if (
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 1 ||
      !SHA256.test(input.payloadHash)
    ) {
      throw new ParkComfyReviewLedgerConflictError();
    }
    const reviewId = deriveParkComfyReviewId(input.identity);
    const nowIso = new Date().toISOString();
    return this.mutate((state) => {
      const existing = state.records[reviewId];
      if (existing !== undefined) {
        if (existing.payloadHash !== input.payloadHash) {
          throw new ParkComfyReviewLedgerConflictError();
        }
        return { record: existing, created: false };
      }
      const record = newRecord({
        identity: input.identity,
        expectedRevision: input.expectedRevision,
        payloadHash: input.payloadHash,
        nowIso,
      });
      state.records[reviewId] = record;
      return { record, created: true };
    });
  }

  async markApproved(
    reviewId: string,
    receipt: LocalDramaReviewRecord,
  ): Promise<ParkComfyReviewLedgerRecord> {
    const parsed = parseLocalDramaReviewRecord(receipt);
    return this.mutate((state) => {
      const existing = state.records[reviewId];
      if (existing === undefined) {
        throw new ParkComfyReviewLedgerConflictError();
      }
      if (
        parsed.reviewId !== reviewId ||
        parsed.externalProjectId !== existing.externalProjectId ||
        parsed.productionId !== existing.productionId ||
        parsed.shotId !== existing.hostShotId ||
        parsed.sourceShotId !== existing.sourceShotId ||
        parsed.sourceContextId !== existing.sourceContextId ||
        parsed.referenceSha256 !== existing.referenceSha256 ||
        parsed.reviewedBy.issuer !== existing.reviewerIssuer ||
        parsed.reviewedBy.subject !== existing.reviewerSubject ||
        !sameReviewSourceRevision(parsed.sourceRevision, existing.sourceRevision)
      ) {
        throw new ParkComfyReviewLedgerConflictError();
      }
      if (parsed.status !== "approved") {
        // An `unknown` receipt is not an approval and never upgrades the row.
        const next: ParkComfyReviewLedgerRecord = {
          ...existing,
          status: "unknown",
          errorCode: "factory_unknown",
          updatedAt: new Date().toISOString(),
        };
        state.records[reviewId] = next;
        return next;
      }
      const next: ParkComfyReviewLedgerRecord = {
        ...existing,
        status: "approved",
        receipt: parsed,
        errorCode: undefined,
        updatedAt: new Date().toISOString(),
      };
      state.records[reviewId] = next;
      return next;
    });
  }

  async markUnknown(
    reviewId: string,
    errorCode: string,
  ): Promise<ParkComfyReviewLedgerRecord> {
    return this.setStatus(reviewId, "unknown", errorCode);
  }

  async markBlocked(
    reviewId: string,
    errorCode: string,
  ): Promise<ParkComfyReviewLedgerRecord> {
    return this.setStatus(reviewId, "blocked", errorCode);
  }

  private async setStatus(
    reviewId: string,
    status: "unknown" | "blocked",
    errorCode: string,
  ): Promise<ParkComfyReviewLedgerRecord> {
    return this.mutate((state) => {
      const existing = state.records[reviewId];
      if (existing === undefined) {
        throw new ParkComfyReviewLedgerConflictError();
      }
      const next: ParkComfyReviewLedgerRecord = {
        ...existing,
        status,
        errorCode,
        updatedAt: new Date().toISOString(),
      };
      state.records[reviewId] = next;
      return next;
    });
  }

  protected async mutate<T>(
    operation: (state: LedgerState) => T,
  ): Promise<T> {
    const state = await this.load();
    const result = operation(state);
    await this.commit(compact(state));
    return result;
  }
}

/** Durable file ledger: re-reads under a per-path lock before every write. */
export class FileParkComfyReviewLedger
  extends BaseReviewLedger
  implements ParkComfyReviewLedger
{
  readonly kind = "file" as const;
  private readonly filePath: string;
  private state: LedgerState | undefined;

  constructor(stateFile: unknown) {
    super();
    this.filePath = validateFile(stateFile);
  }

  stateFile(): string {
    return this.filePath;
  }

  protected async load(): Promise<LedgerState> {
    if (this.state !== undefined) return this.state;
    this.state = await readStateFile(this.filePath);
    return this.state;
  }

  protected async commit(state: LedgerState): Promise<void> {
    await serialized(this.filePath, async () => {
      // Re-read durable state inside the serialized write so another instance
      // cannot silently drop its record.
      const current = await readStateFile(this.filePath);
      const merged: LedgerState = {
        version: PARK_COMFY_REVIEW_LEDGER_VERSION,
        records: { ...current.records, ...state.records },
      };
      assertState(merged);
      await writeStateFile(this.filePath, compact(merged));
      this.state = merged;
    });
  }
}

/** In-memory ledger for focused tests and explicit ephemeral wiring. */
export class InMemoryParkComfyReviewLedger
  extends BaseReviewLedger
  implements ParkComfyReviewLedger
{
  readonly kind = "memory" as const;
  private state: LedgerState = emptyState();

  stateFile(): string | null {
    return null;
  }

  protected async load(): Promise<LedgerState> {
    return this.state;
  }

  protected async commit(state: LedgerState): Promise<void> {
    this.state = compact(state);
  }
}

export function createParkComfyReviewLedger(
  stateFile?: unknown,
): ParkComfyReviewLedger {
  return stateFile === undefined
    ? new InMemoryParkComfyReviewLedger()
    : new FileParkComfyReviewLedger(stateFile);
}

/** Fixed key order diagnostic; never projected. */
export function parkComfyReviewRecordFingerprint(
  record: ParkComfyReviewLedgerRecord,
): string {
  return sha256HexValue({
    reviewId: record.reviewId,
    projectId: record.projectId,
    externalProjectId: record.externalProjectId,
    sourceRevision: record.sourceRevision,
    sourceContextId: record.sourceContextId,
    sourceShotId: record.sourceShotId,
    productionId: record.productionId,
    hostShotId: record.hostShotId,
    referenceSha256: record.referenceSha256,
    expectedRevision: record.expectedRevision,
    payloadHash: record.payloadHash,
    status: record.status,
  });
}

/** Narrow helper used by the coordinator to compare exact payloads. */
export function parkComfyReviewPayloadIdentity(value: unknown): string {
  return sha256HexValue(canonicalJson(value));
}
