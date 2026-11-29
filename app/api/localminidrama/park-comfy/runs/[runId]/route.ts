import { handleParkComfyRunGet } from "@/lib/localminidrama/park-comfy/runRoute";

export const runtime = "nodejs";

export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  const { runId } = await context.params;
  return handleParkComfyRunGet(request, runId);
}
