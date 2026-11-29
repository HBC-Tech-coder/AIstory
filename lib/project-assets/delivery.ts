/**
 * Controlled AIstory delivery identity for a project asset.
 *
 * The path is intentionally project-scoped and opaque: it contains no provider
 * URL, host id, token, context or filesystem path. The content route resolves
 * `projectId + assetId` back to the content-addressed media cache and rechecks
 * hash/bytes/MIME before streaming.
 */
const SAFE_PROJECT_ID = /^[1-9][0-9]{0,15}$/;
const SAFE_ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isSafeProjectAssetId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ASSET_ID.test(value);
}

export function isSafeProjectId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    SAFE_PROJECT_ID.test(String(value))
  );
}

/**
 * Legacy/generic controlled project asset URL used by ComfyUI-era consumers.
 *
 * LocalMiniDrama artifacts use `localMiniDramaProjectAssetContentUrl` from
 * `lib/localminidrama/owner/urls.ts`, whose route requires a fresh exact
 * numeric-project owner check before any bytes are read. This generic path is
 * intentionally left for non-LMD consumers and remains loopback-only; a
 * park-comfy row additionally requires the exact LocalMiniDrama owner on both
 * the generic list and content routes.
 */
export function projectAssetContentUrl(
  projectId: number,
  assetId: string,
): string {
  if (!isSafeProjectId(projectId) || !isSafeProjectAssetId(assetId)) {
    throw new Error("Invalid project asset delivery identity.");
  }
  return `/api/project-assets/${projectId}/assets/${assetId}/content`;
}
