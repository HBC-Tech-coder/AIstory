import {
  handleLocalMiniDramaProjectAssetsGet,
  handleLocalMiniDramaProjectAssetsPost,
} from "@/lib/localminidrama/projectAssetsRoute";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await context.params;
  return handleLocalMiniDramaProjectAssetsGet(request, projectId);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await context.params;
  return handleLocalMiniDramaProjectAssetsPost(request, projectId);
}
