import { handleProjectAssetContent } from "@/lib/project-assets/contentRoute";

export const runtime = "nodejs";

async function respond(
  request: Request,
  context: {
    params: Promise<{ projectId: string; assetId: string }>;
  },
): Promise<Response> {
  const { projectId, assetId } = await context.params;
  return handleProjectAssetContent(request, projectId, assetId);
}

export const GET = respond;
export const HEAD = respond;
