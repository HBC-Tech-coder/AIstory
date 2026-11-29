import "server-only";

import { LocalDramaImportError, isLocalDramaImportError } from "./localDramaImport/errors";
import type {
  LocalDramaImportPort,
  LocalDramaImportResult,
  LocalDramaImportUploadCompleted,
} from "./localDramaImport/types";
import { LOCAL_DRAMA_IMPORT_LIMITS } from "./localDramaImport/contract";
import {
  createParkComfyImportJournal,
  type ParkComfyImportJournal,
  type ParkComfyImportJournalEntry,
} from "./importJournal";
import {
  assertParkComfyImportReady,
  parkComfyTrustedImportKey,
  parkComfyTrustedImportPayloadHash,
  parkComfyTrustedUploadRequestId,
  parseParkComfyTrustedImportRequest,
  projectParkComfyImportResult,
  type ParkComfyImportProjection,
  type ParkComfyTrustedImportRequest,
} from "./trustedImport";
import { LocalMiniDramaParkComfyError } from "./errors";

export type ParkComfyTrustedImportCoordinatorOptions = {
  readonly port: LocalDramaImportPort;
  /** Operator-configured existing host Domain project id. */
  readonly hostProjectId: string;
  /**
   * Explicit journal instance. Only an explicit dependency injection (focused
   * tests/ephemeral harnesses) may pass an in-memory journal.
   */
  readonly journal?: ParkComfyImportJournal;
  /** Durable absolute journal file for the product path. */
  readonly journalFile?: unknown;
  readonly now?: () => number;
};

const HOST_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/**
 * Server-only coordinator for one trusted import request.
 *
 * - A stable identical replay returns the same import identity; the journal
 *   payload hash rejects a changed source revision/script/reference before any
 *   upload or host request.
 * - Reconciliation uses `GET /v1/drama/imports/{id}` (falling back to an
 *   identical POST only when the host reports `not_found`).
 * - It never approves, generates, composes or creates a second provider job.
 */
export class ParkComfyTrustedImportCoordinator {
  private readonly port: LocalDramaImportPort;
  private readonly hostProjectScope: string;
  private readonly journal: ParkComfyImportJournal;
  private readonly now: () => number;
  private readonly request: ParkComfyTrustedImportRequest;
  private readonly payloadHash: string;
  private readonly importKey: string;
  private pending: Promise<ParkComfyImportProjection> | undefined;
  private current: ParkComfyImportProjection | undefined;

  constructor(
    request: unknown,
    options: ParkComfyTrustedImportCoordinatorOptions,
  ) {
    if (
      typeof options !== "object" ||
      options === null ||
      options.port === undefined
    ) {
      throw new LocalMiniDramaParkComfyError("internal_error");
    }
    if (
      typeof options.hostProjectId !== "string" ||
      !HOST_SAFE_ID.test(options.hostProjectId)
    ) {
      throw new LocalDramaImportError("request_invalid", {
        message: "The trusted import host project id is invalid.",
      });
    }
    this.request = parseParkComfyTrustedImportRequest(request);
    this.port = options.port;
    this.hostProjectScope = options.hostProjectId;
    const hasInjectedJournal = options.journal !== undefined;
    if (!hasInjectedJournal && options.journalFile === undefined) {
      // The product path must never silently fall back to an ephemeral journal:
      // a restart would then re-upload/re-import under a new identity.
      throw new LocalDramaImportError("import_journal_unavailable", {
        message:
          "A durable trusted import journal file is required unless an explicit journal is injected.",
      });
    }
    this.journal = hasInjectedJournal
      ? (options.journal as ParkComfyImportJournal)
      : createParkComfyImportJournal(options.journalFile);
    this.now = options.now ?? Date.now;
    this.payloadHash = parkComfyTrustedImportPayloadHash(this.request);
    this.importKey = parkComfyTrustedImportKey({
      hostProjectId: this.hostProjectScope,
      externalProjectId: this.request.externalProjectId,
      requestId: this.request.requestId,
    });
  }

  /** Read-only diagnostic identity (never a token, path or host id). */
  get importIdentity(): string {
    return this.importKey;
  }

  /** Server-only external project identity declared by the trusted request. */
  get externalProjectId(): string {
    return this.request.externalProjectId;
  }

  /** Server-only existing host project identity this coordinator is bound to. */
  get hostProjectId(): string {
    return this.hostProjectScope;
  }

  get requestPayloadHash(): string {
    return this.payloadHash;
  }

  getProjection(): ParkComfyImportProjection | undefined {
    return this.current;
  }

  async ensure(): Promise<ParkComfyImportProjection> {
    if (this.current !== undefined && this.current.status === "needs_confirmation") {
      return this.current;
    }
    if (this.pending !== undefined) return this.pending;
    const pending = this.run();
    this.pending = pending;
    try {
      const projection = await pending;
      this.current = projection;
      return projection;
    } finally {
      if (this.pending === pending) this.pending = undefined;
    }
  }

  async ensureReady(): Promise<ParkComfyImportProjection> {
    const projection = await this.ensure();
    assertParkComfyImportReady(projection);
    return projection;
  }

  /**
   * Read-only restart reconciliation. It reads the durable journal and issues
   * only the original import GET: no upload begin, no import POST, no new
   * request id and no approval. A missing entry or a host `not_found` returns
   * `undefined`, so the caller restores `not_started` without a second POST.
   */
  async recover(): Promise<ParkComfyImportProjection | undefined> {
    if (this.current !== undefined) return this.current;
    const existing = await this.journal.get(this.importKey);
    if (existing === undefined) return undefined;
    this.assertJournalIdentity(existing);
    let result: LocalDramaImportResult;
    try {
      result = await this.port.getImport(existing.importId);
    } catch (error) {
      if (isLocalDramaImportError(error) && error.code === "not_found") {
        return undefined;
      }
      throw error;
    }
    if (result.importId !== existing.importId) {
      throw new LocalDramaImportError("import_conflict", {
        message:
          "The host import id does not match the durable journal identity.",
      });
    }
    const projection = this.project(result);
    this.current = projection;
    return projection;
  }

  /**
   * The journaled identity must be byte-identical to this request; a changed
   * source revision/script/reference is a conflict before any host request.
   */
  private assertJournalIdentity(existing: ParkComfyImportJournalEntry): void {
    if (
      existing.payloadHash !== this.payloadHash ||
      existing.hostProjectId !== this.hostProjectScope ||
      existing.externalProjectId !== this.request.externalProjectId ||
      existing.requestId !== this.request.requestId
    ) {
      throw new LocalDramaImportError("import_conflict", {
        message:
          "The same trusted import request identity is bound to a different payload.",
      });
    }
  }

  private async run(): Promise<ParkComfyImportProjection> {
    const existing = await this.journal.get(this.importKey);
    if (existing !== undefined) {
      this.assertJournalIdentity(existing);
      let result: LocalDramaImportResult;
      try {
        result = await this.port.getImport(existing.importId);
      } catch (error) {
        if (isLocalDramaImportError(error) && error.code === "not_found") {
          result = await this.createHostImport();
        } else {
          throw error;
        }
      }
      return this.reconcile(result);
    }
    const result = await this.createHostImport();
    return this.reconcile(result);
  }

  private async reconcile(
    result: LocalDramaImportResult,
  ): Promise<ParkComfyImportProjection> {
    const projection = this.project(result);
    await this.journal.record({
      importKey: this.importKey,
      payloadHash: this.payloadHash,
      hostProjectId: this.hostProjectScope,
      externalProjectId: projection.externalProjectId,
      requestId: this.request.requestId,
      importId: projection.importId,
      updatedAt: new Date(this.now()).toISOString(),
    });
    return projection;
  }

  private project(result: LocalDramaImportResult): ParkComfyImportProjection {
    if (
      result.externalProjectId !== this.request.externalProjectId ||
      result.sourceRevision !== this.request.sourceRevision
    ) {
      throw new LocalDramaImportError("import_conflict", {
        message:
          "The host trusted import identity does not match the requested identity.",
      });
    }
    return projectParkComfyImportResult({
      result,
      hostProjectId: this.hostProjectScope,
      requestPayloadHash: this.payloadHash,
    });
  }

  private async createHostImport(): Promise<LocalDramaImportResult> {
    const shotReferences = [];
    for (let index = 0; index < this.request.references.length; index += 1) {
      const reference = this.request.references[index];
      if (reference === undefined) {
        throw new LocalDramaImportError("request_invalid");
      }
      const uploadRequestId = parkComfyTrustedUploadRequestId({
        importKey: this.importKey,
        index,
        sourceShotId: reference.sourceShotId,
      });
      const completed = await this.uploadReference(reference, uploadRequestId);
      shotReferences.push({
        sourceShotId: reference.sourceShotId,
        uploadId: completed.uploadId,
        sha256: reference.sha256,
      });
    }
    return this.port.createImport({
      requestId: this.request.requestId,
      externalProjectId: this.request.externalProjectId,
      sourceRevision: this.request.sourceRevision,
      script: this.request.script,
      shotReferences,
    });
  }

  private async uploadReference(
    reference: ParkComfyTrustedImportRequest["references"][number],
    uploadRequestId: string,
  ): Promise<LocalDramaImportUploadCompleted> {
    const created = await this.port.createUpload({
      requestId: uploadRequestId,
      externalProjectId: this.request.externalProjectId,
      filename: reference.filename,
      bytes: reference.bytes.byteLength,
      sha256: reference.sha256,
    });
    if (created.status === "unknown") {
      throw new LocalDramaImportError("import_upload_unknown", {
        message:
          "The factory upload begin has an ambiguous outcome; it is never guessed or re-begun.",
      });
    }
    if (created.status === "completed") return created;
    let offset = created.offset;
    const chunkSize = LOCAL_DRAMA_IMPORT_LIMITS.rawChunkBytes;
    while (offset < reference.bytes.byteLength) {
      const end = Math.min(offset + chunkSize, reference.bytes.byteLength);
      const chunk = reference.bytes.subarray(offset, end);
      const acknowledged = await this.port.uploadChunk({
        uploadId: created.uploadId,
        offset,
        bytes: chunk,
      });
      if (
        acknowledged.uploadId !== created.uploadId ||
        acknowledged.total !== created.total ||
        acknowledged.offset !== end
      ) {
        throw new LocalDramaImportError("response_invalid", {
          message: "The factory chunk acknowledgement does not match the upload.",
        });
      }
      offset = acknowledged.offset;
    }
    const completed = await this.port.completeUpload(created.uploadId);
    if (completed.status === "unknown") {
      throw new LocalDramaImportError("import_upload_unknown", {
        message: "The factory upload completion is unknown; it is never re-guessed.",
      });
    }
    if (completed.status !== "completed") {
      throw new LocalDramaImportError("response_invalid", {
        message: "The factory upload completion was not reported as completed.",
      });
    }
    if (completed.total !== reference.bytes.byteLength) {
      throw new LocalDramaImportError("response_invalid", {
        message: "The factory upload total does not match the trusted reference.",
      });
    }
    return completed;
  }
}

export function createParkComfyTrustedImportCoordinator(
  request: unknown,
  options: ParkComfyTrustedImportCoordinatorOptions,
): ParkComfyTrustedImportCoordinator {
  return new ParkComfyTrustedImportCoordinator(request, options);
}
