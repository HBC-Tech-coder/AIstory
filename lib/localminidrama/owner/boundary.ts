import "server-only";

import { requireUser, type RequiredUser } from "@/lib/supabase/guard";

import { LocalMiniDramaOwnerError } from "./errors";
import {
  localMiniDramaOwnerIdentity,
  type LocalMiniDramaOwnerIdentity,
} from "./identity";
import {
  isLocalMiniDramaProjectId,
  getLocalMiniDramaOwnerRegistry,
  type LocalMiniDramaOwnerBinding,
  type LocalMiniDramaOwnerRegistry,
} from "./registry";
import { isLocalMiniDramaWorkspaceRequest, LOCAL_WORKSPACE_OWNER_KEY } from "./localWorkspace";

/**
 * Reusable authenticated owner boundary for numeric LocalMiniDrama project ids.
 *
 * Authenticated requests use the existing verified `requireUser()` session and
 * the exact `deriveStudioOwnerKey` derivation. An explicitly enabled development
 * loopback workspace has a separate shared identity; it never claims a human
 * reviewer. The project id is never
 * taken from a title, the online Studio string id, a first access or a browser
 * actor. A wrong owner and an unknown/unbound project return the same 404.
 */

export type LocalMiniDramaRequireUser = () => Promise<RequiredUser | Response>;

export type LocalMiniDramaOwnerBoundaryDependencies = Readonly<{
  requireUser?: LocalMiniDramaRequireUser;
  registry?: LocalMiniDramaOwnerRegistry;
}>;

export type LocalMiniDramaOwnerGrant = Readonly<{
  authType: LocalMiniDramaOwnerIdentity["authType"];
  ownerKey: string;
  reviewerSubject: string;
}>;

function unauthorized(): never {
  throw new LocalMiniDramaOwnerError("unauthorized");
}

function notFound(): never {
  throw new LocalMiniDramaOwnerError("not_found");
}

async function resolveIdentity(
  dependencies: LocalMiniDramaOwnerBoundaryDependencies,
  request?: Request,
): Promise<LocalMiniDramaOwnerIdentity> {
  if (!dependencies.requireUser && request && isLocalMiniDramaWorkspaceRequest(request)) {
    return Object.freeze({ authType: "local_workspace", ownerKey: LOCAL_WORKSPACE_OWNER_KEY,
      reviewerSubject: "local-workspace:loopback-shared-v1" });
  }
  const read = dependencies.requireUser ?? requireUser;
  const auth = await read();
  if (auth instanceof Response) unauthorized();
  const identity = localMiniDramaOwnerIdentity(auth);
  if (identity === null) unauthorized();
  return identity;
}

/**
 * Eligible-user-only boundary. It performs no registry read and no mutation;
 * use it for mutation-free capability/page reads that have no project scope.
 */
export async function requireEligibleLocalMiniDramaUser(
  dependencies: LocalMiniDramaOwnerBoundaryDependencies = {},
  request?: Request,
): Promise<LocalMiniDramaOwnerIdentity> {
  return resolveIdentity(dependencies, request);
}

/**
 * Exact-owner assertion for an already-resolved eligible identity. Routes that
 * must first resolve a run's project id use this so one request performs one
 * fresh `requireUser()` read and then one exact registry check.
 */
export async function assertLocalMiniDramaProjectOwner(
  identity: LocalMiniDramaOwnerIdentity,
  projectId: unknown,
  registry: LocalMiniDramaOwnerRegistry,
): Promise<LocalMiniDramaOwnerGrant> {
  if (!isLocalMiniDramaProjectId(projectId)) {
    throw new LocalMiniDramaOwnerError("invalid_request");
  }
  if (identity.authType === "local_workspace") {
    return Object.freeze({ authType: identity.authType, ownerKey: identity.ownerKey,
      reviewerSubject: identity.reviewerSubject });
  }
  let binding: LocalMiniDramaOwnerBinding | undefined;
  try {
    binding = await registry.findByProjectId(projectId);
  } catch (error) {
    if (error instanceof LocalMiniDramaOwnerError) throw error;
    throw new LocalMiniDramaOwnerError("owner_registry_unavailable");
  }
  // A wrong owner and an unknown/unbound project are indistinguishable.
  if (binding === undefined || binding.ownerKey !== identity.ownerKey) {
    notFound();
  }
  return Object.freeze({
    authType: identity.authType,
    ownerKey: identity.ownerKey,
    reviewerSubject: identity.reviewerSubject,
  });
}

/**
 * Fresh authenticated exact-owner boundary. The registry is always read in this
 * request; there is no cache that can grant stale access after an auth change.
 */
export async function requireLocalMiniDramaProjectOwner(
  request: Request,
  projectId: unknown,
  dependencies: LocalMiniDramaOwnerBoundaryDependencies = {},
): Promise<LocalMiniDramaOwnerGrant> {
  const identity = await resolveIdentity(dependencies, request);
  const registry = dependencies.registry ?? getLocalMiniDramaOwnerRegistry();
  return assertLocalMiniDramaProjectOwner(identity, projectId, registry);
}

export const LOCAL_MINIDRAMA_REVIEWER_ISSUER = "urn:aistory:reviewer:v1" as const;

export type LocalMiniDramaReviewerIdentity = Readonly<{
  issuer: typeof LOCAL_MINIDRAMA_REVIEWER_ISSUER;
  subject: string;
}>;

/**
 * Server-only reviewer projection for the not-yet-frozen factory review relay.
 *
 * It can construct the agreed `{ issuer, subject }` only after a fresh eligible
 * auth read plus the exact numeric project owner check. It is not a browser
 * DTO and it does not call any factory review route.
 */
export async function requireLocalMiniDramaReviewer(
  request: Request,
  projectId: unknown,
  dependencies: LocalMiniDramaOwnerBoundaryDependencies = {},
): Promise<LocalMiniDramaReviewerIdentity> {
  // The shared local workspace is intentionally not a human review
  // attestation. Review relay still needs a fresh authenticated principal and
  // the original exact project binding.
  const grant = await requireLocalMiniDramaProjectOwner(
    request,
    projectId,
    { ...dependencies, requireUser: dependencies.requireUser ?? requireUser },
  );
  return Object.freeze({
    issuer: LOCAL_MINIDRAMA_REVIEWER_ISSUER,
    subject: grant.reviewerSubject,
  });
}
