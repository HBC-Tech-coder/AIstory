import {
  handleParkComfyProjectsGet,
  handleParkComfyProjectsPost,
} from "@/lib/localminidrama/park-comfy/projectProvisionRoute";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return handleParkComfyProjectsGet(request);
}

export async function POST(request: Request) {
  return handleParkComfyProjectsPost(request);
}
