import {
  handleParkComfyImportsGet,
  handleParkComfyImportsPost,
} from "@/lib/localminidrama/park-comfy/importsRoute";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return handleParkComfyImportsGet(request);
}

export async function POST(request: Request) {
  return handleParkComfyImportsPost(request);
}
