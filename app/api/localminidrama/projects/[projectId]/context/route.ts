import { handleLocalMiniDramaProjectContextGet } from "@/lib/localminidrama/projectContextRoute";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await context.params;
  return handleLocalMiniDramaProjectContextGet(request, projectId);
}
