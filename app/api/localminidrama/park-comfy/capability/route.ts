import { handleParkComfyCapabilityGet } from "@/lib/localminidrama/park-comfy/capabilityRoute";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return handleParkComfyCapabilityGet(request);
}
