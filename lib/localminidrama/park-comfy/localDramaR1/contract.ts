import "server-only";

import { LocalDramaR1Error } from "./errors";

/**
 * Frozen `local-drama-r1` identity.
 *
 * The external frozen document is read-only evidence and is NOT mounted or read
 * at runtime. This module pins its SHA-256 and embeds the exact immutable DTO
 * schema so runtime validation never treats the documentation as an executable
 * fixture.
 */
export const LOCAL_DRAMA_R1_CONTRACT = "local-drama-r1" as const;

/** SHA-256 of `freeze-r1/HTTP-CONTRACT.json` at freeze time. */
export const LOCAL_DRAMA_R1_CONTRACT_DOCUMENT_SHA256 =
  "83b4b109e6e4779e926aa57c0651fc4ad7c26aa2be5bd0b1eff787a49c0bbb1c" as const;

export const LOCAL_DRAMA_R1_OPERATIONS = Object.freeze([
  "video",
  "compose",
] as const);

export type LocalDramaR1Operation = (typeof LOCAL_DRAMA_R1_OPERATIONS)[number];

export const LOCAL_DRAMA_R1_ARTIFACT_MODE = "authenticated-bytes" as const;

export const LOCAL_DRAMA_R1_JOB_STATUSES = Object.freeze([
  "queued",
  "running",
  "unknown",
  "succeeded",
  "failed",
] as const);

export type LocalDramaR1JobStatus =
  (typeof LOCAL_DRAMA_R1_JOB_STATUSES)[number];

const STATUS_BY_ERROR_CODE: Readonly<Record<string, readonly number[]>> =
  Object.freeze({
    unauthenticated: [401],
    context_denied: [403],
    context_expired: [403],
    context_revoked: [403],
    context_conflict: [409],
    context_changed: [409],
    source_unavailable: [409],
    source_changed: [409],
    request_conflict: [409],
    context_scope_mismatch: [409],
    artifact_not_ready: [409],
    cancel_not_supported: [409],
    recipe_unavailable: [409],
    invalid_request: [400],
    invalid_operation: [400],
    request_not_found: [404],
    artifact_unavailable: [404],
    not_found: [404],
    request_too_large: [413],
    invalid_range: [416],
    range_not_satisfiable: [416],
    invalid_artifact: [502],
    host_readonly: [503],
  });

/**
 * Exact immutable schema encoded from the frozen contract document. The
 * focused test asserts these field sets against the external document; runtime
 * code only uses the embedded copy.
 */
export const LOCAL_DRAMA_R1_SCHEMA = Object.freeze({
  contract: LOCAL_DRAMA_R1_CONTRACT,
  documentSha256: LOCAL_DRAMA_R1_CONTRACT_DOCUMENT_SHA256,
  documentKind: "HTTP contract documentation; not an executable fixture",
  capabilitiesPath: "/v1/drama/capabilities",
  contextsPath: "/v1/drama/contexts",
  jobsPath: "/v1/drama/jobs",
  requestPath: "/v1/drama/requests/{requestId}",
  artifactPath: "/v1/drama/requests/{requestId}/artifact",
  contentPath: "/v1/drama/requests/{requestId}/artifact/content",
  cancelPath: "/v1/drama/requests/{requestId}/cancel",
  operations: LOCAL_DRAMA_R1_OPERATIONS,
  availableOperations: Object.freeze([...LOCAL_DRAMA_R1_OPERATIONS]),
  cancelSupported: false,
  artifactMode: LOCAL_DRAMA_R1_ARTIFACT_MODE,
  observeAdmittedAfterExpiry: true,
  capabilityFields: Object.freeze([
    "contract",
    "operations",
    "availableOperations",
    "cancelSupported",
    "artifactMode",
    "observeAdmittedAfterExpiry",
  ]),
  prepareContextRequestFields: Object.freeze([
    "registrationId",
    "sourceContextId",
  ]),
  preparedContextFields: Object.freeze([
    "contextId",
    "expiresAt",
    "snapshotHash",
    "allowedOperations",
  ]),
  createRequestFields: Object.freeze([
    "contextId",
    "requestId",
    "operation",
  ]),
  jobResponseFields: Object.freeze([
    "contextId",
    "requestId",
    "operation",
    "status",
    "inputHash",
    "cancelRequested",
  ]),
  jobResponseOptionalFields: Object.freeze(["jobId"]),
  artifactResponseFields: Object.freeze([
    "contextId",
    "requestId",
    "operation",
    "status",
    "inputHash",
    "cancelRequested",
    "projectId",
    "productionId",
    "shotId",
    "artifact",
  ]),
  artifactFields: Object.freeze([
    "assetId",
    "mime",
    "bytes",
    "sha256",
    "width",
    "height",
    "fps",
    "frames",
    "durationSeconds",
    "hasAudio",
    "url",
  ]),
  artifactMime: "video/mp4",
  jobStatuses: LOCAL_DRAMA_R1_JOB_STATUSES,
  cancelSupportedByContract: false,
  ranges: "single closed/open-end/suffix range; multiple/malformed/unsatisfiable 416",
});

/** Reject any supplied document hash that is not the frozen one. */
export function assertLocalDramaR1ContractDocumentSha256(value: unknown): string {
  if (value !== LOCAL_DRAMA_R1_CONTRACT_DOCUMENT_SHA256) {
    throw new LocalDramaR1Error("contract_hash_mismatch", {
      message: "The supplied local-drama-r1 contract document hash is not frozen.",
    });
  }
  return value;
}

export function localDramaR1ExpectedStatusForError(
  code: string,
): readonly number[] {
  return STATUS_BY_ERROR_CODE[code] ?? [];
}

export function isLocalDramaR1Operation(
  value: unknown,
): value is LocalDramaR1Operation {
  return value === "video" || value === "compose";
}

export function isLocalDramaR1JobStatus(
  value: unknown,
): value is LocalDramaR1JobStatus {
  return typeof value === "string" && LOCAL_DRAMA_R1_JOB_STATUSES.includes(
    value as LocalDramaR1JobStatus,
  );
}
