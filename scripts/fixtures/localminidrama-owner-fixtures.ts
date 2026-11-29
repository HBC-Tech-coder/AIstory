/**
 * Synthetic authenticated fixtures for the LocalMiniDrama owner slice.
 *
 * These are NOT real IdP assertions, real accounts, human approval or a
 * deployment receipt. They exist only to drive the verified-session shapes that
 * `requireUser()` returns in production.
 */
import { createHash, randomBytes } from "node:crypto";

import type { RequiredUser } from "../../lib/supabase/guard";
import {
  localMiniDramaOwnerIdentity,
  type LocalMiniDramaOwnerIdentity,
} from "../../lib/localminidrama/owner/identity";
import {
  FileLocalMiniDramaOwnerRegistry,
  type LocalMiniDramaOwnerRegistry,
} from "../../lib/localminidrama/owner/registry";

export const SYNTHETIC_PHONE_USER_ID =
  "3f0a2a5e-7c41-4d6b-9a1e-2b8c4d6e8f01" as const;

export function syntheticHash(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

export function syntheticPhoneAuth(): RequiredUser {
  return { userId: SYNTHETIC_PHONE_USER_ID, authType: "phone" };
}

export function syntheticAiUserAuth(seed = "synthetic-aiuser"): RequiredUser {
  const principalKey = syntheticHash(seed);
  return {
    userId: `aiuser:${principalKey}`,
    authType: "aiuser",
    aiuser: { principalKey } as never,
  };
}

export function syntheticPassportAuth(
  seed = "synthetic-passport",
): RequiredUser {
  const principalKey = syntheticHash(seed);
  return {
    userId: `passport_v4:${principalKey}`,
    authType: "passport_v4",
    passport: { principalKey } as never,
  };
}

export function syntheticAnonymousAuth(): RequiredUser {
  return { userId: "anonymous", authType: "anonymous" };
}

export function syntheticSupabaseAuth(): RequiredUser {
  return { userId: "legacy-supabase-subject", authType: "supabase" };
}

export function requireSyntheticIdentity(
  auth: RequiredUser,
): LocalMiniDramaOwnerIdentity {
  const identity = localMiniDramaOwnerIdentity(auth);
  if (identity === null) throw new Error("synthetic fixture identity is not eligible");
  return identity;
}

export type SyntheticOwnerFixture = Readonly<{
  auth: RequiredUser;
  identity: LocalMiniDramaOwnerIdentity;
  registry: LocalMiniDramaOwnerRegistry;
  file: string;
}>;

export async function createSyntheticOwnerFixture(input: {
  file: string;
  auth?: RequiredUser;
  projectIds?: readonly number[];
}): Promise<SyntheticOwnerFixture> {
  const auth = input.auth ?? syntheticPhoneAuth();
  const identity = requireSyntheticIdentity(auth);
  const registry = new FileLocalMiniDramaOwnerRegistry(input.file);
  await registry.ensureReady();
  for (const projectId of input.projectIds ?? []) {
    await registry.bindCreatedProject({
      projectId,
      ownerKey: identity.ownerKey,
      requestId: `synthetic-bind-${projectId}-${randomBytes(4).toString("hex")}`,
      creationFingerprint: syntheticHash(`synthetic-draft-${projectId}`),
      createdAt: new Date().toISOString(),
    });
  }
  return { auth, identity, registry, file: input.file };
}

export function syntheticRequireUser(auth: RequiredUser) {
  return async () => auth;
}

export function syntheticRejectingRequireUser(status = 401) {
  return async () => Response.json({ error: "Unauthorized" }, { status });
}
