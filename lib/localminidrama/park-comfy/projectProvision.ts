import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { defaultLocalMiniDramaOwnerStoreFile } from "@/lib/localminidrama/owner/registry";
import type {
  LocalMiniDramaOwnerBinding,
  LocalMiniDramaOwnerRegistry,
} from "@/lib/localminidrama/owner/registry";
import type { LocalMiniDramaOwnerIdentity } from "@/lib/localminidrama/owner/identity";

import { LocalMiniDramaParkComfyError } from "./errors";
import {
  LOCAL_DRAMA_PROJECT_CREATOR_ISSUER,
  LOCAL_DRAMA_PROJECT_NAMESPACE,
  canonicalExternalProjectId,
  isCanonicalExternalProjectId,
  isFactoryRequestId,
  isLocalDramaProjectError,
  parseLocalDramaProjectResponse,
  type LocalDramaProjectPort,
  type LocalDramaProjectResponse,
  type LocalDramaProjectSubmitInput,
} from "./localDramaProjects";

/**
 * Versioned domain separator for the stable factory request id. Bumping this is
 * a new evidence namespace, never a silent reuse of an old identity.
 */
export const PARK_COMFY_PROVISION_REQUEST_DOMAIN =
  "aistory.lmd.factory-provision.request.v1" as const;

export const PARK_COMFY_PROVISION_STORE_FILENAME =
  "localminidrama-provisions.json" as const;
export const PARK_COMFY_PROVISION_STORE_VERSION = 1 as const;
export const PARK_COMFY_PROVISION_MAX_RECORDS = 512 as const;
export const PARK_COMFY_PROVISIONS_FILE_ENV =
  "AISTORY_LOCALMINIDRAMA_PROVISIONS_FILE" as const;

const KEY_SEPARATOR = ".";
const CONTROL = /[\u0000-\u001f\u007f]/;

export type ParkComfyProvisionMapping = Readonly<{
  externalProjectId: string;
  projectId: number;
  serviceMemberId: string;
  mappingRevision: number;
  hostProjectId: string;
}>;

/**
 * Frozen safe reason vocabulary for the durable provision record. It keeps the
 * frozen factory error categories distinguishable while never carrying a raw
 * host message, token, subject, host id or request payload.
 */
export const PARK_COMFY_PROVISION_REASONS = Object.freeze([
  "pending",
  "unknown_response",
  "unknown_get_404",
  "provisioning_disabled",
  "provisioning_denied",
  "source_mapping_static",
  "conflict",
  "static_precedence",
  "invalid_request",
  "unauthenticated",
  "not_found",
] as const);

export type ParkComfyProvisionReason =
  (typeof PARK_COMFY_PROVISION_REASONS)[number];

const PROVISION_REASON_SET = new Set<string>(PARK_COMFY_PROVISION_REASONS);

export function isParkComfyProvisionReason(
  value: unknown,
): value is ParkComfyProvisionReason {
  return typeof value === "string" && PROVISION_REASON_SET.has(value);
}

/**
 * Frozen definitive-failure categories. A definitive factory rejection keeps
 * its own safe category instead of collapsing into `provisioning_denied`, so a
 * request-contract (`invalid_request`) or identity (`unauthenticated`) failure
 * is never recorded as an ACL denial. Only genuine service ACL/origin codes map
 * to `provisioning_denied`; the raw host code/message is never persisted.
 */
const DEFINITIVE_PROVISION_REASONS: Readonly<
  Record<string, ParkComfyProvisionReason>
> = Object.freeze({
  provisioning_disabled: "provisioning_disabled",
  provisioning_denied: "provisioning_denied",
  source_mapping_static: "source_mapping_static",
  invalid_request: "invalid_request",
  encoded_path_rejected: "invalid_request",
  request_too_large: "invalid_request",
  method_not_allowed: "invalid_request",
  unauthenticated: "unauthenticated",
  conflict: "conflict",
  not_found: "not_found",
  service_cookie_mixed: "provisioning_denied",
  service_origin_denied: "provisioning_denied",
});

/**
 * Safe reason for a definitive (non-unknown-outcome) factory error. An
 * unmapped definitive code stays conservatively `provisioning_denied`; every
 * frozen contract code above has an explicit category.
 */
function definitiveProvisionReason(code: string): ParkComfyProvisionReason {
  return DEFINITIVE_PROVISION_REASONS[code] ?? "provisioning_denied";
}

/**
 * Stable public product message for one blocked provision record. It carries
 * only a fixed product sentence: no request id, external project id, factory
 * message, actor, subject, owner, token or host id.
 */
export function parkComfyBlockedProvisionMessage(
  reason: ParkComfyProvisionReason | undefined,
): string {
  switch (reason) {
    case "invalid_request":
      return "项目注册请求与私有主机契约不兼容；本地项目未登记，生成保持阻塞。";
    case "unauthenticated":
      return "私有主机未接受服务端登记身份；本地项目未登记，生成保持阻塞。";
    case "provisioning_disabled":
      return "私有主机未启用项目注册；本地项目未登记，生成保持阻塞。";
    case "provisioning_denied":
      return "私有主机拒绝了项目注册；本地项目未登记，生成保持阻塞。";
    case "source_mapping_static":
      return "私有主机只接受静态来源映射；本地项目未登记，生成保持阻塞。";
    case "conflict":
      return "项目证据与已登记记录冲突；未改写已登记映射，生成保持阻塞。";
    case "not_found":
      return "私有主机没有该项目注册入口或项目；本地项目未登记，生成保持阻塞。";
    case "unknown_get_404":
      return "原项目注册请求在私有主机上不存在；不会再次提交，生成保持阻塞。";
    case "pending":
    case "unknown_response":
      return "项目注册结果未知；只会查询原注册请求，不会再次提交。";
    default:
      return "项目注册被拒绝或未确认；生成保持阻塞。";
  }
}

export type ParkComfyProvisionRecord = Readonly<{
  version: typeof PARK_COMFY_PROVISION_STORE_VERSION;
  ownerKey: string;
  projectId: number;
  externalProjectId: string;
  factoryRequestId: string;
  payloadHash: string;
  status: "pending" | "pinned" | "blocked";
  reason?: ParkComfyProvisionReason;
  receipt?: LocalDramaProjectResponse;
  createdAt: string;
  updatedAt: string;
}>;

export type ParkComfyProvisionResult =
  | Readonly<{
      kind: "ready";
      mapping: ParkComfyProvisionMapping;
      receipt: LocalDramaProjectResponse;
    }>
  | Readonly<{
      kind: "pending" | "blocked";
      reason: ParkComfyProvisionReason;
    }>;

export type ParkComfyProvisionEvidence = Readonly<{
  identity: LocalMiniDramaOwnerIdentity;
  binding: LocalMiniDramaOwnerBinding;
}>;

export interface ParkComfyProvisionStore {
  stateFile(): string;
  read(input: {
    ownerKey: string;
    projectId: number;
    externalProjectId: string;
    factoryRequestId: string;
    payloadHash: string;
  }): Promise<
    | Readonly<{ kind: "none" }>
    | Readonly<{ kind: "conflict" }>
    | Readonly<{ kind: "existing"; record: ParkComfyProvisionRecord }>
  >;
  begin(attempt: {
    ownerKey: string;
    projectId: number;
    externalProjectId: string;
    factoryRequestId: string;
    payloadHash: string;
  }): Promise<
    | Readonly<{ kind: "created" | "existing"; record: ParkComfyProvisionRecord }>
    | Readonly<{ kind: "conflict" }>
  >;
  pin(
    record: ParkComfyProvisionRecord,
    receipt: LocalDramaProjectResponse,
  ): Promise<ParkComfyProvisionRecord>;
  block(
    record: ParkComfyProvisionRecord,
    reason: ParkComfyProvisionReason,
  ): Promise<ParkComfyProvisionRecord>;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function factoryProvisionTitle(projectId: number): string {
  return `AIstory 本地成片项目 ${projectId}`;
}

/**
 * Stable factory request id derived from the complete immutable evidence: the
 * frozen namespace, the canonical external id, the numeric project, the
 * durable owner key and the whole source create binding. It never uses a
 * browser value and is identical across reload/restart.
 */
export function deriveFactoryProvisionRequestId(input: {
  readonly projectId: number;
  readonly externalProjectId: string;
  readonly ownerKey: string;
  readonly binding: LocalMiniDramaOwnerBinding;
}): string {
  if (!isCanonicalExternalProjectId(input.externalProjectId)) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "外部项目 ID 无效。",
    });
  }
  const canonical = JSON.stringify({
    domain: PARK_COMFY_PROVISION_REQUEST_DOMAIN,
    namespace: LOCAL_DRAMA_PROJECT_NAMESPACE,
    externalProjectId: input.externalProjectId,
    projectId: input.projectId,
    ownerKey: input.ownerKey,
    sourceVersion: input.binding.version,
    sourceRequestId: input.binding.requestId,
    creationFingerprint: input.binding.creationFingerprint,
    createdAt: input.binding.createdAt,
  });
  return `lmdp1.${sha256Hex(canonical)}`;
}

export function buildFactoryProvisionInput(input: {
  readonly evidence: ParkComfyProvisionEvidence;
}): LocalDramaProjectSubmitInput {
  const { binding, identity } = input.evidence;
  const externalProjectId = canonicalExternalProjectId(binding.projectId);
  const requestId = deriveFactoryProvisionRequestId({
    projectId: binding.projectId,
    externalProjectId,
    ownerKey: identity.ownerKey,
    binding,
  });
  return Object.freeze({
    requestId,
    externalProjectId,
    title: factoryProvisionTitle(binding.projectId),
    creator: Object.freeze({
      issuer: LOCAL_DRAMA_PROJECT_CREATOR_ISSUER,
      subject: identity.reviewerSubject,
    }),
    sourceBinding: Object.freeze({
      version: binding.version,
      projectId: binding.projectId,
      ownerKey: identity.ownerKey,
      creationRequestId: binding.requestId,
      creationFingerprint: binding.creationFingerprint,
      createdAt: binding.createdAt,
    }),
  });
}

export function factoryProvisionPayloadHash(
  input: LocalDramaProjectSubmitInput,
): string {
  return sha256Hex(
    JSON.stringify({
      requestId: input.requestId,
      externalProjectId: input.externalProjectId,
      title: input.title,
      creator: {
        issuer: input.creator.issuer,
        subject: input.creator.subject,
      },
      sourceBinding: {
        version: input.sourceBinding.version,
        projectId: input.sourceBinding.projectId,
        ownerKey: input.sourceBinding.ownerKey,
        creationRequestId: input.sourceBinding.creationRequestId,
        creationFingerprint: input.sourceBinding.creationFingerprint,
        createdAt: input.sourceBinding.createdAt,
      },
    }),
  );
}

export function parkComfyProvisionMapping(
  receipt: LocalDramaProjectResponse,
  projectId: number,
): ParkComfyProvisionMapping {
  return Object.freeze({
    externalProjectId: receipt.externalProjectId,
    projectId,
    serviceMemberId: receipt.actingService.serviceMemberId,
    mappingRevision: receipt.mappingRevision,
    hostProjectId: receipt.projectId,
  });
}

function recordKey(ownerKey: string, projectId: number): string {
  return `${ownerKey}${KEY_SEPARATOR}${projectId}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function corrupt(message: string): never {
  throw new LocalMiniDramaParkComfyError("state_store_corrupt", { message });
}

function unavailable(message: string): never {
  throw new LocalMiniDramaParkComfyError("state_store_unavailable", { message });
}

function assertRecord(value: unknown): asserts value is ParkComfyProvisionRecord {
  if (!isPlainObject(value)) corrupt("provision record is not an object");
  const allowed = new Set([
    "version",
    "ownerKey",
    "projectId",
    "externalProjectId",
    "factoryRequestId",
    "payloadHash",
    "status",
    "reason",
    "receipt",
    "createdAt",
    "updatedAt",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    corrupt("provision record fields");
  }
  if (value.version !== PARK_COMFY_PROVISION_STORE_VERSION) {
    corrupt("provision record version");
  }
  if (
    typeof value.ownerKey !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.ownerKey)
  ) {
    corrupt("provision owner key");
  }
  if (
    typeof value.projectId !== "number" ||
    !Number.isSafeInteger(value.projectId) ||
    value.projectId <= 0 ||
    value.projectId > 2_147_483_647
  ) {
    corrupt("provision project id");
  }
  if (!isCanonicalExternalProjectId(value.externalProjectId)) {
    corrupt("provision external id");
  }
  if (!isFactoryRequestId(value.factoryRequestId)) {
    corrupt("provision request id");
  }
  if (
    typeof value.payloadHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.payloadHash)
  ) {
    corrupt("provision payload hash");
  }
  if (
    value.status !== "pending" &&
    value.status !== "pinned" &&
    value.status !== "blocked"
  ) {
    corrupt("provision status");
  }
  if (value.status === "pinned") {
    parseLocalDramaProjectResponse(value.receipt);
  }
  if (value.status === "blocked" && !isParkComfyProvisionReason(value.reason)) {
    corrupt("provision blocked reason");
  }
}

type StoreState = {
  version: typeof PARK_COMFY_PROVISION_STORE_VERSION;
  records: Record<string, ParkComfyProvisionRecord>;
};

function emptyState(): StoreState {
  return { version: PARK_COMFY_PROVISION_STORE_VERSION, records: {} };
}

function parseState(text: string): StoreState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    corrupt("provision store is not valid JSON");
  }
  if (
    !isPlainObject(parsed) ||
    parsed.version !== PARK_COMFY_PROVISION_STORE_VERSION
  ) {
    corrupt("provision store version");
  }
  if (!isPlainObject(parsed.records)) corrupt("provision store records");
  const records: Record<string, ParkComfyProvisionRecord> = {};
  for (const [key, record] of Object.entries(parsed.records)) {
    assertRecord(record);
    if (key !== recordKey(record.ownerKey, record.projectId)) {
      corrupt("provision store record key");
    }
    records[key] = Object.freeze({ ...record });
  }
  return { version: PARK_COMFY_PROVISION_STORE_VERSION, records };
}

const STORE_LOCKS = new Map<string, Promise<void>>();

async function withStoreLock<T>(
  file: string,
  action: () => Promise<T>,
): Promise<T> {
  const previous = STORE_LOCKS.get(file) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  STORE_LOCKS.set(file, previous.then(() => gate));
  await previous;
  try {
    return await action();
  } finally {
    release();
  }
}

async function writeStateFile(file: string, state: StoreState): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state), { encoding: "utf8" });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/** Minimal co-located provision record store (no generic job repository). */
export class FileParkComfyProvisionStore implements ParkComfyProvisionStore {
  private readonly filePath: string;

  constructor(stateFile: unknown) {
    if (
      typeof stateFile !== "string" ||
      !path.isAbsolute(stateFile) ||
      CONTROL.test(stateFile)
    ) {
      throw new LocalMiniDramaParkComfyError("state_store_path_unsafe", {
        message:
          "The provision store path must be an explicit absolute server path.",
      });
    }
    this.filePath = path.resolve(stateFile);
  }

  stateFile(): string {
    return this.filePath;
  }

  private async readState(): Promise<StoreState> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "ENOENT") return emptyState();
      unavailable("The provision store is unavailable.");
    }
    return parseState(text);
  }

  async read(input: {
    ownerKey: string;
    projectId: number;
    externalProjectId: string;
    factoryRequestId: string;
    payloadHash: string;
  }): Promise<
    | Readonly<{ kind: "none" }>
    | Readonly<{ kind: "conflict" }>
    | Readonly<{ kind: "existing"; record: ParkComfyProvisionRecord }>
  > {
    const state = await this.readState();
    const record = state.records[recordKey(input.ownerKey, input.projectId)];
    if (record === undefined) return { kind: "none" };
    if (
      record.externalProjectId !== input.externalProjectId ||
      record.factoryRequestId !== input.factoryRequestId ||
      record.payloadHash !== input.payloadHash
    ) {
      return { kind: "conflict" };
    }
    return { kind: "existing", record };
  }

  async begin(attempt: {
    ownerKey: string;
    projectId: number;
    externalProjectId: string;
    factoryRequestId: string;
    payloadHash: string;
  }): Promise<
    | Readonly<{ kind: "created" | "existing"; record: ParkComfyProvisionRecord }>
    | Readonly<{ kind: "conflict" }>
  > {
    return withStoreLock(this.filePath, async () => {
      const state = await this.readState();
      const key = recordKey(attempt.ownerKey, attempt.projectId);
      const existing = state.records[key];
      if (existing !== undefined) {
        if (
          existing.externalProjectId !== attempt.externalProjectId ||
          existing.factoryRequestId !== attempt.factoryRequestId ||
          existing.payloadHash !== attempt.payloadHash
        ) {
          return { kind: "conflict" as const };
        }
        return { kind: "existing" as const, record: existing };
      }
      // A different owner/project evidence must conflict, never alias.
      for (const [storedKey, stored] of Object.entries(state.records)) {
        if (
          stored.externalProjectId === attempt.externalProjectId &&
          storedKey !== key
        ) {
          return { kind: "conflict" as const };
        }
      }
      if (
        Object.keys(state.records).length >= PARK_COMFY_PROVISION_MAX_RECORDS
      ) {
        unavailable("The provision store is full.");
      }
      const now = new Date().toISOString();
      const record: ParkComfyProvisionRecord = Object.freeze({
        version: PARK_COMFY_PROVISION_STORE_VERSION,
        ownerKey: attempt.ownerKey,
        projectId: attempt.projectId,
        externalProjectId: attempt.externalProjectId,
        factoryRequestId: attempt.factoryRequestId,
        payloadHash: attempt.payloadHash,
        status: "pending" as const,
        createdAt: now,
        updatedAt: now,
      });
      await writeStateFile(this.filePath, {
        version: PARK_COMFY_PROVISION_STORE_VERSION,
        records: { ...state.records, [key]: record },
      });
      return { kind: "created" as const, record };
    });
  }

  private async replace(
    key: string,
    next: ParkComfyProvisionRecord,
  ): Promise<ParkComfyProvisionRecord> {
    return withStoreLock(this.filePath, async () => {
      const state = await this.readState();
      const current = state.records[key];
      if (current === undefined) {
        throw new LocalMiniDramaParkComfyError("state_store_unavailable", {
          message: "The provision record disappeared.",
        });
      }
      const merged = Object.freeze({ ...next, createdAt: current.createdAt });
      await writeStateFile(this.filePath, {
        version: PARK_COMFY_PROVISION_STORE_VERSION,
        records: { ...state.records, [key]: merged },
      });
      return merged;
    });
  }

  async pin(
    record: ParkComfyProvisionRecord,
    receipt: LocalDramaProjectResponse,
  ): Promise<ParkComfyProvisionRecord> {
    if (
      receipt.requestId !== record.factoryRequestId ||
      receipt.externalProjectId !== record.externalProjectId
    ) {
      throw new LocalMiniDramaParkComfyError("invalid_request", {
        message: "The provision receipt does not match the stored attempt.",
      });
    }
    return this.replace(recordKey(record.ownerKey, record.projectId), {
      ...record,
      status: "pinned",
      receipt,
      updatedAt: new Date().toISOString(),
    });
  }

  async block(
    record: ParkComfyProvisionRecord,
    reason: ParkComfyProvisionReason,
  ): Promise<ParkComfyProvisionRecord> {
    return this.replace(recordKey(record.ownerKey, record.projectId), {
      ...record,
      status: "blocked",
      reason,
      updatedAt: new Date().toISOString(),
    });
  }
}

/**
 * Co-located default: next to the durable owner registry, so the provision
 * record and the owner Binding share one private server state root.
 */
export function resolveParkComfyProvisionFileFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env[PARK_COMFY_PROVISIONS_FILE_ENV];
  if (typeof explicit === "string" && explicit.trim() !== "") {
    return explicit;
  }
  const ownersFile = env.AISTORY_LOCALMINIDRAMA_OWNERS_FILE;
  if (typeof ownersFile === "string" && ownersFile.trim() !== "") {
    return path.join(
      path.dirname(ownersFile),
      PARK_COMFY_PROVISION_STORE_FILENAME,
    );
  }
  const ownersDir = env.AISTORY_LOCALMINIDRAMA_OWNERS_DIR;
  if (typeof ownersDir === "string" && ownersDir.trim() !== "") {
    return path.join(ownersDir, PARK_COMFY_PROVISION_STORE_FILENAME);
  }
  return path.join(
    path.dirname(defaultLocalMiniDramaOwnerStoreFile(process.cwd())),
    PARK_COMFY_PROVISION_STORE_FILENAME,
  );
}

export type ParkComfyProjectProvisionerOptions = {
  readonly store: ParkComfyProvisionStore;
  readonly port: LocalDramaProjectPort;
};

const IN_FLIGHT = new Map<string, Promise<ParkComfyProvisionResult>>();

/**
 * Single-flight project provisioning.
 *
 * `pending` is persisted before POST. If the outcome is ambiguous, only the
 * exact GET of the original request id is ever issued; no second POST occurs,
 * even after a 404 GET. Concurrent calls share one in-flight POST.
 */
export class ParkComfyProjectProvisioner {
  private readonly store: ParkComfyProvisionStore;
  private readonly port: LocalDramaProjectPort;

  constructor(options: ParkComfyProjectProvisionerOptions) {
    this.store = options.store;
    this.port = options.port;
  }

  stateFile(): string {
    return this.store.stateFile();
  }

  async ensure(
    evidence: ParkComfyProvisionEvidence,
  ): Promise<ParkComfyProvisionResult> {
    const input = buildFactoryProvisionInput({ evidence });
    const payloadHash = factoryProvisionPayloadHash(input);
    const key = `${input.externalProjectId}\0${payloadHash}`;
    const running = IN_FLIGHT.get(key);
    if (running !== undefined) return running;
    const pending = this.run(evidence, input, payloadHash);
    IN_FLIGHT.set(key, pending);
    try {
      return await pending;
    } finally {
      if (IN_FLIGHT.get(key) === pending) IN_FLIGHT.delete(key);
    }
  }

  private async run(
    evidence: ParkComfyProvisionEvidence,
    input: LocalDramaProjectSubmitInput,
    payloadHash: string,
  ): Promise<ParkComfyProvisionResult> {
    const ownerKey = evidence.identity.ownerKey;
    const projectId = evidence.binding.projectId;
    const begin = await this.store.begin({
      ownerKey,
      projectId,
      externalProjectId: input.externalProjectId,
      factoryRequestId: input.requestId,
      payloadHash,
    });
    if (begin.kind === "conflict") {
      return { kind: "blocked", reason: "conflict" };
    }
    const record = begin.record;
    if (record.status === "pinned" && record.receipt !== undefined) {
      return {
        kind: "ready",
        receipt: record.receipt,
        mapping: parkComfyProvisionMapping(record.receipt, projectId),
      };
    }
    if (record.status === "blocked") {
      return { kind: "blocked", reason: record.reason ?? "conflict" };
    }
    if (begin.kind === "created") {
      try {
        const receipt = await this.port.submit(input);
        const pinned = await this.store.pin(record, receipt);
        return {
          kind: "ready",
          receipt,
          mapping: parkComfyProvisionMapping(pinned.receipt!, projectId),
        };
      } catch (error) {
        const failure = this.definitiveFailure(error);
        if (failure !== undefined) {
          await this.store.block(record, failure);
          return { kind: "blocked", reason: failure };
        }
        // Unknown outcome: only the exact original-request GET is allowed.
        return this.queryOriginal(record, input);
      }
    }
    // A durable pending record is never re-POSTed, even after a restart.
    return this.queryOriginal(record, input);
  }

  private definitiveFailure(
    error: unknown,
  ): ParkComfyProvisionReason | undefined {
    if (!isLocalDramaProjectError(error)) return undefined;
    if (error.unknownOutcome) return undefined;
    return definitiveProvisionReason(error.code);
  }

  private async queryOriginal(
    record: ParkComfyProvisionRecord,
    input: LocalDramaProjectSubmitInput,
  ): Promise<ParkComfyProvisionResult> {
    let receipt: LocalDramaProjectResponse;
    try {
      receipt = await this.port.query({
        externalProjectId: input.externalProjectId,
        requestId: input.requestId,
      });
    } catch (error) {
      if (isLocalDramaProjectError(error) && error.code === "not_found") {
        await this.store.block(record, "unknown_get_404");
        return { kind: "blocked", reason: "unknown_get_404" };
      }
      if (isLocalDramaProjectError(error) && !error.unknownOutcome) {
        const failure = definitiveProvisionReason(error.code);
        await this.store.block(record, failure);
        return { kind: "blocked", reason: failure };
      }
      return { kind: "pending", reason: "unknown_response" };
    }
    if (
      receipt.requestId !== record.factoryRequestId ||
      receipt.externalProjectId !== record.externalProjectId
    ) {
      await this.store.block(record, "conflict");
      return { kind: "blocked", reason: "conflict" };
    }
    const pinned = await this.store.pin(record, receipt);
    return {
      kind: "ready",
      receipt,
      mapping: parkComfyProvisionMapping(pinned.receipt!, record.projectId),
    };
  }
}

/** Read-only projection of one durable provision record; never a host call. */
export type ParkComfyProvisionReadResult =
  | Readonly<{ kind: "none" }>
  | Readonly<{
      kind: "existing";
      state: "ready" | "pending" | "blocked";
      record: ParkComfyProvisionRecord;
    }>;

/**
 * Read the durable provision record for one exact owner evidence without
 * submitting, querying the host or creating a record. It is the single read
 * resolver shared by the provision GET and POST controller paths.
 */
export async function readParkComfyProvisionStatus(
  store: ParkComfyProvisionStore,
  evidence: ParkComfyProvisionEvidence,
): Promise<ParkComfyProvisionReadResult> {
  const input = buildFactoryProvisionInput({ evidence });
  const record = await store.read({
    ownerKey: evidence.identity.ownerKey,
    projectId: evidence.binding.projectId,
    externalProjectId: input.externalProjectId,
    factoryRequestId: input.requestId,
    payloadHash: factoryProvisionPayloadHash(input),
  });
  if (record.kind !== "existing") return { kind: "none" };
  return {
    kind: "existing",
    state:
      record.record.status === "pinned"
        ? ("ready" as const)
        : record.record.status === "pending"
          ? ("pending" as const)
          : ("blocked" as const),
    record: record.record,
  };
}

/** Owner evidence lookup used by the route boundary before any host call. */
export async function readOwnerProvisionEvidence(
  identity: LocalMiniDramaOwnerIdentity,
  projectId: number,
  registry: LocalMiniDramaOwnerRegistry,
): Promise<ParkComfyProvisionEvidence> {
  const binding = await registry.findByProjectId(projectId);
  if (binding === undefined || binding.ownerKey !== identity.ownerKey) {
    throw new LocalMiniDramaParkComfyError("project_not_found");
  }
  return Object.freeze({ identity, binding });
}
