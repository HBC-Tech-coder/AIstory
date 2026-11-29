import "server-only";

import { createHash } from "node:crypto";

import {
  assertParkComfyContextSupported,
  findParkComfyCapability,
} from "./capabilities";
import {
  computeParkComfyRequestBinding,
  createParkComfyContextId,
  validateArtifactInput,
  validateCancelInput,
  validateOperation,
  validateQueryInput,
  validateSubmitInput,
  validateTrustedContext,
} from "./context";
import { ParkComfyError } from "./errors";
import {
  resolveParkComfyEndpointPath,
  validateParkComfyFixture,
} from "./fixture";
import {
  buildParkComfyCancelRequestBody,
  buildParkComfySubmitRequestBody,
  parseParkComfyCapabilitiesData,
  parseParkComfyEnvelope,
  parseParkComfyStatusData,
  readBoundedResponseBody,
  type ParkComfyEnvelopeResult,
} from "./protocol";
import type {
  ParkComfyArtifact,
  ParkComfyArtifactInput,
  ParkComfyArtifactMetadata,
  ParkComfyCancelInput,
  ParkComfyCancelOutcome,
  ParkComfyCapability,
  ParkComfyClientOptions,
  ParkComfyEndpointFixture,
  ParkComfyOperation,
  ParkComfyOperationOutcome,
  ParkComfyOperationStatus,
  ParkComfyQueryInput,
  ParkComfySubmitInput,
  ParkComfyTransport,
  ParkComfyTrustedContext,
  ParkComfyUnknownOutcome,
  ParkComfyUnknownReason,
  ParkComfyWorkflowPin,
} from "./types";

const ALLOWED_VIDEO_MIME = new Set([
  "video/mp4",
  "video/quicktime",
  "video/webm",
]);
const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled"]);

type ContextRecord = {
  contextId: string;
  context: ParkComfyTrustedContext;
  expiresAt: number;
};

type RequestState =
  | "sending"
  | "known"
  | "unknown"
  | "terminal"
  | "conflict";

type RequestRecord = {
  requestId: string;
  contextId: string;
  operation: ParkComfyOperation;
  fingerprint: string;
  state: RequestState;
  status?: ParkComfyOperationStatus;
  unknownReason?: ParkComfyUnknownReason;
};

type SendResult =
  | { response: Response }
  | { reason: ParkComfyUnknownReason };

function isTerminal(status: ParkComfyOperationStatus): boolean {
  return TERMINAL_STATES.has(status.status);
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

function normalizeContentType(value: string | null): string | undefined {
  if (!value) return undefined;
  const base = value.split(";")[0]?.trim().toLowerCase();
  return base || undefined;
}

function remoteMessage(envelope: ParkComfyEnvelopeResult): string | undefined {
  return envelope.kind === "error" ? envelope.message : undefined;
}

function remoteCode(envelope: ParkComfyEnvelopeResult): string | undefined {
  return envelope.kind === "error" ? envelope.code : undefined;
}

export class ParkComfyClient {
  private readonly fixture: ParkComfyEndpointFixture;
  private readonly transport: ParkComfyTransport;
  private readonly now: () => number;
  private readonly contexts = new Map<string, ContextRecord>();
  private readonly requests = new Map<string, RequestRecord>();
  private readonly cancelOutcomes = new Map<string, ParkComfyCancelOutcome>();
  private capabilitiesCache: readonly ParkComfyCapability[] | undefined;

  constructor(options: ParkComfyClientOptions) {
    if (!options || typeof options !== "object") {
      throw new ParkComfyError("fixture_missing");
    }
    const rawFixture = (options as { fixture?: unknown }).fixture;
    if (rawFixture === undefined || rawFixture === null) {
      throw new ParkComfyError("fixture_missing");
    }
    this.fixture = validateParkComfyFixture(rawFixture);
    this.transport =
      options.transport ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
  }

  prepareContext(input: ParkComfyTrustedContext): string {
    const context = validateTrustedContext(input);
    const contextId = createParkComfyContextId();
    this.contexts.set(contextId, {
      contextId,
      context,
      expiresAt: this.now() + this.fixture.contextTtlMs,
    });
    return contextId;
  }

  async capabilities(): Promise<readonly ParkComfyCapability[]> {
    return this.loadCapabilities();
  }

  async submit(input: ParkComfySubmitInput): Promise<ParkComfyOperationOutcome> {
    const parsed = validateSubmitInput(input);
    const contextRecord = this.requireContext(parsed.contextId);
    const operation = validateOperation(parsed.operation, contextRecord.context);
    const fingerprint = computeParkComfyRequestBinding(
      contextRecord.contextId,
      contextRecord.context,
      operation,
    );
    const existing = this.requests.get(parsed.requestId);
    if (existing) {
      if (
        existing.contextId !== contextRecord.contextId ||
        existing.fingerprint !== fingerprint
      ) {
        throw new ParkComfyError("request_conflict", {
          requestId: parsed.requestId,
          message:
            "Request id is already bound to a different context or operation.",
        });
      }
      if (existing.state === "conflict") {
        throw new ParkComfyError("request_conflict", {
          requestId: parsed.requestId,
        });
      }
      if (existing.state === "sending") {
        return this.unknownOutcome(parsed.requestId, "in_flight");
      }
      if (existing.state === "unknown") {
        return this.unknownOutcome(
          parsed.requestId,
          existing.unknownReason ?? "network_error",
        );
      }
      if (existing.state === "terminal" && existing.status) {
        return { outcome: "status", status: existing.status };
      }
      // A known non-terminal request is refreshed with a side-effect-free GET,
      // never by replaying the submit POST.
      return this.query({
        contextId: parsed.contextId,
        requestId: parsed.requestId,
      });
    }

    const record: RequestRecord = {
      requestId: parsed.requestId,
      contextId: contextRecord.contextId,
      operation,
      fingerprint,
      state: "sending",
    };
    this.requests.set(parsed.requestId, record);

    try {
      const capability = await this.requireCapability(contextRecord.context.workflow);
      assertParkComfyContextSupported(contextRecord.context, capability);
    } catch (error) {
      this.requests.delete(parsed.requestId);
      throw error;
    }

    const path = resolveParkComfyEndpointPath(this.fixture, "submit");
    const body = buildParkComfySubmitRequestBody(
      contextRecord.context,
      contextRecord.contextId,
      parsed.requestId,
      operation,
    );
    const sent = await this.send(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if ("reason" in sent) {
      record.state = "unknown";
      record.unknownReason = sent.reason;
      return this.unknownOutcome(parsed.requestId, sent.reason);
    }
    const response = sent.response;
    if (isRedirectResponse(response)) {
      record.state = "unknown";
      record.unknownReason = "invalid_response";
      return this.unknownOutcome(parsed.requestId, "invalid_response");
    }
    if (!response.ok) {
      const envelope = await parseParkComfyEnvelope(response, this.fixture);
      return this.handleSubmitFailure(record, response.status, envelope);
    }
    const envelope = await parseParkComfyEnvelope(response, this.fixture);
    if (envelope.kind !== "data") {
      record.state = "unknown";
      record.unknownReason = "invalid_response";
      return this.unknownOutcome(parsed.requestId, "invalid_response");
    }
    const status = this.tryParseStatus(
      envelope.data,
      parsed.requestId,
      contextRecord.context.projectId,
    );
    if (!status) {
      record.state = "unknown";
      record.unknownReason = "invalid_response";
      return this.unknownOutcome(parsed.requestId, "invalid_response");
    }
    if (status.status === "unknown") {
      record.state = "unknown";
      record.unknownReason = "remote_unknown";
      return this.unknownOutcome(parsed.requestId, "remote_unknown");
    }
    this.applyStatus(record, status);
    return { outcome: "status", status };
  }

  async query(input: ParkComfyQueryInput): Promise<ParkComfyOperationOutcome> {
    const parsed = validateQueryInput(input);
    const contextRecord = this.requireContext(parsed.contextId);
    const record = this.requireRequestForContext(
      parsed.requestId,
      contextRecord.contextId,
    );
    if (record.state === "conflict") {
      throw new ParkComfyError("request_conflict", {
        requestId: parsed.requestId,
      });
    }
    const path = resolveParkComfyEndpointPath(this.fixture, "query", {
      requestId: parsed.requestId,
    });
    const sent = await this.send(path, { method: "GET" });
    if ("reason" in sent) {
      record.state = "unknown";
      record.unknownReason = sent.reason;
      return this.unknownOutcome(parsed.requestId, sent.reason);
    }
    const response = sent.response;
    if (isRedirectResponse(response)) {
      record.state = "unknown";
      record.unknownReason = "invalid_response";
      return this.unknownOutcome(parsed.requestId, "invalid_response");
    }
    if (response.status === 404) {
      // A 404 is not proof that the original submit never happened. Keep the
      // request unknown and never authorize a new id or resubmit.
      record.state = "unknown";
      record.unknownReason = "not_found";
      return this.unknownOutcome(parsed.requestId, "not_found");
    }
    if (response.status === 403) {
      throw new ParkComfyError("request_forbidden", {
        requestId: parsed.requestId,
      });
    }
    if (!response.ok) {
      const reason: ParkComfyUnknownReason =
        response.status === 408 ||
        response.status === 425 ||
        response.status === 429 ||
        response.status >= 500
          ? "server_error"
          : "invalid_response";
      record.state = "unknown";
      record.unknownReason = reason;
      return this.unknownOutcome(parsed.requestId, reason);
    }
    const envelope = await parseParkComfyEnvelope(response, this.fixture);
    if (envelope.kind !== "data") {
      record.state = "unknown";
      record.unknownReason = "invalid_response";
      return this.unknownOutcome(parsed.requestId, "invalid_response");
    }
    const status = this.tryParseStatus(
      envelope.data,
      parsed.requestId,
      contextRecord.context.projectId,
    );
    if (!status) {
      record.state = "unknown";
      record.unknownReason = "invalid_response";
      return this.unknownOutcome(parsed.requestId, "invalid_response");
    }
    if (status.status === "unknown") {
      record.state = "unknown";
      record.unknownReason = "remote_unknown";
      return this.unknownOutcome(parsed.requestId, "remote_unknown");
    }
    this.applyStatus(record, status);
    return { outcome: "status", status };
  }

  async cancel(input: ParkComfyCancelInput): Promise<ParkComfyCancelOutcome> {
    const parsed = validateCancelInput(input);
    const contextRecord = this.requireContext(parsed.contextId);
    this.requireRequestForContext(parsed.requestId, contextRecord.contextId);
    const cacheKey = `${parsed.requestId}\0${parsed.cancelRequestId}`;
    const cached = this.cancelOutcomes.get(cacheKey);
    if (cached) return cached;

    const current = await this.query({
      contextId: parsed.contextId,
      requestId: parsed.requestId,
    });
    if (current.outcome === "unknown") {
      return this.cancelUnknownOutcome(
        parsed.requestId,
        parsed.cancelRequestId,
        current.reason,
      );
    }
    const status = current.status;
    if (status.status === "cancelled") {
      const outcome: ParkComfyCancelOutcome = {
        outcome: "acknowledged",
        requestId: parsed.requestId,
        cancelRequestId: parsed.cancelRequestId,
        status,
        terminal: true,
        cancelled: true,
      };
      this.cancelOutcomes.set(cacheKey, outcome);
      return outcome;
    }
    if (!TERMINAL_STATES.has(status.status)) {
      const capability = await this.requireCapability(
        contextRecord.context.workflow,
      );
      if (
        (status.status === "accepted" || status.status === "queued") &&
        !capability.cancelPending
      ) {
        throw new ParkComfyError("cancel_pending_unsupported", {
          requestId: parsed.requestId,
          ...(capability.cancelPendingUnavailableReason === null
            ? {}
            : { reason: capability.cancelPendingUnavailableReason }),
          message: "park-comfy workflow cannot cancel a queued operation.",
        });
      }
      if (status.status === "running" && !capability.cancelRunning) {
        throw new ParkComfyError("cancel_running_unsupported", {
          requestId: parsed.requestId,
          ...(capability.cancelRunningUnavailableReason === null
            ? {}
            : { reason: capability.cancelRunningUnavailableReason }),
          message: "park-comfy workflow cannot cancel a running operation.",
        });
      }
    }

    const path = resolveParkComfyEndpointPath(this.fixture, "cancel", {
      requestId: parsed.requestId,
    });
    const sent = await this.send(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildParkComfyCancelRequestBody(parsed)),
    });
    if ("reason" in sent) {
      return this.cancelUnknownOutcome(
        parsed.requestId,
        parsed.cancelRequestId,
        sent.reason,
      );
    }
    const response = sent.response;
    if (isRedirectResponse(response)) {
      return this.cancelUnknownOutcome(
        parsed.requestId,
        parsed.cancelRequestId,
        "invalid_response",
      );
    }
    if (!response.ok) {
      const envelope = await parseParkComfyEnvelope(response, this.fixture);
      return this.handleCancelFailure(
        parsed.requestId,
        parsed.cancelRequestId,
        response.status,
        envelope,
      );
    }
    const envelope = await parseParkComfyEnvelope(response, this.fixture);
    if (envelope.kind !== "data") {
      return this.cancelUnknownOutcome(
        parsed.requestId,
        parsed.cancelRequestId,
        "invalid_response",
      );
    }
    const parsedStatus = this.tryParseStatus(
      envelope.data,
      parsed.requestId,
      contextRecord.context.projectId,
    );
    if (!parsedStatus || parsedStatus.status === "unknown") {
      return this.cancelUnknownOutcome(
        parsed.requestId,
        parsed.cancelRequestId,
        parsedStatus ? "remote_unknown" : "invalid_response",
      );
    }
    const record = this.requireRequestForContext(
      parsed.requestId,
      contextRecord.contextId,
    );
    this.applyStatus(record, parsedStatus);
    const outcome: ParkComfyCancelOutcome = {
      outcome: "acknowledged",
      requestId: parsed.requestId,
      cancelRequestId: parsed.cancelRequestId,
      status: parsedStatus,
      terminal: isTerminal(parsedStatus),
      // A transport acknowledgement is an intent, not a cancelled terminal.
      cancelled: isTerminal(parsedStatus) && parsedStatus.status === "cancelled",
    };
    this.cancelOutcomes.set(cacheKey, outcome);
    return outcome;
  }

  async artifact(input: ParkComfyArtifactInput): Promise<ParkComfyArtifact> {
    const parsed = validateArtifactInput(input);
    const contextRecord = this.requireContext(parsed.contextId);
    this.requireRequestForContext(parsed.requestId, contextRecord.contextId);
    const current = await this.query({
      contextId: parsed.contextId,
      requestId: parsed.requestId,
    });
    if (current.outcome === "unknown") {
      throw new ParkComfyError("artifact_unavailable", {
        requestId: parsed.requestId,
        message: "Operation status is unknown; the artifact cannot be verified.",
      });
    }
    if (current.status.status !== "succeeded") {
      throw new ParkComfyError("artifact_unavailable", {
        requestId: parsed.requestId,
        message: "Operation has not succeeded.",
      });
    }
    const metadata = current.status.artifacts.find(
      (artifact) => artifact.artifactId === parsed.artifactId,
    );
    if (!metadata) {
      throw new ParkComfyError("artifact_not_found", {
        requestId: parsed.requestId,
      });
    }
    this.assertArtifactDeclaration(parsed.requestId, metadata);
    const path = resolveParkComfyEndpointPath(this.fixture, "artifact", {
      requestId: parsed.requestId,
      artifactId: parsed.artifactId,
    });
    const sent = await this.send(path, { method: "GET" });
    if ("reason" in sent) {
      throw new ParkComfyError("artifact_unavailable", {
        requestId: parsed.requestId,
      });
    }
    const response = sent.response;
    if (isRedirectResponse(response)) {
      throw new ParkComfyError("artifact_redirect_rejected", {
        requestId: parsed.requestId,
      });
    }
    if (!response.ok) {
      throw new ParkComfyError("artifact_unavailable", {
        requestId: parsed.requestId,
      });
    }
    const headerType = normalizeContentType(response.headers.get("content-type"));
    const declaredType = metadata.contentType.toLowerCase();
    if (
      !headerType ||
      !ALLOWED_VIDEO_MIME.has(headerType) ||
      headerType !== declaredType
    ) {
      throw new ParkComfyError("artifact_content_type_unsupported", {
        requestId: parsed.requestId,
      });
    }
    const rawLength = response.headers.get("content-length");
    if (rawLength !== null) {
      const headerLength = Number(rawLength);
      if (!Number.isSafeInteger(headerLength) || headerLength < 0) {
        throw new ParkComfyError("artifact_length_mismatch", {
          requestId: parsed.requestId,
        });
      }
      if (headerLength > this.fixture.limits.maxArtifactBytes) {
        throw new ParkComfyError("artifact_too_large", {
          requestId: parsed.requestId,
        });
      }
      if (headerLength !== metadata.bytes) {
        throw new ParkComfyError("artifact_length_mismatch", {
          requestId: parsed.requestId,
        });
      }
    }
    let bytes: Buffer;
    try {
      bytes = await readBoundedResponseBody(
        response,
        metadata.bytes,
        () =>
          new ParkComfyError("artifact_length_mismatch", {
            requestId: parsed.requestId,
          }),
      );
    } catch (error) {
      if (error instanceof ParkComfyError) throw error;
      throw new ParkComfyError("artifact_unavailable", {
        requestId: parsed.requestId,
      });
    }
    if (bytes.length === 0) {
      throw new ParkComfyError("artifact_empty", {
        requestId: parsed.requestId,
      });
    }
    if (bytes.length !== metadata.bytes) {
      throw new ParkComfyError("artifact_length_mismatch", {
        requestId: parsed.requestId,
      });
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    if (hash !== metadata.sha256) {
      throw new ParkComfyError("artifact_hash_mismatch", {
        requestId: parsed.requestId,
      });
    }
    return Object.freeze({
      artifactId: metadata.artifactId,
      sha256: metadata.sha256,
      contentType: declaredType,
      width: metadata.width,
      height: metadata.height,
      fps: metadata.fps,
      frames: metadata.frames,
      durationSeconds: metadata.durationSeconds,
      hasAudio: metadata.hasAudio,
      byteLength: bytes.length,
      bytes: new Uint8Array(bytes),
    });
  }

  private assertArtifactDeclaration(
    requestId: string,
    metadata: ParkComfyArtifactMetadata,
  ): void {
    if (!ALLOWED_VIDEO_MIME.has(metadata.contentType.toLowerCase())) {
      throw new ParkComfyError("artifact_content_type_unsupported", {
        requestId,
      });
    }
    if (metadata.bytes <= 0) {
      throw new ParkComfyError("artifact_empty", { requestId });
    }
    if (metadata.bytes > this.fixture.limits.maxArtifactBytes) {
      throw new ParkComfyError("artifact_too_large", { requestId });
    }
  }

  private requireContext(contextId: string): ContextRecord {
    const record = this.contexts.get(contextId);
    if (!record) {
      throw new ParkComfyError("context_unknown");
    }
    if (this.now() >= record.expiresAt) {
      this.contexts.delete(contextId);
      throw new ParkComfyError("context_expired");
    }
    return record;
  }

  private requireRequestForContext(
    requestId: string,
    contextId: string,
  ): RequestRecord {
    const record = this.requests.get(requestId);
    if (!record) {
      throw new ParkComfyError("request_unknown", { requestId });
    }
    if (record.contextId !== contextId) {
      throw new ParkComfyError("request_forbidden", { requestId });
    }
    return record;
  }

  private applyStatus(
    record: RequestRecord,
    status: ParkComfyOperationStatus,
  ): void {
    record.status = status;
    record.unknownReason = undefined;
    record.state = isTerminal(status) ? "terminal" : "known";
  }

  private tryParseStatus(
    data: unknown,
    requestId: string,
    projectId: string,
  ): ParkComfyOperationStatus | undefined {
    try {
      return parseParkComfyStatusData(data, { requestId, projectId });
    } catch {
      return undefined;
    }
  }

  private unknownOutcome(
    requestId: string,
    reason: ParkComfyUnknownReason,
  ): ParkComfyUnknownOutcome {
    return {
      outcome: "unknown",
      requestId,
      reason,
      query: { allowed: true, requestId },
      resubmit: { allowed: false, reason: "unknown_requires_query" },
    };
  }

  private cancelUnknownOutcome(
    requestId: string,
    cancelRequestId: string,
    reason: ParkComfyUnknownReason,
  ): ParkComfyCancelOutcome {
    return {
      outcome: "unknown",
      requestId,
      cancelRequestId,
      reason,
      query: { allowed: true, requestId },
      resubmit: { allowed: false, reason: "unknown_requires_query" },
    };
  }

  private handleSubmitFailure(
    record: RequestRecord,
    status: number,
    envelope: ParkComfyEnvelopeResult,
  ): ParkComfyOperationOutcome {
    const message = remoteMessage(envelope);
    const code = remoteCode(envelope);
    const options = {
      requestId: record.requestId,
      ...(code === undefined ? {} : { remoteCode: code }),
      ...(message === undefined ? {} : { message }),
    };
    if (status === 409) {
      record.state = "conflict";
      throw new ParkComfyError("request_conflict", options);
    }
    if (status === 401 || status === 403 || status === 422) {
      // A definitive refusal still keeps the stable binding: repeating the
      // submit must never POST a second time. It becomes unknown, not deleted.
      record.state = "unknown";
      record.unknownReason = "invalid_response";
      throw new ParkComfyError(
        status === 422 ? "transport_unsupported" : "transport_forbidden",
        options,
      );
    }
    if (
      status === 404 ||
      status === 408 ||
      status === 425 ||
      status === 429 ||
      status >= 500
    ) {
      // A submit-side 5xx (including 503) is not proof that no admission
      // happened. Keep the binding as unknown and require a query of the same
      // request id; never delete it or authorize a resubmit.
      const reason: ParkComfyUnknownReason =
        status === 404 ? "not_found" : "server_error";
      record.state = "unknown";
      record.unknownReason = reason;
      return this.unknownOutcome(record.requestId, reason);
    }
    record.state = "unknown";
    record.unknownReason = "invalid_response";
    throw new ParkComfyError("transport_rejected", options);
  }

  private handleCancelFailure(
    requestId: string,
    cancelRequestId: string,
    status: number,
    envelope: ParkComfyEnvelopeResult,
  ): ParkComfyCancelOutcome {
    const message = remoteMessage(envelope);
    const code = remoteCode(envelope);
    const options = {
      requestId,
      ...(code === undefined ? {} : { remoteCode: code }),
      ...(message === undefined ? {} : { message }),
    };
    if (status === 403) {
      throw new ParkComfyError("request_forbidden", options);
    }
    if (status === 409) {
      throw new ParkComfyError("transport_conflict", options);
    }
    if (status === 422) {
      throw new ParkComfyError("cancel_unsupported", options);
    }
    if (status === 404) {
      return this.cancelUnknownOutcome(requestId, cancelRequestId, "not_found");
    }
    if (
      status === 408 ||
      status === 425 ||
      status === 429 ||
      status >= 500
    ) {
      return this.cancelUnknownOutcome(requestId, cancelRequestId, "server_error");
    }
    return this.cancelUnknownOutcome(
      requestId,
      cancelRequestId,
      "invalid_response",
    );
  }

  private async requireCapability(
    workflow: ParkComfyWorkflowPin,
  ): Promise<ParkComfyCapability> {
    const capabilities = await this.loadCapabilities();
    const capability = findParkComfyCapability(capabilities, workflow);
    if (!capability) {
      throw new ParkComfyError("capability_not_found");
    }
    return capability;
  }

  private async loadCapabilities(): Promise<readonly ParkComfyCapability[]> {
    if (this.capabilitiesCache) return this.capabilitiesCache;
    const path = resolveParkComfyEndpointPath(this.fixture, "capabilities");
    const sent = await this.send(path, { method: "GET" });
    if ("reason" in sent) {
      throw new ParkComfyError("capabilities_unavailable");
    }
    const response = sent.response;
    if (isRedirectResponse(response) || !response.ok) {
      throw new ParkComfyError("capabilities_unavailable");
    }
    const envelope = await parseParkComfyEnvelope(response, this.fixture);
    if (envelope.kind !== "data") {
      throw new ParkComfyError("capabilities_unavailable");
    }
    let capabilities: readonly ParkComfyCapability[];
    try {
      capabilities = parseParkComfyCapabilitiesData(envelope.data);
    } catch {
      throw new ParkComfyError("capabilities_unavailable");
    }
    this.capabilitiesCache = capabilities;
    return capabilities;
  }

  private async send(path: string, init: RequestInit): Promise<SendResult> {
    try {
      const response = await this.transport(
        `${this.fixture.baseUrl}${path}`,
        {
          ...init,
          cache: "no-store",
          redirect: "manual",
          signal: AbortSignal.timeout(this.fixture.requestTimeoutMs),
        },
      );
      return { response };
    } catch (error) {
      return { reason: classifyTransportFailure(error) };
    }
  }
}
