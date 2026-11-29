import type { NextRequest } from "next/server";

import {
  handleLocalMiniDramaDramasGet,
  handleLocalMiniDramaDramasPost,
} from "@/lib/localminidrama/dramasRoute";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  return handleLocalMiniDramaDramasGet(request);
}

export async function POST(request: NextRequest) {
  return handleLocalMiniDramaDramasPost(request);
}
