import { NextResponse } from "next/server";

import { getGenerationJobScheduler, reconcileInterruptedScail2Restoration } from "@/lib/generation-jobs/server";
import type { ComfyUIGenerationJobInput } from "@/lib/generation-jobs/types";
import { findStoredGenerationJobByIdempotencyKey, listStoredGenerationJobs } from "@/lib/generation-jobs/store";
import { isLocalMiniDramaOwnerError, localMiniDramaOwnerFailure, requireLocalMiniDramaProjectOwner } from "@/lib/localminidrama/owner";
import { listProjectAssets } from "@/lib/project-assets/repository";
import { getComfyUIWorkflowTemplate } from "@/lib/providers/comfyui/registry";
import { SCAIL2_V1, buildScail2V1Workflow } from "@/lib/providers/comfyui/scail2";
import { getScail2ProviderConfig, getScail2RestorationConfig } from "@/lib/providers/comfyui/server";
import { prepareScail2Motion, readScail2Source } from "@/lib/providers/comfyui/scail2Source";
import { uploadComfyUIImage, uploadComfyUIVideo } from "@/lib/providers/comfyui/transport";
import { requestComfyUI } from "@/lib/providers/comfyui/transport";
import { assertTrustedLoopbackMutation, isLoopbackReadRequest } from "@/lib/security/localMutation";

export const runtime = "nodejs";

const submitting = new Map<string, { signature: string; result: Promise<Response> }>();

function projectIdFrom(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid project id.");
  return id;
}

function publicJob(job: Awaited<ReturnType<typeof listStoredGenerationJobs>>[number]) {
  const restore = job.provider === "comfyui"
    ? (job.input as ComfyUIGenerationJobInput).scail2Restore : undefined;
  return {
    id: job.id, status: job.status, progress: job.progress,
    ...(["failed", "interrupted", "cancelled"].includes(job.status) &&
      ["provider_unavailable", "provider_timeout", "provider_rate_limited",
        "workflow_selection_unavailable", "comfyui_execution_failed", "process_restarted",
        "generation_failed", "cancelled"].includes(job.errorCode ?? "")
      ? { errorCode: job.errorCode } : {}),
    kind: restore ? "restoration" : "generation",
    ...(restore ? { sourceJobId: restore.sourceJobId } : {}),
    createdAt: job.createdAt, updatedAt: job.updatedAt,
    completedAt: job.completedAt,
    ...(job.status === "succeeded" && job.artifact
      ? { artifact: { url: job.artifact.url, contentType: job.artifact.contentType, bytes: job.artifact.bytes },
          ...(job.rawArtifact ? { rawArtifact: { url: job.rawArtifact.url,
            contentType: job.rawArtifact.contentType, bytes: job.rawArtifact.bytes } } : {}),
          deliveryUnavailable: job.notes?.includes("delivery_unavailable") === true }
      : {}),
  };
}

export async function GET(request: Request): Promise<Response> {
  if (!isLoopbackReadRequest(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const search = new URL(request.url).searchParams;
    const projectId = projectIdFrom(search.get("projectId"));
    await requireLocalMiniDramaProjectOwner(request, projectId);
    await getGenerationJobScheduler().initialize();
    const intent = search.get("requestId");
    const intentJob = intent && /^[0-9a-f-]{36}$/i.test(intent)
      ? await findStoredGenerationJobByIdempotencyKey("comfyui", intent)
      : undefined;
    const stored = await listStoredGenerationJobs();
    for (const job of stored.filter((item) => item.provider === "comfyui" &&
      item.input.scail2Restore?.projectId === projectId && item.status === "interrupted").slice(0, 5)) {
      await reconcileInterruptedScail2Restoration(job.id, projectId);
    }
    const jobs = (await listStoredGenerationJobs())
      .filter((job) => job.provider === "comfyui" &&
        (job.input.scail2?.projectId === projectId || job.input.scail2Restore?.projectId === projectId))
      .slice(0, 20).map(publicJob);
    const sources = (await listProjectAssets(projectId)).items.flatMap((asset) =>
      asset.provenance.source === "aistory-scail2-source"
        ? [{ id: asset.id, kind: asset.provenance.kind, name: asset.name, url: asset.url }]
        : [],
    );
    const template = await getComfyUIWorkflowTemplate("scail2-v1").catch(() => undefined);
    const restoreTemplate = await getComfyUIWorkflowTemplate("seedvr2-v1").catch(() => undefined);
    let enabled = false;
    try {
      const config = getScail2ProviderConfig();
      if (config.enabled && template) {
        const health = await requestComfyUI(config, "/system_stats", {
          method: "GET", signal: AbortSignal.timeout(3_000),
        }, fetch, { attempts: 1, retryMode: "none" });
        enabled = health.ok;
      }
    } catch { /* default off or runtime unavailable */ }
    let restoreEnabled = false;
    try {
      const config = getScail2RestorationConfig();
      if (config.enabled && restoreTemplate) {
        const health = await requestComfyUI(config, "/system_stats", {
          method: "GET", signal: AbortSignal.timeout(3_000),
        }, fetch, { attempts: 1, retryMode: "none" });
        restoreEnabled = health.ok;
      }
    } catch { /* restoration remains unavailable */ }
    return NextResponse.json({ jobs, sources,
      intentJob: intentJob?.provider === "comfyui" &&
        (intentJob.input.scail2?.projectId === projectId || intentJob.input.scail2Restore?.projectId === projectId)
        ? publicJob(intentJob) : null,
      capability: {
      available: enabled,
      message: enabled ? "SCAIL2 动作复刻已就绪" : "SCAIL2 已保存，等待本机运行配置；不会提交 GPU 任务。",
      width: SCAIL2_V1.width, height: SCAIL2_V1.height,
      fps: SCAIL2_V1.fps, maxFrames: SCAIL2_V1.maxFrames,
      upscale2kAvailable: restoreEnabled,
    } }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (isLocalMiniDramaOwnerError(error)) {
      const failure = localMiniDramaOwnerFailure(error);
      return NextResponse.json({ error: failure.message }, { status: failure.status });
    }
    return NextResponse.json({ error: "项目状态暂不可用。" }, { status: 503 });
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    assertTrustedLoopbackMutation(request);
    const body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).sort().join(",") !==
      "frames,idempotencyKey,imageAssetId,mirrorMotion,motionAssetId,projectId,prompt") {
      return NextResponse.json({ error: "动作复刻参数无效。" }, { status: 400 });
    }
    const projectId = projectIdFrom(body.projectId);
    await requireLocalMiniDramaProjectOwner(request, projectId);
    const idempotencyKey = body.idempotencyKey;
    if (typeof idempotencyKey !== "string" || !/^[0-9a-f-]{36}$/i.test(idempotencyKey)) {
      return NextResponse.json({ error: "请求编号无效。" }, { status: 400 });
    }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    const frames = Number(body.frames);
    const motionAssetId = body.motionAssetId;
    const imageAssetId = body.imageAssetId;
    const mirrorMotion = body.mirrorMotion;
    if (
      typeof motionAssetId !== "string" || typeof imageAssetId !== "string" ||
      typeof mirrorMotion !== "boolean" ||
      !Number.isSafeInteger(frames) || frames < 48 || frames > 543
    ) return NextResponse.json({ error: "动作复刻参数无效。" }, { status: 400 });
    const signature = JSON.stringify([projectId, motionAssetId, imageAssetId,
      prompt, frames, mirrorMotion]);
    const active = submitting.get(idempotencyKey);
    if (active) {
      if (active.signature !== signature) {
        return NextResponse.json({ error: "请求编号与已有任务冲突。" }, { status: 409 });
      }
      return (await active.result).clone();
    }
    const result = (async (): Promise<Response> => {
    const replay = await findStoredGenerationJobByIdempotencyKey("comfyui", idempotencyKey);
    if (replay) {
      const existing = "scail2" in replay.input ? replay.input.scail2 : undefined;
      if (replay.provider !== "comfyui" || !existing ||
        JSON.stringify([existing.projectId, existing.motionAssetId, existing.imageAssetId,
          replay.input.prompt, existing.frames, existing.mirrorMotion]) !== signature) {
        return NextResponse.json({ error: "请求编号与已有任务冲突。" }, { status: 409 });
      }
      return NextResponse.json({ job: publicJob(replay) }, { status: 200 });
    }
    const template = await getComfyUIWorkflowTemplate("scail2-v1");
    const config = getScail2ProviderConfig();
    if (!template || !config.enabled) {
      return NextResponse.json({ error: "SCAIL2 本机配方尚未启用。" }, { status: 503 });
    }
    // Check exact graph/prompt before any upload or queue mutation.
    buildScail2V1Workflow(template.version.workflow.workflow, {
      motionVideo: `aistory-scail2/${idempotencyKey}.mp4`,
      characterImage: `aistory-scail2/${idempotencyKey}.png`,
      prompt, frames, outputPrefix: `aistory_scail2/${idempotencyKey}`,
    });
    const motion = await readScail2Source(projectId, motionAssetId, "motion-video");
    const image = await readScail2Source(projectId, imageAssetId, "character-image");
    const prepared = await prepareScail2Motion(motion.bytes, frames, mirrorMotion);
    const video = await uploadComfyUIVideo(config, {
      bytes: prepared.bytes,
      filename: `${idempotencyKey}.mp4`,
      subfolder: "aistory-scail2",
    });
    const extension = image.asset.contentType === "image/jpeg" ? "jpg"
      : image.asset.contentType === "image/png" ? "png" : "webp";
    const uploadedImage = await uploadComfyUIImage(config, {
      bytes: image.bytes,
      filename: `${image.asset.id}.${extension}`,
      mimeType: image.asset.contentType,
      subfolder: "aistory-scail2",
    }, fetch, { attempts: 1, retryMode: "none" });
    const input = {
      workflowId: "scail2-v1", modality: "video" as const,
      prompt, width: SCAIL2_V1.width, height: SCAIL2_V1.height,
      orientation: "landscape" as const,
      referenceRevision: `${motion.asset.contentHash}:${image.asset.contentHash}:${mirrorMotion}`,
      idempotencyKey,
      scail2: {
        projectId, motionAssetId, imageAssetId,
        motionVideo: `${video.subfolder}/${video.name}`,
        characterImage: `${uploadedImage.subfolder}/${uploadedImage.name}`,
        frames, mirrorMotion,
        outputPrefix: `aistory_scail2/${idempotencyKey}`,
      },
    };
    const job = await getGenerationJobScheduler().submitComfyUI(input);
    return NextResponse.json({ job: { id: job.id, status: job.status, progress: job.progress } }, { status: 202 });
    })();
    submitting.set(idempotencyKey, { signature, result });
    try { return (await result).clone(); }
    finally { if (submitting.get(idempotencyKey)?.result === result) submitting.delete(idempotencyKey); }
  } catch (error) {
    if (isLocalMiniDramaOwnerError(error)) {
      const failure = localMiniDramaOwnerFailure(error);
      return NextResponse.json({ error: failure.message }, { status: failure.status });
    }
    const forbidden = error instanceof Error && error.message.includes("loopback");
    return NextResponse.json({ error: forbidden ? "Forbidden" : "动作复刻请求未提交；请刷新查询原请求。" }, { status: forbidden ? 403 : 503 });
  }
}
