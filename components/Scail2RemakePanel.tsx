"use client";

import Image from "next/image";
import { useCallback, useEffect, useState } from "react";

type Source = { id: string; kind: "motion-video" | "character-image"; name: string; url: string };
type Artifact = { url: string; contentType: string; bytes: number };
type Job = { id: string; status: string; createdAt: string;
  kind: "generation" | "restoration"; sourceJobId?: string;
  artifact?: Artifact; rawArtifact?: Artifact; deliveryUnavailable?: boolean; errorCode?: string };
type Snapshot = {
  jobs: Job[];
  sources: Source[];
  intentJob: Job | null;
  capability: { available: boolean; message: string; width: number; height: number; fps: number; upscale2kAvailable: boolean };
};

const FRAME_OPTIONS = [
  [48, "2 秒"], [80, "约 3.3 秒"], [120, "5 秒"],
  [240, "10 秒"], [543, "约 22.6 秒"],
] as const;

const FAILURE_TEXT: Record<string, string> = {
  provider_unavailable: "本机模型服务暂不可用。",
  provider_timeout: "模型等待超时；请先核对现有任务。",
  provider_rate_limited: "模型当前繁忙。",
  workflow_selection_unavailable: "当前配方版本已不可用。",
  comfyui_execution_failed: "本机模型执行失败。",
  process_restarted: "页面服务重启，正在核对原任务。",
  generation_failed: "制作未完成，请核对原任务。",
  cancelled: "任务已取消。",
};

async function readError(response: Response, fallback: string): Promise<string> {
  try { return ((await response.json()) as { error?: string }).error || fallback; }
  catch { return fallback; }
}

export function Scail2RemakePanel({ projectId, onAssetAdopted }: {
  projectId: number | null;
  onAssetAdopted: () => void;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [motionId, setMotionId] = useState("");
  const [imageId, setImageId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [frames, setFrames] = useState(48);
  const [mirrorMotion, setMirrorMotion] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [pendingId, setPendingId] = useState("");
  const [pendingRestoreId, setPendingRestoreId] = useState("");

  useEffect(() => {
    setSnapshot(null); setMotionId(""); setImageId(""); setMessage("");
    setPendingId(projectId ? sessionStorage.getItem(`scail2-intent:${projectId}`) || "" : "");
    setPendingRestoreId(projectId ? sessionStorage.getItem(`scail2-restore-intent:${projectId}`) || "" : "");
  }, [projectId]);

  const refresh = useCallback(async () => {
    if (!projectId) return;
    const query = new URLSearchParams({ projectId: String(projectId) });
    const storedId = sessionStorage.getItem(`scail2-intent:${projectId}`) ||
      sessionStorage.getItem(`scail2-restore-intent:${projectId}`);
    if (storedId) query.set("requestId", storedId);
    const response = await fetch(`/api/scail2/jobs?${query}`, { cache: "no-store" });
    if (!response.ok) return;
    const next = (await response.json()) as Snapshot;
    setSnapshot(next);
    if (storedId && next.intentJob) {
      sessionStorage.removeItem(`scail2-intent:${projectId}`);
      sessionStorage.removeItem(`scail2-restore-intent:${projectId}`);
      setPendingId("");
      setPendingRestoreId("");
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const upload = async (kind: Source["kind"], file: File | undefined) => {
    if (!file || !projectId) return;
    setBusy(true); setMessage("");
    try {
      const form = new FormData();
      form.set("projectId", String(projectId)); form.set("kind", kind); form.set("file", file);
      const response = await fetch("/api/scail2/sources", { method: "POST", body: form });
      if (!response.ok) throw new Error(await readError(response, "素材上传失败。"));
      const payload = (await response.json()) as { asset: Source };
      if (kind === "motion-video") setMotionId(payload.asset.id);
      else setImageId(payload.asset.id);
      await refresh();
      setMessage("素材已保存到当前项目；尚未生成视频。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "素材上传失败。");
    } finally { setBusy(false); }
  };

  const submit = async () => {
    if (!projectId || busy || !snapshot?.capability.available) return;
    const previous = sessionStorage.getItem(`scail2-intent:${projectId}`);
    if (previous) {
      setMessage("上一请求结果尚不确定；只查询原请求，不会再次提交。");
      await refresh();
      return;
    }
    const requestId = crypto.randomUUID();
    sessionStorage.setItem(`scail2-intent:${projectId}`, requestId);
    setPendingId(requestId); setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/scail2/jobs", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId, motionAssetId: motionId,
          imageAssetId: imageId, prompt, frames, mirrorMotion,
          idempotencyKey: requestId }),
      });
      if (!response.ok) throw new Error(await readError(response, "任务提交结果未知。"));
      sessionStorage.removeItem(`scail2-intent:${projectId}`);
      setPendingId("");
      await refresh();
      setMessage("动作复刻已进入本地制作队列。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "任务提交结果未知；请查询原请求。");
    } finally { setBusy(false); }
  };

  const adopt = async (jobId: string) => {
    if (!projectId) return;
    setBusy(true);
    try {
      const response = await fetch("/api/project-assets", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId, jobId }),
      });
      if (!response.ok) throw new Error(await readError(response, "加入素材库失败。"));
      setMessage("成片已加入当前项目素材库。");
      onAssetAdopted();
    } catch (error) { setMessage(error instanceof Error ? error.message : "加入素材库失败。"); }
    finally { setBusy(false); }
  };

  const restore = async (sourceJobId: string) => {
    if (!projectId || busy || !snapshot?.capability.upscale2kAvailable) return;
    const key = `scail2-restore-intent:${projectId}`;
    if (sessionStorage.getItem(key)) {
      setMessage("上一次修复请求尚未确认；只查询原请求。");
      await refresh();
      return;
    }
    const requestId = crypto.randomUUID();
    sessionStorage.setItem(key, requestId);
    setPendingRestoreId(requestId); setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/scail2/restorations", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId, sourceJobId, idempotencyKey: requestId }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({})) as { error?: string; errorCode?: string };
        if ([400, 403, 409].includes(response.status) || payload.errorCode === "restoration_unavailable") {
          sessionStorage.removeItem(key); setPendingRestoreId("");
        }
        throw new Error(payload.error || "修复请求状态未确认。");
      }
      sessionStorage.removeItem(key); setPendingRestoreId("");
      await refresh();
      setMessage("2K 清晰修复已进入本地制作队列，原视频保留。 ");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "修复请求状态未确认；仅查询原请求。");
    } finally { setBusy(false); }
  };

  const motions = snapshot?.sources.filter((source) => source.kind === "motion-video") ?? [];
  const images = snapshot?.sources.filter((source) => source.kind === "character-image") ?? [];
  const selectedMotion = motions.find((source) => source.id === motionId);
  const selectedImage = images.find((source) => source.id === imageId);
  const jobs = snapshot?.jobs.filter((job) => !["failed", "cancelled"].includes(job.status)) ?? [];
  const lastStopped = snapshot?.jobs.find((job) => ["failed", "cancelled"].includes(job.status));

  return (
    <section className="ui-surface m-4 border p-4" aria-label="SCAIL2 动作复刻">
      <h2 className="font-serif text-xl">动作复刻</h2>
      <p className="ui-muted mt-1 text-xs">上传动作视频和人物与场景参考图，选择时长后生成。镜像只改变动作视频；参考图应已呈现目标左右位置。</p>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <label className="text-sm">参考视频（MP4，最多 128 MB）
          <input type="file" accept="video/mp4" disabled={!projectId || busy}
            onChange={(event) => void upload("motion-video", event.target.files?.[0])}
            className="mt-1 block w-full text-xs" />
          <select value={motionId} onChange={(event) => setMotionId(event.target.value)} className="ui-input mt-2 w-full border p-2 text-xs">
            <option value="">请选择已上传视频</option>
            {motions.map((source) => <option key={source.id} value={source.id}>{source.name} · {source.id.slice(0, 8)}</option>)}
          </select>
          {selectedMotion && <video controls preload="metadata" className="mt-2 max-h-48 w-full bg-black"
            src={`/api/project-assets/${projectId}/assets/${selectedMotion.id}/content`} />}
        </label>
        <label className="text-sm">人物与场景参考图（PNG/JPEG/WebP）
          <input type="file" accept="image/png,image/jpeg,image/webp" disabled={!projectId || busy}
            onChange={(event) => void upload("character-image", event.target.files?.[0])}
            className="mt-1 block w-full text-xs" />
          <select value={imageId} onChange={(event) => setImageId(event.target.value)} className="ui-input mt-2 w-full border p-2 text-xs">
            <option value="">请选择已上传参考图</option>
            {images.map((source) => <option key={source.id} value={source.id}>{source.name} · {source.id.slice(0, 8)}</option>)}
          </select>
          {selectedImage && <Image alt="当前人物与场景参考图" className="mt-2 max-h-48 w-full object-contain"
            width={832} height={480} unoptimized
            src={`/api/project-assets/${projectId}/assets/${selectedImage.id}/content`} />}
        </label>
      </div>
      <label className="mt-3 block text-sm">动作与画面描述
        <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} maxLength={1000}
          className="ui-input mt-1 min-h-20 w-full border p-2 text-sm" placeholder="用中文描述人物、动作和画面。" />
      </label>
      <div className="mt-3 flex flex-wrap items-end gap-4 text-sm">
        <label>时长
          <select value={frames} onChange={(event) => setFrames(Number(event.target.value))}
            className="ui-input ml-2 border p-2 text-xs">
            {FRAME_OPTIONS.map(([count, label]) => <option key={count} value={count}>{label}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={mirrorMotion}
          onChange={(event) => setMirrorMotion(event.target.checked)} />动作左右镜像</label>
        <span className="ui-muted text-xs">原生 832×480 / 24fps / 6 步；交付 1280×720。{snapshot?.capability.upscale2kAvailable ? "2K 清晰修复可选。" : "2K 清晰修复暂不可用。"}</span>
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button type="button" onClick={() => void submit()}
          disabled={!snapshot?.capability.available || !projectId || !motionId || !imageId || prompt.trim().length < 3 || busy || Boolean(pendingId)}
          className="ui-button-primary px-4 py-2 text-sm disabled:opacity-50">开始生成</button>
        <button type="button" onClick={() => void refresh()} className="ui-button-secondary border px-3 py-2 text-xs">刷新进度</button>
        <span className="ui-muted text-xs">{snapshot?.capability.message ?? "正在检查本机配方…"}</span>
      </div>
      {pendingId && <p className="mt-2 text-xs text-amber-800">上一请求结果未确认，仅查询原请求；不会换编号重复生成。</p>}
      {pendingRestoreId && <p className="mt-2 text-xs text-amber-800">2K 修复请求结果未确认，仅查询原请求；不会重新生成原片。</p>}
      {message && <p role="status" className="mt-2 text-xs text-clay-700">{message}</p>}
      {lastStopped && <p role="status" className="mt-2 text-xs text-amber-800">
        最近一次{lastStopped.kind === "restoration" ? "2K 修复" : "动作复刻"}未完成：
        {lastStopped.status === "cancelled" ? "任务已取消。" : FAILURE_TEXT[lastStopped.errorCode ?? ""] ?? "请核对原任务。"}
        已完成的原片仍保留；不会自动重新提交。
      </p>}
      {jobs.length > 0 && <div className="mt-4 space-y-3 border-t pt-3">
        <h3 className="font-semibold">制作进度与成品</h3>
        {jobs.map((job) => <article key={job.id} className="border p-3 text-xs">
          <div>{new Date(job.createdAt).toLocaleString()} · {job.kind === "restoration" ? "2K 清晰修复" : "动作复刻"} · {job.status === "succeeded" ? "已完成" : job.status === "interrupted" ? "待核对" : job.status === "queued" ? "排队中" : job.status === "pending" ? "等待模型确认" : "制作中"}</div>
          {job.status === "succeeded" && job.artifact && <>
            <p className="ui-muted mt-1">{job.deliveryUnavailable
              ? "原生视频已保留；交付版处理未完成，可稍后修复。"
              : job.kind === "restoration" ? "2K 修复成片已保留原视频音轨；原生结果单独保留。"
              : job.rawArtifact && job.rawArtifact.url !== job.artifact.url
                ? "交付版已按原视频时长裁切并保留源音轨；原生结果单独保留。"
                : "原生视频已保留。"}</p>
            <video controls preload="metadata" src={job.artifact.url} className="mt-2 max-h-80 w-full bg-black" />
            <div className="mt-2 flex gap-3"><a href={job.artifact.url} download className="underline">
              {job.rawArtifact && job.rawArtifact.url !== job.artifact.url ? "下载交付版" : "下载原生视频"}</a>
              {job.rawArtifact && job.rawArtifact.url !== job.artifact.url &&
                <a href={job.rawArtifact.url} download className="underline">下载原生视频</a>}
              <button type="button" onClick={() => void adopt(job.id)} disabled={busy} className="underline">加入项目素材</button></div>
            {job.kind === "generation" && snapshot?.capability.upscale2kAvailable &&
              !snapshot.jobs.some((item) => item.kind === "restoration" && item.sourceJobId === job.id) &&
              <button type="button" onClick={() => void restore(job.id)}
                disabled={busy || Boolean(pendingRestoreId)} className="ui-button-secondary mt-2 border px-3 py-2">2K 清晰修复</button>}
          </>}
        </article>)}
      </div>}
    </section>
  );
}
