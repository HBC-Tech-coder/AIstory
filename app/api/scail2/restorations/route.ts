import { NextResponse } from "next/server";

import { readCachedMedia } from "@/lib/engine/mediaCache";
import { getGenerationJobScheduler } from "@/lib/generation-jobs/server";
import { findStoredGenerationJobByIdempotencyKey, getStoredGenerationJob } from "@/lib/generation-jobs/store";
import { isLocalMiniDramaOwnerError, localMiniDramaOwnerFailure, requireLocalMiniDramaProjectOwner } from "@/lib/localminidrama/owner";
import { getComfyUIWorkflowTemplate } from "@/lib/providers/comfyui/registry";
import { buildSeedVR2V1Workflow } from "@/lib/providers/comfyui/seedvr2";
import { getScail2RestorationConfig } from "@/lib/providers/comfyui/server";
import { prepareSeedVR2Motion } from "@/lib/providers/comfyui/scail2Source";
import { uploadComfyUIVideo } from "@/lib/providers/comfyui/transport";
import { assertTrustedLoopbackMutation } from "@/lib/security/localMutation";

export const runtime = "nodejs";

const inFlight = new Map<string, { projectId: number; sourceJobId: string; response: Promise<Response> }>();

export async function POST(request: Request): Promise<Response> {
  try {
    assertTrustedLoopbackMutation(request);
    const body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).sort().join(",") !== "idempotencyKey,projectId,sourceJobId" ||
      !Number.isSafeInteger(body.projectId) || Number(body.projectId) <= 0 ||
      typeof body.sourceJobId !== "string" || !/^[a-f0-9-]{36}$/i.test(body.sourceJobId) ||
      typeof body.idempotencyKey !== "string" || !/^[a-f0-9-]{36}$/i.test(body.idempotencyKey)) {
      return NextResponse.json({ error: "2K 修复参数无效。" }, { status: 400 });
    }
    const projectId = Number(body.projectId);
    const sourceJobId = body.sourceJobId;
    const requestId = body.idempotencyKey;
    await requireLocalMiniDramaProjectOwner(request, projectId);
    const active = inFlight.get(requestId);
    if (active) {
      if (active.projectId !== projectId || active.sourceJobId !== sourceJobId) {
        return NextResponse.json({ error: "请求编号与已有修复任务冲突。" }, { status: 409 });
      }
      return (await active.response).clone();
    }
    const response = (async (): Promise<Response> => {
      const replay = await findStoredGenerationJobByIdempotencyKey("comfyui", requestId);
      if (replay) {
        if (replay.provider !== "comfyui") return NextResponse.json({ error: "请求编号与已有任务冲突。" }, { status: 409 });
        if (replay.input.scail2Restore?.projectId !== projectId ||
          replay.input.scail2Restore.sourceJobId !== sourceJobId) {
          return NextResponse.json({ error: "请求编号与已有任务冲突。" }, { status: 409 });
        }
        return NextResponse.json({ job: { id: replay.id, status: replay.status, progress: replay.progress } });
      }
      const source = await getStoredGenerationJob(sourceJobId);
      if (source?.provider !== "comfyui" || source.workflowId !== "scail2-v1" ||
        source.status !== "succeeded" || source.input.scail2?.projectId !== projectId ||
        !source.rawArtifact || source.rawArtifact.contentType !== "video/mp4") {
        return NextResponse.json({ error: "请选择当前项目已完成的动作复刻原片。" }, { status: 400 });
      }
      const match = /^\/api\/aistory-cache\/media\/([a-f0-9]{64}\.mp4)$/i.exec(source.rawArtifact.url);
      if (!match) return NextResponse.json({ error: "原片未进入受控缓存。" }, { status: 409 });
      const template = await getComfyUIWorkflowTemplate("seedvr2-v1");
      let config;
      try { config = getScail2RestorationConfig(); }
      catch { return NextResponse.json({ error: "2K 修复配方尚未启用。", errorCode: "restoration_unavailable" }, { status: 503 }); }
      if (!template || !config.enabled) {
        return NextResponse.json({ error: "2K 修复配方尚未启用。", errorCode: "restoration_unavailable" }, { status: 503 });
      }
      buildSeedVR2V1Workflow(template.version.workflow.workflow, {
        video: `aistory-seedvr2/${requestId}.mp4`,
        contentFrames: source.input.scail2.frames,
        outputPrefix: `aistory_seedvr2/${requestId}`,
      });
      const raw = await readCachedMedia(match[1]!);
      if (!raw) return NextResponse.json({ error: "动作复刻原片已不可用。" }, { status: 409 });
      const prepared = await prepareSeedVR2Motion(raw.body, source.input.scail2.frames);
      const uploaded = await uploadComfyUIVideo(config, {
        bytes: prepared, filename: `${requestId}.mp4`, subfolder: "aistory-seedvr2",
      });
      const job = await getGenerationJobScheduler().submitComfyUI({
        workflowId: "seedvr2-v1", modality: "video", prompt: "动作复刻清晰修复",
        width: 2048, height: 1152, orientation: "landscape",
        referenceRevision: `${source.id}:${source.rawArtifact.url}`,
        idempotencyKey: requestId,
        scail2Restore: {
          projectId, sourceJobId, motionAssetId: source.input.scail2.motionAssetId,
          video: `${uploaded.subfolder}/${uploaded.name}`,
          contentFrames: source.input.scail2.frames,
          outputPrefix: `aistory_seedvr2/${requestId}`,
        },
      });
      return NextResponse.json({ job: { id: job.id, status: job.status, progress: job.progress } }, { status: 202 });
    })();
    inFlight.set(requestId, { projectId, sourceJobId, response });
    try { return (await response).clone(); }
    finally { if (inFlight.get(requestId)?.response === response) inFlight.delete(requestId); }
  } catch (error) {
    if (isLocalMiniDramaOwnerError(error)) {
      const failure = localMiniDramaOwnerFailure(error);
      return NextResponse.json({ error: failure.message }, { status: failure.status });
    }
    const forbidden = error instanceof Error && error.message.includes("loopback");
    return NextResponse.json({ error: forbidden ? "Forbidden" : "修复请求状态未确认；请查询原请求，不要重复提交。" },
      { status: forbidden ? 403 : 503 });
  }
}
