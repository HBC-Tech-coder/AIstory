import "server-only";

import { createHash } from "node:crypto";

import { deriveStudioOwnerKey } from "@/lib/creator-studio/online/service";
import type { RequiredUser } from "@/lib/supabase/guard";

/**
 * Verified LocalMiniDrama owner identity.
 *
 * The owner key is exactly `deriveStudioOwnerKey({ authType, userId })`, so
 * LocalMiniDrama numeric drama ids share the already-deployed Studio owner
 * namespace without inventing an id mapping. The reviewer subject is a
 * separate, server-only projection: a provider-prefixed stable subject, never
 * a raw IdP sub, nickname, phone number, cookie, browser actor or admin id.
 *
 * Only verified `phone`, `aiuser` and `passport_v4` sessions are eligible.
 * `anonymous` and legacy `supabase` are explicitly excluded.
 */
export const LOCAL_MINIDRAMA_ELIGIBLE_AUTH_TYPES = [
  "phone",
  "aiuser",
  "passport_v4",
] as const;

export type LocalMiniDramaEligibleAuthType =
  (typeof LOCAL_MINIDRAMA_ELIGIBLE_AUTH_TYPES)[number];

export type LocalMiniDramaOwnerIdentity = Readonly<{
  authType: LocalMiniDramaEligibleAuthType | "local_workspace";
  ownerKey: string;
  reviewerSubject: string;
}>;

const HEX64 = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

function isEligibleAuthType(
  value: unknown,
): value is LocalMiniDramaEligibleAuthType {
  return (
    typeof value === "string" &&
    (LOCAL_MINIDRAMA_ELIGIBLE_AUTH_TYPES as readonly string[]).includes(value)
  );
}

function isBoundedSubject(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    !CONTROL.test(value) &&
    value !== "anonymous"
  );
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

/** Stable, provider-prefixed reviewer subject projected from verified auth. */
function reviewerSubjectFor(auth: RequiredUser): string | null {
  if (auth.authType === "phone") {
    return isBoundedSubject(auth.userId) ? `phone:${auth.userId}` : null;
  }
  if (auth.authType === "aiuser") {
    const principalKey = auth.aiuser?.principalKey;
    if (!isHex64(principalKey)) return null;
    if (auth.userId !== `aiuser:${principalKey}`) return null;
    return `aiuser:${principalKey}`;
  }
  if (auth.authType === "passport_v4") {
    const principalKey = auth.passport?.principalKey;
    if (!isHex64(principalKey)) return null;
    if (auth.userId !== `passport_v4:${principalKey}`) return null;
    return `passport_v4:${principalKey}`;
  }
  return null;
}

/**
 * Derive the owner/reviewer projection for an already-verified session, or
 * `null` when the session type is not eligible. Never throws for a rejected
 * identity type; the HTTP boundary converts `null` to a generic 401.
 */
export function localMiniDramaOwnerIdentity(
  auth: RequiredUser | null | undefined,
): LocalMiniDramaOwnerIdentity | null {
  if (!auth || !isEligibleAuthType(auth.authType)) return null;
  if (typeof auth.userId !== "string" || auth.userId.length === 0) return null;
  const reviewerSubject = reviewerSubjectFor(auth);
  if (reviewerSubject === null) return null;
  let ownerKey: string;
  try {
    ownerKey = deriveStudioOwnerKey({
      authType: auth.authType,
      userId: auth.userId,
    });
  } catch {
    return null;
  }
  if (!HEX64.test(ownerKey)) return null;
  return Object.freeze({ authType: auth.authType, ownerKey, reviewerSubject });
}

/** Server-only digest helper for creation evidence and replay fingerprints. */
export function sha256LocalMiniDramaValue(value: unknown): string {
  return createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
}
