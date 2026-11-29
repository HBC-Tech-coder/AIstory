import "server-only";

import {
  LOCAL_DRAMA_PROJECT_CONTRACT,
  LOCAL_DRAMA_PROJECT_CREATOR_ISSUER,
  LOCAL_DRAMA_PROJECT_CREATOR_SUBJECT,
  LOCAL_DRAMA_PROJECT_EXTERNAL_ID,
  LOCAL_DRAMA_PROJECT_REQUEST_ID,
  LOCAL_DRAMA_PROJECT_SHA256,
  LOCAL_DRAMA_PROJECT_STATUS,
  isLocalDramaProjectContractErrorCode,
} from "./contract";
import { LocalDramaProjectError } from "./errors";
import type {
  LocalDramaProjectCreator,
  LocalDramaProjectResponse,
  LocalDramaProjectSourceBinding,
  LocalDramaProjectSubmitInput,
} from "./types";

const BOUNDED_HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_SAFE_PROJECT_ID = 9_007_199_254_740_991;
const ISO_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_TITLE_LENGTH = 200;

function invalid(label: string): never {
  throw new LocalDramaProjectError("response_invalid", {
    message: `Invalid local-drama-project-r1 ${label}.`,
  });
}

function requestInvalid(message: string): never {
  throw new LocalDramaProjectError("invalid_request", { message });
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
  fail: (label: string) => never = invalid,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label} fields`);
  }
  for (const key of required) {
    if (!(key in value)) fail(`${label} fields`);
  }
}

function boundedString(
  value: unknown,
  label: string,
  fail: (label: string) => never = invalid,
): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 200 ||
    CONTROL.test(value)
  ) {
    fail(label);
  }
  return value;
}

function hostId(
  value: unknown,
  label: string,
  fail: (label: string) => never = invalid,
): string {
  if (typeof value !== "string" || !BOUNDED_HOST_ID.test(value)) fail(label);
  return value;
}

function sha256(
  value: unknown,
  label: string,
  fail: (label: string) => never = invalid,
): string {
  if (typeof value !== "string" || !LOCAL_DRAMA_PROJECT_SHA256.test(value)) {
    fail(label);
  }
  return value;
}

function requestId(
  value: unknown,
  label: string,
  fail: (label: string) => never = invalid,
): string {
  if (typeof value !== "string" || !LOCAL_DRAMA_PROJECT_REQUEST_ID.test(value)) {
    fail(label);
  }
  return value;
}

function titleValidator(
  value: unknown,
  fail: (label: string) => never = invalid,
): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_TITLE_LENGTH ||
    CONTROL.test(value)
  ) {
    fail("title");
  }
  return value;
}

function isoTime(value: unknown, fail: (label: string) => never): string {
  if (
    typeof value !== "string" ||
    value.length < 20 ||
    value.length > 40 ||
    !ISO_TIME.test(value)
  ) {
    fail("sourceBinding.createdAt");
  }
  const year = Number(value.slice(0, 4));
  if (!Number.isSafeInteger(year) || year < 2000 || year > 2100) {
    fail("sourceBinding.createdAt");
  }
  return value;
}

export function isCanonicalExternalProjectId(value: unknown): value is string {
  return typeof value === "string" && LOCAL_DRAMA_PROJECT_EXTERNAL_ID.test(value);
}

export function isFactoryRequestId(value: unknown): value is string {
  return (
    typeof value === "string" && LOCAL_DRAMA_PROJECT_REQUEST_ID.test(value)
  );
}

/** Exact canonical external id: `lmd-${positiveProjectId}`, no leading zero. */
export function canonicalExternalProjectId(projectId: unknown): string {
  if (
    typeof projectId !== "number" ||
    !Number.isSafeInteger(projectId) ||
    projectId <= 0 ||
    projectId > MAX_SAFE_PROJECT_ID
  ) {
    requestInvalid("sourceBinding.projectId must be a positive safe integer.");
  }
  return `lmd-${projectId}`;
}

function creatorValidator(
  raw: unknown,
  fail: (label: string) => never,
): LocalDramaProjectCreator {
  if (!isPlainObject(raw)) fail("creator fields");
  exactKeys(raw, ["issuer", "subject"], [], "creator", fail);
  const issuer = boundedString(raw.issuer, "creator.issuer", fail);
  if (issuer !== LOCAL_DRAMA_PROJECT_CREATOR_ISSUER) {
    fail("creator.issuer");
  }
  const subject = boundedString(raw.subject, "creator.subject", fail);
  if (!LOCAL_DRAMA_PROJECT_CREATOR_SUBJECT.test(subject)) {
    fail("creator.subject");
  }
  return Object.freeze({ issuer, subject });
}

function sourceBindingValidator(
  raw: unknown,
  fail: (label: string) => never,
): LocalDramaProjectSourceBinding {
  if (!isPlainObject(raw)) fail("sourceBinding fields");
  exactKeys(
    raw,
    [
      "version",
      "projectId",
      "ownerKey",
      "creationRequestId",
      "creationFingerprint",
      "createdAt",
    ],
    [],
    "sourceBinding",
    fail,
  );
  if (raw.version !== 1 && raw.version !== 2) {
    fail("sourceBinding.version");
  }
  if (
    typeof raw.projectId !== "number" ||
    !Number.isSafeInteger(raw.projectId) ||
    raw.projectId <= 0 ||
    raw.projectId > MAX_SAFE_PROJECT_ID
  ) {
    fail("sourceBinding.projectId");
  }
  return Object.freeze({
    version: raw.version,
    projectId: raw.projectId,
    ownerKey: sha256(raw.ownerKey, "sourceBinding.ownerKey", fail),
    creationRequestId: requestId(
      raw.creationRequestId,
      "sourceBinding.creationRequestId",
      fail,
    ),
    creationFingerprint: sha256(
      raw.creationFingerprint,
      "sourceBinding.creationFingerprint",
      fail,
    ),
    createdAt: isoTime(raw.createdAt, fail),
  });
}

/**
 * Strict request validator for the exact POST body. Unknown fields (including
 * `actor`, `targetProjectId`, `serviceMemberId`, `role`) are rejected.
 */
export function parseLocalDramaProjectSubmitInput(
  raw: unknown,
): LocalDramaProjectSubmitInput {
  if (!isPlainObject(raw)) requestInvalid("The provision body must be an object.");
  exactKeys(
    raw,
    ["requestId", "externalProjectId", "title", "creator", "sourceBinding"],
    [],
    "provision body",
    requestInvalid,
  );
  const request = requestId(raw.requestId, "requestId", requestInvalid);
  const title = titleValidator(raw.title, requestInvalid);
  const creator = creatorValidator(raw.creator, requestInvalid);
  const sourceBinding = sourceBindingValidator(
    raw.sourceBinding,
    requestInvalid,
  );
  if (typeof raw.externalProjectId !== "string") {
    requestInvalid("externalProjectId is invalid.");
  }
  if (
    raw.externalProjectId !== canonicalExternalProjectId(sourceBinding.projectId)
  ) {
    requestInvalid(
      "externalProjectId must equal 'lmd-' + sourceBinding.projectId.",
    );
  }
  return Object.freeze({
    requestId: request,
    externalProjectId: raw.externalProjectId,
    title,
    creator,
    sourceBinding,
  });
}

function responseCreator(raw: unknown): LocalDramaProjectCreator {
  if (!isPlainObject(raw)) invalid("response creator");
  exactKeys(raw, ["issuer", "subject"], [], "response creator");
  return Object.freeze({
    issuer: boundedString(raw.issuer, "response creator issuer"),
    subject: boundedString(raw.subject, "response creator subject"),
  });
}

function responseSourceBinding(raw: unknown): LocalDramaProjectSourceBinding {
  if (!isPlainObject(raw)) invalid("response sourceBinding");
  exactKeys(
    raw,
    [
      "version",
      "projectId",
      "ownerKey",
      "creationRequestId",
      "creationFingerprint",
      "createdAt",
    ],
    [],
    "response sourceBinding",
  );
  if (raw.version !== 1 && raw.version !== 2) {
    invalid("response sourceBinding version");
  }
  if (
    typeof raw.projectId !== "number" ||
    !Number.isSafeInteger(raw.projectId) ||
    raw.projectId <= 0 ||
    raw.projectId > MAX_SAFE_PROJECT_ID
  ) {
    invalid("response sourceBinding projectId");
  }
  return Object.freeze({
    version: raw.version,
    projectId: raw.projectId,
    ownerKey: sha256(raw.ownerKey, "response sourceBinding ownerKey"),
    creationRequestId: requestId(
      raw.creationRequestId,
      "response sourceBinding creationRequestId",
    ),
    creationFingerprint: sha256(
      raw.creationFingerprint,
      "response sourceBinding creationFingerprint",
    ),
    createdAt: isoTime(raw.createdAt, invalid),
  });
}

/** Exact naked success DTO. Any drift fails closed as `response_invalid`. */
export function parseLocalDramaProjectResponse(
  raw: unknown,
): LocalDramaProjectResponse {
  if (!isPlainObject(raw)) invalid("response");
  exactKeys(
    raw,
    [
      "contract",
      "requestId",
      "externalProjectId",
      "projectId",
      "mappingRevision",
      "creator",
      "sourceBinding",
      "actingService",
      "status",
    ],
    [],
    "response",
  );
  if (raw.contract !== LOCAL_DRAMA_PROJECT_CONTRACT) {
    invalid("response contract");
  }
  if (raw.status !== LOCAL_DRAMA_PROJECT_STATUS) {
    invalid("response status");
  }
  if (typeof raw.externalProjectId !== "string" || !isCanonicalExternalProjectId(raw.externalProjectId)) {
    invalid("response externalProjectId");
  }
  if (
    typeof raw.mappingRevision !== "number" ||
    !Number.isSafeInteger(raw.mappingRevision) ||
    raw.mappingRevision <= 0
  ) {
    invalid("response mappingRevision");
  }
  if (!isPlainObject(raw.actingService)) invalid("response actingService");
  exactKeys(
    raw.actingService,
    ["namespace", "principalId", "serviceMemberId"],
    [],
    "response actingService",
  );
  return Object.freeze({
    contract: LOCAL_DRAMA_PROJECT_CONTRACT,
    requestId: requestId(raw.requestId, "response requestId"),
    externalProjectId: raw.externalProjectId,
    projectId: hostId(raw.projectId, "response projectId"),
    mappingRevision: raw.mappingRevision,
    creator: responseCreator(raw.creator),
    sourceBinding: responseSourceBinding(raw.sourceBinding),
    actingService: Object.freeze({
      namespace: boundedString(
        raw.actingService.namespace,
        "response actingService namespace",
      ),
      principalId: boundedString(
        raw.actingService.principalId,
        "response actingService principalId",
      ),
      serviceMemberId: hostId(
        raw.actingService.serviceMemberId,
        "response actingService serviceMemberId",
      ),
    }),
    status: LOCAL_DRAMA_PROJECT_STATUS,
  });
}

/**
 * A confirmed exact response may only be used for the attempt that produced it:
 * request id, canonical external id, creator and the whole source evidence must
 * match byte-for-byte. A conflicting response fails closed.
 */
export function verifyLocalDramaProjectResponse(
  input: LocalDramaProjectSubmitInput,
  response: LocalDramaProjectResponse,
): LocalDramaProjectResponse {
  if (
    response.requestId !== input.requestId ||
    response.externalProjectId !== input.externalProjectId ||
    response.creator.issuer !== input.creator.issuer ||
    response.creator.subject !== input.creator.subject ||
    response.sourceBinding.version !== input.sourceBinding.version ||
    response.sourceBinding.projectId !== input.sourceBinding.projectId ||
    response.sourceBinding.ownerKey !== input.sourceBinding.ownerKey ||
    response.sourceBinding.creationRequestId !==
      input.sourceBinding.creationRequestId ||
    response.sourceBinding.creationFingerprint !==
      input.sourceBinding.creationFingerprint ||
    response.sourceBinding.createdAt !== input.sourceBinding.createdAt
  ) {
    throw new LocalDramaProjectError("conflict", {
      message: "The provision response does not match the submitted evidence.",
    });
  }
  return response;
}

/** Exact stable error body. Unknown codes fail closed as `response_invalid`. */
export function parseLocalDramaProjectErrorBody(raw: unknown): {
  readonly code: string;
  readonly message: string;
} {
  if (!isPlainObject(raw)) invalid("error body");
  exactKeys(raw, ["error"], [], "error body");
  if (!isPlainObject(raw.error)) invalid("error body");
  exactKeys(raw.error, ["code", "message"], [], "error body");
  if (!isLocalDramaProjectContractErrorCode(raw.error.code)) {
    throw new LocalDramaProjectError("response_invalid", {
      message: "Unknown local-drama-project-r1 error code.",
    });
  }
  const message = raw.error.message;
  if (
    typeof message !== "string" ||
    message.length > 500 ||
    CONTROL.test(message)
  ) {
    invalid("error message");
  }
  return Object.freeze({ code: raw.error.code, message });
}
