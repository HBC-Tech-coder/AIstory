import type { NextRequest } from "next/server";
import { proxyStudioMedia } from "@/lib/studio-media/proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path: string[] }> };
async function handle(request: NextRequest, context: Context) {
  return proxyStudioMedia(request, (await context.params).path);
}
export const GET = handle;
export const HEAD = handle;
export const POST = handle;
export const DELETE = handle;
