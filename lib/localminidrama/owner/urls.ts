/**
 * Owner-scoped, browser-safe delivery paths for LocalMiniDrama project assets.
 *
 * These routes re-derive ownership from the verified session on every request.
 * They contain no owner key, reviewer subject, provider URL, host id or
 * filesystem path.
 */
const SAFE_PROJECT_ID = /^[1-9][0-9]{0,15}$/;
const SAFE_ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function assertProjectId(projectId: unknown): asserts projectId is number {
  if (
    typeof projectId !== "number" ||
    !Number.isSafeInteger(projectId) ||
    projectId <= 0 ||
    !SAFE_PROJECT_ID.test(String(projectId))
  ) {
    throw new Error("Invalid LocalMiniDrama project asset identity.");
  }
}

function assertAssetId(assetId: unknown): asserts assetId is string {
  if (typeof assetId !== "string" || !SAFE_ASSET_ID.test(assetId)) {
    throw new Error("Invalid LocalMiniDrama project asset identity.");
  }
}

export function localMiniDramaProjectAssetsUrl(projectId: number): string {
  assertProjectId(projectId);
  return `/api/localminidrama/projects/${projectId}/assets`;
}

export function localMiniDramaProjectAssetContentUrl(
  projectId: number,
  assetId: string,
): string {
  assertProjectId(projectId);
  assertAssetId(assetId);
  return `/api/localminidrama/projects/${projectId}/assets/${assetId}/content`;
}
