import type { NextRequest } from "next/server";

import { handleParkComfyRunActionPost } from "@/lib/localminidrama/park-comfy/runActionsRoute";

export const runtime = "nodejs";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ runId: string }> },
) {
  const { runId } = await context.params;
  return handleParkComfyRunActionPost(request, runId);
}
