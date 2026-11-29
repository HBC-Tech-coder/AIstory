import "server-only";

/**
 * Frozen `local-drama-review-r1` contracts consumed by this client.
 *
 * The only allowed source is the extracted package at
 * `runs/factory-review-r1-consumer` (`REVIEW-CONTRACT.json`, SHA-256
 * `8a24480763790f1606e1f5c4be114b7d6eb9db7a9235e463ba4599c14ad2591b`).
 * This module embeds only the exact immutable paths, field sets, limits and
 * error vocabulary. It never reads the extracted package at runtime and never
 * accepts an earlier draft URL or DTO.
 */
export const LOCAL_DRAMA_REVIEW_CONTRACT = "local-drama-review-r1" as const;
export const LOCAL_DRAMA_REVIEW_TARGET_CONTRACT =
  "local-drama-review-target-r1" as const;
export const LOCAL_DRAMA_REVIEW_ACTION = "approve-reference" as const;
export const LOCAL_DRAMA_REVIEW_APPROVAL_SCOPE = "historical" as const;

/** Frozen review-relay issuer this host may explicitly allow per mapping. */
export const LOCAL_DRAMA_REVIEW_ISSUER = "urn:aistory:reviewer:v1" as const;

export const LOCAL_DRAMA_REVIEW_LIMITS = Object.freeze({
  /** Review target/record JSON is small; keep the bounded read tight. */
  jsonEnvelopeBytes: 64 * 1024,
  maxBoundedIdLength: 200,
  maxReviewerTextLength: 200,
  maxSourceRevisionLength: 200,
});

export const LOCAL_DRAMA_REVIEW_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const LOCAL_DRAMA_REVIEW_SHA256 = /^[a-f0-9]{64}$/;
export const LOCAL_DRAMA_REVIEW_CONTROL = /[\u0000-\u001f\u007f]/;

export const LOCAL_DRAMA_REVIEW_STATUSES = Object.freeze([
  "approved",
  "unknown",
] as const);

export const LOCAL_DRAMA_REVIEW_PATHS = Object.freeze({
  reviewTarget: "/v1/drama/review-targets/{sourceContextId}",
  reviews: "/v1/drama/reviews",
  review: "/v1/drama/reviews/{reviewId}",
});

/**
 * Stable status/error vocabulary reachable through the review surface. A code
 * outside this set fails closed as `response_invalid` instead of becoming an
 * invented contract error.
 */
export const LOCAL_DRAMA_REVIEW_ERROR_CODES = Object.freeze([
  "conflict",
  "context_denied",
  "context_expired",
  "context_revoked",
  "invalid_request",
  "local_drama_not_configured",
  "method_not_allowed",
  "not_found",
  "reference_changed",
  "review_conflict",
  "review_disabled",
  "reviewer_denied",
  "revision_conflict",
  "service_cookie_mixed",
  "service_origin_denied",
  "unauthenticated",
] as const);

export type LocalDramaReviewContractErrorCode =
  (typeof LOCAL_DRAMA_REVIEW_ERROR_CODES)[number];

/** Exact DTO field sets; a host drift is a closed `response_invalid`. */
export const LOCAL_DRAMA_REVIEW_SCHEMA = Object.freeze({
  contract: LOCAL_DRAMA_REVIEW_CONTRACT,
  targetContract: LOCAL_DRAMA_REVIEW_TARGET_CONTRACT,
  action: LOCAL_DRAMA_REVIEW_ACTION,
  approvalScope: LOCAL_DRAMA_REVIEW_APPROVAL_SCOPE,
  targetFields: Object.freeze([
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
  ]),
  reviewSubmitFields: Object.freeze([
    "reviewId",
    "externalProjectId",
    "sourceRevision",
    "sourceContextId",
    "sourceShotId",
    "productionId",
    "shotId",
    "referenceSha256",
    "expectedRevision",
    "action",
    "reviewedBy",
  ]),
  reviewedByFields: Object.freeze(["issuer", "subject"]),
  recordFields: Object.freeze([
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
  ]),
  actingServiceFields: Object.freeze([
    "namespace",
    "principalId",
    "serviceMemberId",
  ]),
  paths: LOCAL_DRAMA_REVIEW_PATHS,
});
