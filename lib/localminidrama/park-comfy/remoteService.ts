import "server-only";

import path from "node:path";
import { readFile } from "node:fs/promises";

import { LocalDramaImportError } from "./localDramaImport/errors";
import {
  createLocalDramaImportHttpClient,
  type LocalDramaImportFetch,
  type LocalDramaImportPort,
} from "./localDramaImport";
import {
  createLocalDramaR1HttpClient,
  type LocalDramaR1Fetch,
  type LocalDramaR1Port,
} from "./localDramaR1";
import { LocalMiniDramaParkComfyError } from "./errors";
import { isBoundedId } from "./identity";
import {
  createParkComfyImportPerShotBindingResolver,
  createParkComfySnapshotComposeVerifier,
  createBlockedParkComfyHumanApprovalIssuer,
  deriveParkComfyComposeRegistrationId,
  type ParkComfyHumanApprovalIssuer,
  type ParkComfySnapshotComposeVerifier,
} from "./importBindings";
import {
  createParkComfyTrustedImportCoordinator,
  type ParkComfyTrustedImportCoordinator,
} from "./importCoordinator";
import type { ParkComfyImportJournal } from "./importJournal";
import type {
  ParkComfyArtifactAdopter,
  ParkComfyCapabilityProvider,
  ParkComfyComposeInputVerifier,
  ParkComfyPerShotBindingResolver,
  ParkComfyProjectAuthority,
} from "./ports";
import { capabilityPart } from "./ports";
import type { ParkComfyRunRepository } from "./repository";
import type { ParkComfyReviewCoordinator } from "./reviewCoordinator";
import { LocalMiniDramaParkComfyService } from "./service";
import {
  parkComfyTrustedImportBlockers,
  type ParkComfyImportProjection,
  type ParkComfyTrustedImportRequest,
} from "./trustedImport";
import type {
  ParkComfyCapabilityPart,
  ParkComfyRecipeBinding,
  ParkComfySourceBinding,
} from "./types";

const TOKEN_ENV = /^[A-Za-z_][A-Za-z0-9_]{2,127}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export type ParkComfyRemoteProjectMapping = {
  readonly externalProjectId: string;
  /** Existing AIstory Park project id. Never created here. */
  readonly projectId: number;
  /** Existing Park service member used for the owner/creator ACL. */
  readonly serviceMemberId: string;
  readonly mappingRevision: number;
  /** Existing host Domain project id. Never created here. */
  readonly hostProjectId: string;
};

export type ParkComfyRemoteOperatorConfig = {
  readonly schemaVersion: 1 | 2;
  readonly endpoint: string;
  /** Server-only environment variable name holding the Bearer token. */
  readonly tokenEnv: string;
  /**
   * Explicit recipe; nonempty factory model hashes are rejected, not dropped.
   * Schema 2 may omit it, which yields the explicit unavailable recipe so
   * generation stays blocked while provisioning/import/review may be prepared.
   */
  readonly recipe: ParkComfyRecipeBinding;
  /**
   * Schema 1 static per-project mapping (authoritative, including disabled).
   * Schema 2 may omit it when provisioning is explicitly selected.
   */
  readonly projectMapping?: ParkComfyRemoteProjectMapping;
  /** Schema 2 explicit dynamic provisioning selection. Never implied. */
  readonly projectProvisioning?: ParkComfyRemoteProjectProvisioning;
  readonly importJournalFile?: string;
};

export type ParkComfyRemoteProjectProvisioning = Readonly<{
  enabled: true;
}>;

/** Explicit unavailable recipe; never a purchased workflow claim. */
const UNAVAILABLE_RECIPE: ParkComfyRecipeBinding = Object.freeze({
  id: "unavailable",
  version: "unavailable",
  available: false,
});

function invalidConfig(message: string): never {
  throw new LocalMiniDramaParkComfyError("invalid_request", { message });
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalidConfig(`Unknown field in ${label}.`);
  }
  for (const key of required) {
    if (!(key in value)) invalidConfig(`Missing field in ${label}.`);
  }
}

function boundedString(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 200 ||
    CONTROL.test(value)
  ) {
    invalidConfig(`Invalid ${label}.`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    invalidConfig(`Invalid ${label}.`);
  }
  return value;
}

function isLoopbackOrigin(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    return false;
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return ["127.0.0.1", "::1", "0:0:0:0:0:0:0:1", "localhost"].includes(hostname);
}

function parseRecipe(raw: unknown): ParkComfyRecipeBinding {
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    Object.getPrototypeOf(raw) !== Object.prototype
  ) {
    invalidConfig("The operator recipe is invalid.");
  }
  const record = raw as Record<string, unknown>;
  exactKeys(record, ["id", "version", "available"], ["modelHashes"], "recipe");
  const id = boundedString(record.id, "recipe id");
  const version = boundedString(record.version, "recipe version");
  if (typeof record.available !== "boolean") {
    invalidConfig("The operator recipe availability must be explicit.");
  }
  if ("modelHashes" in record) {
    const hashes = record.modelHashes;
    if (
      typeof hashes !== "object" ||
      hashes === null ||
      Array.isArray(hashes) ||
      Object.getPrototypeOf(hashes) !== Object.prototype
    ) {
      invalidConfig("The operator recipe modelHashes must be an object.");
    }
    if (Object.keys(hashes as Record<string, unknown>).length > 0) {
      invalidConfig(
        "Nonempty recipe modelHashes cannot be verified and are never silently dropped.",
      );
    }
  }
  return Object.freeze({ id, version, available: record.available });
}

function parseProjectMapping(raw: unknown): ParkComfyRemoteProjectMapping {
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    Object.getPrototypeOf(raw) !== Object.prototype
  ) {
    invalidConfig("The operator project mapping is invalid.");
  }
  const record = raw as Record<string, unknown>;
  exactKeys(
    record,
    [
      "externalProjectId",
      "projectId",
      "serviceMemberId",
      "mappingRevision",
      "hostProjectId",
    ],
    [],
    "projectMapping",
  );
  const externalProjectId = boundedString(
    record.externalProjectId,
    "external project id",
  );
  if (!isBoundedId(externalProjectId)) {
    invalidConfig("The operator external project id is invalid.");
  }
  const hostProjectId = boundedString(record.hostProjectId, "host project id");
  if (!isBoundedId(hostProjectId)) {
    invalidConfig("The operator host project id is invalid.");
  }
  const serviceMemberId = boundedString(
    record.serviceMemberId,
    "service member id",
  );
  if (!isBoundedId(serviceMemberId)) {
    invalidConfig("The operator service member id is invalid.");
  }
  return Object.freeze({
    externalProjectId,
    projectId: positiveInteger(record.projectId, "project id"),
    serviceMemberId,
    mappingRevision: positiveInteger(
      record.mappingRevision,
      "mapping revision",
    ),
    hostProjectId,
  });
}

/**
 * Strict server-only operator configuration parser. No endpoint, token, recipe
 * or project mapping is ever read from browser input.
 *
 * Schema 1 is unchanged: `recipe` and the static `projectMapping` are required.
 * Schema 2 may explicitly select `projectProvisioning` and omit the static
 * mapping; an omitted recipe becomes the explicit unavailable recipe.
 */
export function parseParkComfyRemoteOperatorConfig(
  raw: unknown,
): ParkComfyRemoteOperatorConfig {
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    Object.getPrototypeOf(raw) !== Object.prototype
  ) {
    invalidConfig("The operator config must be a JSON object.");
  }
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion === 1) {
    exactKeys(
      record,
      ["schemaVersion", "endpoint", "tokenEnv", "recipe", "projectMapping"],
      ["importJournalFile"],
      "operator config",
    );
  } else if (record.schemaVersion === 2) {
    exactKeys(
      record,
      ["schemaVersion", "endpoint", "tokenEnv"],
      [
        "recipe",
        "projectMapping",
        "projectProvisioning",
        "importJournalFile",
      ],
      "operator config",
    );
    if (
      record.projectMapping === undefined &&
      record.projectProvisioning === undefined
    ) {
      invalidConfig(
        "Schema 2 requires an explicit static project mapping or explicit project provisioning.",
      );
    }
  } else {
    invalidConfig("Unsupported operator config schema version.");
  }
  if (
    typeof record.endpoint !== "string" ||
    !isLoopbackOrigin(record.endpoint)
  ) {
    invalidConfig("The operator endpoint must be an explicit loopback origin.");
  }
  if (
    typeof record.tokenEnv !== "string" ||
    !TOKEN_ENV.test(record.tokenEnv)
  ) {
    invalidConfig("The operator token environment reference is invalid.");
  }
  let importJournalFile: string | undefined;
  if (record.importJournalFile !== undefined) {
    if (
      typeof record.importJournalFile !== "string" ||
      !path.isAbsolute(record.importJournalFile)
    ) {
      invalidConfig("The operator import journal path must be absolute.");
    }
    importJournalFile = record.importJournalFile;
  }
  const projectProvisioning = parseProjectProvisioning(
    record.projectProvisioning,
  );
  const projectMapping =
    record.projectMapping === undefined
      ? undefined
      : parseProjectMapping(record.projectMapping);
  if (
    record.schemaVersion === 2 &&
    projectMapping === undefined &&
    projectProvisioning === undefined
  ) {
    invalidConfig(
      "Schema 2 requires an explicit static project mapping or explicit project provisioning.",
    );
  }
  return Object.freeze({
    schemaVersion: record.schemaVersion,
    endpoint: record.endpoint,
    tokenEnv: record.tokenEnv,
    recipe: record.recipe === undefined ? UNAVAILABLE_RECIPE : parseRecipe(record.recipe),
    ...(projectMapping === undefined ? {} : { projectMapping }),
    ...(projectProvisioning === undefined ? {} : { projectProvisioning }),
    ...(importJournalFile === undefined ? {} : { importJournalFile }),
  });
}

function parseProjectProvisioning(
  raw: unknown,
): ParkComfyRemoteProjectProvisioning | undefined {
  if (raw === undefined) return undefined;
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    Object.getPrototypeOf(raw) !== Object.prototype
  ) {
    invalidConfig("The operator project provisioning selection is invalid.");
  }
  exactKeys(raw as Record<string, unknown>, ["enabled"], [], "projectProvisioning");
  const record = raw as Record<string, unknown>;
  if (record.enabled !== true) {
    invalidConfig(
      "Project provisioning must be explicitly enabled or absent.",
    );
  }
  return Object.freeze({ enabled: true as const });
}

/** Load an explicitly supplied server-only operator config file. */
export async function loadParkComfyRemoteOperatorConfigFile(
  filePath: unknown,
): Promise<ParkComfyRemoteOperatorConfig> {
  if (
    typeof filePath !== "string" ||
    !filePath.trim() ||
    filePath.includes("\0") ||
    !path.isAbsolute(filePath)
  ) {
    throw new LocalMiniDramaParkComfyError("state_store_missing", {
      message: "The operator config path must be an explicit absolute server path.",
    });
  }
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    throw new LocalMiniDramaParkComfyError("state_store_unavailable", {
      message: "The operator config file is unavailable.",
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    invalidConfig("The operator config file is not valid JSON.");
  }
  return parseParkComfyRemoteOperatorConfig(parsed);
}

/**
 * Auth callback from a named server-only environment variable. The token is
 * read per request and never persisted in the parsed config.
 */
export function createParkComfyOperatorAuth(
  config: ParkComfyRemoteOperatorConfig,
  env: NodeJS.ProcessEnv = process.env,
): () => string {
  return () => {
    const token = env[config.tokenEnv];
    if (
      typeof token !== "string" ||
      token.length < 32 ||
      token.length > 512 ||
      CONTROL.test(token) ||
      /\s/.test(token)
    ) {
      throw new LocalDramaImportError("auth_invalid", {
        message: "The operator Bearer token reference is unavailable.",
      });
    }
    return token;
  };
}

export type ParkComfyTrustedImportSource = {
  load(): Promise<ParkComfyTrustedImportRequest>;
};

export type LocalMiniDramaParkComfyRemoteServiceOptions = {
  readonly repository: ParkComfyRunRepository;
  readonly authority: ParkComfyProjectAuthority;
  readonly config: ParkComfyRemoteOperatorConfig;
  /**
   * Explicit resolved mapping. Static operator config remains authoritative
   * whenever it exists; this seam is used only by the dynamic provisioning
   * path, which resolves the mapping from the frozen factory receipt.
   */
  readonly mapping?: ParkComfyRemoteProjectMapping;
  /** Explicit server-side scope check for the existing project/member ACL. */
  readonly verifyOperatorScope?: (
    mapping: ParkComfyRemoteProjectMapping,
  ) => Promise<void> | void;
  readonly auth?: () => string | Promise<string>;
  readonly importSource?: ParkComfyTrustedImportSource;
  /** Pre-resolved projection for a restart without another import POST/GET. */
  readonly projection?: ParkComfyImportProjection;
  readonly coordinator?: ParkComfyTrustedImportCoordinator;
  readonly journal?: ParkComfyImportJournal;
  readonly importPort?: LocalDramaImportPort;
  readonly r1Port?: LocalDramaR1Port;
  /** Server-only review coordinator whose admission gates a prepare attempt. */
  readonly reviewCoordinator?: ParkComfyReviewCoordinator;
  readonly artifactAdoption?: ParkComfyArtifactAdopter;
  readonly approvalIssuer?: ParkComfyHumanApprovalIssuer;
  /** Explicit test/diagnostic capability override; production leaves unset. */
  readonly capability?: ParkComfyCapabilityProvider;
  readonly fetchImpl?: LocalDramaR1Fetch & LocalDramaImportFetch;
  readonly now?: () => number;
};

export type LocalMiniDramaParkComfyRemoteWiring = {
  readonly service: LocalMiniDramaParkComfyService;
  readonly projection: ParkComfyImportProjection;
  readonly coordinator: ParkComfyTrustedImportCoordinator | undefined;
  readonly r1Port: LocalDramaR1Port | undefined;
  readonly importPort: LocalDramaImportPort;
  readonly composeVerifier: ParkComfySnapshotComposeVerifier | undefined;
  readonly approvalIssuer: ParkComfyHumanApprovalIssuer;
  readonly reviewCoordinator: ParkComfyReviewCoordinator | undefined;
};

function trustedImportPart(
  projection: ParkComfyImportProjection,
): ParkComfyCapabilityPart {
  return capabilityPart("blocked", [...parkComfyTrustedImportBlockers(projection)]);
}

/**
 * The trusted import (and its coordinator) must be scoped to the exact private
 * operator mapping. A different external project or host project is rejected
 * before any prepare/create/adoption request.
 */
function assertTrustedImportScope(input: {
  readonly externalProjectId: string;
  readonly hostProjectId: string;
  readonly mapping: ParkComfyRemoteProjectMapping;
  readonly label: "projection" | "coordinator";
}): void {
  if (input.hostProjectId !== input.mapping.hostProjectId) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: `The trusted import ${input.label} host project does not match the operator mapping.`,
    });
  }
  if (input.externalProjectId !== input.mapping.externalProjectId) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: `The trusted import ${input.label} external project does not match the operator mapping.`,
    });
  }
}

/**
 * Explicit DI builder for the existing service. It wires the actual r1 client,
 * import client, per-shot resolver, compose binding/verifier and recipe from
 * server-only operator configuration.
 *
 * `defaultService.ts` never calls this builder, so the production default stays
 * fail-closed. No endpoint, token, recipe or project mapping comes from
 * browser input or source constants.
 */
export async function createLocalMiniDramaParkComfyRemoteService(
  options: LocalMiniDramaParkComfyRemoteServiceOptions,
): Promise<LocalMiniDramaParkComfyRemoteWiring> {
  if (
    typeof options !== "object" ||
    options === null ||
    options.repository === undefined ||
    options.authority === undefined ||
    options.config === undefined
  ) {
    throw new LocalMiniDramaParkComfyError("internal_error");
  }
  const config = options.config;
  // Static config stays authoritative; a dynamic resolved mapping is only used
  // when the private config explicitly has no static mapping for the project.
  const mapping = config.projectMapping ?? options.mapping;
  if (mapping === undefined) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message: "No static operator project mapping and no provisioned mapping.",
    });
  }
  if (options.verifyOperatorScope !== undefined) {
    await options.verifyOperatorScope(mapping);
  }
  // A configured remote product operation must be able to reconcile its import
  // identity across a restart. The ephemeral in-memory journal is available only
  // through an explicit injection; the product path requires the absolute file.
  if (options.journal === undefined && config.importJournalFile === undefined) {
    throw new LocalMiniDramaParkComfyError("invalid_request", {
      message:
        "A configured remote product operation requires an absolute durable import journal file.",
    });
  }
  const auth = options.auth ?? createParkComfyOperatorAuth(config);
  const importPort =
    options.importPort ??
    createLocalDramaImportHttpClient({
      endpoint: config.endpoint,
      auth,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
  let coordinator = options.coordinator;
  let projection = options.projection;
  if (projection === undefined) {
    if (coordinator === undefined) {
      if (options.importSource === undefined) {
        throw new LocalMiniDramaParkComfyError("invalid_request", {
          message:
            "A trusted import source or a pre-resolved projection is required.",
        });
      }
      const request = await options.importSource.load();
      coordinator = createParkComfyTrustedImportCoordinator(request, {
        port: importPort,
        hostProjectId: mapping.hostProjectId,
        ...(options.journal === undefined ? {} : { journal: options.journal }),
        ...(config.importJournalFile === undefined
          ? {}
          : { journalFile: config.importJournalFile }),
        ...(options.now === undefined ? {} : { now: options.now }),
      });
    }
    // Reject a coordinator outside the private mapping before `ensure()` can
    // upload assets, create an import or adopt anything.
    assertTrustedImportScope({
      externalProjectId: coordinator.externalProjectId,
      hostProjectId: coordinator.hostProjectId,
      mapping: mapping,
      label: "coordinator",
    });
    projection = await coordinator.ensure();
  } else if (coordinator !== undefined) {
    assertTrustedImportScope({
      externalProjectId: coordinator.externalProjectId,
      hostProjectId: coordinator.hostProjectId,
      mapping: mapping,
      label: "coordinator",
    });
  }
  assertTrustedImportScope({
    externalProjectId: projection.externalProjectId,
    hostProjectId: projection.hostProjectId,
    mapping: mapping,
    label: "projection",
  });
  const approvalIssuer =
    options.approvalIssuer ?? createBlockedParkComfyHumanApprovalIssuer();
  const reviewCoordinator = options.reviewCoordinator;
  // The review admission provider is the *only* approval-shaped gate: `ready`
  // means "allowed to attempt a fresh host prepare", never "currently
  // approved". Without it the trusted-import capability stays blocked exactly
  // as before (needs_confirmation + missing relay).
  const importPart = () =>
    reviewCoordinator === undefined
      ? trustedImportPart(projection!)
      : reviewCoordinator.admissionPart();
  let service: LocalMiniDramaParkComfyService;
  let r1Port: LocalDramaR1Port | undefined;
  let composeVerifier: ParkComfySnapshotComposeVerifier | undefined;
  if (
    projection.status === "needs_confirmation" &&
    projection.productionId !== null &&
    projection.composeSourceContextId !== null
  ) {
    r1Port =
      options.r1Port ??
      createLocalDramaR1HttpClient({
        endpoint: config.endpoint,
        auth,
        ...(options.fetchImpl === undefined
          ? {}
          : { fetchImpl: options.fetchImpl }),
      });
    const source = {
      ensure: async () =>
        coordinator === undefined ? projection! : coordinator.ensure(),
    };
    const perShot: ParkComfyPerShotBindingResolver =
      createParkComfyImportPerShotBindingResolver({
        source,
        projectId: mapping.projectId,
        externalProjectId: mapping.externalProjectId,
        hostProjectId: mapping.hostProjectId,
      });
    composeVerifier = createParkComfySnapshotComposeVerifier({
      source,
      snapshots: importPort,
      projectId: mapping.projectId,
      externalProjectId: mapping.externalProjectId,
      hostProjectId: mapping.hostProjectId,
    });
    const composeVerifierPort: ParkComfyComposeInputVerifier = composeVerifier;
    const composeBinding: ParkComfySourceBinding = Object.freeze({
      registrationId: deriveParkComfyComposeRegistrationId({
        hostProjectId: projection.hostProjectId,
        runId: "lmrun_base",
        composeSourceContextId: projection.composeSourceContextId,
      }),
      sourceContextId: projection.composeSourceContextId,
      host: Object.freeze({
        hostProjectId: projection.hostProjectId,
        hostProductionId: projection.productionId,
        hostShotId: null,
      }),
    });
    service = new LocalMiniDramaParkComfyService({
      repository: options.repository,
      authority: options.authority,
      port: r1Port,
      recipe: config.recipe,
      bindings: { compose: composeBinding },
      perShotBindings: perShot,
      composeVerifier: composeVerifierPort,
      composeRegistrationId: (runId: string) =>
        deriveParkComfyComposeRegistrationId({
          hostProjectId: projection!.hostProjectId,
          runId,
          composeSourceContextId: projection!.composeSourceContextId!,
        }),
      ...(options.artifactAdoption === undefined
        ? {}
        : { artifactAdoption: options.artifactAdoption }),
      ...(options.capability === undefined
        ? {}
        : { capability: options.capability }),
      trustedImport: importPart,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  } else {
    service = new LocalMiniDramaParkComfyService({
      repository: options.repository,
      authority: options.authority,
      recipe: config.recipe,
      ...(options.artifactAdoption === undefined
        ? {}
        : { artifactAdoption: options.artifactAdoption }),
      ...(options.capability === undefined
        ? {}
        : { capability: options.capability }),
      trustedImport: importPart,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  }
  return Object.freeze({
    service,
    projection,
    coordinator,
    r1Port,
    importPort,
    composeVerifier,
    approvalIssuer,
    reviewCoordinator,
  });
}
