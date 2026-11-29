import { NextResponse } from "next/server";
import { readCachedMedia } from "@/lib/engine/mediaCache";
import { streamPrivateScail2Media } from "@/lib/providers/comfyui/scail2Media";

export const runtime = "nodejs";

async function deliver(
  req: Request,
  context: { params: Promise<{ file: string }> },
) {
  const { file } = await context.params;
  const media = await readCachedMedia(file);
  if (!media) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const privateResponse = await streamPrivateScail2Media(req, file, media.body, media.contentType);
  if (privateResponse) return privateResponse;
  return new Response(new Uint8Array(media.body), {
    headers: {
      "Content-Type": media.contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

export const GET = deliver;
export const HEAD = deliver;
