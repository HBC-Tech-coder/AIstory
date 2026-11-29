import { NextResponse } from "next/server";

import { isLocalMiniDramaOwnerError, localMiniDramaOwnerFailure, requireLocalMiniDramaProjectOwner } from "@/lib/localminidrama/owner";
import { saveScail2Source, type Scail2SourceKind } from "@/lib/providers/comfyui/scail2Source";
import { assertTrustedLoopbackMutation } from "@/lib/security/localMutation";

export const runtime = "nodejs";
const MAX_FORM_BYTES = 129 * 1024 * 1024;

async function boundedForm(request: Request): Promise<FormData> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_FORM_BYTES)) {
    throw new Error("upload_too_large");
  }
  if (!request.body) throw new Error("upload_empty");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FORM_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("upload_too_large");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  return new Request(request.url, { method: "POST", headers: {
    "content-type": request.headers.get("content-type") ?? "",
  }, body: merged }).formData();
}

export async function POST(request: Request): Promise<Response> {
  try {
    assertTrustedLoopbackMutation(request);
    const form = await boundedForm(request);
    const projectId = Number(form.get("projectId"));
    const kind = form.get("kind");
    const file = form.get("file");
    if (
      !Number.isSafeInteger(projectId) || projectId <= 0 ||
      (kind !== "motion-video" && kind !== "character-image") ||
      !(file instanceof File)
    ) {
      return NextResponse.json({ error: "上传参数无效。" }, { status: 400 });
    }
    await requireLocalMiniDramaProjectOwner(request, projectId);
    const asset = await saveScail2Source(
      projectId, kind as Scail2SourceKind,
      new Uint8Array(await file.arrayBuffer()),
    );
    return NextResponse.json({ asset }, { status: 201 });
  } catch (error) {
    const owner = localMiniDramaOwnerFailure(error);
    if (isLocalMiniDramaOwnerError(error)) {
      return NextResponse.json({ error: owner.message }, { status: owner.status });
    }
    const forbidden = error instanceof Error && error.message.includes("loopback");
    const tooLarge = error instanceof Error && error.message === "upload_too_large";
    return NextResponse.json(
      { error: forbidden ? "Forbidden" : tooLarge ? "参考素材超过上传限制。" : "参考素材校验或保存失败。" },
      { status: forbidden ? 403 : tooLarge ? 413 : 400 },
    );
  }
}
