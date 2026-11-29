import "server-only";

import { createHash } from "node:crypto";

import {
  LOCAL_DRAMA_HOST_SAFE_ID,
  LOCAL_DRAMA_IMPORT_APPROVAL,
  LOCAL_DRAMA_IMPORT_CONTRACT,
  LOCAL_DRAMA_IMPORT_LIMITS,
  LOCAL_DRAMA_IMPORT_REQUEST_ID,
  LOCAL_DRAMA_IMPORT_SHA256,
} from "./localDramaImport/contract";
import { LocalDramaImportError } from "./localDramaImport/errors";
import type {
  LocalDramaImportResult,
  LocalDramaImportSourceRevision,
} from "./localDramaImport/types";
import { canonicalJson, sha256Hex, sha256HexValue } from "./identity";
import type { ParkComfyBlocker } from "./types";

const MAX_IMPORT_SHOTS = 32;
const FORBIDDEN_SCRIPT_KEYS = [
  "referenceAssetIds",
  "characterBindings",
  "assetId",
  "localPath",
  "url",
] as const;
const IMAGE_FILENAME = /\.(png|jpe?g|webp)$/i;

export type ParkComfyTrustedImportReference = {
  readonly sourceShotId: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  /** Normalized SHA-256 of `bytes`; a supplied mismatch is rejected. */
  readonly sha256: string;
};

export type ParkComfyTrustedImportRequest = {
  readonly externalProjectId: string;
  readonly requestId: string;
  readonly sourceRevision: LocalDramaImportSourceRevision;
  readonly script: string;
  readonly references: readonly ParkComfyTrustedImportReference[];
};

export type ParkComfyImportShotProjection = {
  readonly sourceShotId: string;
  readonly hostShotId: string;
  readonly sourceContextId: string;
  readonly referenceSha256: string;
  readonly approval: "needs_confirmation";
};

/**
 * Server-only trusted import projection. It backs the per-shot resolver and the
 * compose verifier and is never returned to a browser.
 */
export type ParkComfyImportProjection = {
  readonly contract: "local-drama-import-r1";
  readonly importId: string;
  readonly externalProjectId: string;
  readonly sourceRevision: LocalDramaImportSourceRevision;
  readonly productionId: string | null;
  readonly draftId: string | null;
  readonly status: "needs_confirmation" | "unknown" | "failed";
  readonly shots: readonly ParkComfyImportShotProjection[];
  readonly composeSourceContextId: string | null;
  /** Operator-configured existing host Domain project id. */
  readonly hostProjectId: string;
  /** Canonical hash of the exact trusted request, used for conflict detection. */
  readonly requestPayloadHash: string;
  /** Explicit: a trusted import is never an approval. */
  readonly approval: "needs_confirmation";
};

function invalidRequest(message: string): never {
  throw new LocalDramaImportError("request_invalid", { message });
}

function boundedId(value: unknown, label: string): string {
  if (typeof value !== "string" || !LOCAL_DRAMA_HOST_SAFE_ID.test(value)) {
    invalidRequest(`The trusted import ${label} is invalid.`);
  }
  return value;
}

function normalizeSourceRevision(value: unknown): LocalDramaImportSourceRevision {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      invalidRequest("The trusted import source revision is invalid.");
    }
    return value;
  }
  if (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 200 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  ) {
    return value;
  }
  invalidRequest("The trusted import source revision is invalid.");
}

function parseStoryboardIds(script: unknown): readonly string[] {
  if (typeof script !== "string" || script.length === 0) {
    invalidRequest("The trusted import script is invalid.");
  }
  if (
    Buffer.byteLength(script, "utf8") >
    LOCAL_DRAMA_IMPORT_LIMITS.scriptUtf8Bytes
  ) {
    invalidRequest("The trusted import script exceeds its bounded size.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(script) as unknown;
  } catch {
    invalidRequest("The trusted import script is not valid JSON.");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.getPrototypeOf(parsed) !== Object.prototype
  ) {
    invalidRequest("The trusted import script must be a JSON object.");
  }
  const found = new Set<string>();
  const scan = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) scan(item);
      return;
    }
    if (
      typeof value !== "object" ||
      value === null ||
      Object.getPrototypeOf(value) !== Object.prototype
    ) {
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if ((FORBIDDEN_SCRIPT_KEYS as readonly string[]).includes(key)) {
        found.add(key);
      }
      scan(item);
    }
  };
  scan(parsed);
  if (found.size > 0) {
    invalidRequest(
      "The trusted import script must not carry local reference or identity mappings.",
    );
  }
  const storyboard = (parsed as Record<string, unknown>).storyboard_list;
  if (!Array.isArray(storyboard) || storyboard.length === 0) {
    invalidRequest("The trusted import storyboard must be a non-empty list.");
  }
  if (storyboard.length > MAX_IMPORT_SHOTS) {
    invalidRequest("The trusted import storyboard exceeds the supported shots.");
  }
  const ids: string[] = [];
  for (const item of storyboard) {
    if (
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item) ||
      Object.getPrototypeOf(item) !== Object.prototype
    ) {
      invalidRequest("The trusted import storyboard entry is invalid.");
    }
    const id = (item as Record<string, unknown>).id;
    if (
      typeof id !== "string" ||
      id.trim().length === 0 ||
      id.length > 200 ||
      !LOCAL_DRAMA_HOST_SAFE_ID.test(id)
    ) {
      invalidRequest("The trusted import storyboard entry is missing an id.");
    }
    if (ids.includes(id)) {
      invalidRequest("The trusted import storyboard ids must be unique.");
    }
    ids.push(id);
  }
  return Object.freeze(ids);
}

function parseReferences(
  raw: unknown,
  storyboardIds: readonly string[],
): readonly ParkComfyTrustedImportReference[] {
  if (!Array.isArray(raw) || raw.length !== storyboardIds.length) {
    invalidRequest(
      "The trusted import references must cover every storyboard id in order.",
    );
  }
  const references: ParkComfyTrustedImportReference[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (
      typeof entry !== "object" ||
      entry === null ||
      Array.isArray(entry) ||
      Object.getPrototypeOf(entry) !== Object.prototype
    ) {
      invalidRequest("The trusted import reference is invalid.");
    }
    const record = entry as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!["sourceShotId", "filename", "bytes", "sha256"].includes(key)) {
        invalidRequest("The trusted import reference has an unknown field.");
      }
    }
    const sourceShotId = boundedId(record.sourceShotId, "source shot id");
    if (sourceShotId !== storyboardIds[index]) {
      invalidRequest(
        "The trusted import references must match the storyboard order exactly.",
      );
    }
    const filename = record.filename;
    if (
      typeof filename !== "string" ||
      filename.length < 1 ||
      filename.length > LOCAL_DRAMA_IMPORT_LIMITS.maxFilenameLength ||
      /[/\\:\u0000]/.test(filename) ||
      !IMAGE_FILENAME.test(filename)
    ) {
      invalidRequest("The trusted import reference filename is invalid.");
    }
    const bytes = record.bytes;
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength < 1 ||
      bytes.byteLength > LOCAL_DRAMA_IMPORT_LIMITS.maxAssetBytes
    ) {
      invalidRequest("The trusted import reference bytes are invalid.");
    }
    const computed = createHash("sha256").update(bytes).digest("hex");
    const declared = record.sha256;
    if (
      declared !== undefined &&
      (typeof declared !== "string" || declared !== computed)
    ) {
      invalidRequest("The trusted import reference SHA-256 does not match.");
    }
    references.push(
      Object.freeze({
        sourceShotId,
        filename,
        bytes,
        sha256: computed,
      }),
    );
  }
  return Object.freeze(references);
}

/**
 * Strict server-side trusted import input. It rejects browser-owned mapping
 * fields, arbitrary URLs/paths and a duplicate or missing reference identity
 * before any upload or host request.
 */
export function parseParkComfyTrustedImportRequest(
  raw: unknown,
): ParkComfyTrustedImportRequest {
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    Object.getPrototypeOf(raw) !== Object.prototype
  ) {
    invalidRequest("The trusted import request must be a JSON object.");
  }
  const record = raw as Record<string, unknown>;
  const allowed = [
    "externalProjectId",
    "requestId",
    "sourceRevision",
    "script",
    "references",
  ];
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      invalidRequest("The trusted import request has an unknown field.");
    }
  }
  for (const key of allowed) {
    if (!(key in record)) {
      invalidRequest(`The trusted import request is missing ${key}.`);
    }
  }
  if (
    typeof record.requestId !== "string" ||
    !LOCAL_DRAMA_IMPORT_REQUEST_ID.test(record.requestId)
  ) {
    invalidRequest("The trusted import request id is invalid.");
  }
  const externalProjectId = boundedId(
    record.externalProjectId,
    "external project id",
  );
  const sourceRevision = normalizeSourceRevision(record.sourceRevision);
  const storyboardIds = parseStoryboardIds(record.script);
  const references = parseReferences(record.references, storyboardIds);
  return Object.freeze({
    externalProjectId,
    requestId: record.requestId,
    sourceRevision,
    script: record.script as string,
    references,
  });
}

/** Deterministic conflict identity over the exact trusted import payload. */
export function parkComfyTrustedImportPayloadHash(
  request: ParkComfyTrustedImportRequest,
): string {
  return sha256HexValue({
    externalProjectId: request.externalProjectId,
    requestId: request.requestId,
    sourceRevision: request.sourceRevision,
    script: request.script,
    references: request.references.map((reference) => ({
      sourceShotId: reference.sourceShotId,
      filename: reference.filename,
      sha256: reference.sha256,
      bytes: reference.bytes.byteLength,
    })),
  });
}

/** Stable bounded identifier for the exact import scope (journal key). */
export function parkComfyTrustedImportKey(input: {
  readonly hostProjectId: string;
  readonly externalProjectId: string;
  readonly requestId: string;
}): string {
  const digest = sha256HexValue({
    hostProjectId: input.hostProjectId,
    externalProjectId: input.externalProjectId,
    requestId: input.requestId,
  });
  return `lmimp_${digest.slice(0, 32)}`;
}

/** Deterministic upload request id derived only from trusted server state. */
export function parkComfyTrustedUploadRequestId(input: {
  readonly importKey: string;
  readonly index: number;
  readonly sourceShotId: string;
}): string {
  const digest = sha256HexValue({
    importKey: input.importKey,
    index: input.index,
    sourceShotId: input.sourceShotId,
    kind: "upload",
  });
  return `lmimpup_${input.index}_${digest.slice(0, 32)}`;
}

/**
 * Map one validated host result to the narrow server-only projection. It keeps
 * `needs_confirmation` verbatim and never invents an approval.
 */
export function projectParkComfyImportResult(input: {
  readonly result: LocalDramaImportResult;
  readonly hostProjectId: string;
  readonly requestPayloadHash: string;
}): ParkComfyImportProjection {
  const hostProjectId = boundedId(input.hostProjectId, "host project id");
  if (
    typeof input.requestPayloadHash !== "string" ||
    !LOCAL_DRAMA_IMPORT_SHA256.test(input.requestPayloadHash)
  ) {
    invalidRequest("The trusted import payload hash is invalid.");
  }
  const result = input.result;
  return Object.freeze({
    contract: LOCAL_DRAMA_IMPORT_CONTRACT,
    importId: result.importId,
    externalProjectId: result.externalProjectId,
    sourceRevision: result.sourceRevision,
    productionId: result.productionId,
    draftId: result.draftId,
    status: result.status,
    shots: Object.freeze(
      result.shots.map((shot) =>
        Object.freeze({
          sourceShotId: shot.sourceShotId,
          hostShotId: shot.shotId,
          sourceContextId: shot.sourceContextId,
          referenceSha256: shot.referenceSha256,
          approval: LOCAL_DRAMA_IMPORT_APPROVAL,
        }),
      ),
    ),
    composeSourceContextId: result.composeSourceContextId,
    hostProjectId,
    requestPayloadHash: input.requestPayloadHash,
    approval: LOCAL_DRAMA_IMPORT_APPROVAL,
  });
}

function importBlockers(projection: ParkComfyImportProjection): ParkComfyBlocker[] {
  const status = projection.status;
  if (status === "needs_confirmation") {
    return [
      {
        code: "trusted_import_needs_confirmation",
        message:
          "受信任导入状态为 needs_confirmation：必须在产品内完成真实参考评审；浏览器 approved=true 不是人工批准。",
      },
      {
        code: "approval_relay_not_configured",
        message:
          "人工批准中继端点尚未接入；导入项目在真实评审与批准中继完成前不会开始生成。",
      },
    ];
  }
  if (status === "failed") {
    return [
      {
        code: "trusted_import_failed",
        message:
          "受信任导入在工厂侧报告 failed；不会开始生成，也不会把失败重试成新任务。",
      },
    ];
  }
  return [
    {
      code: "trusted_import_unknown",
      message:
        "受信任导入结果未知；只允许按同一请求身份重放或查询，绝不推断成功或批准。",
    },
  ];
}

export function parkComfyTrustedImportBlockers(
  projection: ParkComfyImportProjection,
): readonly ParkComfyBlocker[] {
  return Object.freeze(importBlockers(projection));
}

/** Fail closed unless the trusted import is exactly `needs_confirmation`. */
export function assertParkComfyImportReady(
  projection: ParkComfyImportProjection,
): void {
  if (
    projection.status !== "needs_confirmation" ||
    projection.productionId === null ||
    projection.composeSourceContextId === null
  ) {
    throw new LocalDramaImportError("import_not_ready", {
      message: "The trusted import is not ready for generation.",
    });
  }
}

/** Deterministic cache key for diagnostics; never includes a token or path. */
export function parkComfyImportProjectionFingerprint(
  projection: ParkComfyImportProjection,
): string {
  return sha256Hex(
    canonicalJson({
      importId: projection.importId,
      hostProjectId: projection.hostProjectId,
      productionId: projection.productionId,
      requestPayloadHash: projection.requestPayloadHash,
      shots: projection.shots.map((shot) => ({
        sourceShotId: shot.sourceShotId,
        hostShotId: shot.hostShotId,
        sourceContextId: shot.sourceContextId,
      })),
    }),
  );
}
