import type { NextRequest } from "next/server";

import {
  handleParkComfyRunsGet,
  handleParkComfyRunsPost,
} from "@/lib/localminidrama/park-comfy/runsRoute";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return handleParkComfyRunsGet(request);
}

export async function POST(request: NextRequest) {
  return handleParkComfyRunsPost(request);
}
