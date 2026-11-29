import { handleLocalMiniDramaProjectAssetContent } from "@/lib/localminidrama/projectAssetContentRoute";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string; assetId: string }> },
) {
  const { projectId, assetId } = await context.params;
  return handleLocalMiniDramaProjectAssetContent(request, projectId, assetId);
}

export async function HEAD(
  request: Request,
  context: { params: Promise<{ projectId: string; assetId: string }> },
) {
  const { projectId, assetId } = await context.params;
  return handleLocalMiniDramaProjectAssetContent(request, projectId, assetId);
}
