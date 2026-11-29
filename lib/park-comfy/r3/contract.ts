import "server-only";

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { ParkComfyError } from "../errors";
import { isPlainObject } from "../guards";

/**
 * Validated loader for the factory's single frozen R3 fixture package.
 *
 * The frozen ZIP contains `HTTP-CONTRACT-FIXTURE.json`; this module validates
 * that document's exact naked-JSON routes, request bodies, keyframe-only recipe
 * and artifact metadata before any request can be built. It deliberately does
 * not know the candidate envelope/path model: all paths come from the frozen
 * fixture and are structurally checked against the R3 request routes.
 */
export const PARK_COMFY_R3_NAMESPACE = "aistory.park-comfy.service.v1" as const;
export const PARK_COMFY_R3_OPERATION = "keyframe" as const;
export const PARK_COMFY_R3_FIXTURE_ZIP_SHA256 =
  "566993ba438bc0be254555f77d5a3d5f7407a10348d4ae86f02ebd65b68e8bd8" as const;
export const PARK_COMFY_R3_CONTRACT_SHA256 =
  "58c069a762d4867afe0e6a52c0798789d4c70fb53a8d7c35a8218e00413f13a2" as const;
export const PARK_COMFY_R3_ARTIFACT_SHA256 = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" as const;
export const PARK_COMFY_R3_ARTIFACT_BYTES = 1234 as const;
export const PARK_COMFY_R3_ARTIFACT_MIME = "image/png" as const;
export const PARK_COMFY_R3_ARTIFACT_ORIGIN = "https://artifacts.example.test" as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const BOUNDED_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CONTEXT_ID = /^ctx_[0-9a-f]{64}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const OPERATION_STATES = new Set([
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
const CONTRACT_KEYS = [
  "title",
  "status",
  "serviceNamespace",
  "auth",
  "endpoints",
  "errorEnvelope",
  "strictExpiry",
  "secondResolve",
  "canonicalSnapshotExample",
  "fakeQueueEvidence",
] as const;

export type ParkComfyR3Route = {
  readonly method: "GET" | "POST";
  readonly pathTemplate: string;
};

export type ParkComfyR3RouteWithContext = ParkComfyR3Route & {
  readonly contextQueryParam: "contextId";
};

export type ParkComfyR3Contract = {
  readonly namespace: typeof PARK_COMFY_R3_NAMESPACE;
  readonly operation: typeof PARK_COMFY_R3_OPERATION;
  readonly fixtureOnly: true;
  readonly routes: {
    readonly prepare: ParkComfyR3Route;
    readonly create: ParkComfyR3Route;
    readonly query: ParkComfyR3RouteWithContext;
    readonly cancel: ParkComfyR3Route;
    readonly artifact: ParkComfyR3RouteWithContext;
  };
  readonly bodies: {
    readonly prepare: readonly string[];
    readonly create: readonly string[];
    readonly cancel: readonly string[];
  };
  readonly artifactExample: {
    readonly sha256: string;
    readonly bytes: number;
    readonly mime: string;
    readonly urlOrigin: string;
  };
  readonly canonicalSnapshot: Readonly<Record<string, unknown>>;
  readonly canonicalSnapshotHash: string;
  readonly canonicalInputHash: string;
};

export type ParkComfyR3FrozenFixture = {
  readonly contract: ParkComfyR3Contract;
  readonly contractSha256: string;
};

/**
 * Contracts that passed this module's strict raw-document validation. The
 * client accepts only these, so a caller cannot hand it a hand-built object
 * that skipped the frozen route/body/keyframe checks.
 */
const VALIDATED_CONTRACTS = new WeakSet<object>();

export function isValidatedParkComfyR3Contract(
  value: unknown,
): value is ParkComfyR3Contract {
  return (
    typeof value === "object" &&
    value !== null &&
    VALIDATED_CONTRACTS.has(value)
  );
}

function fail(message: string): never {
  throw new ParkComfyError("fixture_invalid", { message });
}

function requireObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) fail(`Invalid ${label}.`);
  return value;
}

function rejectUnknown(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`Unknown field in ${label}.`);
  }
}

function requireString(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    CONTROL_CHARACTERS.test(value)
  ) {
    fail(`Invalid ${label}.`);
  }
  return value;
}

function requireBoundedId(value: unknown, label: string): string {
  if (typeof value !== "string" || !BOUNDED_ID.test(value)) {
    fail(`Invalid ${label}.`);
  }
  return value;
}

function requireSha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_HEX.test(value)) {
    fail(`Invalid ${label}.`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    fail(`Invalid ${label}.`);
  }
  return value;
}

function requireStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) fail(`Invalid ${label}.`);
  const out = value.map((entry) => requireString(entry, label));
  if (new Set(out).size !== out.length) fail(`Invalid ${label}.`);
  return Object.freeze(out);
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  label: string,
): void {
  rejectUnknown(value, required, label);
  for (const key of required) {
    if (!(key in value)) fail(`Missing ${label} field.`);
  }
}

function method(
  value: unknown,
  expected: "GET" | "POST",
  label: string,
): "GET" | "POST" {
  if (value !== expected) fail(`Invalid ${label} method.`);
  return expected;
}

type ParsedRequestRoute = {
  pathTemplate: string;
  requestExample: string;
  contextExample?: string;
};

/**
 * Derive the R3 request route template from the fixture's concrete example.
 * Only the exact `/v1/drama/requests/<id>[/cancel|/artifact]` shape is accepted
 * and any extra path segment, query key or fragment is rejected.
 */
function parseRequestRoute(
  raw: unknown,
  kind: "query" | "cancel" | "artifact",
): ParsedRequestRoute {
  const label = `${kind} request route`;
  const value = requireString(raw, label);
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("#") ||
    CONTROL_CHARACTERS.test(value)
  ) {
    fail(`Invalid ${label}.`);
  }
  const queryStart = value.indexOf("?");
  const pathPart = queryStart === -1 ? value : value.slice(0, queryStart);
  const queryPart = queryStart === -1 ? "" : value.slice(queryStart + 1);
  const segments = pathPart.split("/").slice(1);
  if (
    segments.length !== (kind === "query" ? 4 : 5) ||
    segments[0] !== "v1" ||
    segments[1] !== "drama" ||
    segments[2] !== "requests"
  ) {
    fail(`Invalid ${label}.`);
  }
  const requestExample = segments[3];
  if (!requestExample || !BOUNDED_ID.test(requestExample)) {
    fail(`Invalid ${label}.`);
  }
  if (kind === "query" || kind === "artifact") {
    const suffix = kind === "artifact" ? "artifact" : undefined;
    if (suffix !== undefined && segments[4] !== suffix) {
      fail(`Invalid ${label}.`);
    }
    if (kind === "query" && segments.length !== 4) {
      fail(`Invalid ${label}.`);
    }
    const pairs = queryPart.split("&").filter((entry) => entry.length > 0);
    if (pairs.length !== 1) fail(`Invalid ${label}.`);
    const pair = pairs[0]!;
    const separator = pair.indexOf("=");
    if (separator <= 0) fail(`Invalid ${label}.`);
    if (pair.slice(0, separator) !== "contextId") fail(`Invalid ${label}.`);
    const contextExample = pair.slice(separator + 1);
    if (!CONTEXT_ID.test(contextExample)) fail(`Invalid ${label}.`);
    const requestSegments = [segments[0]!, segments[1]!, segments[2]!, "{requestId}"];
    if (suffix !== undefined) requestSegments.push(suffix);
    return {
      pathTemplate: "/" + requestSegments.join("/"),
      requestExample,
      contextExample,
    };
  }
  if (queryStart !== -1) fail(`Invalid ${label}.`);
  if (segments[4] !== "cancel") fail(`Invalid ${label}.`);
  return {
    pathTemplate:
      "/" + [segments[0]!, segments[1]!, segments[2]!, "{requestId}", "cancel"].join("/"),
    requestExample,
  };
}

function validateStatusExample(
  raw: unknown,
  label: string,
  extraAllowed: readonly string[] = [],
): Record<string, unknown> {
  const example = requireObject(raw, label);
  rejectUnknown(
    example,
    [...STATUS_BASE_KEYS, ...STATUS_OPTIONAL_KEYS, ...extraAllowed],
    label,
  );
  for (const key of STATUS_BASE_KEYS) {
    if (!(key in example)) fail(`Missing ${label} field.`);
  }
  requireBoundedId(example.requestId, `${label} requestId`);
  requireBoundedId(example.contextId, `${label} contextId`);
  requireBoundedId(example.projectId, `${label} projectId`);
  requireBoundedId(example.productionId, `${label} productionId`);
  requireBoundedId(example.shotId, `${label} shotId`);
  requireBoundedId(example.taskId, `${label} taskId`);
  requirePositiveInteger(example.shotRevision, `${label} shotRevision`);
  if (example.operation !== PARK_COMFY_R3_OPERATION) {
    fail(`Invalid ${label} operation.`);
  }
  requireSha256(example.inputHash, `${label} inputHash`);
  if (
    typeof example.status !== "string" ||
    !OPERATION_STATES.has(example.status)
  ) {
    fail(`Invalid ${label} status.`);
  }
  if (typeof example.cancelRequested !== "boolean") {
    fail(`Invalid ${label} cancelRequested.`);
  }
  if (!("jobId" in example)) fail(`Missing ${label} jobId.`);
  requireBoundedId(example.jobId, `${label} jobId`);
  if ("errorCode" in example) {
    requireBoundedId(example.errorCode, `${label} errorCode`);
  }
  return example;
}

function validateArtifactExample(
  raw: unknown,
  expectedInputHash: string,
  expectedJobId: string,
): { sha256: string; bytes: number; mime: string; urlOrigin: string } {
  const example = requireObject(raw, "artifact response");
  exactKeys(example, ARTIFACT_TOP_KEYS, "artifact response");
  requireBoundedId(example.requestId, "artifact requestId");
  requireBoundedId(example.jobId, "artifact jobId");
  if (example.jobId !== expectedJobId) fail("Artifact jobId mismatch.");
  requireBoundedId(example.contextId, "artifact contextId");
  requireBoundedId(example.projectId, "artifact projectId");
  if (example.status !== "succeeded") fail("Invalid artifact status.");
  requireSha256(example.inputHash, "artifact inputHash");
  if (example.inputHash !== expectedInputHash) {
    fail("Artifact inputHash mismatch.");
  }
  const artifact = requireObject(example.artifact, "artifact metadata");
  exactKeys(artifact, ARTIFACT_META_KEYS, "artifact metadata");
  requireBoundedId(artifact.jobId, "artifact metadata jobId");
  if (artifact.jobId !== expectedJobId) fail("Artifact metadata jobId mismatch.");
  requireSha256(artifact.inputHash, "artifact metadata inputHash");
  if (artifact.inputHash !== expectedInputHash) {
    fail("Artifact metadata inputHash mismatch.");
  }
  requireBoundedId(artifact.assetId, "artifact assetId");
  const sha256 = requireSha256(artifact.sha256, "artifact sha256");
  if (sha256 !== PARK_COMFY_R3_ARTIFACT_SHA256) {
    fail("The frozen R3 artifact must use the synthetic eeee hash.");
  }
  const bytes = requirePositiveInteger(artifact.bytes, "artifact bytes");
  if (bytes !== PARK_COMFY_R3_ARTIFACT_BYTES) {
    fail("The frozen R3 artifact must use the synthetic 1234 byte length.");
  }
  if (artifact.mime !== PARK_COMFY_R3_ARTIFACT_MIME) {
    fail("The frozen R3 artifact must be image/png.");
  }
  requirePositiveInteger(artifact.width, "artifact width");
  requirePositiveInteger(artifact.height, "artifact height");
  const url = requireString(artifact.url, "artifact url");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail("Invalid artifact url.");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.origin !== PARK_COMFY_R3_ARTIFACT_ORIGIN ||
    !parsed.pathname.startsWith("/artifacts/")
  ) {
    fail("Artifact url is not the controlled HTTPS fixture origin.");
  }
  return {
    sha256,
    bytes,
    mime: PARK_COMFY_R3_ARTIFACT_MIME,
    urlOrigin: parsed.origin,
  };
}

/**
 * Validate the frozen R3 HTTP contract. Every route, body key and response key
 * is taken from the fixture; the keyframe-only recipe and synthetic artifact
 * metadata are mandatory, so the candidate video/envelope model can never be
 * silently substituted.
 */
export function validateParkComfyR3Contract(raw: unknown): ParkComfyR3Contract {
  const contract = requireObject(raw, "park-comfy R3 fixture");
  exactKeys(contract, CONTRACT_KEYS, "park-comfy R3 fixture");
  if (contract.serviceNamespace !== PARK_COMFY_R3_NAMESPACE) {
    fail("Unsupported R3 service namespace.");
  }
  const statusText = requireString(contract.status, "R3 fixture status");
  if (!statusText.toLowerCase().includes("fixture")) {
    fail("The R3 fixture must declare its fixture-only status.");
  }

  const auth = requireObject(contract.auth, "R3 fixture auth");
  rejectUnknown(
    auth,
    ["header", "fixtureHeader", "principal", "semantics"],
    "R3 fixture auth",
  );
  const fixtureHeader = requireString(auth.fixtureHeader, "fixture auth header");
  if (!/^Authorization: Bearer [A-Za-z0-9._:-]+$/.test(fixtureHeader)) {
    fail("Invalid fixture synthetic authorization header.");
  }
  const principal = requireString(auth.principal, "fixture principal");
  if (!principal.toLowerCase().includes("fixture")) {
    fail("The fixture principal must be clearly synthetic.");
  }
  requireStringArray(auth.semantics, "fixture auth semantics");

  const endpoints = requireObject(contract.endpoints, "R3 fixture endpoints");
  rejectUnknown(
    endpoints,
    ["prepareContext", "createJob", "queryJob", "cancelJob", "artifact"],
    "R3 fixture endpoints",
  );

  const prepare = requireObject(
    endpoints.prepareContext,
    "prepareContext endpoint",
  );
  rejectUnknown(
    prepare,
    ["method", "path", "body", "bodyIsExact", "response", "notes"],
    "prepareContext endpoint",
  );
  method(prepare.method, "POST", "prepareContext");
  if (prepare.path !== "/v1/drama/contexts") {
    fail("Invalid prepareContext path.");
  }
  const prepareBody = requireObject(prepare.body, "prepareContext body");
  exactKeys(
    prepareBody,
    ["registrationId", "sourceContextId"],
    "prepareContext body",
  );
  requireString(prepare.bodyIsExact, "prepareContext exactness note");
  const prepareResponse = requireObject(
    prepare.response,
    "prepareContext response",
  );
  exactKeys(
    prepareResponse,
    ["contextId", "expiresAt", "snapshotHash", "allowedOperations"],
    "prepareContext response",
  );
  if (
    typeof prepareResponse.contextId !== "string" ||
    !CONTEXT_ID.test(prepareResponse.contextId)
  ) {
    fail("Invalid prepareContext contextId.");
  }
  requirePositiveInteger(prepareResponse.expiresAt, "prepareContext expiresAt");
  const prepareSnapshotHash = requireSha256(
    prepareResponse.snapshotHash,
    "prepareContext snapshotHash",
  );
  const allowedOperations = requireStringArray(
    prepareResponse.allowedOperations,
    "prepareContext allowedOperations",
  );
  if (
    allowedOperations.length !== 1 ||
    allowedOperations[0] !== PARK_COMFY_R3_OPERATION
  ) {
    fail("The frozen R3 recipe is keyframe-only.");
  }

  const create = requireObject(endpoints.createJob, "createJob endpoint");
  rejectUnknown(
    create,
    ["method", "path", "body", "responseExample"],
    "createJob endpoint",
  );
  method(create.method, "POST", "createJob");
  if (create.path !== "/v1/drama/jobs") fail("Invalid createJob path.");
  const createBody = requireObject(create.body, "createJob body");
  exactKeys(createBody, ["contextId", "requestId", "operation"], "createJob body");
  const createResponse = validateStatusExample(
    create.responseExample,
    "createJob response",
  );
  const requestExample = requireBoundedId(
    createResponse.requestId,
    "createJob requestId",
  );
  const jobId = requireBoundedId(createResponse.jobId, "createJob jobId");
  const inputHash = requireSha256(createResponse.inputHash, "createJob inputHash");

  const query = requireObject(endpoints.queryJob, "queryJob endpoint");
  rejectUnknown(
    query,
    ["method", "path", "responseExample"],
    "queryJob endpoint",
  );
  method(query.method, "GET", "queryJob");
  const queryRoute = parseRequestRoute(query.path, "query");
  if (queryRoute.requestExample !== requestExample) {
    fail("queryJob request example does not match createJob.");
  }
  const queryResponse = validateStatusExample(
    query.responseExample,
    "queryJob response",
  );
  if (queryResponse.requestId !== requestExample) {
    fail("queryJob response requestId does not match the route example.");
  }

  const cancel = requireObject(endpoints.cancelJob, "cancelJob endpoint");
  rejectUnknown(
    cancel,
    ["method", "path", "body", "mapping", "responseExample"],
    "cancelJob endpoint",
  );
  method(cancel.method, "POST", "cancelJob");
  const cancelRoute = parseRequestRoute(cancel.path, "cancel");
  if (cancelRoute.requestExample !== requestExample) {
    fail("cancelJob request example does not match createJob.");
  }
  const cancelBody = requireObject(cancel.body, "cancelJob body");
  exactKeys(cancelBody, ["contextId", "requestId"], "cancelJob body");
  requireString(cancel.mapping, "cancelJob mapping");
  const cancelResponse = validateStatusExample(
    cancel.responseExample,
    "cancelJob response",
    ["cancelRequestId", "cancelOutcome"],
  );
  rejectUnknown(
    cancelResponse,
    [...STATUS_BASE_KEYS, ...STATUS_OPTIONAL_KEYS, "cancelRequestId", "cancelOutcome"],
    "cancelJob response",
  );
  requireBoundedId(cancelResponse.cancelRequestId, "cancelJob cancelRequestId");
  if (
    typeof cancelResponse.cancelOutcome !== "string" ||
    !CANCEL_OUTCOMES.has(cancelResponse.cancelOutcome)
  ) {
    fail("Invalid cancelJob cancelOutcome.");
  }

  const artifact = requireObject(endpoints.artifact, "artifact endpoint");
  rejectUnknown(
    artifact,
    ["method", "path", "responseExample", "notes"],
    "artifact endpoint",
  );
  method(artifact.method, "GET", "artifact");
  const artifactRoute = parseRequestRoute(artifact.path, "artifact");
  if (artifactRoute.requestExample !== requestExample) {
    fail("artifact request example does not match createJob.");
  }
  const artifactExample = validateArtifactExample(
    artifact.responseExample,
    inputHash,
    jobId,
  );

  const errorEnvelope = requireObject(contract.errorEnvelope, "error envelope");
  exactKeys(errorEnvelope, ["error"], "error envelope");
  const error = requireObject(errorEnvelope.error, "error envelope body");
  exactKeys(error, ["code", "message"], "error envelope body");
  requireString(error.code, "error envelope code");
  requireString(error.message, "error envelope message");

  requireStringArray(contract.strictExpiry, "strict expiry rules");
  const secondResolve = requireObject(contract.secondResolve, "second resolve");
  exactKeys(secondResolve, ["rule", "changedResult"], "second resolve");
  const secondResolveRule = requireString(secondResolve.rule, "second resolve rule");
  const secondResolveResult = requireString(
    secondResolve.changedResult,
    "second resolve result",
  );
  if (!secondResolveRule.includes("schemaVersion 2")) {
    fail("The R3 second-resolve rule must rebuild the schemaVersion 2 package.");
  }
  if (
    !secondResolveResult.includes("409") ||
    !secondResolveResult.toLowerCase().includes("zero enqueue")
  ) {
    fail("The R3 second-resolve result must be a zero-enqueue 409.");
  }

  const canonical = requireObject(
    contract.canonicalSnapshotExample,
    "canonical snapshot example",
  );
  rejectUnknown(
    canonical,
    ["canonicalization", "snapshotHash", "snapshot", "inputHash", "packageShape"],
    "canonical snapshot example",
  );
  requireString(canonical.canonicalization, "canonicalization note");
  const snapshotHash = requireSha256(
    canonical.snapshotHash,
    "canonical snapshotHash",
  );
  if (snapshotHash !== prepareSnapshotHash) {
    fail("prepareContext snapshotHash does not match the canonical snapshot.");
  }
  const canonicalInputHash = requireSha256(
    canonical.inputHash,
    "canonical inputHash",
  );
  if (canonicalInputHash !== inputHash) {
    fail("canonical inputHash does not match createJob.");
  }
  const packageShape = requireString(canonical.packageShape, "package shape");
  if (!packageShape.includes("schemaVersion=2")) {
    fail("The R3 fixture must build a schemaVersion 2 package.");
  }
  const snapshot = requireObject(canonical.snapshot, "canonical snapshot");
  if (snapshot.namespace !== PARK_COMFY_R3_NAMESPACE) {
    fail("Canonical snapshot namespace mismatch.");
  }
  const snapshotOperations = requireStringArray(
    snapshot.allowedOperations,
    "canonical snapshot allowedOperations",
  );
  if (
    snapshotOperations.length !== 1 ||
    snapshotOperations[0] !== PARK_COMFY_R3_OPERATION
  ) {
    fail("Canonical snapshot must be keyframe-only.");
  }
  const recipe = requireObject(snapshot.recipe, "canonical snapshot recipe");
  requireBoundedId(recipe.id, "canonical snapshot recipe id");
  requireBoundedId(recipe.version, "canonical snapshot recipe version");
  const modelHashes = requireObject(
    recipe.modelHashes,
    "canonical snapshot recipe model hashes",
  );
  for (const [name, hash] of Object.entries(modelHashes)) {
    requireBoundedId(name, "canonical snapshot model name");
    requireSha256(hash, "canonical snapshot model hash");
  }

  const fakeQueue = requireObject(
    contract.fakeQueueEvidence,
    "fake queue evidence",
  );
  rejectUnknown(
    fakeQueue,
    ["transport", "finishStatus", "jobId", "artifactUrl", "honesty"],
    "fake queue evidence",
  );
  requireString(fakeQueue.transport, "fake queue transport");
  const finishStatus = requireString(
    fakeQueue.finishStatus,
    "fake queue finish status",
  );
  if (
    !/^(queued|running|succeeded)\b/.test(finishStatus) ||
    !finishStatus.includes("--finish-status")
  ) {
    fail("Invalid fake queue finish status.");
  }
  if (fakeQueue.jobId !== jobId) fail("Fake queue jobId mismatch.");
  const artifactUrl = requireString(fakeQueue.artifactUrl, "fake queue artifact url");
  const artifactResponse = requireObject(
    artifact.responseExample,
    "artifact response",
  );
  const artifactMeta = requireObject(
    artifactResponse.artifact,
    "artifact metadata",
  );
  if (artifactUrl !== artifactMeta.url) {
    fail("Fake queue artifact url does not match the artifact metadata.");
  }
  requireString(fakeQueue.honesty, "fake queue honesty note");

  const normalized: ParkComfyR3Contract = Object.freeze({
    namespace: PARK_COMFY_R3_NAMESPACE,
    operation: PARK_COMFY_R3_OPERATION,
    fixtureOnly: true,
    routes: Object.freeze({
      prepare: Object.freeze({ method: "POST", pathTemplate: "/v1/drama/contexts" }),
      create: Object.freeze({ method: "POST", pathTemplate: "/v1/drama/jobs" }),
      query: Object.freeze({
        method: "GET",
        pathTemplate: queryRoute.pathTemplate,
        contextQueryParam: "contextId",
      }),
      cancel: Object.freeze({
        method: "POST",
        pathTemplate: cancelRoute.pathTemplate,
      }),
      artifact: Object.freeze({
        method: "GET",
        pathTemplate: artifactRoute.pathTemplate,
        contextQueryParam: "contextId",
      }),
    }),
    bodies: Object.freeze({
      prepare: Object.freeze(["registrationId", "sourceContextId"]),
      create: Object.freeze(["contextId", "operation", "requestId"]),
      cancel: Object.freeze(["contextId", "requestId"]),
    }),
    artifactExample,
    canonicalSnapshot: snapshot,
    canonicalSnapshotHash: snapshotHash,
    canonicalInputHash: canonicalInputHash,
  });
  VALIDATED_CONTRACTS.add(normalized);
  return normalized;
}

/**
 * Load the frozen R3 contract from an explicit server-only file. The expected
 * SHA-256 is the frozen package hash by default; there is no default file path
 * and no candidate-fixture fallback.
 */
export async function loadParkComfyR3ContractFile(
  filePath: unknown,
  expectedSha256: string | null = PARK_COMFY_R3_CONTRACT_SHA256,
): Promise<ParkComfyR3FrozenFixture> {
  if (
    typeof filePath !== "string" ||
    !filePath.trim() ||
    filePath.includes("\0")
  ) {
    throw new ParkComfyError("fixture_missing");
  }
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    throw new ParkComfyError("fixture_missing");
  }
  const actualSha256 = createHash("sha256").update(text, "utf8").digest("hex");
  if (expectedSha256 !== null) {
    if (
      typeof expectedSha256 !== "string" ||
      !SHA256_HEX.test(expectedSha256)
    ) {
      throw new ParkComfyError("fixture_invalid");
    }
    if (actualSha256 !== expectedSha256.toLowerCase()) {
      throw new ParkComfyError("fixture_hash_mismatch", {
        message:
          "The park-comfy R3 fixture does not match the frozen package hash.",
      });
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ParkComfyError("fixture_invalid");
  }
  return Object.freeze({
    contract: validateParkComfyR3Contract(raw),
    contractSha256: actualSha256,
  });
}
