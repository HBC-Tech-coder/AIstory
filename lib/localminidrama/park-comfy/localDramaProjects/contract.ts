import "server-only";

/**
 * Frozen `local-drama-project-r1` identity, extracted from
 * `runs/factory-project-provision-contract/PROJECT-PROVISION-CONTRACT.json`
 * (SHA-256 161d54a7d9f2730f1fe12f079a277c03b12a8a4d97f41d8e659821e3b6bc5777).
 *
 * This module embeds only the exact immutable paths, field sets and error
 * vocabulary. The extracted package is never read at runtime.
 */
export const LOCAL_DRAMA_PROJECT_CONTRACT = "local-drama-project-r1" as const;

export const LOCAL_DRAMA_PROJECT_CONTRACT_DOCUMENT_SHA256 =
  "161d54a7d9f2730f1fe12f079a277c03b12a8a4d97f41d8e659821e3b6bc5777" as const;

export const LOCAL_DRAMA_PROJECT_NAMESPACE = "aistory.park-comfy.service.v1" as const;

/** The only creator issuer AIstory may assert. */
export const LOCAL_DRAMA_PROJECT_CREATOR_ISSUER =
  "urn:aistory:reviewer:v1" as const;

export const LOCAL_DRAMA_PROJECT_PATHS = Object.freeze({
  projects: "/v1/drama/projects",
  project: "/v1/drama/projects/{externalProjectId}",
});

/** Factory request-id rule: 8..128, first char alphanumeric. */
export const LOCAL_DRAMA_PROJECT_REQUEST_ID =
  /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
/** Canonical external id: exact `lmd-` + decimal without leading zero. */
export const LOCAL_DRAMA_PROJECT_EXTERNAL_ID = /^lmd-[1-9][0-9]*$/;
export const LOCAL_DRAMA_PROJECT_SHA256 = /^[0-9a-f]{64}$/;
export const LOCAL_DRAMA_PROJECT_HOST_SAFE_ID =
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const LOCAL_DRAMA_PROJECT_CONTROL = /[\u0000-\u001f\u007f]/;
export const LOCAL_DRAMA_PROJECT_CREATOR_SUBJECT =
  /^(?:phone:[A-Za-z0-9-]{1,80}|aiuser:[0-9a-f]{64}|passport_v4:[0-9a-f]{64})$/;

/** Status the factory may ever report for a provisioned project. */
export const LOCAL_DRAMA_PROJECT_STATUS = "provisioned" as const;

export const LOCAL_DRAMA_PROJECT_ERROR_CODES = Object.freeze([
  "conflict",
  "encoded_path_rejected",
  "internal_error",
  "invalid_request",
  "method_not_allowed",
  "not_found",
  "provisioning_denied",
  "provisioning_disabled",
  "request_too_large",
  "service_cookie_mixed",
  "service_origin_denied",
  "source_mapping_static",
  "unauthenticated",
] as const);

export type LocalDramaProjectContractErrorCode =
  (typeof LOCAL_DRAMA_PROJECT_ERROR_CODES)[number];

const CONTRACT_CODE_SET = new Set<string>(LOCAL_DRAMA_PROJECT_ERROR_CODES);

export function isLocalDramaProjectContractErrorCode(
  value: unknown,
): value is LocalDramaProjectContractErrorCode {
  return typeof value === "string" && CONTRACT_CODE_SET.has(value);
}

/**
 * Exact immutable schema encoded from the frozen contract. Focused tests assert
 * these field sets; runtime code only uses the embedded copy.
 */
export const LOCAL_DRAMA_PROJECT_SCHEMA = Object.freeze({
  contract: LOCAL_DRAMA_PROJECT_CONTRACT,
  documentSha256: LOCAL_DRAMA_PROJECT_CONTRACT_DOCUMENT_SHA256,
  namespace: LOCAL_DRAMA_PROJECT_NAMESPACE,
  creatorIssuer: LOCAL_DRAMA_PROJECT_CREATOR_ISSUER,
  status: LOCAL_DRAMA_PROJECT_STATUS,
  paths: LOCAL_DRAMA_PROJECT_PATHS,
  postRequestFields: Object.freeze([
    "requestId",
    "externalProjectId",
    "title",
    "creator",
    "sourceBinding",
  ]),
  creatorFields: Object.freeze(["issuer", "subject"]),
  sourceBindingFields: Object.freeze([
    "version",
    "projectId",
    "ownerKey",
    "creationRequestId",
    "creationFingerprint",
    "createdAt",
  ]),
  responseFields: Object.freeze([
    "contract",
    "requestId",
    "externalProjectId",
    "projectId",
    "mappingRevision",
    "creator",
    "sourceBinding",
    "actingService",
    "status",
  ]),
  actingServiceFields: Object.freeze([
    "namespace",
    "principalId",
    "serviceMemberId",
  ]),
  getQueryKeys: Object.freeze(["requestId"]),
});
