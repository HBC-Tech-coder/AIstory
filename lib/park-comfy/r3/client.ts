import "server-only";

import { createHash } from "node:crypto";

import { ParkComfyError } from "../errors";
import {
  isLoopbackHostname,
  isPlainObject,
  safeRemoteMessage,
} from "../guards";
import type { ParkComfyTransport, ParkComfyUnknownReason } from "../types";
import {
  PARK_COMFY_R3_OPERATION,
  isValidatedParkComfyR3Contract,
  validateParkComfyR3Contract,
  type ParkComfyR3Contract,
  type ParkComfyR3Route,
  type ParkComfyR3RouteWithContext,
} from "./contract";
import type { ParkComfyOperationLedger } from "./ledger";
import type {
  ParkComfyPersistedContext,
  ParkComfyPersistedRequest,
  ParkComfyPersistedStatus,
} from "./ledger";
import type {
  ParkComfyR3ArtifactInput,
  ParkComfyR3ArtifactMetadata,
  ParkComfyR3CancelInput,
  ParkComfyR3CancelOutcome,
  ParkComfyR3ClientOptions,
  ParkComfyR3OperationOutcome,
  ParkComfyR3OperationState,
  ParkComfyR3PrepareInput,
  ParkComfyR3PrepareResult,
  ParkComfyR3QueryInput,
  ParkComfyR3Status,
  ParkComfyR3SubmitInput,
  ParkComfyR3UnknownOutcome,
} from "./types";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const BOUNDED_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CONTEXT_ID = /^ctx_[0-9a-f]{64}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const TERMINAL_STATES = new Set<ParkComfyR3OperationState>([
  "succeeded",
  "failed",
  "cancelled",
]);
const OPERATION_STATES = new Set<ParkComfyR3OperationState>([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
]);
const CANCEL_OUTCOMES = new Set([
  "in_progress",
  "terminal",
  "cancelled",
  "requested",
  "unconfirmed",
  "unknown",
  "blocked",
]);
const KEYFRAME_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

const STATUS_BASE_KEYS = [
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
] as const;
const STATUS_OPTIONAL_KEYS = ["jobId", "errorCode"] as const;
const PREPARE_KEYS = ["contextId", "expiresAt", "snapshotHash", "allowedOperations"] as const;
const ARTIFACT_TOP_KEYS = [
  "requestId",
  "jobId",
  "contextId",
  "projectId",
  "status",
  "inputHash",
  "artifact",
] as const;
const ARTIFACT_META_KEYS = [
  "jobId",
  "inputHash",
  "assetId",
  "sha256",
  "mime",
  "bytes",
  "width",
  "height",
  "url",
] as const;
const ENDPOINT_KEYS = ["baseUrl", "requestTimeoutMs", "maxJsonBytes"] as const;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_JSON_BYTES = 1_048_576;
const MAX_SNAPSHOT_BYTES = 64 * 1024;

type SendResult =
  | { readonly response: Response }
  | { readonly reason: ParkComfyUnknownReason };

type ParsedStatus = {
  status: ParkComfyR3Status;
  jobId?: string;
};

type ParsedCancel = ParsedStatus & {
  cancelRequestId: string;
  cancelOutcome: string;
};

type ParsedArtifact = {
  requestId: string;
  contextId: string;
  projectId: string;
  inputHash: string;
  jobId: string;
  artifact: {
    assetId: string;
    sha256: string;
    mime: string;
    bytes: number;
    width: number;
    height: number;
    url: string;
  };
};

type NormalizedEndpoint = {
  baseUrl: string;
  requestTimeoutMs: number;
  maxJsonBytes: number;
};

function invalidInput(message: string): never {
  throw new ParkComfyError("invalid_input", { message });
}

function unknownInputField(message: string): never {
  throw new ParkComfyError("unknown_field", { message });
}

function invalidResponse(message: string): never {
  throw new ParkComfyError("invalid_response", { message });
}

function requireObject(
  value: unknown,
  label: string,
  onInvalid: (message: string) => never,
): Record<string, unknown> {
  if (!isPlainObject(value)) onInvalid(`Invalid ${label}.`);
  return value;
}

function rejectUnknown(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
  onInvalid: (message: string) => never,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) onInvalid(`Unknown field in ${label}.`);
  }
}

function boundedId(value: unknown, label: string): string {
  if (typeof value !== "string" || !BOUNDED_ID.test(value)) {
    invalidInput(`Invalid ${label}.`);
  }
  return value;
}

function remoteBoundedId(value: unknown, label: string): string {
  if (typeof value !== "string" || !BOUNDED_ID.test(value)) {
    invalidResponse(`Invalid ${label}.`);
  }
  return value;
}

function sha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    invalidResponse(`Invalid ${label}.`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    invalidResponse(`Invalid ${label}.`);
  }
  return value;
}

function integerOrFixtureInvalid(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new ParkComfyError("fixture_invalid", {
      message: `Invalid ${label}.`,
    });
  }
  return value;
}

function boundedRemoteText(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 200 ||
    CONTROL_CHARACTERS.test(value)
  ) {
    invalidResponse(`Invalid ${label}.`);
  }
  return value;
}

function canonicalJson(value: unknown): string {
  const seen = new WeakSet<object>();
  const normalize = (input: unknown): unknown => {
    if (
      input === null ||
      typeof input === "number" ||
      typeof input === "string" ||
      typeof input === "boolean"
    ) {
      return input;
    }
    if (Array.isArray(input)) return input.map(normalize);
    if (isPlainObject(input)) {
      if (seen.has(input)) {
        throw new ParkComfyError("snapshot_invalid", {
          message: "The trusted context snapshot is cyclic.",
        });
      }
      seen.add(input);
      const output: Record<string, unknown> = {};
      for (const key of Object.keys(input).sort()) {
        output[key] = normalize(input[key]);
      }
      seen.delete(input);
      return output;
    }
    throw new ParkComfyError("snapshot_invalid", {
      message: "The trusted context snapshot must be JSON-only.",
    });
  };
  return JSON.stringify(normalize(value));
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function validatePrepareInput(raw: unknown): ParkComfyR3PrepareInput {
  if (!isPlainObject(raw)) invalidInput("prepare input");
  rejectUnknown(
    raw,
    ["registrationId", "sourceContextId", "snapshot"],
    "prepare input",
    unknownInputField,
  );
  if (!("registrationId" in raw) || !("sourceContextId" in raw) || !("snapshot" in raw)) {
    invalidInput("prepare input requires registrationId, sourceContextId and snapshot");
  }
  const registrationId = boundedId(raw.registrationId, "registration id");
  const sourceContextId = boundedId(raw.sourceContextId, "source context id");
  if (!isPlainObject(raw.snapshot)) invalidInput("trusted context snapshot");
  const encoded = canonicalJson(raw.snapshot);
  if (Buffer.byteLength(encoded, "utf8") > MAX_SNAPSHOT_BYTES) {
    invalidInput("trusted context snapshot is too large");
  }
  return {
    registrationId,
    sourceContextId,
    snapshot: JSON.parse(encoded) as Record<string, unknown>,
  };
}

type ValidatedSubmitInput = {
  contextId: string;
  operation: string;
  requestId: string;
};

function validateSubmitInput(raw: unknown): ValidatedSubmitInput {
  if (!isPlainObject(raw)) invalidInput("submit input");
  rejectUnknown(
    raw,
    ["contextId", "operation", "requestId"],
    "submit input",
    unknownInputField,
  );
  if (
    typeof raw.operation !== "string" ||
    raw.operation.length < 1 ||
    raw.operation.length > 64 ||
    CONTROL_CHARACTERS.test(raw.operation)
  ) {
    invalidInput("submit operation");
  }
  return {
    contextId: boundedId(raw.contextId, "context id"),
    operation: raw.operation,
    requestId: boundedId(raw.requestId, "request id"),
  };
}

function validateQueryInput(raw: unknown): ParkComfyR3QueryInput {
  if (!isPlainObject(raw)) invalidInput("query input");
  rejectUnknown(raw, ["contextId", "requestId"], "query input", unknownInputField);
  return {
    contextId: boundedId(raw.contextId, "context id"),
    requestId: boundedId(raw.requestId, "request id"),
  };
}

function validateCancelInput(raw: unknown): ParkComfyR3CancelInput {
  if (!isPlainObject(raw)) invalidInput("cancel input");
  rejectUnknown(
    raw,
    ["contextId", "requestId", "cancelRequestId"],
    "cancel input",
    unknownInputField,
  );
  return {
    contextId: boundedId(raw.contextId, "context id"),
    requestId: boundedId(raw.requestId, "request id"),
    cancelRequestId: boundedId(raw.cancelRequestId, "cancel request id"),
  };
}

function validateArtifactInput(raw: unknown): ParkComfyR3ArtifactInput {
  if (!isPlainObject(raw)) invalidInput("artifact input");
  rejectUnknown(raw, ["contextId", "requestId"], "artifact input", unknownInputField);
  return {
    contextId: boundedId(raw.contextId, "context id"),
    requestId: boundedId(raw.requestId, "request id"),
  };
}

function validateEndpoint(raw: unknown): NormalizedEndpoint {  if (!isPlainObject(raw)) {
    throw new ParkComfyError("fixture_invalid", {
      message: "Invalid park-comfy R3 endpoint.",
    });
  }
  rejectUnknown(raw, ENDPOINT_KEYS, "R3 endpoint", (message) => {
    throw new ParkComfyError("fixture_invalid", { message });
  });
  if (typeof raw.baseUrl !== "string" || !raw.baseUrl.trim()) {
    throw new ParkComfyError("fixture_invalid");
  }
  let url: URL;
  try {
    url = new URL(raw.baseUrl);
  } catch {
    throw new ParkComfyError("fixture_invalid");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "" && url.pathname !== "/")
  ) {
    throw new ParkComfyError("fixture_invalid");
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new ParkComfyError("fixture_invalid", {
      message: "Plain HTTP park-comfy R3 fixtures are restricted to loopback.",
    });
  }
  const requestTimeoutMs =
    raw.requestTimeoutMs === undefined
      ? DEFAULT_TIMEOUT_MS
      : integerOrFixtureInvalid(raw.requestTimeoutMs, "R3 request timeout");
  if (requestTimeoutMs < 100 || requestTimeoutMs > 120_000) {
    throw new ParkComfyError("fixture_invalid");
  }
  const maxJsonBytes =
    raw.maxJsonBytes === undefined
      ? DEFAULT_MAX_JSON_BYTES
      : integerOrFixtureInvalid(raw.maxJsonBytes, "R3 JSON limit");
  if (maxJsonBytes < 1_024 || maxJsonBytes > 8_388_608) {
    throw new ParkComfyError("fixture_invalid");
  }
  return {
    baseUrl: url.origin,
    requestTimeoutMs,
    maxJsonBytes,
  };
}

function isRedirectResponse(response: Response): boolean {
  return (
    (response.status >= 300 && response.status < 400) ||
    response.type === "opaqueredirect"
  );
}

function classifyTransportFailure(error: unknown): ParkComfyUnknownReason {
  if (error && typeof error === "object") {
    const name = (error as { name?: unknown }).name;
    if (name === "TimeoutError" || name === "AbortError") return "timeout";
  }
  return "network_error";
}

function remoteErrorOptions(payload: unknown): {
  remoteCode?: string;
  message?: string;
} {
  if (!isPlainObject(payload) || !isPlainObject(payload.error)) return {};
  const code = payload.error.code;
  const message = payload.error.message;
  return {
    ...(typeof code === "string" && BOUNDED_ID.test(code)
      ? { remoteCode: code }
      : {}),
    ...(safeRemoteMessage(message) === undefined
      ? {}
      : { message: safeRemoteMessage(message) }),
  };
}

async function readBoundedJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return undefined;
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel("park-comfy-json-limit").catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    return undefined;
  }
  const text = Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    total,
  )
    .toString("utf8")
    .trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function parsePrepareResponse(payload: unknown): ParkComfyR3PrepareResult {
  const value = requireObject(payload, "prepare response", invalidResponse);
  rejectUnknown(value, PREPARE_KEYS, "prepare response", invalidResponse);
  if (
    typeof value.contextId !== "string" ||
    !CONTEXT_ID.test(value.contextId)
  ) {
    invalidResponse("Invalid prepare context id.");
  }
  const expiresAt = positiveInteger(value.expiresAt, "prepare expiry");
  const snapshotHash = sha256(value.snapshotHash, "prepare snapshot hash");
  if (!Array.isArray(value.allowedOperations) || value.allowedOperations.length !== 1) {
    throw new ParkComfyError("operation_unsupported");
  }
  if (value.allowedOperations[0] !== PARK_COMFY_R3_OPERATION) {
    throw new ParkComfyError("operation_unsupported");
  }
  return Object.freeze({
    contextId: value.contextId,
    expiresAt,
    snapshotHash,
    allowedOperations: Object.freeze([
      PARK_COMFY_R3_OPERATION,
    ]) as unknown as readonly ["keyframe"],
  });
}

function parseStatusPayload(
  payload: unknown,
  expected: { requestId: string; contextId: string },
  extraAllowed: readonly string[] = [],
): ParsedStatus {
  const value = requireObject(payload, "operation status", invalidResponse);
  rejectUnknown(
    value,
    [...STATUS_BASE_KEYS, ...STATUS_OPTIONAL_KEYS, ...extraAllowed],
    "operation status",
    invalidResponse,
  );
  for (const key of STATUS_BASE_KEYS) {
    if (!(key in value)) invalidResponse("Operation status is missing a field.");
  }
  const requestId = remoteBoundedId(value.requestId, "status request id");
  const contextId = remoteBoundedId(value.contextId, "status context id");
  if (requestId !== expected.requestId) {
    invalidResponse("Status request id does not match the query.");
  }
  if (contextId !== expected.contextId) {
    invalidResponse("Status context id does not match the query.");
  }
  if (value.operation !== PARK_COMFY_R3_OPERATION) {
    throw new ParkComfyError("operation_unsupported");
  }
  const shotRevision = positiveInteger(value.shotRevision, "status shot revision");
  const inputHash = sha256(value.inputHash, "status input hash");
  if (
    typeof value.status !== "string" ||
    !OPERATION_STATES.has(value.status as ParkComfyR3OperationState)
  ) {
    invalidResponse("Invalid operation status.");
  }
  if (typeof value.cancelRequested !== "boolean") {
    invalidResponse("Invalid cancel-requested flag.");
  }
  const status: ParkComfyR3Status = Object.freeze({
    requestId,
    contextId,
    projectId: remoteBoundedId(value.projectId, "status project id"),
    productionId: remoteBoundedId(value.productionId, "status production id"),
    shotId: remoteBoundedId(value.shotId, "status shot id"),
    taskId: remoteBoundedId(value.taskId, "status task id"),
    shotRevision,
    operation: PARK_COMFY_R3_OPERATION,
    inputHash,
    status: value.status as ParkComfyR3OperationState,
    cancelRequested: value.cancelRequested,
  });
  const jobId =
    "jobId" in value && value.jobId !== undefined
      ? remoteBoundedId(value.jobId, "status job id")
      : undefined;
  if ("errorCode" in value && value.errorCode !== undefined) {
    remoteBoundedId(value.errorCode, "status error code");
  }
  return jobId === undefined ? { status } : { status, jobId };
}

function parseCancelPayload(
  payload: unknown,
  expected: {
    requestId: string;
    contextId: string;
    cancelRequestId: string;
  },
): ParsedCancel {
  const value = requireObject(payload, "cancel response", invalidResponse);
  rejectUnknown(
    value,
    [
      ...STATUS_BASE_KEYS,
      ...STATUS_OPTIONAL_KEYS,
      "cancelRequestId",
      "cancelOutcome",
    ],
    "cancel response",
    invalidResponse,
  );
  const parsed = parseStatusPayload(
    value,
    {
      requestId: expected.requestId,
      contextId: expected.contextId,
    },
    ["cancelRequestId", "cancelOutcome"],
  );
  const cancelRequestId = remoteBoundedId(
    value.cancelRequestId,
    "cancel request id",
  );
  if (cancelRequestId !== expected.cancelRequestId) {
    invalidResponse("Cancel request id does not match the query.");
  }
  if (
    typeof value.cancelOutcome !== "string" ||
    !CANCEL_OUTCOMES.has(value.cancelOutcome)
  ) {
    invalidResponse("Invalid cancel outcome.");
  }
  return {
    ...parsed,
    cancelRequestId,
    cancelOutcome: value.cancelOutcome,
  };
}

function parseArtifactPayload(
  payload: unknown,
  expected: { requestId: string; contextId: string; urlOrigin: string },
): ParsedArtifact {
  const value = requireObject(payload, "artifact response", invalidResponse);
  rejectUnknown(value, ARTIFACT_TOP_KEYS, "artifact response", invalidResponse);
  for (const key of ARTIFACT_TOP_KEYS) {
    if (!(key in value)) invalidResponse("Artifact response is missing a field.");
  }
  const requestId = remoteBoundedId(value.requestId, "artifact request id");
  const contextId = remoteBoundedId(value.contextId, "artifact context id");
  if (requestId !== expected.requestId || contextId !== expected.contextId) {
    invalidResponse("Artifact identity does not match the query.");
  }
  if (value.status !== "succeeded") invalidResponse("Invalid artifact status.");
  const inputHash = sha256(value.inputHash, "artifact input hash");
  const topJobId = remoteBoundedId(value.jobId, "artifact job id");
  const artifact = requireObject(value.artifact, "artifact metadata", invalidResponse);
  rejectUnknown(artifact, ARTIFACT_META_KEYS, "artifact metadata", invalidResponse);
  for (const key of ARTIFACT_META_KEYS) {
    if (!(key in artifact)) invalidResponse("Artifact metadata is missing a field.");
  }
  const jobId = remoteBoundedId(artifact.jobId, "artifact metadata job id");
  if (jobId !== topJobId) invalidResponse("Artifact job id mismatch.");
  const artifactInputHash = sha256(
    artifact.inputHash,
    "artifact metadata input hash",
  );
  if (artifactInputHash !== inputHash) {
    invalidResponse("Artifact input hash mismatch.");
  }
  const assetId = remoteBoundedId(artifact.assetId, "artifact asset id");
  const artifactSha = sha256(artifact.sha256, "artifact sha256");
  const mime = boundedRemoteText(artifact.mime, "artifact mime").toLowerCase();
  if (!KEYFRAME_MIMES.has(mime)) {
    throw new ParkComfyError("artifact_metadata_invalid", {
      message: "The R3 keyframe artifact must be a still image MIME type.",
    });
  }
  const bytes = positiveInteger(artifact.bytes, "artifact bytes");
  const width = positiveInteger(artifact.width, "artifact width");
  const height = positiveInteger(artifact.height, "artifact height");
  const rawUrl = boundedRemoteText(artifact.url, "artifact url");
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new ParkComfyError("artifact_metadata_invalid");
  }
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash ||
    parsedUrl.origin !== expected.urlOrigin
  ) {
    throw new ParkComfyError("artifact_metadata_invalid", {
      message: "The R3 artifact URL is not the controlled HTTPS origin.",
    });
  }
  return {
    requestId,
    contextId,
    projectId: remoteBoundedId(value.projectId, "artifact project id"),
    inputHash,
    jobId,
    artifact: {
      assetId,
      sha256: artifactSha,
      mime,
      bytes,
      width,
      height,
      url: rawUrl,
    },
  };
}

export class ParkComfyR3Client {
  private readonly contract: ParkComfyR3Contract;
  private readonly endpoint: NormalizedEndpoint;
  private readonly ledger: ParkComfyOperationLedger;
  private readonly authHeader: ParkComfyR3ClientOptions["authHeader"];
  private readonly transport: ParkComfyTransport;
  private readonly now: () => number;

  constructor(options: ParkComfyR3ClientOptions) {
    if (!options || typeof options !== "object") {
      throw new ParkComfyError("fixture_missing");
    }
    if (options.contract === undefined || options.contract === null) {
      throw new ParkComfyError("fixture_missing");
    }
    if (options.ledger === undefined || options.ledger === null) {
      throw new ParkComfyError("state_store_missing");
    }
    if (typeof options.authHeader !== "function") {
      throw new ParkComfyError("auth_missing");
    }
    this.contract = isValidatedParkComfyR3Contract(options.contract)
      ? options.contract
      : validateParkComfyR3Contract(options.contract);
    this.endpoint = validateEndpoint(options.endpoint);
    this.ledger = options.ledger;
    this.authHeader = options.authHeader;
    this.transport =
      options.transport ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
  }

  async prepare(raw: unknown): Promise<ParkComfyR3PrepareResult> {
    const input = validatePrepareInput(raw);
    await this.ledger.open();
    const sent = await this.send(this.buildUrl(this.contract.routes.prepare), {
      method: "POST",
      body: {
        registrationId: input.registrationId,
        sourceContextId: input.sourceContextId,
      },
    });
    if ("reason" in sent) {
      throw new ParkComfyError("transport_unavailable", {
        message: "The park-comfy R3 context route is unavailable.",
      });
    }
    const response = sent.response;
    if (isRedirectResponse(response)) {
      throw new ParkComfyError("invalid_response");
    }
    const payload = await readBoundedJson(response, this.endpoint.maxJsonBytes);
    if (!response.ok) {
      const options = remoteErrorOptions(payload);
      if (response.status === 401) {
        throw new ParkComfyError("transport_unauthorized", options);
      }
      if (response.status === 403) {
        throw new ParkComfyError("transport_forbidden", options);
      }
      if (response.status === 409) {
        throw new ParkComfyError("request_conflict", options);
      }
      if (response.status === 422) {
        throw new ParkComfyError("transport_unsupported", options);
      }
      if (response.status >= 500) {
        throw new ParkComfyError("transport_unavailable", options);
      }
      throw new ParkComfyError("transport_rejected", options);
    }
    const prepared = parsePrepareResponse(payload);
    if (prepared.expiresAt <= Math.floor(this.now() / 1000)) {
      throw new ParkComfyError("invalid_response", {
        message: "The park-comfy context is already expired.",
      });
    }
    const timestamp = new Date(this.now()).toISOString();
    await this.ledger.update((draft) => {
      const existing = draft.contexts[prepared.contextId];
      draft.contexts[prepared.contextId] = {
        contextId: prepared.contextId,
        registrationId: input.registrationId,
        sourceContextId: input.sourceContextId,
        snapshotHash: prepared.snapshotHash,
        allowedOperations: ["keyframe"],
        snapshot: cloneJson(input.snapshot),
        expiresAt: prepared.expiresAt,
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
    });
    return prepared;
  }

  async submit(raw: unknown): Promise<ParkComfyR3OperationOutcome> {
    const input = validateSubmitInput(raw);
    await this.ledger.open();
    const context = this.requireContext(input.contextId);
    if (input.operation !== PARK_COMFY_R3_OPERATION) {
      // A changed operation for an already-bound request id is a conflict; a
      // new request id with an unsupported operation is rejected before any
      // ledger write or POST.
      if (this.ledger.read().requests[input.requestId] !== undefined) {
        throw new ParkComfyError("request_conflict", {
          requestId: input.requestId,
          message:
            "Request id is already bound to a different context or operation.",
        });
      }
      throw new ParkComfyError("operation_unsupported");
    }
    const submitInput: ParkComfyR3SubmitInput = {
      contextId: input.contextId,
      operation: PARK_COMFY_R3_OPERATION,
      requestId: input.requestId,
    };
    const fingerprint = this.fingerprint(context, submitInput.operation);
    const insertion = await this.ledger.update((draft) => {
      const existing = draft.requests[submitInput.requestId];
      if (existing !== undefined) {
        return {
          kind: "existing" as const,
          record: cloneJson(existing),
        };
      }
      const timestamp = new Date(this.now()).toISOString();
      draft.requests[submitInput.requestId] = {
        requestId: submitInput.requestId,
        contextId: submitInput.contextId,
        fingerprint,
        operation: submitInput.operation,
        state: "sending",
        cancels: {},
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      return { kind: "created" as const };
    });
    if (insertion.kind === "existing") {
      return this.resumeExisting(
        insertion.record,
        submitInput,
        fingerprint,
      );
    }
    return this.dispatchSubmit(submitInput);
  }

  async query(raw: unknown): Promise<ParkComfyR3OperationOutcome> {
    const input = validateQueryInput(raw);
    await this.ledger.open();
    this.requireContext(input.contextId);
    const record = this.requireRequest(input.requestId, input.contextId);
    if (record.state === "conflict") {
      throw new ParkComfyError("request_conflict", {
        requestId: input.requestId,
      });
    }
    const sent = await this.send(
      this.buildUrl(this.contract.routes.query, input.requestId, input.contextId),
      { method: "GET" },
    );
    if ("reason" in sent) {
      await this.persistUnknown(input.requestId, sent.reason);
      return this.unknownOutcome(input.requestId, sent.reason);
    }
    const response = sent.response;
    if (isRedirectResponse(response)) {
      await this.persistUnknown(input.requestId, "invalid_response");
      return this.unknownOutcome(input.requestId, "invalid_response");
    }
    const payload = await readBoundedJson(response, this.endpoint.maxJsonBytes);
    if (!response.ok) {
      if (response.status === 401) {
        throw new ParkComfyError(
          "transport_unauthorized",
          remoteErrorOptions(payload),
        );
      }
      if (response.status === 403) {
        throw new ParkComfyError(
          "request_forbidden",
          remoteErrorOptions(payload),
        );
      }
      const reason: ParkComfyUnknownReason =
        response.status === 404 ? "not_found" : "server_error";
      if (
        response.status === 404 ||
        response.status === 408 ||
        response.status === 425 ||
        response.status === 429 ||
        response.status >= 500
      ) {
        await this.persistUnknown(input.requestId, reason);
        return this.unknownOutcome(input.requestId, reason);
      }
      await this.persistUnknown(input.requestId, "invalid_response");
      return this.unknownOutcome(input.requestId, "invalid_response");
    }
    let parsed: ParsedStatus;
    try {
      parsed = parseStatusPayload(payload, input);
    } catch {
      await this.persistUnknown(input.requestId, "invalid_response");
      return this.unknownOutcome(input.requestId, "invalid_response");
    }
    if (parsed.status.status === "unknown") {
      await this.persistUnknown(input.requestId, "remote_unknown");
      return this.unknownOutcome(input.requestId, "remote_unknown");
    }
    await this.persistStatus(input.requestId, parsed);
    return { outcome: "status", status: parsed.status };
  }

  async cancel(raw: unknown): Promise<ParkComfyR3CancelOutcome> {
    const input = validateCancelInput(raw);
    await this.ledger.open();
    this.requireContext(input.contextId);
    const record = this.requireRequest(input.requestId, input.contextId);
    if (record.state === "conflict") {
      throw new ParkComfyError("request_conflict", {
        requestId: input.requestId,
      });
    }
    const cached = record.cancels[input.cancelRequestId];
    if (cached !== undefined) {
      if (cached.contextId !== input.contextId) {
        throw new ParkComfyError("request_forbidden", {
          requestId: input.requestId,
        });
      }
      return this.cachedCancelOutcome(cached, input);
    }
    const sent = await this.send(
      this.buildUrl(this.contract.routes.cancel, input.requestId),
      {
        method: "POST",
        body: {
          contextId: input.contextId,
          requestId: input.cancelRequestId,
        },
      },
    );
    if ("reason" in sent) {
      await this.persistUnknownCancel(input, "unknown", sent.reason);
      return this.unknownCancelOutcome(input, sent.reason);
    }
    const response = sent.response;
    if (isRedirectResponse(response)) {
      await this.persistUnknownCancel(input, "unknown", "invalid_response");
      return this.unknownCancelOutcome(input, "invalid_response");
    }
    const payload = await readBoundedJson(response, this.endpoint.maxJsonBytes);
    if (!response.ok) {
      if (response.status === 401) {
        throw new ParkComfyError(
          "transport_unauthorized",
          remoteErrorOptions(payload),
        );
      }
      if (response.status === 403) {
        throw new ParkComfyError(
          "request_forbidden",
          remoteErrorOptions(payload),
        );
      }
      if (response.status === 409) {
        throw new ParkComfyError(
          "request_conflict",
          remoteErrorOptions(payload),
        );
      }
      if (response.status === 404) {
        await this.persistUnknownCancel(input, "not_found", "not_found");
        return this.unknownCancelOutcome(input, "not_found");
      }
      if (
        response.status === 408 ||
        response.status === 425 ||
        response.status === 429 ||
        response.status >= 500
      ) {
        await this.persistUnknownCancel(input, "server_error", "server_error");
        return this.unknownCancelOutcome(input, "server_error");
      }
      await this.persistUnknownCancel(
        input,
        "invalid_response",
        "invalid_response",
      );
      return this.unknownCancelOutcome(input, "invalid_response");
    }
    let parsed: ParsedCancel;
    try {
      parsed = parseCancelPayload(payload, input);
    } catch {
      await this.persistUnknownCancel(input, "unknown", "invalid_response");
      return this.unknownCancelOutcome(input, "invalid_response");
    }
    const terminal = TERMINAL_STATES.has(parsed.status.status);
    const cancelled = parsed.status.status === "cancelled";
    await this.persistCancel(input, parsed, terminal, cancelled);
    return {
      outcome: "acknowledged",
      requestId: input.requestId,
      cancelRequestId: input.cancelRequestId,
      status: parsed.status,
      terminal,
      cancelled,
      cancelOutcome: parsed.cancelOutcome,
    };
  }

  async artifact(raw: unknown): Promise<ParkComfyR3ArtifactMetadata> {
    const input = validateArtifactInput(raw);
    await this.ledger.open();
    this.requireContext(input.contextId);
    const record = this.requireRequest(input.requestId, input.contextId);
    if (record.state === "conflict") {
      throw new ParkComfyError("request_conflict", {
        requestId: input.requestId,
      });
    }
    const sent = await this.send(
      this.buildUrl(
        this.contract.routes.artifact,
        input.requestId,
        input.contextId,
      ),
      { method: "GET" },
    );
    if ("reason" in sent) {
      throw new ParkComfyError("artifact_unavailable", {
        requestId: input.requestId,
      });
    }
    const response = sent.response;
    if (isRedirectResponse(response)) {
      throw new ParkComfyError("artifact_unavailable", {
        requestId: input.requestId,
      });
    }
    const payload = await readBoundedJson(response, this.endpoint.maxJsonBytes);
    if (!response.ok) {
      if (response.status === 401) {
        throw new ParkComfyError(
          "transport_unauthorized",
          remoteErrorOptions(payload),
        );
      }
      if (response.status === 403) {
        throw new ParkComfyError(
          "request_forbidden",
          remoteErrorOptions(payload),
        );
      }
      throw new ParkComfyError("artifact_unavailable", {
        requestId: input.requestId,
      });
    }
    const parsed = parseArtifactPayload(payload, {
      requestId: input.requestId,
      contextId: input.contextId,
      urlOrigin: this.contract.artifactExample.urlOrigin,
    });
    const conflict = await this.ledger.update((draft) => {
      const current = draft.requests[input.requestId];
      if (current === undefined) return false;
      if (current.jobId !== undefined && current.jobId !== parsed.jobId) {
        current.state = "conflict";
        current.errorCode = "job_id_conflict";
        current.updatedAt = new Date(this.now()).toISOString();
        return true;
      }
      if (
        current.lastStatus !== undefined &&
        (current.lastStatus.inputHash !== parsed.inputHash ||
          current.lastStatus.projectId !== parsed.projectId)
      ) {
        current.state = "conflict";
        current.errorCode = "artifact_identity_conflict";
        current.updatedAt = new Date(this.now()).toISOString();
        return true;
      }
      current.jobId = parsed.jobId;
      if (current.lastStatus !== undefined) {
        current.lastStatus = {
          ...current.lastStatus,
          status: "succeeded",
        };
      }
      current.state = "terminal";
      current.unknownReason = undefined;
      current.errorCode = undefined;
      current.updatedAt = new Date(this.now()).toISOString();
      return false;
    });
    if (conflict) {
      throw new ParkComfyError("request_conflict", {
        requestId: input.requestId,
      });
    }
    return Object.freeze({
      requestId: parsed.requestId,
      contextId: parsed.contextId,
      projectId: parsed.projectId,
      status: "succeeded" as const,
      inputHash: parsed.inputHash,
      artifact: Object.freeze({
        assetId: parsed.artifact.assetId,
        sha256: parsed.artifact.sha256,
        mime: parsed.artifact.mime,
        bytes: parsed.artifact.bytes,
        width: parsed.artifact.width,
        height: parsed.artifact.height,
        controlledUrl: parsed.artifact.url,
      }),
      media: Object.freeze({
        bytesVerified: false as const,
        adoptable: false as const,
        reason: "r3_artifact_metadata_only" as const,
      }),
    });
  }

  private async dispatchSubmit(
    input: ParkComfyR3SubmitInput,
  ): Promise<ParkComfyR3OperationOutcome> {
    const sent = await this.send(this.buildUrl(this.contract.routes.create), {
      method: "POST",
      body: {
        contextId: input.contextId,
        operation: input.operation,
        requestId: input.requestId,
      },
    });
    if ("reason" in sent) {
      await this.persistUnknown(input.requestId, sent.reason);
      return this.unknownOutcome(input.requestId, sent.reason);
    }
    const response = sent.response;
    if (isRedirectResponse(response)) {
      await this.persistUnknown(input.requestId, "invalid_response");
      return this.unknownOutcome(input.requestId, "invalid_response");
    }
    const payload = await readBoundedJson(response, this.endpoint.maxJsonBytes);
    if (!response.ok) {
      return this.handleSubmitFailure(input.requestId, response.status, payload);
    }
    let parsed: ParsedStatus;
    try {
      parsed = parseStatusPayload(payload, input);
    } catch {
      await this.persistUnknown(input.requestId, "invalid_response");
      return this.unknownOutcome(input.requestId, "invalid_response");
    }
    if (parsed.status.status === "unknown") {
      await this.persistUnknown(input.requestId, "remote_unknown");
      return this.unknownOutcome(input.requestId, "remote_unknown");
    }
    await this.persistStatus(input.requestId, parsed);
    return { outcome: "status", status: parsed.status };
  }

  private async handleSubmitFailure(
    requestId: string,
    status: number,
    payload: unknown,
  ): Promise<ParkComfyR3OperationOutcome> {
    const options = remoteErrorOptions(payload);
    if (status === 409) {
      await this.persistConflict(requestId, "request_conflict");
      throw new ParkComfyError("request_conflict", { requestId, ...options });
    }
    if (status === 401) {
      await this.persistRejected(requestId, "transport_unauthorized");
      throw new ParkComfyError("transport_unauthorized", { requestId, ...options });
    }
    if (status === 403) {
      await this.persistRejected(requestId, "request_forbidden");
      throw new ParkComfyError("request_forbidden", { requestId, ...options });
    }
    if (status === 422) {
      await this.persistRejected(requestId, "transport_unsupported");
      throw new ParkComfyError("transport_unsupported", { requestId, ...options });
    }
    if (status === 400) {
      await this.persistRejected(requestId, "transport_rejected");
      throw new ParkComfyError("transport_rejected", { requestId, ...options });
    }
    if (
      status === 404 ||
      status === 408 ||
      status === 425 ||
      status === 429 ||
      status >= 500
    ) {
      const reason: ParkComfyUnknownReason =
        status === 404 ? "not_found" : "server_error";
      await this.persistUnknown(requestId, reason);
      return this.unknownOutcome(requestId, reason);
    }
    await this.persistRejected(requestId, "transport_rejected");
    throw new ParkComfyError("transport_rejected", { requestId, ...options });
  }

  private async resumeExisting(
    record: ParkComfyPersistedRequest,
    input: ParkComfyR3SubmitInput,
    fingerprint: string,
  ): Promise<ParkComfyR3OperationOutcome> {
    if (
      record.contextId !== input.contextId ||
      record.operation !== input.operation ||
      record.fingerprint !== fingerprint
    ) {
      throw new ParkComfyError("request_conflict", {
        requestId: input.requestId,
        message:
          "Request id is already bound to a different context or input snapshot.",
      });
    }
    if (record.state === "conflict") {
      throw new ParkComfyError("request_conflict", {
        requestId: input.requestId,
      });
    }
    if (record.state === "rejected") {
      throw new ParkComfyError("request_rejected", {
        requestId: input.requestId,
      });
    }
    if (record.state === "sending") {
      return this.unknownOutcome(input.requestId, "in_flight");
    }
    if (record.state === "unknown") {
      // Recovery uses a side-effect-free query of the same request id only; the
      // submit POST is never replayed for an uncertain request.
      return this.query({
        contextId: input.contextId,
        requestId: input.requestId,
      });
    }
    // A known or terminal request is refreshed with a side-effect-free GET; the
    // submit POST is never replayed.
    return this.query({
      contextId: input.contextId,
      requestId: input.requestId,
    });
  }

  private requireContext(contextId: string): ParkComfyPersistedContext {
    const state = this.ledger.read();
    const context = state.contexts[contextId];
    if (context === undefined) {
      throw new ParkComfyError("context_unknown");
    }
    if (Math.floor(this.now() / 1000) >= context.expiresAt) {
      throw new ParkComfyError("context_expired");
    }
    return context;
  }

  private requireRequest(
    requestId: string,
    contextId: string,
  ): ParkComfyPersistedRequest {
    const state = this.ledger.read();
    const record = state.requests[requestId];
    if (record === undefined) {
      throw new ParkComfyError("request_unknown", { requestId });
    }
    if (record.contextId !== contextId) {
      throw new ParkComfyError("request_forbidden", { requestId });
    }
    return record;
  }

  private fingerprint(
    context: ParkComfyPersistedContext,
    operation: "keyframe",
  ): string {
    return createHash("sha256")
      .update(
        canonicalJson({
          contextId: context.contextId,
          operation,
          snapshotHash: context.snapshotHash,
          snapshot: context.snapshot,
        }),
        "utf8",
      )
      .digest("hex");
  }

  private async persistUnknown(
    requestId: string,
    reason: ParkComfyUnknownReason,
  ): Promise<void> {
    const timestamp = new Date(this.now()).toISOString();
    await this.ledger.update((draft) => {
      const record = draft.requests[requestId];
      if (record === undefined) return;
      record.state = "unknown";
      record.unknownReason = reason;
      record.updatedAt = timestamp;
    });
  }

  private async persistRejected(
    requestId: string,
    errorCode: string,
  ): Promise<void> {
    const timestamp = new Date(this.now()).toISOString();
    await this.ledger.update((draft) => {
      const record = draft.requests[requestId];
      if (record === undefined) return;
      record.state = "rejected";
      record.errorCode = errorCode;
      record.updatedAt = timestamp;
    });
  }

  private async persistConflict(
    requestId: string,
    errorCode: string,
  ): Promise<void> {
    const timestamp = new Date(this.now()).toISOString();
    await this.ledger.update((draft) => {
      const record = draft.requests[requestId];
      if (record === undefined) return;
      record.state = "conflict";
      record.errorCode = errorCode;
      record.updatedAt = timestamp;
    });
  }

  private async persistStatus(
    requestId: string,
    parsed: ParsedStatus,
  ): Promise<void> {
    const timestamp = new Date(this.now()).toISOString();
    const conflict = await this.ledger.update((draft) => {
      const record = draft.requests[requestId];
      if (record === undefined) return false;
      if (
        record.jobId !== undefined &&
        parsed.jobId !== undefined &&
        record.jobId !== parsed.jobId
      ) {
        record.state = "conflict";
        record.errorCode = "job_id_conflict";
        record.updatedAt = timestamp;
        return true;
      }
      if (parsed.jobId !== undefined) record.jobId = parsed.jobId;
      record.lastStatus = cloneJson(parsed.status);
      record.state = TERMINAL_STATES.has(parsed.status.status)
        ? "terminal"
        : "known";
      record.unknownReason = undefined;
      record.errorCode = undefined;
      record.updatedAt = timestamp;
      return false;
    });
    if (conflict) {
      throw new ParkComfyError("request_conflict", {
        requestId,
        message: "The factory returned a different job id for this request.",
      });
    }
  }

  private async persistCancel(
    input: ParkComfyR3CancelInput,
    parsed: ParsedCancel,
    terminal: boolean,
    cancelled: boolean,
  ): Promise<void> {
    const timestamp = new Date(this.now()).toISOString();
    const conflict = await this.ledger.update((draft) => {
      const record = draft.requests[input.requestId];
      if (record === undefined) return false;
      if (
        record.jobId !== undefined &&
        parsed.jobId !== undefined &&
        record.jobId !== parsed.jobId
      ) {
        record.state = "conflict";
        record.errorCode = "job_id_conflict";
        record.updatedAt = timestamp;
        return true;
      }
      if (parsed.jobId !== undefined) record.jobId = parsed.jobId;
      record.lastStatus = cloneJson(parsed.status);
      if (parsed.status.status === "unknown") {
        record.state = "unknown";
        record.unknownReason = "remote_unknown";
      } else {
        record.state = terminal ? "terminal" : "known";
        record.unknownReason = undefined;
      }
      record.errorCode = undefined;
      record.cancels[input.cancelRequestId] = {
        cancelRequestId: input.cancelRequestId,
        originalRequestId: input.requestId,
        contextId: input.contextId,
        cancelOutcome: parsed.cancelOutcome,
        terminal,
        cancelled,
        status: cloneJson(parsed.status),
        updatedAt: timestamp,
      };
      record.updatedAt = timestamp;
      return false;
    });
    if (conflict) {
      throw new ParkComfyError("request_conflict", {
        requestId: input.requestId,
        message: "The factory returned a different job id for this request.",
      });
    }
  }

  private async persistUnknownCancel(
    input: ParkComfyR3CancelInput,
    cancelOutcome: string,
    reason: ParkComfyUnknownReason,
  ): Promise<void> {
    const timestamp = new Date(this.now()).toISOString();
    await this.ledger.update((draft) => {
      const record = draft.requests[input.requestId];
      if (record === undefined) return;
      record.cancels[input.cancelRequestId] = {
        cancelRequestId: input.cancelRequestId,
        originalRequestId: input.requestId,
        contextId: input.contextId,
        cancelOutcome,
        terminal: false,
        cancelled: false,
        unknownReason: reason,
        updatedAt: timestamp,
      };
      record.updatedAt = timestamp;
    });
  }

  private cachedCancelOutcome(
    cached: {
      cancelRequestId: string;
      contextId: string;
      cancelOutcome: string;
      terminal: boolean;
      cancelled: boolean;
      status?: ParkComfyPersistedStatus;
      unknownReason?: ParkComfyUnknownReason;
    },
    input: ParkComfyR3CancelInput,
  ): ParkComfyR3CancelOutcome {
    if (cached.status === undefined) {
      return this.unknownCancelOutcome(
        input,
        cached.unknownReason ?? "network_error",
      );
    }
    return {
      outcome: "acknowledged",
      requestId: input.requestId,
      cancelRequestId: cached.cancelRequestId,
      status: cached.status,
      terminal: cached.terminal,
      cancelled: cached.cancelled,
      cancelOutcome: cached.cancelOutcome,
    };
  }

  private unknownOutcome(
    requestId: string,
    reason: ParkComfyUnknownReason,
  ): ParkComfyR3UnknownOutcome {
    return {
      outcome: "unknown",
      requestId,
      reason,
      query: { allowed: true, requestId },
      resubmit: { allowed: false, reason: "unknown_requires_query" },
    };
  }

  private unknownCancelOutcome(
    input: ParkComfyR3CancelInput,
    reason: ParkComfyUnknownReason,
  ): ParkComfyR3CancelOutcome {
    return {
      outcome: "unknown",
      requestId: input.requestId,
      cancelRequestId: input.cancelRequestId,
      reason,
      query: { allowed: true, requestId: input.requestId },
      resubmit: { allowed: false, reason: "unknown_requires_query" },
    };
  }

  private buildUrl(
    route: ParkComfyR3Route | ParkComfyR3RouteWithContext,
    requestId?: string,
    contextId?: string,
  ): string {
    let path = route.pathTemplate;
    if (path.includes("{requestId}")) {
      if (typeof requestId !== "string" || !BOUNDED_ID.test(requestId)) {
        throw new ParkComfyError("internal_error");
      }
      path = path.replace("{requestId}", encodeURIComponent(requestId));
    }
    const url = new URL(this.endpoint.baseUrl + path);
    if ("contextQueryParam" in route) {
      if (typeof contextId !== "string" || !CONTEXT_ID.test(contextId)) {
        throw new ParkComfyError("internal_error");
      }
      url.searchParams.set(route.contextQueryParam, contextId);
    }
    if (url.origin !== this.endpoint.baseUrl) {
      throw new ParkComfyError("internal_error");
    }
    return url.toString();
  }

  private async send(
    url: string,
    init: { method: "GET" | "POST"; body?: unknown },
  ): Promise<SendResult> {
    const authorization = await this.authValue();
    const headers: Record<string, string> = { authorization };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    try {
      const response = await this.transport(url, {
        method: init.method,
        headers,
        ...(init.body === undefined
          ? {}
          : { body: JSON.stringify(init.body) }),
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(this.endpoint.requestTimeoutMs),
      });
      return { response };
    } catch (error) {
      return { reason: classifyTransportFailure(error) };
    }
  }

  private async authValue(): Promise<string> {
    let value: unknown;
    try {
      value = await this.authHeader();
    } catch {
      throw new ParkComfyError("auth_missing");
    }
    if (
      typeof value !== "string" ||
      value.length < 1 ||
      value.length > 4_096 ||
      CONTROL_CHARACTERS.test(value)
    ) {
      throw new ParkComfyError("auth_missing");
    }
    return value;
  }
}
