/**
 * Browser-only replay identity for the LocalMiniDrama create button.
 *
 * The donor create is not idempotent. Before the POST this module persists one
 * bounded pending attempt (request id + SHA-256 of the exact serialized body)
 * in the existing Studio localStorage namespace, so an exact retry after a
 * lost response or a page reload reuses the same server-validated request id.
 * A changed body gets a fresh id; an id is never reused for different content.
 *
 * Persistence is a precondition, not a best effort: an attempt is returned only
 * after it can be read back exactly from the chosen storage. If the browser
 * blocks storage, throws on read/write, or silently drops the write, this module
 * throws a browser-safe error so the caller can refuse to POST a non-idempotent
 * create without a durable replay identity.
 *
 * It stores no payload text, owner key, token or server identity. Corrupt,
 * legacy or oversized records are discarded and never reused.
 */

export const STUDIO_CREATE_ATTEMPT_STORAGE_KEY =
  "aistory:studio:localminidrama-pending-create" as const;
export const STUDIO_CREATE_ATTEMPT_VERSION = 1 as const;
export const STUDIO_CREATE_ATTEMPT_MAX_BYTES = 512 as const;
/** Browser-safe failure text: no storage key, value, reason or identity. */
export const STUDIO_CREATE_ATTEMPT_STORAGE_ERROR =
  "浏览器本地存储不可用，无法安全地创建项目。请允许本站使用本地存储后重试。" as const;

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const ATTEMPT_FIELDS = Object.freeze([
  "version",
  "requestId",
  "payloadFingerprint",
  "createdAt",
] as const);

export type StudioCreateAttempt = Readonly<{
  version: typeof STUDIO_CREATE_ATTEMPT_VERSION;
  requestId: string;
  payloadFingerprint: string;
  createdAt: string;
}>;

export type StudioCreateAttemptStorage = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;

export type StudioCreateAttemptDependencies = Readonly<{
  storage?: StudioCreateAttemptStorage | null;
  randomUUID?: () => string;
  now?: () => Date;
}>;

type PendingAttemptRead =
  | Readonly<{ kind: "absent" }>
  | Readonly<{ kind: "discarded" }>
  | Readonly<{ kind: "attempt"; attempt: StudioCreateAttempt }>;

function storageError(): Error {
  return new Error(STUDIO_CREATE_ATTEMPT_STORAGE_ERROR);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * Resolve the chosen storage or fail closed.
 *
 * There is deliberately no "no storage, carry on" branch: a returned attempt
 * must be durably readable before the non-idempotent POST is issued.
 */
function resolveStorage(
  dependencies: StudioCreateAttemptDependencies,
): StudioCreateAttemptStorage {
  if (dependencies.storage !== undefined) {
    if (dependencies.storage === null) throw storageError();
    return dependencies.storage;
  }
  if (typeof window === "undefined") throw storageError();
  let storage: StudioCreateAttemptStorage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    throw storageError();
  }
  if (storage === null) throw storageError();
  return storage;
}

function discardQuietly(storage: StudioCreateAttemptStorage): void {
  try {
    storage.removeItem(STUDIO_CREATE_ATTEMPT_STORAGE_KEY);
  } catch {
    // The removal itself is not trusted. The following fresh write + read-back
    // is what proves the durable record, so a failed removal cannot be mistaken
    // for a usable attempt.
  }
}

function validateAttempt(value: unknown): StudioCreateAttempt | null {
  if (!isPlainObject(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== ATTEMPT_FIELDS.length ||
    keys.some((key) => !(ATTEMPT_FIELDS as readonly string[]).includes(key))
  ) {
    return null;
  }
  if (record.version !== STUDIO_CREATE_ATTEMPT_VERSION) return null;
  if (typeof record.requestId !== "string" || !REQUEST_ID.test(record.requestId)) {
    return null;
  }
  if (
    typeof record.payloadFingerprint !== "string" ||
    !SHA256_HEX.test(record.payloadFingerprint)
  ) {
    return null;
  }
  if (
    typeof record.createdAt !== "string" ||
    record.createdAt.length > 64 ||
    CONTROL.test(record.createdAt) ||
    !Number.isFinite(Date.parse(record.createdAt))
  ) {
    return null;
  }
  return {
    version: STUDIO_CREATE_ATTEMPT_VERSION,
    requestId: record.requestId,
    payloadFingerprint: record.payloadFingerprint,
    createdAt: record.createdAt,
  };
}

function isOversized(text: string): boolean {
  return (
    text.length > STUDIO_CREATE_ATTEMPT_MAX_BYTES ||
    new TextEncoder().encode(text).byteLength > STUDIO_CREATE_ATTEMPT_MAX_BYTES
  );
}

function sameAttempt(
  left: StudioCreateAttempt,
  right: StudioCreateAttempt,
): boolean {
  return (
    left.version === right.version &&
    left.requestId === right.requestId &&
    left.payloadFingerprint === right.payloadFingerprint &&
    left.createdAt === right.createdAt
  );
}

/**
 * Read the single pending attempt from storage.
 *
 * Absent or corrupt/legacy/oversized state is not an error (the caller may
 * replace it), but a failed read is: an unreadable store cannot prove that no
 * different pending attempt exists.
 */
function readPendingAttempt(
  storage: StudioCreateAttemptStorage,
): PendingAttemptRead {
  let raw: string | null;
  try {
    raw = storage.getItem(STUDIO_CREATE_ATTEMPT_STORAGE_KEY);
  } catch {
    throw storageError();
  }
  if (raw === null) return { kind: "absent" };
  if (isOversized(raw)) {
    discardQuietly(storage);
    return { kind: "discarded" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    discardQuietly(storage);
    return { kind: "discarded" };
  }
  const attempt = validateAttempt(parsed);
  if (attempt === null) {
    discardQuietly(storage);
    return { kind: "discarded" };
  }
  return { kind: "attempt", attempt };
}

/** Read the single pending attempt; corrupt/legacy/oversized state is removed. */
export function readStudioCreateAttempt(
  dependencies: StudioCreateAttemptDependencies = {},
): StudioCreateAttempt | null {
  const storage = resolveStorage(dependencies);
  const read = readPendingAttempt(storage);
  return read.kind === "attempt" ? read.attempt : null;
}

/**
 * Persist one attempt and read back the exact record.
 *
 * Quota errors, blocked writes, silent no-op writes, truncated values and
 * unreadable stores all throw the same browser-safe error. An unverified id is
 * never returned to the caller.
 */
function persistAttemptOrThrow(
  attempt: StudioCreateAttempt,
  storage: StudioCreateAttemptStorage,
): void {
  let text: string;
  try {
    text = JSON.stringify(attempt);
  } catch {
    throw storageError();
  }
  if (isOversized(text)) throw storageError();
  try {
    storage.setItem(STUDIO_CREATE_ATTEMPT_STORAGE_KEY, text);
  } catch {
    throw storageError();
  }
  let stored: string | null;
  try {
    stored = storage.getItem(STUDIO_CREATE_ATTEMPT_STORAGE_KEY);
  } catch {
    throw storageError();
  }
  if (stored === null || isOversized(stored)) throw storageError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored) as unknown;
  } catch {
    throw storageError();
  }
  const readBack = validateAttempt(parsed);
  if (readBack === null || !sameAttempt(readBack, attempt)) {
    throw storageError();
  }
}

async function sha256Hex(text: string): Promise<string> {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi === undefined || typeof cryptoApi.subtle?.digest !== "function") {
    throw new Error("当前浏览器不支持安全创建请求指纹。");
  }
  const digest = await cryptoApi.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function newRequestId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (typeof uuid !== "string" || !REQUEST_ID.test(uuid)) {
    throw new Error("无法生成有效的创建请求 ID。");
  }
  return uuid;
}

/**
 * Persist and return the attempt for this exact serialized POST body.
 *
 * Must be called before `fetch` and with the same body string that is sent.
 * Same body (including after remount/reload) => same request id; changed body
 * => fresh request id that replaces the previous pending attempt.
 *
 * Returns only when the exact attempt is readable back from storage. Throws a
 * browser-safe error when storage is unavailable, blocked, failing or unable to
 * confirm the write; callers must not issue the donor POST in that case.
 */
export async function prepareStudioCreateAttempt(
  payloadText: string,
  dependencies: StudioCreateAttemptDependencies = {},
): Promise<StudioCreateAttempt> {
  if (typeof payloadText !== "string" || payloadText.length === 0) {
    throw new Error("创建请求内容为空。");
  }
  const payloadFingerprint = await sha256Hex(payloadText);
  // Resolve first: blocked storage must reject before any id is generated.
  const storage = resolveStorage(dependencies);
  const read = readPendingAttempt(storage);
  if (
    read.kind === "attempt" &&
    read.attempt.payloadFingerprint === payloadFingerprint
  ) {
    // This read is the read-back proof for the existing exact attempt.
    return read.attempt;
  }
  const requestId = (dependencies.randomUUID ?? newRequestId)();
  if (!REQUEST_ID.test(requestId)) {
    throw new Error("创建请求 ID 格式无效。");
  }
  const now = dependencies.now?.() ?? new Date();
  const attempt: StudioCreateAttempt = {
    version: STUDIO_CREATE_ATTEMPT_VERSION,
    requestId,
    payloadFingerprint,
    createdAt: now.toISOString(),
  };
  persistAttemptOrThrow(attempt, storage);
  return attempt;
}

/**
 * Clear the pending attempt only after a confirmed numeric project response.
 * A mismatched id (or ambiguous/failed response) leaves the exact attempt in
 * place for an explicit retry. Clearing is best effort: the create already
 * succeeded, so a blocked removal must not turn success into failure.
 */
export function finalizeStudioCreateAttempt(
  requestId: string,
  dependencies: StudioCreateAttemptDependencies = {},
): void {
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) return;
  let storage: StudioCreateAttemptStorage;
  try {
    storage = resolveStorage(dependencies);
  } catch {
    return;
  }
  let read: PendingAttemptRead;
  try {
    read = readPendingAttempt(storage);
  } catch {
    return;
  }
  if (read.kind !== "attempt" || read.attempt.requestId !== requestId) return;
  try {
    storage.removeItem(STUDIO_CREATE_ATTEMPT_STORAGE_KEY);
  } catch {
    // Best effort; a later exact retry stays replay-safe with the same id.
  }
}
