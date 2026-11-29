import "server-only";

import {
  LOCAL_DRAMA_REVIEW_ACTION,
  LOCAL_DRAMA_REVIEW_APPROVAL_SCOPE,
  LOCAL_DRAMA_REVIEW_CONTRACT,
  LOCAL_DRAMA_REVIEW_CONTROL,
  LOCAL_DRAMA_REVIEW_ID,
  LOCAL_DRAMA_REVIEW_SHA256,
  LOCAL_DRAMA_REVIEW_STATUSES,
  LOCAL_DRAMA_REVIEW_TARGET_CONTRACT,
  LOCAL_DRAMA_REVIEW_LIMITS,
} from "./contract";
import {
  LocalDramaReviewError,
  isLocalDramaReviewContractErrorCode,
} from "./errors";
import type {
  LocalDramaReviewActingService,
  LocalDramaReviewRecord,
  LocalDramaReviewReviewedBy,
  LocalDramaReviewSourceRevision,
  LocalDramaReviewTarget,
} from "./types";

function invalid(label: string): never {
  throw new LocalDramaReviewError("response_invalid", {
    message: `Invalid local-drama-review-r1 ${label}.`,
  });
}

export function isReviewPlainObject(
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
  keys: readonly string[],
  label: string,
): void {
  if (Object.keys(value).length !== keys.length) invalid(label);
  for (const key of keys) {
    if (!(key in value)) invalid(label);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) invalid(label);
  }
}

function boundedText(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > LOCAL_DRAMA_REVIEW_LIMITS.maxReviewerTextLength ||
    LOCAL_DRAMA_REVIEW_CONTROL.test(value)
  ) {
    invalid(label);
  }
  return value;
}

function boundedId(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > LOCAL_DRAMA_REVIEW_LIMITS.maxBoundedIdLength ||
    LOCAL_DRAMA_REVIEW_CONTROL.test(value)
  ) {
    invalid(label);
  }
  return value;
}

export function isReviewSourceRevision(
  value: unknown,
): value is LocalDramaReviewSourceRevision {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0;
  }
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= LOCAL_DRAMA_REVIEW_LIMITS.maxSourceRevisionLength &&
    !LOCAL_DRAMA_REVIEW_CONTROL.test(value)
  );
}

/** Strict typed equality: `7` and `"7"` are never the same revision. */
export function sameReviewSourceRevision(
  left: LocalDramaReviewSourceRevision,
  right: LocalDramaReviewSourceRevision,
): boolean {
  return typeof left === typeof right && left === right;
}

function reviewId(value: unknown): string {
  if (typeof value !== "string" || !LOCAL_DRAMA_REVIEW_ID.test(value)) {
    invalid("review id");
  }
  return value;
}

function sha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !LOCAL_DRAMA_REVIEW_SHA256.test(value)) {
    invalid(label);
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    invalid(label);
  }
  return value;
}

function reviewedBy(value: unknown): LocalDramaReviewReviewedBy {
  if (!isReviewPlainObject(value)) invalid("reviewedBy");
  exactKeys(value, ["issuer", "subject"], "reviewedBy");
  return Object.freeze({
    issuer: boundedText(value.issuer, "reviewedBy issuer"),
    subject: boundedText(value.subject, "reviewedBy subject"),
  });
}

function actingService(value: unknown): LocalDramaReviewActingService {
  if (!isReviewPlainObject(value)) invalid("actingService");
  exactKeys(value, ["namespace", "principalId", "serviceMemberId"], "actingService");
  return Object.freeze({
    namespace: boundedText(value.namespace, "actingService namespace"),
    principalId: boundedText(value.principalId, "actingService principal"),
    serviceMemberId: boundedText(value.serviceMemberId, "actingService member"),
  });
}

/** Exact naked `local-drama-review-target-r1` DTO. */
export function parseLocalDramaReviewTarget(
  raw: unknown,
): LocalDramaReviewTarget {
  if (!isReviewPlainObject(raw)) invalid("target");
  exactKeys(
    raw,
    [
      "contract",
      "externalProjectId",
      "sourceRevision",
      "sourceContextId",
      "sourceShotId",
      "productionId",
      "shotId",
      "referenceAssetId",
      "referenceSha256",
      "expectedRevision",
    ],
    "target",
  );
  if (raw.contract !== LOCAL_DRAMA_REVIEW_TARGET_CONTRACT) {
    invalid("target contract");
  }
  if (!isReviewSourceRevision(raw.sourceRevision)) {
    invalid("target source revision");
  }
  return Object.freeze({
    contract: LOCAL_DRAMA_REVIEW_TARGET_CONTRACT,
    externalProjectId: boundedId(raw.externalProjectId, "target external project id"),
    sourceRevision: raw.sourceRevision,
    sourceContextId: boundedId(raw.sourceContextId, "target source context id"),
    sourceShotId: boundedId(raw.sourceShotId, "target source shot id"),
    productionId: boundedId(raw.productionId, "target production id"),
    shotId: boundedId(raw.shotId, "target host shot id"),
    referenceAssetId: boundedId(raw.referenceAssetId, "target reference asset id"),
    referenceSha256: sha256(raw.referenceSha256, "target reference sha256"),
    expectedRevision: positiveInteger(raw.expectedRevision, "target expected revision"),
  });
}

/**
 * Exact naked review record DTO. `approvalScope`/`currentApprovalNotAsserted`
 * are mandatory: a receipt is historical evidence, never a claim that the
 * current image is still approved.
 */
export function parseLocalDramaReviewRecord(raw: unknown): LocalDramaReviewRecord {
  if (!isReviewPlainObject(raw)) invalid("record");
  exactKeys(
    raw,
    [
      "contract",
      "reviewId",
      "externalProjectId",
      "status",
      "productionId",
      "shotId",
      "sourceShotId",
      "sourceContextId",
      "sourceRevision",
      "approvedRevision",
      "referenceSha256",
      "reviewedBy",
      "actingService",
      "approvalScope",
      "currentApprovalNotAsserted",
    ],
    "record",
  );
  if (raw.contract !== LOCAL_DRAMA_REVIEW_CONTRACT) {
    invalid("record contract");
  }
  if (
    typeof raw.status !== "string" ||
    !(LOCAL_DRAMA_REVIEW_STATUSES as readonly string[]).includes(raw.status)
  ) {
    invalid("record status");
  }
  if (raw.approvalScope !== LOCAL_DRAMA_REVIEW_APPROVAL_SCOPE) {
    invalid("record approval scope");
  }
  if (raw.currentApprovalNotAsserted !== true) {
    invalid("record current approval assertion");
  }
  if (!isReviewSourceRevision(raw.sourceRevision)) {
    invalid("record source revision");
  }
  const status = raw.status as "approved" | "unknown";
  const approvedRevision =
    status === "approved"
      ? positiveInteger(raw.approvedRevision, "record approved revision")
      : raw.approvedRevision !== null
        ? invalid("record unknown approved revision")
        : null;
  return Object.freeze({
    contract: LOCAL_DRAMA_REVIEW_CONTRACT,
    reviewId: reviewId(raw.reviewId),
    externalProjectId: boundedId(raw.externalProjectId, "record external project id"),
    status,
    productionId: boundedId(raw.productionId, "record production id"),
    shotId: boundedId(raw.shotId, "record host shot id"),
    sourceShotId: boundedId(raw.sourceShotId, "record source shot id"),
    sourceContextId: boundedId(raw.sourceContextId, "record source context id"),
    sourceRevision: raw.sourceRevision,
    approvedRevision,
    referenceSha256: sha256(raw.referenceSha256, "record reference sha256"),
    reviewedBy: reviewedBy(raw.reviewedBy),
    actingService: actingService(raw.actingService),
    approvalScope: LOCAL_DRAMA_REVIEW_APPROVAL_SCOPE,
    currentApprovalNotAsserted: true,
  });
}

export function isReviewAction(value: unknown): value is "approve-reference" {
  return value === LOCAL_DRAMA_REVIEW_ACTION;
}

/**
 * Exact stable error body. An unknown code fails closed as `response_invalid`
 * instead of becoming an invented contract error.
 */
export function parseLocalDramaReviewErrorBody(raw: unknown): {
  readonly code: string;
  readonly message: string;
} {
  if (!isReviewPlainObject(raw)) invalid("error body");
  exactKeys(raw, ["error"], "error body");
  if (!isReviewPlainObject(raw.error)) invalid("error body");
  exactKeys(raw.error, ["code", "message"], "error body");
  if (!isLocalDramaReviewContractErrorCode(raw.error.code)) {
    invalid("error code");
  }
  if (
    typeof raw.error.message !== "string" ||
    raw.error.message.length > 500 ||
    LOCAL_DRAMA_REVIEW_CONTROL.test(raw.error.message)
  ) {
    invalid("error message");
  }
  return Object.freeze({ code: raw.error.code, message: raw.error.message });
}
