import {
  handleProjectAssetsGet,
  handleProjectAssetsPost,
} from "@/lib/project-assets/assetsRoute";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return handleProjectAssetsGet(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleProjectAssetsPost(request);
}
