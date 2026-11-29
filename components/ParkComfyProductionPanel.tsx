"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { LinghaoPassportV4LoginButton } from "@/components/LinghaoPassportV4LoginButton";

import type {
  LocalMiniDramaDrama,
  LocalMiniDramaProjectContext,
} from "@/lib/localminidrama/types";
import type {
  LocalMiniDramaParkComfyCapability,
  ParkComfyPublicArtifactMetadata,
  ParkComfyPublicImportStatus,
  ParkComfyPublicReviewState,
  ParkComfyPublicReviews,
  ParkComfyPublicRun,
  ParkComfyPublicShot,
} from "@/lib/localminidrama/park-comfy/types";

type StartPayload = {
  projectId: number;
  idempotencyKey: string;
};

/**
 * Public-safe project registration DTO. It carries only the product label plus
 * the registration state and a server-authored safe sentence; the route never
 * returns host project ids, factory request ids, principal/member/token values
 * or source evidence, so neither does this client view.
 */
type LocalProjectRegistration = {
  label: "本地 ComfyUI";
  projectStatus: "ready" | "pending" | "blocked";
  message: string;
};

const PROJECT_REGISTRATION_LABEL: Record<
  LocalProjectRegistration["projectStatus"],
  string
> = {
  ready: "已登记",
  pending: "登记结果未知（仅查询原请求）",
  blocked: "已阻塞",
};

type AccessState = "unknown" | "ok" | "login" | "not_owned" | "unavailable";

function accessStateFromStatus(status: number): AccessState {
  if (status === 401 || status === 403) return "login";
  if (status === 404) return "not_owned";
  return "unavailable";
}

const ACCESS_MESSAGE: Record<Exclude<AccessState, "ok" | "unknown">, string> = {
  login: "请先登录 AIstory。未登录时不会创建、导入或开始任何本地制作。",
  not_owned:
    "当前账号不是该本地项目的创建者，或该项目尚未绑定创建者；AIstory 不会自动认领或授予访问。",
  unavailable: "本地项目所有权校验暂不可用；导入与开始保持禁用。",
};

const IMPORT_STATE_LABEL: Record<
  ParkComfyPublicImportStatus["state"],
  string
> = {
  not_started: "尚未导入",
  needs_confirmation: "已导入，等待真实用户确认参考图",
  unknown: "导入结果未知",
  failed: "导入失败",
};

const REFERENCE_STATE_LABEL: Record<
  ParkComfyPublicImportStatus["shots"][number]["referenceState"],
  string
> = {
  // `ready` is only the first of three stages: the owner uploaded local bytes
  // to AIstory. Nothing is imported into the factory and nothing is approved.
  ready: "已上传到 AIstory（未导入、未批准）",
  missing: "缺少参考图",
  stale: "参考图绑定旧快照，需重新上传",
  duplicate: "存在重复参考图，需清理",
};

/** The explicit three-stage wording shared by every reference label. */
const REFERENCE_STAGE_LEGEND =
  "三阶段：① 已上传到 AIstory（仅是本地参考图）→ ② 已导入工厂（等待确认）→ ③ 审图批准。当前标签只代表第 ① 阶段；未导入、未批准就不能开始制作。";

const RUN_STATUS_LABEL: Record<ParkComfyPublicRun["status"], string> = {
  queued: "排队中",
  running: "制作中",
  awaiting_query: "等待查询",
  awaiting_approval: "等待审批",
  ready_to_compose: "可合成",
  composing: "合成中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
  blocked: "已阻塞",
};

const SHOT_STATE_LABEL: Record<ParkComfyPublicShot["state"], string> = {
  pending: "待开始",
  preparing: "准备上下文",
  prepared: "上下文就绪",
  submitting: "提交中",
  running: "生成中",
  video_verified: "视频字节已校验",
  adopted: "视频已采用",
  expired: "上下文已过期",
  unknown: "结果未知",
  failed: "失败",
  blocked: "已阻塞",
};

const REVIEW_STATE_LABEL: Record<ParkComfyPublicReviewState, string> = {
  pending: "待确认",
  approved_historical: "已确认（历史回执）",
  unknown: "结果未知",
  stale: "已失效",
  blocked: "已阻塞",
};

function statusTone(available: boolean): string {
  return available
    ? "border-emerald-700/25 bg-emerald-50 text-emerald-800"
    : "border-amber-800/20 bg-amber-50 text-amber-900";
}

/**
 * A real player/download bound to the controlled AIstory URL. It renders
 * nothing before adoption, so verified-but-not-adopted bytes are never
 * presented as playable and no provider URL reaches the browser.
 */
function ControlledAdoptedVideo({
  artifact,
  title,
}: {
  artifact: ParkComfyPublicArtifactMetadata;
  title: string;
}) {
  if (!artifact.adopted || !artifact.playbackUrl) return null;
  return (
    <div className="mt-2 border border-emerald-800/20 bg-emerald-50/40 p-2">
      <video
        controls
        preload="metadata"
        src={artifact.playbackUrl}
        aria-label={`${title} 受控播放`}
        className="max-h-64 w-full bg-black"
      />
      <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px]">
        <a
          href={artifact.downloadUrl ?? artifact.playbackUrl}
          download
          className="font-semibold text-emerald-800 underline"
        >
          下载已采用视频
        </a>
        {artifact.adoptedAssetId && (
          <span className="break-all text-clay-600">
            ProjectAsset：{artifact.adoptedAssetId}
          </span>
        )}
        <span className="text-clay-600">
          受控地址，仅来自 AIstory ProjectAsset；不含 provider URL。
        </span>
      </div>
    </div>
  );
}

async function readJson<T>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

export function ParkComfyProductionPanel({
  projects,
  projectId,
  onSelectProject,
}: {
  projects: LocalMiniDramaDrama[];
  projectId: number | null;
  onSelectProject: (projectId: number) => void;
}) {
  const [capability, setCapability] =
    useState<LocalMiniDramaParkComfyCapability | null>(null);
  const [runs, setRuns] = useState<ParkComfyPublicRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState("");
  const [busy, setBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [uploadBusy, setUploadBusy] = useState<string | null>(null);
  const [importStatus, setImportStatus] =
    useState<ParkComfyPublicImportStatus | null>(null);
  const [reviewState, setReviewState] = useState<ParkComfyPublicReviews | null>(
    null,
  );
  const [reviewAccess, setReviewAccess] = useState<"ok" | "login" | "unavailable">("ok");
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  const [projectRegistration, setProjectRegistration] =
    useState<LocalProjectRegistration | null>(null);
  const [registerBusy, setRegisterBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [projectContext, setProjectContext] =
    useState<LocalMiniDramaProjectContext | null>(null);
  const [access, setAccess] = useState<AccessState>("unknown");
  const [contextAccess, setContextAccess] = useState<AccessState>("unknown");

  const refresh = useCallback(async () => {
    const [
      capabilityResponse,
      runsResponse,
      importResponse,
      reviewResponse,
      registrationResponse,
    ] = await Promise.all([
      fetch("/api/localminidrama/park-comfy/capability", {
        cache: "no-store",
      }).catch(() => null),
      projectId
        ? fetch(
            `/api/localminidrama/park-comfy/runs?projectId=${projectId}`,
            { cache: "no-store" },
          ).catch(() => null)
        : Promise.resolve(null),
      projectId
        ? fetch(
            `/api/localminidrama/park-comfy/imports?projectId=${projectId}`,
            { cache: "no-store" },
          ).catch(() => null)
        : Promise.resolve(null),
      projectId
        ? fetch(
            `/api/localminidrama/park-comfy/reviews?projectId=${projectId}`,
            { cache: "no-store" },
          ).catch(() => null)
        : Promise.resolve(null),
      // Read-only registration state for the exact owned project; page load
      // never issues the registering mutation.
      projectId
        ? fetch(
            `/api/localminidrama/park-comfy/projects?projectId=${projectId}`,
            { cache: "no-store" },
          ).catch(() => null)
        : Promise.resolve(null),
    ]);
    let denied: AccessState | null = null;
    if (capabilityResponse !== null && !capabilityResponse.ok) {
      denied = accessStateFromStatus(capabilityResponse.status);
      setCapability(null);
    } else if (capabilityResponse?.ok) {
      const payload = await readJson<{ data?: LocalMiniDramaParkComfyCapability }>(
        capabilityResponse,
      );
      setCapability(payload?.data ?? null);
    }
    if (runsResponse !== null && !runsResponse.ok) {
      denied = denied ?? accessStateFromStatus(runsResponse.status);
      setRuns([]);
      setSelectedRunId("");
    } else if (runsResponse?.ok) {
      const payload = await readJson<{ data?: { items?: ParkComfyPublicRun[] } }>(
        runsResponse,
      );
      const items = payload?.data?.items ?? [];
      setRuns(items);
      setSelectedRunId((current) =>
        current && items.some((run) => run.runId === current)
          ? current
          : items[0]?.runId ?? "",
      );
    }
    if (importResponse !== null && !importResponse.ok) {
      denied = denied ?? accessStateFromStatus(importResponse.status);
      setImportStatus(null);
    } else if (importResponse?.ok) {
      const payload = await readJson<{ data?: ParkComfyPublicImportStatus }>(
        importResponse,
      );
      setImportStatus(payload?.data ?? null);
    } else if (!projectId) {
      setImportStatus(null);
    }
    if (reviewResponse !== null && !reviewResponse.ok) {
      setReviewAccess(reviewResponse.status === 401 || reviewResponse.status === 403
        ? "login" : "unavailable");
      setReviewState(null);
    } else if (reviewResponse?.ok) {
      setReviewAccess("ok");
      const payload = await readJson<{ data?: ParkComfyPublicReviews }>(
        reviewResponse,
      );
      setReviewState(payload?.data ?? null);
    } else if (!projectId) {
      setReviewAccess("ok");
      setReviewState(null);
    }
    if (registrationResponse !== null && !registrationResponse.ok) {
      denied = denied ?? accessStateFromStatus(registrationResponse.status);
      setProjectRegistration(null);
    } else if (registrationResponse?.ok) {
      const payload = await readJson<{ data?: LocalProjectRegistration }>(
        registrationResponse,
      );
      setProjectRegistration(payload?.data ?? null);
    } else if (!projectId) {
      setProjectRegistration(null);
    }
    if (denied !== null) setAccess(denied);
    else if (capabilityResponse?.ok) setAccess("ok");
  }, [projectId]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2_500);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!projectId) {
      setProjectContext(null);
      setContextAccess("unknown");
      return;
    }
    const controller = new AbortController();
    void fetch(`/api/localminidrama/projects/${projectId}/context`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json()) as {
          ok?: boolean;
          data?: LocalMiniDramaProjectContext;
        };
        if (!response.ok || !payload.ok || !payload.data) {
          setContextAccess(accessStateFromStatus(response.status));
          setProjectContext(null);
          return;
        }
        setContextAccess("ok");
        setProjectContext(payload.data);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setContextAccess("unavailable");
        setProjectContext(null);
      });
    return () => controller.abort();
  }, [projectId]);

  const capabilityReady = capability?.available === true;
  const effectiveAccess: AccessState =
    access === "login" || contextAccess === "login"
      ? "login"
      : access === "not_owned" || contextAccess === "not_owned"
        ? "not_owned"
        : access === "unavailable" || contextAccess === "unavailable"
          ? "unavailable"
          : access;
  const accessReady = effectiveAccess === "ok";
  const accessMessage =
    effectiveAccess === "ok" || effectiveAccess === "unknown"
      ? ""
      : ACCESS_MESSAGE[effectiveAccess];
  const selectedRun = useMemo(
    () => runs.find((run) => run.runId === selectedRunId) ?? null,
    [runs, selectedRunId],
  );
  const trustedImport = capability?.trustedImport;
  const trustedImportNeedsConfirmation =
    trustedImport?.blockers.some(
      (blocker) =>
        blocker.code === "trusted_import_needs_confirmation" ||
        blocker.code === "review_required" ||
        blocker.code === "review_unknown" ||
        blocker.code === "review_stale" ||
        blocker.code === "review_blocked" ||
        blocker.code === "review_target_unavailable",
    ) ?? false;
  const accessBlockedReason = accessReady
    ? ""
    : accessMessage || "本地项目所有权校验状态未知；未启用任何制作操作。";
  // Loading, unauthenticated and authenticated-with-no-projects are distinct
  // states. Until login and ownership are verified the panel never presents a
  // project list, so another account's project (for example the QA project)
  // can never look like the current user's project.
  const accessPending = effectiveAccess === "unknown";
  const showProjectPicker =
    effectiveAccess !== "unknown" && effectiveAccess !== "login";
  const authenticatedWithoutProjects =
    effectiveAccess === "ok" && projects.length === 0;
  const startDisabledReason = !projectId
    ? "请先选择 AIstory 项目。"
    : accessBlockedReason
      ? accessBlockedReason
      : !capabilityReady
        ? trustedImportNeedsConfirmation
          ? "并非全部参考图都已由项目创建者确认（历史回执）；或历史回执已失效。开始按钮不会发出任何主机请求。"
          : "local-drama-r1 私有主机、已购买 recipe、受信任来源与采用桥尚未全部就绪；开始按钮不会发出 provider 请求。"
        : "";

  // The import button is enabled only when the server reports that an explicit
  // private operator config + trusted import plan exist for this exact project
  // and the caller is its exact bound owner.
  const importAvailable =
    projectId !== null && accessReady && importStatus?.available === true;
  const importDisabledReason = !projectId
    ? "请先选择 AIstory 项目。"
    : accessBlockedReason
      ? accessBlockedReason
      : importStatus === null
        ? "受信任导入状态未知；未提供显式远程配置。"
        : !importStatus.configured
          ? "尚未提供显式远程操作员配置与受信任导入计划：可先上传本地参考图到 AIstory，但尚未导入工厂、尚未审图批准，因此不能准备导入。"
          : !importStatus.available
            ? "受信任导入计划不属于当前项目。"
            : "";
  const importTitle =
    importDisabledReason ||
    (importStatus?.state === "needs_confirmation"
      ? "已导入，等待真实用户确认参考图"
      : importStatus?.state === "unknown"
        ? "导入结果未知；不会重复提交。"
        : "");

  // Registration needs the exact bound owner; without it the button stays
  // disabled and no loopback mutation is attempted.
  const registerAvailable = projectId !== null && accessReady;
  const registerDisabledReason = !projectId
    ? "请先选择 AIstory 项目。"
    : accessBlockedReason
      ? accessBlockedReason
      : "";
  const registerTitle = registerBusy
    ? "登记中…"
    : registerDisabledReason ||
      "只提交当前项目 ID；owner、creator 与来源证据都由服务端推导。";

  const registerLocalProject = async () => {
    if (!projectId || !registerAvailable) {
      setMessage(registerDisabledReason || "本地项目所有权校验未通过；未发起项目登记。");
      return;
    }
    setRegisterBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/localminidrama/park-comfy/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
      const result = await readJson<{
        ok?: boolean;
        data?: LocalProjectRegistration;
        error?: string;
      }>(response);
      if (!response.ok || !result?.ok || !result.data) {
        throw new Error(result?.error || "本地项目登记失败。");
      }
      setProjectRegistration(result.data);
      setMessage(
        result.data.projectStatus === "ready"
          ? "本地项目已登记；是否可生成仍以当前视频能力状态为准。"
          : result.data.projectStatus === "pending"
            ? "登记结果未知；后续只查询原注册请求，不会再次提交。"
            : result.data.message,
      );
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "本地项目登记失败");
    } finally {
      setRegisterBusy(false);
    }
  };

  /**
   * Local user-provided test reference upload. The browser sends exactly the
   * current project, one donor `sourceShotId` and one image file; owner,
   * mapping, approval and hashes remain server authority.
   */
  const uploadLocalReference = async (
    sourceShotId: string,
    file: File | undefined,
  ) => {
    if (!projectId || !accessReady) {
      setMessage(accessBlockedReason || "本地项目所有权校验未通过；未上传任何参考图。");
      return;
    }
    if (!file) return;
    const form = new FormData();
    form.append("sourceShotId", sourceShotId);
    form.append("file", file);
    setUploadBusy(sourceShotId);
    setMessage("");
    try {
      const response = await fetch(
        `/api/localminidrama/projects/${projectId}/assets`,
        { method: "POST", body: form },
      );
      const result = await readJson<{
        ok?: boolean;
        data?: { confirmationRequired?: boolean };
        error?: string;
      }>(response);
      if (!response.ok || !result?.ok) {
        throw new Error(result?.error || "本地参考图上传失败。");
      }
      setMessage(
        "本地用户提供的参考图已保存；仍是 needs_confirmation，未获批准，也不能开始视频。",
      );
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "本地参考图上传失败");
    } finally {
      setUploadBusy(null);
    }
  };

  const importTrustedPlan = async () => {
    if (!projectId || !importAvailable) {
      setMessage(importDisabledReason);
      return;
    }
    setImportBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/localminidrama/park-comfy/imports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
      const result = await readJson<{
        ok?: boolean;
        data?: ParkComfyPublicImportStatus;
        error?: string;
      }>(response);
      if (!response.ok || !result?.ok || !result.data) {
        throw new Error(result?.error || "受信任导入失败。");
      }
      setImportStatus(result.data);
      setMessage(
        result.data.state === "needs_confirmation"
          ? "已导入，等待真实用户确认参考图"
          : IMPORT_STATE_LABEL[result.data.state],
      );
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "受信任导入失败");
    } finally {
      setImportBusy(false);
    }
  };

  const confirmReference = async (sourceShotId: string) => {
    if (!projectId || !accessReady) {
      setMessage(accessBlockedReason || "本地项目所有权校验未通过；未确认任何参考图。");
      return;
    }
    setReviewBusy(sourceShotId);
    setMessage("");
    try {
      const response = await fetch("/api/localminidrama/park-comfy/reviews", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId, sourceShotId }),
      });
      const result = await readJson<{
        ok?: boolean;
        data?: ParkComfyPublicReviews;
        error?: string;
      }>(response);
      if (!response.ok || !result?.ok || !result.data) {
        throw new Error(result?.error || "确认参考图失败。");
      }
      setReviewState(result.data);
      setMessage(
        "已记录历史确认回执；真正开始前主机会再次校验当前 ACL 与当前参考图。",
      );
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "确认参考图失败");
    } finally {
      setReviewBusy(null);
    }
  };

  const start = async () => {
    if (!projectId || !capabilityReady || !accessReady) {
      setMessage(startDisabledReason || accessBlockedReason);
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const payload: StartPayload = {
        projectId,
        idempotencyKey: crypto.randomUUID(),
      };
      const response = await fetch("/api/localminidrama/park-comfy/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await readJson<{
        ok?: boolean;
        data?: ParkComfyPublicRun;
        error?: string;
      }>(response);
      if (!response.ok || !result?.ok || !result.data) {
        throw new Error(result?.error || "开始本地制作失败。");
      }
      setSelectedRunId(result.data.runId);
      setMessage("制作运行已创建；进度来自服务端持久状态。");
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "开始失败");
    } finally {
      setBusy(false);
    }
  };

  const resume = async (runId: string) => {
    if (!accessReady) {
      setMessage(accessBlockedReason || "本地项目所有权校验未通过；未执行任何动作。");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(
        `/api/localminidrama/park-comfy/runs/${runId}/actions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "resume" }),
        },
      );
      const result = await readJson<{
        ok?: boolean;
        data?: ParkComfyPublicRun;
        error?: string;
      }>(response);
      if (!response.ok || !result?.ok) {
        throw new Error(result?.error || "动作未生效。");
      }
      setMessage("已按原请求 ID 恢复/查询；未知状态绝不会重发任务。");
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "动作失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="grid gap-4 p-4 xl:grid-cols-[minmax(0,420px)_minmax(0,1fr)]"
      data-park-comfy-access={effectiveAccess}
    >
      <div className="ui-surface border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="font-serif text-2xl">Park Comfy 本地制作</h1>
          <span
            className={`border px-2.5 py-1 text-xs ${statusTone(capabilityReady)}`}
          >
            {capabilityReady ? "视频能力就绪" : "视频能力未就绪"}
          </span>
        </div>
        <p className="ui-muted mt-2 text-xs leading-5">
          显式 <strong>park-comfy</strong> 本地生产 provider，消费冻结
          <strong> local-drama-r1 </strong>
          契约（video / compose），非 Seedance。历史 R3 keyframe 不在本路径。
        </p>

        {accessPending && (
          <div
            role="status"
            data-park-comfy-access="unknown"
            className="mt-3 border border-clay-700/20 bg-white/60 px-3 py-2 text-xs leading-5 text-clay-700"
          >
            <p className="font-semibold">正在检查登录状态</p>
            <p>
              正在确认登录状态与当前项目所有权；完成前不显示项目列表，
              也不会创建、导入或开始任何本地制作。
            </p>
          </div>
        )}

        {accessMessage && (
          <div
            role="status"
            data-park-comfy-access={effectiveAccess}
            className="mt-3 border border-amber-800/20 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900"
          >
            <p className="font-semibold">
              {effectiveAccess === "login"
                ? "登录不可用"
                : "项目所有权不可用"}
            </p>
            <p>{accessMessage}</p>
            <p className="mt-1">
              只有创建该项目并因此被绑定的已验证账号可以导入、开始或恢复制作；
              未绑定项目不会被自动认领。
            </p>
            {effectiveAccess === "login" ? (
              <div className="mt-3 max-w-xs">
                <LinghaoPassportV4LoginButton
                  returnPath="/studio"
                  showChecking
                  showUnavailable
                />
              </div>
            ) : null}
          </div>
        )}

        {authenticatedWithoutProjects && (
          <div
            role="status"
            data-park-comfy-projects="empty"
            className="mt-3 border border-clay-700/20 bg-white/60 px-3 py-2 text-xs leading-5 text-clay-700"
          >
            <p className="font-semibold">已登录，暂无本地项目</p>
            <p>
              当前账号还没有可用的本地项目；请先在 AIstory 创建项目，再回到这里登记、导入并开始制作。
            </p>
          </div>
        )}

        {showProjectPicker ? (
          <label className="ui-copy mt-4 block text-xs">
            当前项目
            <select
              value={projectId ?? ""}
              onChange={(event) => onSelectProject(Number(event.target.value))}
              disabled={projects.length === 0}
              className="ui-input mt-1 h-10 w-full border px-3 text-sm"
            >
              {projects.length === 0 && <option value="">暂无可用项目</option>}
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  #{project.id} {project.title}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <p
            className="ui-muted mt-4 text-xs leading-5"
            data-park-comfy-projects="hidden"
          >
            登录与所有权校验完成前不显示项目列表，避免把其他账号的项目当作当前项目。
          </p>
        )}

        <div className="mt-3 grid gap-2 text-xs">
          {(
            [
              ["video", "本地视频", capability?.video],
              ["composition", "最终合成", capability?.composition],
              ["trustedImport", "受信任导入", capability?.trustedImport],
            ] as const
          ).map(([key, label, part]) => (
            <div
              key={key}
              className="ui-surface-soft border px-3 py-2 leading-5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-clay-700">{label}</span>
                <span
                  className={
                    part?.state === "ready"
                      ? "text-emerald-800"
                      : "text-amber-900"
                  }
                >
                  {part?.state === "ready"
                    ? "就绪"
                    : part?.state === "not_configured"
                      ? "未配置"
                      : part?.state === "contract_unavailable"
                        ? "契约未就绪"
                        : "已阻塞"}
                </span>
              </div>
              {part && part.blockers.length > 0 && (
                <ul className="ui-muted mt-1 list-disc pl-4">
                  {part.blockers.map((blocker) => (
                    <li key={`${blocker.code}-${blocker.message}`}>
                      {blocker.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>

        {trustedImport && trustedImport.state !== "not_configured" && (
          <div
            role="status"
            className="mt-3 border border-amber-800/20 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900"
          >
            <p className="font-semibold">
              受信任导入状态：{trustedImport.state}
              {trustedImportNeedsConfirmation ? "（needs_confirmation）" : ""}
            </p>
            <p>
              needs_confirmation 表示必须由用户在真实产品流程中完成参考评审与确认；
              浏览器 approved=true、服务身份、上传成功或导入成功都不是人工批准。
              已确认回执只是历史证据；真正开始前主机会再次校验当前 ACL 与当前图片。
            </p>
          </div>
        )}

        <p className="ui-muted mt-3 text-[11px] leading-5">
          契约：{capability?.contract ?? "local-drama-r1"} · 操作：
          {(capability?.operations ?? ["video", "compose"]).join(" / ")} · 取消：
          {capability?.cancelSupported === false ? "不支持" : "未知"} · 产物：
          {capability?.artifactMode ?? "未配置"}
        </p>

        {projectContext && (
          <p className="ui-muted mt-3 text-[11px] leading-5">
            服务端项目上下文：{projectContext.project.title} · 剧集{" "}
            {projectContext.project.episodeCount} · 素材{" "}
            {projectContext.counts.media}。镜头与参考素材由服务端受信任清单映射，
            浏览器不能提交 owner/actor/ACL/provider 映射。
          </p>
        )}

        <div className="mt-3 border border-clay-700/20 bg-white/60 px-3 py-2 text-xs leading-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-semibold text-clay-700">本地项目登记</p>
            <span
              className={
                projectRegistration?.projectStatus === "ready"
                  ? "text-emerald-800"
                  : "text-amber-900"
              }
            >
              {projectRegistration
                ? PROJECT_REGISTRATION_LABEL[projectRegistration.projectStatus]
                : "未知"}
            </span>
          </div>
          <p className="ui-muted mt-1">
            产品：{projectRegistration?.label ?? "本地 ComfyUI"} · 状态：
            {projectRegistration
              ? projectRegistration.message
              : "尚未读取本地项目登记状态。"}
          </p>
          {projectRegistration?.projectStatus === "ready" && (
            <p className="mt-1 text-emerald-800">
              仅表示本地项目已登记：不表示 recipe、视频或生成能力就绪；开始按钮仍只由当前
              video/composition 能力决定。
            </p>
          )}
          {projectRegistration?.projectStatus === "pending" && (
            <p className="mt-1 text-amber-900">
              只会查询原注册请求，不会再次提交；页面加载与轮询都不发起登记或重试。
            </p>
          )}
          <button
            type="button"
            onClick={() => void registerLocalProject()}
            disabled={registerBusy || busy || !registerAvailable}
            title={registerTitle}
            className="ui-button-secondary mt-2 h-9 w-full border px-3 text-xs font-semibold"
          >
            {registerBusy ? "登记中…" : "登记到本地 ComfyUI"}
          </button>
          {registerDisabledReason && (
            <p className="mt-1 text-amber-800">{registerDisabledReason}</p>
          )}
          <p className="ui-muted mt-1 text-[11px]">
            浏览器只提交当前项目 ID；标签、登记状态与安全消息由服务端推导，不含主机项目
            ID、工厂请求 ID、成员/令牌或来源证据。
          </p>
        </div>

        <div className="mt-3 border border-amber-800/20 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">
          <p className="font-semibold">
            受信任导入状态：
            {importStatus ? IMPORT_STATE_LABEL[importStatus.state] : "未知"}
          </p>
          <p>
            受信任导入只使用服务端私有配置与导入计划；浏览器只提交当前项目 ID，
            不提交 owner/actor/ACL/provider 映射，也不提交 approved。
          </p>
          {importStatus !== null && !importStatus.configured && (
            <p className="mt-1">
              工厂配置尚未提供：本地分镜与参考图预览仍可见，但“准备本地制作导入”、登记、审图确认与开始制作都保持禁用。
            </p>
          )}
          {importStatus !== null && importStatus.shotCount > 0 && (
            <p>
              {importStatus.configured ? "计划镜头数" : "本地预览分镜数"}：
              {importStatus.shotCount}
            </p>
          )}
          {importStatus?.sourceRevisionLabel && (
            <p>来源修订：{importStatus.sourceRevisionLabel}</p>
          )}
          {importStatus !== null &&
            importStatus.blockers.length > 0 && (
              <ul className="mt-1 list-disc pl-4">
                {importStatus.blockers.map((blocker) => (
                  <li key={`${blocker.code}-${blocker.message}`}>
                    {blocker.message}
                  </li>
                ))}
              </ul>
            )}
        </div>

        {importStatus !== null && importStatus.shots.length > 0 && (
          <div className="mt-3 border border-amber-800/20 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">
            <p className="font-semibold">
              当前 LocalMiniDrama 分镜（{importStatus.shots.length}）
            </p>
            <p>
              参考图必须是<span className="font-semibold">本地用户提供的测试文件</span>：
              非 AI 生成、未批准，仅用于导入前的本地确认。上传后仍需走既有真实评审中继与配方。
            </p>
            <p className="mt-1">{REFERENCE_STAGE_LEGEND}</p>
            {importStatus !== null && !importStatus.configured && (
              <p className="mt-1">
                当前预览只来自 AIstory 本地项目与 ProjectAsset；未读取工厂令牌、未联系工厂主机、也未导入。
              </p>
            )}
            <ul className="mt-2 space-y-2">
              {importStatus.shots.map((shot) => (
                <li
                  key={shot.sourceShotId}
                  className="ui-surface grid gap-1 border p-2 sm:grid-cols-[minmax(0,1fr)_auto]"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">#{shot.order}</span>
                      <span className="break-all">{shot.label}</span>
                      <span className="ui-primary">
                        {REFERENCE_STATE_LABEL[shot.referenceState]}
                      </span>
                    </div>
                    <span className="ui-muted break-all text-[10px]">
                      {shot.sourceShotId}
                    </span>
                  </div>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    aria-label={`为镜头 ${shot.order} 上传本地用户提供的参考图`}
                    disabled={
                      !accessReady ||
                      uploadBusy === shot.sourceShotId ||
                      shot.referenceState === "ready"
                    }
                    onChange={(event) => {
                      const input = event.currentTarget;
                      const file = input.files?.[0];
                      input.value = "";
                      void uploadLocalReference(shot.sourceShotId, file);
                    }}
                    className="max-w-full text-[11px]"
                  />
                </li>
              ))}
            </ul>
            {uploadBusy !== null && (
              <p className="mt-1">正在保存本地参考图…</p>
            )}
          </div>
        )}

        <button
          type="button"
          onClick={() => void importTrustedPlan()}
          disabled={
            importBusy ||
            !importAvailable ||
            importStatus?.state === "needs_confirmation" ||
            importStatus?.state === "unknown"
          }
          title={importTitle}
          className="ui-button-secondary mt-4 h-11 w-full border px-4 text-sm font-semibold"
        >
          {importBusy ? "导入中…" : "准备本地制作导入"}
        </button>
        {importDisabledReason && (
          <p className="mt-2 text-xs text-amber-800">{importDisabledReason}</p>
        )}
        {importStatus?.state === "needs_confirmation" && (
          <p className="ui-primary mt-2 text-xs">
            已导入，等待真实用户确认参考图
          </p>
        )}
        {reviewAccess === "login" && (
          <p className="mt-2 text-xs text-amber-800">
            本机共享工作区可以制作和查看素材；向工厂确认参考图仍需已登录的真实项目创建者。
          </p>
        )}
        {reviewAccess === "unavailable" && (
          <p className="mt-2 text-xs text-amber-800">
            参考图确认服务暂不可用；本地项目与素材仍可继续使用。
          </p>
        )}

        {reviewState !== null && reviewState.available && (
          <div className="mt-4 border border-amber-800/20 bg-amber-50 px-3 py-3 text-xs leading-5 text-amber-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-serif text-lg">参考图确认</h2>
              <span className="ui-muted text-[11px]">
                {reviewState.shots.filter((shot) => shot.state === "approved_historical").length}
                /{reviewState.shots.length} 历史回执
              </span>
            </div>
            <p className="mt-1">{reviewState.notice}</p>
            <div className="mt-2 space-y-2">
              {reviewState.shots.map((shot) => (
                <article
                  key={shot.sourceShotId}
                  className="ui-surface grid gap-2 border p-2 sm:grid-cols-[96px_minmax(0,1fr)]"
                >
                  <div className="bg-black/5">
                    {shot.referenceUrl ? (
                      // Owner-scoped controlled ProjectAsset route; no raw
                      // cache/provider URL is present.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={shot.referenceUrl}
                        alt={`镜头 ${shot.order} 参考图`}
                        className="h-20 w-24 object-cover"
                      />
                    ) : (
                      <div className="flex h-20 w-24 items-center justify-center text-[10px]">
                        无可显示图片
                      </div>
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">#{shot.order}</span>
                      <span className="break-all">{shot.sourceShotId}</span>
                      <span className="ui-primary">
                        {REVIEW_STATE_LABEL[shot.state]}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void confirmReference(shot.sourceShotId)}
                      disabled={
                        !accessReady ||
                        reviewBusy === shot.sourceShotId ||
                        shot.state === "approved_historical"
                      }
                      className="ui-button-secondary mt-2 h-8 border px-3 text-xs font-semibold"
                    >
                      {reviewBusy === shot.sourceShotId
                        ? "确认中…"
                        : shot.state === "approved_historical"
                          ? "已确认（历史回执）"
                          : "确认此参考图"}
                    </button>
                    {shot.blockers.length > 0 && (
                      <ul className="mt-1 list-disc pl-4">
                        {shot.blockers.map((blocker) => (
                          <li key={`${blocker.code}-${blocker.message}`}>
                            {blocker.message}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </article>
              ))}
            </div>
            <p className="mt-2 text-[11px]">
              浏览器只提交项目 ID 与镜头 ID；reviewedBy、哈希、上下文、生产/镜头 ID
              与修订都由服务端从受信任导入与当前图片推导。
            </p>
          </div>
        )}

        <button
          type="button"
          onClick={() => void start()}
          disabled={busy || Boolean(startDisabledReason)}
          title={startDisabledReason}
          className="ui-button-primary mt-4 h-11 w-full px-4 text-sm font-semibold"
        >
          {busy ? "处理中…" : "开始本地三镜头制作"}
        </button>
        {startDisabledReason && (
          <p className="mt-2 text-xs text-amber-800">{startDisabledReason}</p>
        )}
        {message && <p className="ui-primary mt-2 text-xs">{message}</p>}

        <div className="mt-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-serif text-lg">制作运行</h2>
            <span className="ui-muted text-xs">{runs.length} 条</span>
          </div>
          {runs.length === 0 ? (
            <p className="ui-muted ui-border mt-2 border border-dashed px-3 py-4 text-xs">
              当前项目尚无 park-comfy 制作运行。
            </p>
          ) : (
            <select
              value={selectedRunId}
              onChange={(event) => setSelectedRunId(event.target.value)}
              className="ui-input mt-2 h-10 w-full border px-3 text-sm"
            >
              {runs.map((run) => (
                <option key={run.runId} value={run.runId}>
                  {RUN_STATUS_LABEL[run.status]} · {run.runId.slice(0, 18)}…
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      <div className="ui-surface min-w-0 border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-serif text-xl">镜头进度</h2>
          {selectedRun && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void resume(selectedRun.runId)}
                disabled={busy}
                className="ui-button-secondary h-8 border px-3 text-xs"
              >
                恢复 / 查询
              </button>
            </div>
          )}
        </div>
        {selectedRun ? (
          <>
            <div className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
              <div className="ui-surface-soft border px-3 py-2">
                状态：{RUN_STATUS_LABEL[selectedRun.status]}
              </div>
              <div className="ui-surface-soft border px-3 py-2">
                合成：{selectedRun.composition.state}
              </div>
              <div className="ui-surface-soft break-all border px-3 py-2">
                运行：{selectedRun.runId}
              </div>
              <div className="ui-surface-soft break-all border px-3 py-2">
                快照：{selectedRun.contextRevision.slice(0, 20)}…
              </div>
            </div>
            <div className="mt-3 text-xs">
              {selectedRun.composition.artifact.adopted &&
              selectedRun.composition.artifact.metadata ? (
                <ControlledAdoptedVideo
                  artifact={selectedRun.composition.artifact.metadata}
                  title="最终合成"
                />
              ) : selectedRun.composition.artifact.state === "verified" ? (
                <p className="border border-amber-800/20 bg-amber-50 px-3 py-2 text-amber-900">
                  最终合成字节已验证，但尚未采用到 ProjectAsset；当前没有可播放或下载的受控地址。
                </p>
              ) : null}
            </div>
            {selectedRun.blockers.length > 0 && (
              <div className="mt-3 border border-amber-800/20 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                {selectedRun.blockers.map((blocker) => (
                  <p key={`${blocker.code}-${blocker.message}`}>
                    {blocker.message}
                  </p>
                ))}
              </div>
            )}
            <div className="mt-3 space-y-3">
              {selectedRun.shots.map((shot) => (
                <article
                  key={shot.shotId}
                  className="ui-surface grid gap-2 border p-3 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-clay-700">
                        {shot.shotId}
                      </span>
                      <span className="ui-muted">
                        修订 {shot.shotRevision}
                      </span>
                      <span className="ui-primary">
                        {SHOT_STATE_LABEL[shot.state]}
                      </span>
                    </div>
                    <p className="ui-muted mt-1 break-all">
                      请求 ID：{shot.requestId}
                    </p>
                    <p className="ui-muted mt-1">
                      取消：不支持（cancelSupported=false）；未知结果只做同请求查询，
                      不会报告为已取消。
                    </p>
                    <p className="ui-muted mt-1">
                      主机任务：
                      {shot.providerJobKnown ? "已绑定（不回传）" : "未知"}
                    </p>
                    {shot.artifact && (
                      <p className="ui-muted mt-1 break-all">
                        视频：{shot.artifact.mime} · {shot.artifact.bytes} bytes ·{" "}
                        {shot.artifact.width}×{shot.artifact.height} ·{" "}
                        {shot.artifact.fps} fps · {shot.artifact.frames} 帧 ·{" "}
                        {shot.artifact.hasAudio ? "含音频" : "无音频"} ·{" "}
                        {shot.artifact.adopted ? "已采用" : "未采用"} ·{" "}
                        {shot.artifact.sha256.slice(0, 16)}…
                      </p>
                    )}
                    {shot.artifact && (
                      <ControlledAdoptedVideo
                        artifact={shot.artifact}
                        title={shot.shotId}
                      />
                    )}
                    {shot.state === "video_verified" && (
                      <p className="mt-1 border border-amber-800/20 bg-amber-50 px-2 py-1 text-amber-900">
                        视频字节已验证，但尚未采用到 ProjectAsset；当前没有可播放或下载的受控地址。
                      </p>
                    )}
                    {shot.blockers.length > 0 && (
                      <ul className="mt-1 list-disc pl-4 text-amber-900">
                        {shot.blockers.map((blocker) => (
                          <li key={`${blocker.code}-${blocker.message}`}>
                            {blocker.message}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </article>
              ))}
            </div>
            <p className="ui-muted mt-3 text-[11px] leading-5">
              浏览器 DTO 不包含提示词、provider token、文件路径、workflow JSON、
              actor/ACL、主机 URL、context/job id 或服务凭证。合成只有在全部镜头
              字节校验并采用后才作为一个 host compose 操作提交。
            </p>
          </>
        ) : (
          <p className="ui-muted ui-border mt-3 border border-dashed p-5 text-sm">
            选择或创建一条制作运行后查看逐镜头进度。
          </p>
        )}
      </div>
    </section>
  );
}
