import "server-only";

import type { ProjectAsset } from "./types";

/**
 * Narrow provenance for a locally uploaded LocalMiniDrama reference image. It
 * binds exactly the donor storyboard identity, the donor snapshot revision and
 * the immutable supersession chain head (if any); it never asserts AI
 * generation, review or approval.
 */
export const LOCAL_REFERENCE_PROVENANCE_SOURCE =
  "aistory-local-user-reference" as const;

export type LocalReferenceProvenance = Readonly<{
  source: typeof LOCAL_REFERENCE_PROVENANCE_SOURCE;
  sourceShotId: string;
  donorSnapshotRevision: string;
  /**
   * The previous chain head this upload replaced, or `null` for the root.
   * Legacy records written before this field existed are read as `null`.
   */
  supersedesAssetId: string | null;
}>;

export function hasLocalReferenceProvenance(
  asset: Pick<ProjectAsset, "provenance">,
): boolean {
  return asset.provenance.source === LOCAL_REFERENCE_PROVENANCE_SOURCE;
}

function readSupersedesAssetId(asset: ProjectAsset): string | null {
  const value = (asset.provenance as { supersedesAssetId?: unknown })
    .supersedesAssetId;
  // Backward-compatible root: an older record without the field is only
  // accepted as an unambiguous chain root.
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0) return "invalid";
  return value;
}

export type LocalReferenceChain = Readonly<{
  ok: true;
  /** Exactly one valid chain head in the supplied same-scope asset list. */
  head: ProjectAsset;
}> | Readonly<{
  ok: false;
  reason:
    | "multiple_heads"
    | "cycle"
    | "dangling_supersession"
    | "invalid_provenance";
}>;

/**
 * Resolve the unique immutable chain head inside one exact project + shot +
 * donor revision scope. A fork (multiple heads), a cycle, a dangling or
 * cross-scope supersession, or an unusable legacy record fails closed.
 */
export function resolveLocalReferenceHead(
  scopeAssets: readonly ProjectAsset[],
): LocalReferenceChain {
  if (scopeAssets.length === 0) {
    return { ok: false, reason: "dangling_supersession" };
  }
  const byId = new Map<string, ProjectAsset>();
  for (const asset of scopeAssets) {
    if (byId.has(asset.id)) {
      return { ok: false, reason: "invalid_provenance" };
    }
    byId.set(asset.id, asset);
  }

  const supersededBy = new Set<string>();
  for (const asset of scopeAssets) {
    const supersedes = readSupersedesAssetId(asset);
    if (supersedes === "invalid") {
      return { ok: false, reason: "invalid_provenance" };
    }
    if (supersedes === null) continue;
    // The target must be a valid asset in this exact scope. A missing id is
    // dangling; an id outside the scope is a cross-scope supersession.
    if (!byId.has(supersedes)) {
      return { ok: false, reason: "dangling_supersession" };
    }
    // Two assets replacing the same head is already a fork.
    if (supersededBy.has(supersedes)) {
      return { ok: false, reason: "multiple_heads" };
    }
    supersededBy.add(supersedes);
  }

  // Cycle detection: every chain must terminate at a root.
  const state = new Map<string, "visiting" | "done">();
  for (const asset of scopeAssets) {
    let cursor: ProjectAsset | undefined = asset;
    const path: string[] = [];
    while (cursor !== undefined) {
      const cursorState = state.get(cursor.id);
      if (cursorState === "visiting") {
        return { ok: false, reason: "cycle" };
      }
      if (cursorState === "done") break;
      state.set(cursor.id, "visiting");
      path.push(cursor.id);
      const next = readSupersedesAssetId(cursor);
      cursor = next === null ? undefined : byId.get(next);
    }
    for (const id of path) state.set(id, "done");
  }

  const heads = scopeAssets.filter((asset) => !supersededBy.has(asset.id));
  if (heads.length === 0) {
    return { ok: false, reason: "cycle" };
  }
  if (heads.length > 1) {
    return { ok: false, reason: "multiple_heads" };
  }
  return { ok: true, head: heads[0]! };
}
