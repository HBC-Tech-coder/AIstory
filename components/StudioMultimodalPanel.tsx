"use client";

import Image from "next/image";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import { StudioSoundConfiguration } from "@/components/StudioSoundConfiguration";
import { StudioVideoErrorNotice } from "@/components/StudioVideoErrorNotice";
import { videoErrorMessage } from "@/lib/studio-media/videoErrorMessage";

import {
  isGenerationKind,
  isSafeStudioMediaAssetUrl,
  isStudioMediaAsset,
  isStudioMediaJobStatus,
  isStudioMediaJsonValue,
  isStudioMediaKind,
  isUnderstandingInputKind,
  STUDIO_MEDIA_API_BASE,
  type GenerationKind,
  type GenerationRequest,
  type StudioMediaAsset,
  type StudioMediaCapabilities,
  type StudioMediaJob,
  type StudioMediaKind,
  type StudioMediaProcessing,
  type StudioMediaSelection,
  type StudioMediaUnavailableEntry,
  type StudioMediaVoiceOption,
  type UnderstandingInputKind,
  type UnderstandingOperation,
  type UnderstandingTurn,
} from "@/lib/studio-media/contracts";
import {
  isUnderstandingOperation,
  parseUnderstandingDefaults,
  selectUnderstandingModel,
} from "@/lib/studio-media/defaultSelection";
import {
  appendUnderstandingExchange,
  buildUnderstandingRequest,
  formatModelLabel,
  isUnavailableRelevant,
  resolveEffectiveVoice,
  snapshotUnderstandingHistory,
  SOUND_UNCONFIGURED_MESSAGE,
  speechVoiceBlockReason,
} from "../lib/studio-media/formPolicy";
import { chooseSupported, imageGenerationSizes, videoGenerationOptions } from "@/lib/studio-media/generationOptions";

export type StudioMultimodalPanelMode = "understanding" | "generation";

type StudioMultimodalPanelProps = {
  mode: StudioMultimodalPanelMode;
};

type AnyStudioKind = UnderstandingInputKind | GenerationKind;

type LoadState = "idle" | "loading" | "ready" | "error";

type ResultState =
  | { status: "idle" }
  | { status: "loading"; message: string }
  | {
      status: "error";
      message: string;
      jobQueryFailed?: boolean;
      /** Explicit delivery retry is offered only for a retrievable delivery failure. */
      retrievable?: boolean;
    }
  | { status: "canceled"; message: string }
  | {
      status: "ready";
      text?: string;
      asset?: StudioMediaAsset;
      model?: string;
      processing?: StudioMediaProcessing;
    };

type PollSession = {
  jobId: string;
  nonce: number;
  model: string;
};

type RecentGeneration = {
  id: string;
  kind: "text" | "image" | "video" | "speech" | "sound";
  status: string;
  model: string;
  createdAt: string;
  asset?: StudioMediaAsset;
  text?: string;
  nativeAudio?: boolean;
  nativeVideo?: boolean;
  originalAsset?: StudioMediaAsset;
};

type ActiveVideoJob = {
  id: string;
  status: "submitting" | "pending" | "queued" | "running" | "submission_uncertain";
  model: string;
  createdAt: string;
  resolution: string | null;
  duration: number | null;
  hasProviderTask: boolean;
};

type UploadKind = StudioMediaKind;

type MutableSelectionLimits = {
  -readonly [K in keyof NonNullable<StudioMediaSelection["limits"]>]: NonNullable<
    StudioMediaSelection["limits"]
  >[K];
};

const UNDERSTANDING_KINDS: readonly { value: UnderstandingInputKind; label: string }[] = [
  { value: "text", label: "文字" },
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "audio", label: "音频" },
];

const GENERATION_KINDS: readonly { value: GenerationKind; label: string }[] = [
  { value: "text", label: "文字" },
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "speech", label: "朗读配音" },
  { value: "sound", label: "环境音效" },
];

const UNDERSTANDING_PRESETS: Record<UnderstandingInputKind, readonly string[]> = {
  text: ["请客观描述这段文字的内容。"],
  image: ["请客观描述这张图片的内容。", "请识别图片中的文字（OCR）。"],
  video: ["请客观描述视频内容。", "请列出视频中主要物体出现和消失的时间点。"],
  audio: ["请分析这段音频的内容。"],
};

const DEFAULT_IMAGE_SIZE = "2048x2048";
const FIRST_FRAME_RATIOS = ["16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16"] as const;
const FRAME_SHAPES: Record<string, [number, number]> = {
  "16:9": [2560, 1440], "3:2": [2160, 1440], "4:3": [1920, 1440],
  "1:1": [1440, 1440], "3:4": [1440, 1920], "2:3": [1440, 2160], "9:16": [1440, 2560],
};
const DELIVERY_PRESETS = [
  { value: "hd720", label: "HD 720p" }, { value: "fhd1080", label: "Full HD 1080p" },
  { value: "qhd1440", label: "QHD 1440p（2560×1440 为 16:9）" },
  { value: "uhd4k", label: "4K UHD（3840×2160 为 16:9）" },
  { value: "dci2k", label: "DCI 2K（2048×1080）" },
  { value: "dci4k", label: "DCI 4K（4096×2160）" },
] as const;
// Provider's published nominal sizes; adaptive/first-frame outputs must be
// measured after generation instead. See the current Ark create-task API.
const ARK_NATIVE_SIZES: Record<string, Record<string, [number, number]>> = {
  "480p": { "16:9": [854, 480], "4:3": [752, 560], "1:1": [640, 640],
    "3:4": [560, 752], "9:16": [480, 854], "21:9": [992, 432] },
  "720p": { "16:9": [1280, 720], "4:3": [1112, 834], "1:1": [960, 960],
    "3:4": [834, 1112], "9:16": [720, 1280], "21:9": [1470, 630] },
  "1080p": { "16:9": [1920, 1080], "4:3": [1664, 1248], "1:1": [1440, 1440],
    "3:4": [1248, 1664], "9:16": [1080, 1920], "21:9": [2206, 946] },
  "4k": { "16:9": [3840, 2160], "4:3": [3326, 2494], "1:1": [2880, 2880],
    "3:4": [2494, 3326], "9:16": [2160, 3840], "21:9": [4398, 1886] },
};
const ARK_20_480: Record<string, [number, number]> = {
  ...ARK_NATIVE_SIZES["480p"], "16:9": [864, 496], "9:16": [496, 864],
};
function nativeVideoDimensions(model: string, resolution: string, ratio: string): [number, number] | null {
  if (ratio === "adaptive") return null;
  if (/seedance-2[-.]0/i.test(model) && resolution === "480p") return ARK_20_480[ratio] ?? null;
  return ARK_NATIVE_SIZES[resolution]?.[ratio] ?? null;
}
function deliveryDimensions(preset: string, ratio: string): [number, number] | null {
  if (preset === "dci2k") return ratio === "dci" ? [2048, 1080] : null;
  if (preset === "dci4k") return ratio === "dci" ? [4096, 2160] : null;
  const edge = ({ hd720: 720, fhd1080: 1080, qhd1440: 1440, uhd4k: 2160 } as Record<string, number>)[preset];
  const shape = ({ "16:9": [16, 9], "3:2": [3, 2], "4:3": [4, 3], "1:1": [1, 1],
    "3:4": [3, 4], "2:3": [2, 3], "9:16": [9, 16] } as Record<string, [number, number]>)[ratio];
  if (!edge || !shape) return null;
  const [w, h] = shape;
  return w >= h ? [Math.round(edge * w / h / 2) * 2, edge] : [edge, Math.round(edge * h / w / 2) * 2];
}
const DEFAULT_VIDEO_RATIO = "16:9";
const DEFAULT_DURATION = 10;

const ACCEPT_BY_KIND: Record<UploadKind, string> = {
  image: "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp",
  video: "video/mp4,.mp4",
  audio: "audio/wav,audio/x-wav,audio/wave,audio/mpeg,.wav,.mp3",
};

const ACCEPTED_MIME_BY_KIND: Record<UploadKind, readonly string[]> = {
  image: ["image/png", "image/jpeg", "image/jpg", "image/webp"],
  video: ["video/mp4", "application/mp4"],
  audio: ["audio/wav", "audio/x-wav", "audio/wave", "audio/mpeg", "audio/mp3"],
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readNumberList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is number => typeof item === "number" && Number.isFinite(item),
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") return true;
  return (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    error.name === "AbortError"
  );
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  if (typeof error === "string" && error.trim().length > 0) return error;
  return "请求失败，请稍后重试。";
}

async function requestData(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(url, { cache: "no-store", ...init, signal });
  let payload: unknown = null;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    payload = null;
  }
  const envelope = asRecord(payload);
  const serverError =
    envelope && typeof envelope.error === "string" && envelope.error.trim().length > 0
      ? envelope.error.trim()
      : null;
  const errorCode = envelope ? readString(envelope.code) : null;
  if (!response.ok) {
    throw new Error(videoErrorMessage(errorCode, serverError ?? `请求失败（HTTP ${response.status}）。`));
  }
  if (!envelope || envelope.ok !== true) {
    throw new Error(serverError ?? "服务端未返回有效的成功响应。");
  }
  return envelope.data;
}

function readVoiceOptions(value: unknown): StudioMediaVoiceOption[] {
  if (!Array.isArray(value)) return [];
  const items: readonly unknown[] = value;
  const options: StudioMediaVoiceOption[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const record = asRecord(raw);
    const id = typeof raw === "string" ? readString(raw) : readString(record?.id);
    if (!id || seen.has(id)) continue;
    const label =
      typeof raw === "string"
        ? id
        : readString(record?.label) ?? readString(record?.name) ?? id;
    seen.add(id);
    options.push({ id, label });
  }
  return options;
}

function parseSelectionLimits(value: unknown): StudioMediaSelection["limits"] | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const limits: MutableSelectionLimits = {};

  const resolutions = readStringList(record.resolutions);
  if ("resolutions" in record) limits.resolutions = resolutions;
  const resolution = readStringList(record.resolution);
  if ("resolution" in record) limits.resolution = resolution;

  const ratios = readStringList(record.ratios);
  if ("ratios" in record) limits.ratios = ratios;
  const ratio = readStringList(record.ratio);
  if ("ratio" in record) limits.ratio = ratio;

  const voices = readVoiceOptions(record.voices);
  if (voices.length > 0) limits.voices = voices;
  const defaultVoice = readString(record.defaultVoice);
  if (defaultVoice) limits.defaultVoice = defaultVoice;

  const durations = readNumberList(record.durations);
  if (durations.length > 0) limits.durations = durations;
  const durationRange = asRecord(record.duration);
  if (durationRange) {
    const min = readFiniteNumber(durationRange.min);
    const max = readFiniteNumber(durationRange.max);
    limits.duration = {
      ...(min !== null ? { min } : {}),
      ...(max !== null ? { max } : {}),
    };
  } else {
    const durationList = readNumberList(record.duration);
    if (durationList.length > 0) limits.duration = durationList;
  }

  const minDuration = readFiniteNumber(record.minDuration);
  if (minDuration !== null) limits.minDuration = minDuration;
  const maxDuration = readFiniteNumber(record.maxDuration);
  if (maxDuration !== null) limits.maxDuration = maxDuration;
  const minDurationSeconds = readFiniteNumber(record.minDurationSeconds);
  if (minDurationSeconds !== null) limits.minDurationSeconds = minDurationSeconds;
  const maxDurationSeconds = readFiniteNumber(record.maxDurationSeconds);
  if (maxDurationSeconds !== null) limits.maxDurationSeconds = maxDurationSeconds;

  const speedRange = asRecord(record.speed);
  if (speedRange) {
    const min = readFiniteNumber(speedRange.min);
    const max = readFiniteNumber(speedRange.max);
    limits.speed = {
      ...(min !== null ? { min } : {}),
      ...(max !== null ? { max } : {}),
    };
  }

  const fps = readNumberList(record.fps);
  if (fps.length > 0) limits.fps = fps;
  const sizes = readStringList(record.sizes);
  if ("sizes" in record) limits.sizes = sizes;
  const channels = readStringList(record.channels);
  if (channels.length > 0) limits.channels = channels;

  const sampleRates = readNumberList(record.sampleRates);
  if (sampleRates.length > 0) limits.sampleRates = sampleRates;
  const bitDepths = readNumberList(record.bitDepths);
  if (bitDepths.length > 0) limits.bitDepths = bitDepths;
  const formats = readStringList(record.formats);
  if (formats.length > 0) limits.formats = formats;

  const sampleRate = readFiniteNumber(record.sampleRate);
  if (sampleRate !== null) limits.sampleRate = sampleRate;
  const bitDepth = readFiniteNumber(record.bitDepth);
  if (bitDepth !== null) limits.bitDepth = bitDepth;
  const format = readString(record.format);
  if (format) limits.format = format;

  if (record.fast === true) limits.fast = true;
  if (record.supportsFirstFrame === true) limits.supportsFirstFrame = true;
  if (record.native4k === true) limits.native4k = true;
  if (record.threeDimensionalAudio === true) limits.threeDimensionalAudio = true;
  const nativeResolutions = readStringList(record.nativeResolutions);
  if (nativeResolutions.length > 0) limits.nativeResolutions = nativeResolutions;

  return limits;
}

function parseCapabilities(data: unknown): StudioMediaCapabilities {
  const record = asRecord(data);
  if (!record) throw new Error("能力接口返回格式无效。");
  if (!Array.isArray(record.selections)) throw new Error("能力接口缺少模型清单。");

  const selectionItems: readonly unknown[] = record.selections;
  const selections: StudioMediaSelection[] = [];
  for (const raw of selectionItems) {
    const item = asRecord(raw);
    if (!item) continue;
    const id = readString(item.id);
    const label = readString(item.label);
    const model = readString(item.model);
    if (!id || !label || !model) continue;
    const limits = parseSelectionLimits(item.limits);
    selections.push({
      id,
      label,
      model,
      operations: readStringList(item.operations),
      verifiedOperations: readStringList(item.verifiedOperations),
      ...(item.activationUnknown === true ? { activationUnknown: true } : {}),
      ...(limits ? { limits } : {}),
    });
  }

  const limitRecord = asRecord(record.limits);
  const readLimit = (key: string): number => {
    const value = readFiniteNumber(limitRecord?.[key]);
    return value !== null && value >= 0 ? value : 0;
  };
  const unavailableItems: readonly unknown[] = Array.isArray(record.unavailable)
    ? record.unavailable
    : [];
  const unavailable: StudioMediaUnavailableEntry[] = [];
  for (const entry of unavailableItems) {
    if (typeof entry === "string" || asRecord(entry) !== null) {
      unavailable.push(entry as StudioMediaUnavailableEntry);
    }
  }

  return {
    selections,
    defaults: parseUnderstandingDefaults(record.defaults),
    limits: {
      imageBytes: readLimit("imageBytes"),
      videoBytes: readLimit("videoBytes"),
      audioBytes: readLimit("audioBytes"),
    },
    unavailable,
  };
}

function readProcessing(value: unknown): StudioMediaProcessing | undefined {
  if (value === undefined) return undefined;
  if (isStudioMediaJsonValue(value)) return value;
  const record = asRecord(value);
  return record ?? undefined;
}

function readJob(value: unknown): StudioMediaJob | null {
  const record = asRecord(value);
  if (!record) return null;
  const id = readString(record.id);
  const rawStatus = typeof record.status === "string" ? record.status : "";
  const status = rawStatus === "succeeded" ? "completed"
    : ["delivery_failed", "processing_failed", "submission_uncertain", "cancelled", "expired"].includes(rawStatus) ? "failed"
    : record.status === "submitting" ? "queued"
    : ["pending", "processing"].includes(rawStatus) ? "running" : record.status;
  if (!id || !isStudioMediaJobStatus(status)) return null;
  const jobStatus = status;
  let parsedAsset: StudioMediaAsset | undefined;
  if (record.asset !== undefined) {
    if (!isStudioMediaAsset(record.asset)) return null;
    parsedAsset = record.asset;
  }
  const code = readString(record.errorCode);
  const retryAfterSeconds = readFiniteNumber(record.retryAfterSeconds);
  const error = code
    ? videoErrorMessage(code, undefined, retryAfterSeconds ?? undefined)
    : readString(record.error) ?? undefined;
  const processing = readProcessing(record.processing);
  // Only a raw delivery_failed job that the server marks retrievable may be
  // retried; processing_failed and every other failure stay non-retrievable.
  const retrievable = rawStatus === "delivery_failed" && record.retrievable === true;
  return {
    id,
    status: jobStatus,
    ...(parsedAsset ? { asset: parsedAsset } : {}),
    ...(error ? { error } : {}),
    ...(processing !== undefined ? { processing } : {}),
    ...(retrievable ? { retrievable: true } : {}),
  };
}

function parseJobQueryResult(data: unknown): StudioMediaJob {
  const record = asRecord(data);
  const job = record ? readJob(record.job) : null;
  if (!job) throw new Error("任务接口返回格式无效。");
  return job;
}

function parseUnderstandingResult(data: unknown): { text: string; model?: string } {
  const record = asRecord(data);
  if (!record) throw new Error("理解接口返回格式无效。");
  const text = readString(record.text) ?? readString(record.answer);
  if (!text) throw new Error("理解接口未返回文本结果。");
  const model = readString(record.model) ?? undefined;
  return { text, ...(model ? { model } : {}) };
}

function parseTextResult(data: unknown): { text: string; model?: string } {
  const record = asRecord(data);
  const text = record ? readString(record.text) : null;
  if (!record || !text) throw new Error("生成接口未返回文本结果。");
  const model = readString(record.model) ?? undefined;
  return { text, ...(model ? { model } : {}) };
}

function parseAssetResult(data: unknown): {
  asset: StudioMediaAsset;
  model?: string;
  processing?: StudioMediaProcessing;
} {
  const record = asRecord(data);
  const asset = record ? record.asset : undefined;
  if (!record || !isStudioMediaAsset(asset)) {
    throw new Error("生成接口未返回有效素材。");
  }
  const model = readString(record.model) ?? undefined;
  const processing = readProcessing(record.processing);
  return {
    asset,
    ...(model ? { model } : {}),
    ...(processing !== undefined ? { processing } : {}),
  };
}

function parseVideoResult(data: unknown): StudioMediaJob {
  const record = asRecord(data);
  const job = record ? readJob(record.job) : null;
  if (!job) throw new Error("视频生成接口未返回有效任务。");
  return job;
}

function describeUnavailable(entry: unknown): string {
  if (typeof entry === "string") return entry.trim() || "服务端未说明原因。";
  const record = asRecord(entry);
  if (!record) return "服务端返回了无法解析的不可用项。";
  const label =
    readString(record.label) ??
    readString(record.name) ??
    readString(record.model) ??
    readString(record.id);
  const reason =
    readString(record.reason) ??
    readString(record.message) ??
    readString(record.error) ??
    readString(record.code);
  if (label && reason && label !== reason) return `${label}：${reason}`;
  if (reason) return reason;
  if (label) return `${label}（服务端未说明原因）`;
  return "服务端未说明原因。";
}

function resolveDurationRange(selection: StudioMediaSelection | null): {
  min: number;
  max: number;
} {
  const limits = selection?.limits;
  const mins: number[] = [];
  const maxs: number[] = [];
  const addRange = (min: unknown, max: unknown) => {
    const minValue = readFiniteNumber(min);
    const maxValue = readFiniteNumber(max);
    if (minValue !== null) mins.push(minValue);
    if (maxValue !== null) maxs.push(maxValue);
  };
  addRange(limits?.minDuration, limits?.maxDuration);
  addRange(limits?.minDurationSeconds, limits?.maxDurationSeconds);
  if (limits?.duration) {
    if (Array.isArray(limits.duration)) {
      const values = limits.duration.filter((value) => Number.isFinite(value));
      if (values.length > 0) {
        mins.push(Math.min(...values));
        maxs.push(Math.max(...values));
      }
    } else {
      addRange(limits.duration.min, limits.duration.max);
    }
  }
  if (limits?.durations && limits.durations.length > 0) {
    mins.push(Math.min(...limits.durations));
    maxs.push(Math.max(...limits.durations));
  }
  const min = Math.max(0.5, mins.length > 0 ? Math.min(...mins) : 4);
  const fallbackMax = /seedance-2[-.]5/i.test(selection?.model ?? "") ? 30 : 15;
  const max = Math.max(min, maxs.length > 0 ? Math.max(...maxs) : fallbackMax);
  return { min, max };
}

function isAcceptedFile(file: File, kind: UploadKind): boolean {
  const mime = file.type.toLowerCase();
  if (ACCEPTED_MIME_BY_KIND[kind].includes(mime)) return true;
  const name = file.name.toLowerCase();
  if (kind === "image") return /\.(png|jpe?g|webp)$/.test(name);
  if (kind === "video") return /\.mp4$/.test(name);
  return /\.(wav|mp3)$/.test(name);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "未知";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatChannelCount(channels: number): string {
  if (channels === 1) return "单声道";
  if (channels === 2) return "立体声（双声道）";
  return `${channels} 声道`;
}

function formatProcessing(value: StudioMediaProcessing | undefined): string | null {
  if (value === undefined) return null;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "处理信息无法序列化为文本。";
  }
}

function AssetPreview({ asset }: { asset: StudioMediaAsset }) {
  if (asset.kind === "image") {
    return (
      <div className="relative mt-3 h-64 w-full border border-blue-900/20 bg-white">
        <Image
          src={asset.url}
          alt={asset.name}
          fill
          unoptimized
          sizes="(min-width: 1024px) 640px, 100vw"
          className="object-contain"
        />
      </div>
    );
  }
  if (asset.kind === "video") {
    return (
      <video
        controls
        preload="metadata"
        src={asset.url}
        className="mt-3 max-h-80 w-full border border-blue-900/20 bg-black"
      />
    );
  }
  return (
    <audio
      controls
      preload="metadata"
      src={asset.url}
      className="mt-3 w-full border border-blue-900/20 bg-white p-1"
    />
  );
}

function AssetFacts({ asset }: { asset: StudioMediaAsset }) {
  const facts: { label: string; value: string }[] = [
    { label: "名称", value: asset.name },
    { label: "类型", value: asset.mime },
    { label: "大小", value: formatBytes(asset.bytes) },
  ];
  if (asset.width !== undefined || asset.height !== undefined) {
    facts.push({
      label: "尺寸",
      value: `${asset.width ?? "未知"} × ${asset.height ?? "未知"}`,
    });
  }
  if (asset.duration !== undefined) {
    facts.push({ label: "时长", value: `${asset.duration} 秒` });
  }
  if (asset.sampleRate !== undefined) {
    facts.push({ label: "采样率", value: `${asset.sampleRate} Hz` });
  }
  if (asset.channels !== undefined) {
    facts.push({ label: "声道", value: formatChannelCount(asset.channels) });
  }
  return (
    <div className="mt-3 border border-blue-900/15 bg-white p-3 text-xs">
      <div className="font-medium text-clay-700">服务端返回的实际素材</div>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        {facts.map((fact) => (
          <div key={fact.label} className="contents">
            <dt className="ui-muted">{fact.label}</dt>
            <dd className="break-all text-clay-700">{fact.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function ProcessingDetails({ processing }: { processing: StudioMediaProcessing | undefined }) {
  const text = formatProcessing(processing);
  if (!text) return null;
  return (
    <details className="mt-3 border border-blue-900/15 bg-white p-3 text-xs">
      <summary className="cursor-pointer font-medium text-clay-700">服务端处理详情</summary>
      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all bg-blue-50/40 p-2 text-[11px] leading-5 text-clay-600">
        {text}
      </pre>
    </details>
  );
}

export function StudioMultimodalPanel({ mode }: StudioMultimodalPanelProps) {
  const isUnderstanding = mode === "understanding";
  const idPrefix = `studio-multimodal-${mode}`;

  const [kind, setKind] = useState<AnyStudioKind>("text");
  const [selectionId, setSelectionId] = useState("");
  const [understandingManualSelections, setUnderstandingManualSelections] = useState<
    Partial<Record<UnderstandingOperation, string>>
  >({});
  const [capabilities, setCapabilities] = useState<StudioMediaCapabilities | null>(null);
  const [capabilitiesState, setCapabilitiesState] = useState<LoadState>("loading");
  const [capabilitiesError, setCapabilitiesError] = useState<string | null>(null);
  const [capabilitiesToken, setCapabilitiesToken] = useState(0);

  const [asset, setAsset] = useState<StudioMediaAsset | null>(null);
  const [assetUploading, setAssetUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [frameRatio, setFrameRatio] = useState("original");
  const [frameFit, setFrameFit] = useState<"contain" | "crop">("contain");
  const [preparedFrame, setPreparedFrame] = useState<StudioMediaAsset | null>(null);
  const [videoPreset, setVideoPreset] = useState("fhd1080");
  const [videoDeliveryRatio, setVideoDeliveryRatio] = useState("16:9");
  const [videoDeliveryFit, setVideoDeliveryFit] = useState<"contain" | "crop">("contain");
  const [videoConversionBusy, setVideoConversionBusy] = useState(false);
  const [videoConversionError, setVideoConversionError] = useState<string | null>(null);
  const [videoConvertedAsset, setVideoConvertedAsset] = useState<StudioMediaAsset | null>(null);
  const [videoConversions, setVideoConversions] = useState<StudioMediaAsset[]>([]);

  // Single unified understanding draft (instruction + source + question).
  const [question, setQuestion] = useState("");
  const [history, setHistory] = useState<UnderstandingTurn[]>([]);
  const [fps, setFps] = useState("1");

  const [prompt, setPrompt] = useState("");
  const [imageSize, setImageSize] = useState<string>(DEFAULT_IMAGE_SIZE);
  const [videoResolution, setVideoResolution] = useState<string>("720p");
  const [ratio, setRatio] = useState<string>(DEFAULT_VIDEO_RATIO);
  const [duration, setDuration] = useState<string>(String(DEFAULT_DURATION));
  const [matchReference, setMatchReference] = useState(false);
  const [voice, setVoice] = useState("");
  const [speed, setSpeed] = useState("1");
  const [channel, setChannel] = useState<"mono" | "stereo">("stereo");
  const [speechContainer, setSpeechContainer] = useState<"wav" | "mp3">("wav");
  const [speechCodec, setSpeechCodec] = useState<"pcm" | "mp2" | "mp3">("pcm");
  const [speechSampleRate, setSpeechSampleRate] = useState("48000");
  const [speechBitDepth, setSpeechBitDepth] = useState("24");
  const [speechDuration, setSpeechDuration] = useState("");
  const [conversionBusy, setConversionBusy] = useState(false);
  const [conversionError, setConversionError] = useState<string | null>(null);
  const [convertedAsset, setConvertedAsset] = useState<StudioMediaAsset | null>(null);
  const [audioConversions, setAudioConversions] = useState<StudioMediaAsset[]>([]);

  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ResultState>({ status: "idle" });
  const [pollSession, setPollSession] = useState<PollSession | null>(null);
  const [currentJobId, setCurrentJobId] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [recentGenerations, setRecentGenerations] = useState<RecentGeneration[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [activeVideoJobs, setActiveVideoJobs] = useState<ActiveVideoJob[]>([]);
  const [activeVideoMessage, setActiveVideoMessage] = useState("");
  const [activeVideoLoading, setActiveVideoLoading] = useState(false);
  const [activeVideoChecking, setActiveVideoChecking] = useState("");

  const busyRef = useRef(false);
  const uploadingRef = useRef(false);
  const retryInFlightRef = useRef(false);
  const requestVersionRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const currentJobModelRef = useRef("");

  const refreshGenerationHistory = useCallback(async () => {
    if (isUnderstanding) return;
    setHistoryLoading(true);
    try {
      const data = asRecord(await requestData(`${STUDIO_MEDIA_API_BASE}/jobs`,
        { method: "GET" }, new AbortController().signal));
      const rows = Array.isArray(data?.jobs) ? data.jobs : [];
      const items: RecentGeneration[] = [];
      for (const value of rows.slice(0, 5)) {
        const row = asRecord(value);
        const id = readString(row?.id);
        const kind = readString(row?.kind);
        const status = readString(row?.status);
        const createdAt = readString(row?.createdAt);
        if (!id || !/^[a-zA-Z0-9_-]{16,100}$/.test(id) ||
            !["text", "image", "video", "speech", "sound"].includes(kind ?? "") ||
            status !== "succeeded" || !createdAt || !Number.isFinite(Date.parse(createdAt))) continue;
        const asset = row?.asset;
        const validAsset = isStudioMediaAsset(asset) && isSafeStudioMediaAssetUrl(asset.url);
        const originalAsset = row?.originalAsset;
        const validOriginal = isStudioMediaAsset(originalAsset) && isSafeStudioMediaAssetUrl(originalAsset.url) && originalAsset.kind === "video";
        const text = kind === "text" ? readString(row?.text) : null;
        if (!validAsset && !text) continue;
        items.push({ id, kind: kind as RecentGeneration["kind"], status,
          model: readString(row?.model) ?? "", createdAt,
          ...(validAsset ? {asset} : {}), ...(text ? {text} : {}),
          ...(row?.nativeAudio === true ? {nativeAudio:true} : {}),
          ...(row?.nativeVideo === true ? {nativeVideo:true} : {}),
          ...(validOriginal ? {originalAsset} : {}),
        });
      }
      setRecentGenerations(items);
      setHistoryError(null);
    } catch (error) {
      setHistoryError(getErrorMessage(error));
    } finally {
      setHistoryLoading(false);
    }
  }, [isUnderstanding]);

  const refreshActiveVideoJobs = useCallback(async () => {
    if (isUnderstanding) return;
    setActiveVideoLoading(true);
    try {
      const data = asRecord(await requestData(`${STUDIO_MEDIA_API_BASE}/active-jobs`,
        { method: "GET" }, new AbortController().signal));
      const rows = Array.isArray(data?.jobs) ? data.jobs : [];
      const jobs: ActiveVideoJob[] = [];
      for (const value of rows) {
        const row = asRecord(value);
        const id = readString(row?.id);
        const status = readString(row?.status);
        const createdAt = readString(row?.createdAt);
        if (!id || !/^[a-zA-Z0-9_-]{16,100}$/.test(id) ||
            !["submitting", "pending", "queued", "running", "submission_uncertain"].includes(status ?? "") ||
            !createdAt || !Number.isFinite(Date.parse(createdAt))) continue;
        jobs.push({ id, status: status as ActiveVideoJob["status"],
          model: readString(row?.model) ?? "", createdAt,
          resolution: readString(row?.resolution),
          duration: typeof row?.duration === "number" && Number.isInteger(row.duration) ? row.duration : null,
          hasProviderTask: row?.hasProviderTask === true });
      }
      setActiveVideoJobs(jobs);
      setActiveVideoMessage("");
    } catch (error) {
      setActiveVideoMessage(`进行中任务暂不可读取：${getErrorMessage(error)}`);
    } finally { setActiveVideoLoading(false); }
  }, [isUnderstanding]);

  const inspectActiveVideoJob = useCallback(async (id: string) => {
    if (activeVideoChecking) return;
    setActiveVideoChecking(id);
    try {
      const data = asRecord(await requestData(`${STUDIO_MEDIA_API_BASE}/jobs/${encodeURIComponent(id)}`,
        { method: "GET" }, new AbortController().signal));
      const job = asRecord(data?.job);
      const status = readString(job?.status);
      const outcome = status === "succeeded" ? "原任务已完成，成片已更新到成功记录。"
        : status === "submission_uncertain" ? "原提交仍待人工核对；没有再次提交生成请求。"
        : status === "failed" || status === "cancelled" || status === "expired" ? "原任务已结束，未自动重新生成。"
        : "已查询原任务；若仍在运行，可稍后再次查询。";
      await Promise.all([refreshActiveVideoJobs(), refreshGenerationHistory()]);
      setActiveVideoMessage(outcome);
    } catch (error) { setActiveVideoMessage(`原任务查询未完成：${getErrorMessage(error)}`); }
    finally { setActiveVideoChecking(""); }
  }, [activeVideoChecking, refreshActiveVideoJobs, refreshGenerationHistory]);

  // Capabilities establishes the scoped media cookie for a fresh browser.
  // Reading history before that response races with cookie issuance.
  useEffect(() => {
    if (capabilitiesState === "ready") {
      void refreshGenerationHistory();
      void refreshActiveVideoJobs();
    }
  }, [capabilitiesState, refreshGenerationHistory, refreshActiveVideoJobs]);
  useEffect(() => {
    if (!isUnderstanding && capabilitiesState === "ready" && result.status === "ready") {
      void refreshGenerationHistory();
    }
  }, [isUnderstanding, capabilitiesState, result.status, refreshGenerationHistory]);

  const originalAudio = result.status === "ready" && result.asset?.kind === "audio" &&
    asRecord(result.processing)?.status === "native" ? result.asset : null;
  const originalVideo = result.status === "ready" && result.asset?.kind === "video" &&
    asRecord(result.processing)?.status === "native" ? result.asset : null;
  const audioConversionSource = originalAudio ?? originalVideo;
  const originalVideoId = originalVideo?.id;
  useEffect(() => {
    if (!originalVideoId) {
      setVideoConversions([]); setVideoConvertedAsset(null); setVideoConversionError(null);
      return;
    }
    const controller = new AbortController();
    setVideoConversions([]); setVideoConvertedAsset(null); setVideoConversionError(null);
    void (async () => {
      try {
        const data = asRecord(await requestData(
          `${STUDIO_MEDIA_API_BASE}/video-conversions/${encodeURIComponent(originalVideoId)}`,
          { method: "GET" }, controller.signal));
        const rows = Array.isArray(data?.conversions) ? data.conversions : [];
        setVideoConversions(rows.map(row => asRecord(row)?.asset)
          .filter((value): value is StudioMediaAsset => isStudioMediaAsset(value) && isSafeStudioMediaAssetUrl(value.url)));
      } catch (error) {
        if (!isAbortError(error)) setVideoConversionError(`既有转换记录暂不可用：${getErrorMessage(error)}`);
      }
    })();
    return () => controller.abort();
  }, [originalVideoId]);
  const audioConversionSourceId = audioConversionSource?.id;
  useEffect(() => {
    if (!audioConversionSourceId) {
      setAudioConversions([]);
      setConvertedAsset(null);
      setConversionError(null);
      return;
    }
    const controller = new AbortController();
    setAudioConversions([]);
    setConvertedAsset(null);
    setConversionError(null);
    void (async () => {
      try {
        const data = asRecord(await requestData(
          `${STUDIO_MEDIA_API_BASE}/audio-conversions/${encodeURIComponent(audioConversionSourceId)}`,
          { method: "GET" }, controller.signal));
        const rows = Array.isArray(data?.conversions) ? data.conversions : [];
        setAudioConversions(rows.map((row) => asRecord(row)?.asset)
          .filter((value): value is StudioMediaAsset => isStudioMediaAsset(value) && isSafeStudioMediaAssetUrl(value.url)));
      } catch (error) {
        if (!isAbortError(error)) setConversionError(`既有转换记录暂不可用：${getErrorMessage(error)}`);
      }
    })();
    return () => controller.abort();
  }, [audioConversionSourceId]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    void (async () => {
      try {
        const data = await requestData(
          `${STUDIO_MEDIA_API_BASE}/capabilities`,
          { method: "GET" },
          controller.signal,
        );
        if (!active) return;
        setCapabilities(parseCapabilities(data));
        setCapabilitiesState("ready");
        setCapabilitiesError(null);
      } catch (error) {
        if (!active || isAbortError(error)) return;
        setCapabilitiesState("error");
        setCapabilitiesError(getErrorMessage(error));
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [capabilitiesToken]);

  useEffect(
    () => () => {
      retryInFlightRef.current = false;
      requestVersionRef.current += 1;
      activeAbortRef.current?.abort();
    },
    [],
  );

  const refreshCapabilities = useCallback(() => {
    setCapabilitiesState("loading");
    setCapabilitiesError(null);
    setCapabilitiesToken((token) => token + 1);
  }, []);

  const requestedOperation = `${isUnderstanding ? "understand" : "generate"}-${kind}`;
  const kindOptions: readonly { value: AnyStudioKind; label: string }[] = isUnderstanding
    ? UNDERSTANDING_KINDS
    : GENERATION_KINDS;
  const kindLabel = kindOptions.find((entry) => entry.value === kind)?.label ?? kind;
  const operationLabel = `${isUnderstanding ? "理解" : "生成"}·${kindLabel}`;

  const matchingSelections = useMemo(
    () =>
      (capabilities?.selections ?? []).filter((selection) =>
        selection.operations.includes(requestedOperation),
      ).sort((a, b) => Number(b.verifiedOperations?.includes(requestedOperation) === true) - Number(a.verifiedOperations?.includes(requestedOperation) === true)),
    [capabilities, requestedOperation],
  );

  const effectiveSelection = useMemo(
    () =>
      isUnderstanding && isUnderstandingOperation(requestedOperation)
        ? selectUnderstandingModel(
            requestedOperation,
            capabilities?.selections ?? [],
            capabilities?.defaults,
            understandingManualSelections,
          )
        : matchingSelections.find((selection) => selection.id === selectionId) ??
          matchingSelections[0] ??
          null,
    [
      isUnderstanding,
      requestedOperation,
      capabilities,
      understandingManualSelections,
      matchingSelections,
      selectionId,
    ],
  );
  const currentOperationVerified = effectiveSelection?.verifiedOperations?.includes(requestedOperation) === true;

  const modelReason =
    capabilities === null
      ? capabilitiesState === "loading"
        ? "正在加载模型能力…"
        : capabilitiesState === "error"
          ? "模型能力加载失败，请刷新后重试。"
          : "模型能力尚未加载。"
      : matchingSelections.length === 0
        ? !isUnderstanding && kind === "sound"
          ? SOUND_UNCONFIGURED_MESSAGE
          : `当前没有模型声明支持“${operationLabel}”。`
        : null;

  const relevantUnavailable = useMemo(
    () =>
      (capabilities?.unavailable ?? []).filter((entry) =>
        isUnavailableRelevant(entry, requestedOperation),
      ),
    [capabilities, requestedOperation],
  );

  const voiceOptions = useMemo(
    () => readVoiceOptions(effectiveSelection?.limits?.voices),
    [effectiveSelection],
  );
  const effectiveVoice = resolveEffectiveVoice({
    options: voiceOptions,
    manual: voice,
    defaultVoice: effectiveSelection?.limits?.defaultVoice,
  });

  const fastModel =
    effectiveSelection?.limits?.fast === true ||
    /fast|flash/i.test(effectiveSelection?.model ?? "") ||
    /fast|flash/i.test(effectiveSelection?.label ?? "");
  const videoOptions = useMemo(() => videoGenerationOptions(effectiveSelection), [effectiveSelection]);
  const allowedResolutions = videoOptions.resolutions;
  const allowedRatios = videoOptions.ratios;
  const effectiveResolution = chooseSupported(videoResolution, allowedResolutions, "720p");
  const native4k = allowedResolutions.includes("4k");

  const durationRange = useMemo(
    () => kind === "video" && !isUnderstanding
      ? videoOptions.duration ?? { min: DEFAULT_DURATION, max: DEFAULT_DURATION }
      : resolveDurationRange(effectiveSelection),
    [effectiveSelection, kind, isUnderstanding, videoOptions.duration],
  );
  const durationNumber = Number(duration);
  const effectiveDuration = clamp(
    Number.isFinite(durationNumber) ? durationNumber : DEFAULT_DURATION,
    durationRange.min,
    durationRange.max,
  );
  const speedNumber = clamp(Number(speed) || 1, 0.5, 2);
  const allowedImageSizes = useMemo(() => imageGenerationSizes(effectiveSelection), [effectiveSelection]);
  const effectiveImageSize = chooseSupported(imageSize, allowedImageSizes);
  const seedance25FirstFrame = !isUnderstanding && kind === "video" && asset !== null && videoOptions.supportsFirstFrame && /seedance-2[-.]5/i.test(effectiveSelection?.model ?? "");
  const effectiveRatio = videoOptions.supportsFirstFrame && (seedance25FirstFrame || (kind === "video" && asset && preparedFrame) || (matchReference && asset))
    ? "adaptive"
    : chooseSupported(ratio, allowedRatios);
  const nominalNativeSize = asset ? null : nativeVideoDimensions(
    effectiveSelection?.model ?? "", effectiveResolution, effectiveRatio,
  );
  const oddReferenceSize = !!asset && ((asset.width ?? 0) % 2 !== 0 || (asset.height ?? 0) % 2 !== 0);
  const videoSpecificationWarning = !isUnderstanding && kind === "video" && matchReference && oddReferenceSize
    ? "保留奇数尺寸将使用 H.264 4:4:4 编码，部分浏览器可能无法预览，可下载后播放。若需通用兼容性，请取消“与首帧同尺寸”使用标准画布。"
    : null;
  const effectiveFps = Number(fps);
  const fpsValid =
    Number.isFinite(effectiveFps) && effectiveFps >= 0.2 && effectiveFps <= 5;

  // Model switches discard incompatible native selections. Delivery presets are
  // independent local processing choices and are intentionally left alone.
  useEffect(() => {
    setVideoResolution(current => chooseSupported(current, allowedResolutions, "720p"));
    setRatio(current => chooseSupported(current, allowedRatios));
    setImageSize(current => chooseSupported(current, allowedImageSizes));
    if (kind === "video" && !isUnderstanding && videoOptions.duration) {
      setDuration(current => String(clamp(Number(current) || DEFAULT_DURATION,
        videoOptions.duration!.min, videoOptions.duration!.max)));
    }
  }, [effectiveSelection?.id, allowedResolutions, allowedRatios, allowedImageSizes,
    kind, isUnderstanding, videoOptions.duration]);

  const uploadKind: UploadKind | null = isUnderstanding
    ? kind === "text"
      ? null
      : isStudioMediaKind(kind)
        ? kind
        : null
    : kind === "image" || kind === "video"
      ? "image"
      : null;

  const selectedAssetMissing =
    !isUnderstanding &&
    uploadKind !== null &&
    asset !== null &&
    asset.kind !== uploadKind;
  const displayedAsset = selectedAssetMissing ? null : asset;

  const activePresets =
    isUnderstanding && isUnderstandingInputKind(kind) && kind !== "text"
      ? UNDERSTANDING_PRESETS[kind]
      : [];

  const submitBlockReason = (() => {
    if (assetUploading) return "素材上传中，请等待上传完成。";
    if (busy || pollSession) return "请求处理中，请稍候。";
    if (!isUnderstanding && kind === "video" && (allowedResolutions.length === 0 || allowedRatios.length === 0 || !videoOptions.duration)) return "当前模型缺少已验证的原生尺寸、比例或时长，请刷新模型能力。";
    if (!isUnderstanding && kind === "video" && asset && !videoOptions.supportsFirstFrame) return "当前模型未声明支持首帧输入，请切换模型或移除首帧。";
    if (!isUnderstanding && kind === "video" && asset && !preparedFrame) return "请先预览并确认首帧画幅，再开始生成。";
    if (!isUnderstanding && kind === "image" && allowedImageSizes.length === 0) return "当前模型未声明可用图片尺寸，请切换模型。";
    if (!effectiveSelection) return modelReason ?? "请选择可用模型。";
    if (isUnderstanding) {
      if (!isUnderstandingInputKind(kind)) return "输入类型无效。";
      if (kind === "text") {
        if (question.trim().length === 0) return "请输入指令与内容。";
        return null;
      }
      if (question.trim().length === 0) return "请输入要询问的问题。";
      if (!asset || asset.kind !== kind) {
        return "请先上传对应类型的素材。";
      }
      if (kind === "video" && !fpsValid) return "采样帧率需在 0.2 到 5 之间。";
      return null;
    }
    if (!isGenerationKind(kind)) return "生成类型无效。";
    if (prompt.trim().length === 0) return "请输入生成提示词。";
    if (kind === "speech") {
      const voiceReason = speechVoiceBlockReason(effectiveVoice);
      if (voiceReason) return voiceReason;
    }
    return null;
  })();

  const beginRequest = useCallback(() => {
    activeAbortRef.current?.abort();
    requestVersionRef.current += 1;
    const controller = new AbortController();
    activeAbortRef.current = controller;
    return { version: requestVersionRef.current, controller };
  }, []);

  const resetForKind = (nextKind: AnyStudioKind) => {
    if (nextKind === kind) return;
    requestVersionRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    busyRef.current = false;
    uploadingRef.current = false;
    retryInFlightRef.current = false;
    setBusy(false);
    setPollSession(null);
    setCurrentJobId(null);
    currentJobModelRef.current = "";
    setKind(nextKind);
    setAsset(null);
    setPreparedFrame(null);
    setAssetUploading(false);
    setUploadError(null);
    setHistory([]);
    setResult({ status: "idle" });
    setCopyNotice(null);
    setMatchReference(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleSelectionChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const nextId = event.target.value;
    if (isUnderstanding && isUnderstandingOperation(requestedOperation)) {
      setUnderstandingManualSelections((current) => ({
        ...current,
        [requestedOperation]: nextId,
      }));
      return;
    }
    setSelectionId(nextId);
  };

  const handleRemoveAsset = () => {
    if (busyRef.current || assetUploading) return;
    requestVersionRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    retryInFlightRef.current = false;
    setAsset(null);
    setPreparedFrame(null);
    setUploadError(null);
    setHistory([]);
    setResult({ status: "idle" });
    setCopyNotice(null);
    setMatchReference(false);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleUpload = async (file: File) => {
    if (!uploadKind || busyRef.current || uploadingRef.current) return;
    if (!isAcceptedFile(file, uploadKind)) {
      setUploadError(
        uploadKind === "image"
          ? "仅接受 PNG、JPG 或 WebP 图片。"
          : uploadKind === "video"
            ? "仅接受 MP4 视频。"
            : "仅接受 WAV 或 MP3 音频。",
      );
      return;
    }
    const byteLimit = capabilities?.limits[
      `${uploadKind}Bytes` as "imageBytes" | "videoBytes" | "audioBytes"
    ];
    if (byteLimit !== undefined && byteLimit > 0 && file.size > byteLimit) {
      setUploadError(`文件超过服务端声明上限（${formatBytes(byteLimit)}）。`);
      return;
    }

    const { version, controller } = beginRequest();
    setAsset(null);
    setPreparedFrame(null);
    setHistory([]);
    setResult({ status: "idle" });
    setCopyNotice(null);
    setUploadError(null);
    setAssetUploading(true);
    uploadingRef.current = true;

    try {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("kind", uploadKind);
      const data = await requestData(
        `${STUDIO_MEDIA_API_BASE}/uploads`,
        { method: "POST", body: formData },
        controller.signal,
      );
      if (version !== requestVersionRef.current) return;
      const record = asRecord(data);
      const uploaded = record ? record.asset : undefined;
      if (!isStudioMediaAsset(uploaded)) {
        throw new Error("上传接口未返回有效素材。");
      }
      setAsset(uploaded);
      setPreparedFrame(null);
      setUploadError(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    } catch (error) {
      if (version !== requestVersionRef.current || isAbortError(error)) return;
      setUploadError(getErrorMessage(error));
    } finally {
      if (version === requestVersionRef.current) {
        uploadingRef.current = false;
        setAssetUploading(false);
      }
      if (activeAbortRef.current === controller) activeAbortRef.current = null;
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = "";
    if (file) void handleUpload(file);
  };

  const handlePrepareFrame = async () => {
    if (!asset || asset.kind !== "image" || kind !== "video" || busy || assetUploading) return;
    if (frameRatio === "original") {
      setPreparedFrame(asset);
      setUploadError(null);
      return;
    }
    const shape = FRAME_SHAPES[frameRatio];
    if (!shape || !isSafeStudioMediaAssetUrl(asset.url)) return;
    setPreparedFrame(null);
    setUploadError(null);
    setAssetUploading(true);
    try {
      const response = await fetch(asset.url, { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) throw new Error("无法读取已上传的原始首帧。");
      const image = await createImageBitmap(await response.blob());
      try {
        const canvas = document.createElement("canvas");
        // Keep at least the source's short edge when practical. Large images
        // are bounded at 2160px short edge to control private upload size.
        const shortEdge = Math.round(Math.max(1440, Math.min(2160, Math.min(image.width, image.height))) / 2) * 2;
        canvas.width = Math.round(shape[0] * shortEdge / 1440 / 2) * 2;
        canvas.height = Math.round(shape[1] * shortEdge / 1440 / 2) * 2;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("浏览器无法预览首帧构图。");
        context.fillStyle = "#000000";
        context.fillRect(0, 0, canvas.width, canvas.height);
        const scale = frameFit === "crop"
          ? Math.max(canvas.width / image.width, canvas.height / image.height)
          : Math.min(canvas.width / image.width, canvas.height / image.height);
        const width = image.width * scale, height = image.height * scale;
        context.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
        const blob = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(value => value ? resolve(value) : reject(new Error("首帧预览编码失败。")), "image/jpeg", 0.94));
        const data = new FormData();
        data.append("kind", "image");
        data.append("file", new File([blob], `first-frame-${frameRatio.replace(":", "x")}.jpg`, { type: "image/jpeg" }));
        const record = asRecord(await requestData(`${STUDIO_MEDIA_API_BASE}/uploads`,
          { method: "POST", body: data }, new AbortController().signal));
        if (!record || !isStudioMediaAsset(record.asset)) throw new Error("首帧预览未保存成功。");
        setPreparedFrame(record.asset);
      } finally { image.close(); }
    } catch (error) { setUploadError(getErrorMessage(error)); }
    finally { setAssetUploading(false); }
  };

  const handleUnderstandSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busyRef.current || uploadingRef.current || pollSession) return;
    if (!effectiveSelection) {
      setResult({ status: "error", message: modelReason ?? "请选择可用模型。" });
      return;
    }
    if (!isUnderstandingInputKind(kind)) {
      setResult({ status: "error", message: "输入类型无效。" });
      return;
    }
    const trimmedQuestion = question.trim();
    if (!trimmedQuestion) {
      setResult({
        status: "error",
        message: kind === "text" ? "请输入指令与内容。" : "请输入要询问的问题。",
      });
      return;
    }
    if (kind !== "text" && (!asset || asset.kind !== kind)) {
      setResult({ status: "error", message: "请先上传对应类型的素材。" });
      return;
    }
    if (kind === "video" && !fpsValid) {
      setResult({ status: "error", message: "采样帧率需在 0.2 到 5 之间。" });
      return;
    }

    const snapshotHistory = snapshotUnderstandingHistory(history);
    const { version, controller } = beginRequest();
    busyRef.current = true;
    setBusy(true);
    setCopyNotice(null);
    setResult({ status: "loading", message: "正在请求多模态理解…" });

    try {
      const body = buildUnderstandingRequest({
        kind,
        selectionId: effectiveSelection.id,
        input: trimmedQuestion,
        history: snapshotHistory,
        ...(kind !== "text" && asset ? { assetId: asset.id } : {}),
        ...(kind === "video" ? { fps: effectiveFps } : {}),
      });
      const data = await requestData(
        `${STUDIO_MEDIA_API_BASE}/understand`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        controller.signal,
      );
      if (version !== requestVersionRef.current) return;
      const parsed = parseUnderstandingResult(data);
      setHistory(
        appendUnderstandingExchange(snapshotHistory, trimmedQuestion, parsed.text),
      );
      setResult({ status: "ready", text: parsed.text, ...(parsed.model ? { model: parsed.model } : {}) });
      setQuestion("");
    } catch (error) {
      if (version !== requestVersionRef.current || isAbortError(error)) return;
      setResult({ status: "error", message: getErrorMessage(error) });
    } finally {
      if (version === requestVersionRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
      if (activeAbortRef.current === controller) activeAbortRef.current = null;
    }
  };

  const handleGenerateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busyRef.current || uploadingRef.current || pollSession) return;
    if (submitBlockReason) {
      setResult({ status: "error", message: submitBlockReason });
      return;
    }
    if (!effectiveSelection) {
      setResult({ status: "error", message: modelReason ?? "请选择可用模型。" });
      return;
    }
    if (!isGenerationKind(kind)) {
      setResult({ status: "error", message: "生成类型无效。" });
      return;
    }
    if (kind === "video" && asset && !preparedFrame) {
      setResult({ status: "error", message: "请先预览并确认首帧画幅。" });
      return;
    }
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setResult({ status: "error", message: "请输入生成提示词。" });
      return;
    }
    if (kind === "speech") {
      const voiceReason = speechVoiceBlockReason(effectiveVoice);
      if (voiceReason) {
        setResult({ status: "error", message: voiceReason });
        return;
      }
    }

    const base = {
      kind,
      selectionId: effectiveSelection.id,
      prompt: trimmedPrompt,
    };
    let requestBody: GenerationRequest;
    if (kind === "image") {
      requestBody = {
        ...base,
        size: effectiveImageSize,
        ...(asset ? { assetId: asset.id } : {}),
      };
    } else if (kind === "video") {
      requestBody = {
        ...base,
        resolution: effectiveResolution,
        ratio: asset ? "adaptive" : effectiveRatio,
        duration: effectiveDuration,
        deliveryMode: "native",
        ...(preparedFrame ? { assetId: preparedFrame.id } : {}),
      };
    } else if (kind === "speech") {
      requestBody = {
        ...base,
        voice: effectiveVoice.trim(),
        speed: speedNumber,
      };
    } else if (kind === "sound") {
      requestBody = {
        ...base,
        duration: effectiveDuration,
      };
    } else {
      requestBody = base;
    }

    setPollSession(null);
    setCurrentJobId(null);
    currentJobModelRef.current = "";
    const { version, controller } = beginRequest();
    busyRef.current = true;
    setBusy(true);
    setCopyNotice(null);
    setResult({ status: "loading", message: "正在提交生成请求…" });

    try {
      const data = await requestData(
        `${STUDIO_MEDIA_API_BASE}/generate`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(requestBody),
        },
        controller.signal,
      );
      if (version !== requestVersionRef.current) return;

      if (kind === "text") {
        const parsed = parseTextResult(data);
        setResult({
          status: "ready",
          text: parsed.text,
          ...(parsed.model ? { model: parsed.model } : {}),
        });
      } else if (kind === "video") {
        const job = parseVideoResult(data);
        setCurrentJobId(job.id);
        currentJobModelRef.current = effectiveSelection.model;
        if (job.status === "completed") {
          if (!job.asset || !isSafeStudioMediaAssetUrl(job.asset.url)) {
            setResult({
              status: "error",
              message: "任务已完成，但服务端未返回可用的成果文件。",
            });
          } else {
            setResult({
              status: "ready",
              asset: job.asset,
              model: effectiveSelection.model,
              ...(job.processing !== undefined ? { processing: job.processing } : {}),
            });
          }
        } else if (job.status === "failed") {
          setResult({
            status: "error",
            message: job.error ?? "生成任务失败，服务端未提供原因。",
            ...(job.retrievable === true ? { retrievable: true } : {}),
          });
        } else {
          setPollSession({ jobId: job.id, nonce: version, model: effectiveSelection.model });
          setResult({
            status: "loading",
            message:
              job.status === "queued"
                ? "视频任务已提交，服务端排队中…"
                : "视频任务已提交，服务端处理中…",
          });
        }
      } else {
        const parsed = parseAssetResult(data);
        setResult({
          status: "ready",
          asset: parsed.asset,
          ...(parsed.model ? { model: parsed.model } : {}),
          ...(parsed.processing !== undefined ? { processing: parsed.processing } : {}),
        });
      }
    } catch (error) {
      if (version !== requestVersionRef.current || isAbortError(error)) return;
      setResult({ status: "error", message: getErrorMessage(error) });
    } finally {
      if (version === requestVersionRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
      if (activeAbortRef.current === controller) activeAbortRef.current = null;
    }
  };

  useEffect(() => {
    if (!pollSession) return;
    const pollVersion = requestVersionRef.current;
    const controller = new AbortController();
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = () => {
      timer = setTimeout(() => {
        void poll();
      }, 2000);
    };

    const poll = async () => {
      try {
        const data = await requestData(
          `${STUDIO_MEDIA_API_BASE}/jobs/${encodeURIComponent(pollSession.jobId)}`,
          { method: "GET" },
          controller.signal,
        );
        if (!active || pollVersion !== requestVersionRef.current) return;
        const job = parseJobQueryResult(data);
        if (job.status === "completed") {
          if (!job.asset || !isSafeStudioMediaAssetUrl(job.asset.url)) {
            setResult({
              status: "error",
              message: "任务已完成，但服务端未返回可用的成果文件。",
            });
            setPollSession(null);
            return;
          }
          setResult({
            status: "ready",
            asset: job.asset,
            ...(pollSession.model ? { model: pollSession.model } : {}),
            ...(job.processing !== undefined ? { processing: job.processing } : {}),
          });
          setPollSession(null);
          return;
        }
        if (job.status === "failed") {
          setResult({
            status: "error",
            message: job.error ?? "生成任务失败，服务端未提供原因。",
            ...(job.retrievable === true ? { retrievable: true } : {}),
          });
          setPollSession(null);
          return;
        }
        setResult({
          status: "loading",
          message:
            job.status === "queued" ? "任务已排队，等待服务端处理…" : "任务正在运行…",
        });
        schedule();
      } catch (error) {
        if (!active || pollVersion !== requestVersionRef.current || isAbortError(error)) return;
        setResult({
          status: "error",
          message: `任务状态查询失败：${getErrorMessage(error)}`,
          jobQueryFailed: true,
        });
        setPollSession(null);
      }
    };

    schedule();
    return () => {
      active = false;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [pollSession]);

  const handleCancelWait = () => {
    retryInFlightRef.current = false;
    requestVersionRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    busyRef.current = false;
    setBusy(false);
    setPollSession(null);
    setResult({
      status: "canceled",
      message:
        "已停止等待。若视频任务已在服务端排队，服务端可能继续执行；可稍后用“重新查询任务”查看结果。",
    });
  };

  const handleRetryJobQuery = () => {
    if (!currentJobId || busyRef.current || retryInFlightRef.current) return;
    setResult({ status: "loading", message: "正在重新查询任务…" });
    setPollSession({
      jobId: currentJobId,
      nonce: requestVersionRef.current,
      model: currentJobModelRef.current,
    });
  };

  /**
   * Explicit one-shot delivery retry. This is the ONLY place that sends the
   * `retryDelivery=1` query, and it issues exactly one GET job read. It never
   * POSTs /generate. On a non-terminal answer it hands control back to the
   * ordinary poll loop (which never carries the query flag).
   */
  const handleRetryDelivery = async () => {
    if (retryInFlightRef.current || busyRef.current || uploadingRef.current || pollSession) return;
    const jobId = currentJobId;
    if (!jobId || result.status !== "error" || result.retrievable !== true) return;
    retryInFlightRef.current = true;
    const { version, controller } = beginRequest();
    busyRef.current = true;
    setBusy(true);
    setCopyNotice(null);
    setResult({ status: "loading", message: "正在重新获取结果…" });
    try {
      const data = await requestData(
        `${STUDIO_MEDIA_API_BASE}/jobs/${encodeURIComponent(jobId)}?retryDelivery=1`,
        { method: "GET" },
        controller.signal,
      );
      if (version !== requestVersionRef.current) return;
      const job = parseJobQueryResult(data);
      if (job.status === "completed") {
        if (!job.asset || !isSafeStudioMediaAssetUrl(job.asset.url)) {
          setResult({
            status: "error",
            message: "任务已完成，但服务端未返回可用的成果文件。",
            ...(job.retrievable === true ? { retrievable: true } : {}),
          });
          return;
        }
        setResult({
          status: "ready",
          asset: job.asset,
          ...(currentJobModelRef.current ? { model: currentJobModelRef.current } : {}),
          ...(job.processing !== undefined ? { processing: job.processing } : {}),
        });
        return;
      }
      if (job.status === "failed") {
        setResult({
          status: "error",
          message: job.error ?? "重新获取结果失败，服务端未提供原因。",
          ...(job.retrievable === true ? { retrievable: true } : {}),
        });
        return;
      }
      setPollSession({ jobId, nonce: version, model: currentJobModelRef.current });
      setResult({
        status: "loading",
        message:
          job.status === "queued"
            ? "重新获取请求已接受，任务仍在排队…"
            : "重新获取请求已接受，任务仍在处理…",
      });
    } catch (error) {
      if (version !== requestVersionRef.current || isAbortError(error)) return;
      // A transport error never auto-retries; the user may deliberately query
      // or click retry again if the backend still reports retrievable.
      setResult({
        status: "error",
        message: `重新获取结果失败：${getErrorMessage(error)}`,
        jobQueryFailed: true,
      });
    } finally {
      if (version === requestVersionRef.current) {
        retryInFlightRef.current = false;
        busyRef.current = false;
        setBusy(false);
      }
      if (activeAbortRef.current === controller) activeAbortRef.current = null;
    }
  };

  const handleCopyText = async (value: string) => {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard-unavailable");
      }
      await navigator.clipboard.writeText(value);
      setCopyNotice("结果已复制到剪贴板。");
    } catch {
      setCopyNotice("复制失败，请手动选择结果文本。");
    }
  };

  const handleDownloadText = (value: string) => {
    try {
      const blob = new Blob([value], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${mode}-result.txt`;
      anchor.click();
      URL.revokeObjectURL(url);
      setCopyNotice("已开始下载文本文件。");
    } catch {
      setCopyNotice("下载失败，请手动复制结果。");
    }
  };

  const handleConvertAudio = async () => {
    if (!audioConversionSource || conversionBusy) return;
    const requestedDuration = speechDuration.trim();
    if (requestedDuration && (!Number.isFinite(Number(requestedDuration)) ||
        Number(requestedDuration) < 1 || Number(requestedDuration) > 120)) {
      setConversionError("交付时长须在 1 到 120 秒之间，留空则保留自然时长。");
      return;
    }
    setConversionBusy(true);
    setConversionError(null);
    setConvertedAsset(null);
    try {
      const data = asRecord(await requestData(`${STUDIO_MEDIA_API_BASE}/audio-conversions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          assetId: audioConversionSource.id,
          format: speechContainer,
          codec: speechCodec,
          sampleRate: Number(speechSampleRate),
          channels: channel === "mono" ? 1 : 2,
          ...(speechCodec === "pcm" ? { bitDepth: Number(speechBitDepth) } : {}),
          ...(requestedDuration ? { duration: Number(requestedDuration) } : {}),
        }),
      }, new AbortController().signal));
      const asset = asRecord(data?.conversion)?.asset;
      if (!isStudioMediaAsset(asset) || !isSafeStudioMediaAssetUrl(asset.url)) {
        throw new Error("转换完成，但没有返回可用的文件。");
      }
      setConvertedAsset(asset);
      setAudioConversions((current) => [asset, ...current.filter((item) => item.id !== asset.id)].slice(0, 5));
    } catch (error) {
      setConversionError(getErrorMessage(error));
    } finally {
      setConversionBusy(false);
    }
  };

  const handleConvertVideo = async () => {
    if (!originalVideo || videoConversionBusy) return;
    const ratio = videoPreset.startsWith("dci") ? "dci" : videoDeliveryRatio;
    if (!deliveryDimensions(videoPreset, ratio)) {
      setVideoConversionError("请选择有效的交付尺寸和画幅。"); return;
    }
    setVideoConversionBusy(true); setVideoConversionError(null); setVideoConvertedAsset(null);
    try {
      const data = asRecord(await requestData(`${STUDIO_MEDIA_API_BASE}/video-conversions`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ assetId: originalVideo.id, preset: videoPreset, ratio, fit: videoDeliveryFit }),
      }, new AbortController().signal));
      const delivered = asRecord(data?.conversion)?.asset;
      if (!isStudioMediaAsset(delivered) || !isSafeStudioMediaAssetUrl(delivered.url))
        throw new Error("转换完成，但没有返回可用的视频文件。");
      setVideoConvertedAsset(delivered);
      setVideoConversions(current => [delivered, ...current.filter(item => item.id !== delivered.id)].slice(0, 5));
    } catch (error) { setVideoConversionError(getErrorMessage(error)); }
    finally { setVideoConversionBusy(false); }
  };

  const renderResultPanel = () => {
    if (isUnderstanding) {
      return (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-serif text-lg">理解结果</h2>
            {history.length > 0 && (
              <button
                type="button"
                className="ui-button-secondary ml-auto inline-flex h-8 items-center gap-1.5 border px-2.5 text-xs"
                onClick={() => {
                  setHistory([]);
                  setResult({ status: "idle" });
                  setCopyNotice(null);
                }}
              >
                清空对话
              </button>
            )}
          </div>
          {result.status === "loading" && (
            <p className="ui-muted mt-3 flex items-center gap-2 text-sm">
              <i className="fa-solid fa-circle-notch animate-spin" aria-hidden="true" />
              {result.message}
            </p>
          )}
          {result.status === "error" && (
            <p className="mt-3 border border-rose-700/20 bg-rose-50 px-3 py-2 text-sm text-rose-900" role="alert">
              {result.message}
            </p>
          )}
          {result.status === "canceled" && (
            <p className="mt-3 border border-amber-700/20 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {result.message}
            </p>
          )}
          {result.status === "idle" && history.length === 0 && (
            <p className="ui-muted mt-3 text-sm">
              提交问题后，这里会显示分析结果和对话历史。
            </p>
          )}

          {history.length > 0 && (
            <ol className="mt-3 space-y-2">
              {history.map((turn, index) => (
                <li
                  key={`${turn.role}-${index}`}
                  className={`border px-3 py-2 text-sm leading-6 ${
                    turn.role === "user"
                      ? "border-blue-900/15 bg-white text-clay-700"
                      : "border-ember-500/25 bg-blue-50/40 text-clay-700"
                  }`}
                >
                  <div className="ui-muted text-xs">
                    {turn.role === "user" ? "提问" : "回答"}
                  </div>
                  <div className="mt-1 whitespace-pre-wrap break-words">{turn.content}</div>
                </li>
              ))}
            </ol>
          )}

          {result.status === "ready" && (
            <div className="mt-3 border border-blue-900/15 bg-white p-3 text-xs">
              <div className="font-medium text-clay-700">最近一次回答</div>
              <div className="ui-muted mt-1">
                {result.model ? `模型：${result.model}` : "服务端未返回模型标识。"}
              </div>
              {result.text && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="ui-button-secondary inline-flex h-8 items-center gap-1.5 border px-2.5"
                    onClick={() => void handleCopyText(result.text ?? "")}
                  >
                    <i className="fa-regular fa-copy" aria-hidden="true" /> 复制结果
                  </button>
                  <button
                    type="button"
                    className="ui-button-secondary inline-flex h-8 items-center gap-1.5 border px-2.5"
                    onClick={() => handleDownloadText(result.text ?? "")}
                  >
                    <i className="fa-solid fa-download" aria-hidden="true" /> 下载 .txt
                  </button>
                </div>
              )}
            </div>
          )}

          {copyNotice && (
            <p className="ui-muted mt-2 text-xs" role="status" aria-live="polite">
              {copyNotice}
            </p>
          )}
        </>
      );
    }

    return (
      <>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-serif text-lg">生成结果</h2>
          {(busy || pollSession) && (
            <button
              type="button"
              className="ui-button-secondary ml-auto inline-flex h-8 items-center gap-1.5 border px-2.5 text-xs"
              onClick={handleCancelWait}
            >
              取消等待
            </button>
          )}
        </div>

        {result.status === "idle" && (
          <p className="ui-muted mt-3 text-sm">
            提交后这里会显示服务端返回的文本、素材或任务状态；成功提示以服务端返回为准。
          </p>
        )}
        {result.status === "loading" && (
          <p className="ui-muted mt-3 flex items-center gap-2 text-sm">
            <i className="fa-solid fa-circle-notch animate-spin" aria-hidden="true" />
            {result.message}
          </p>
        )}
        {result.status === "error" && (
          <StudioVideoErrorNotice
            message={result.message}
            retrievable={result.retrievable === true && !!currentJobId}
            jobQueryFailed={result.jobQueryFailed === true && !!currentJobId}
            retryDisabled={busy || pollSession !== null}
            onRetryDelivery={() => void handleRetryDelivery()}
            onRetryJobQuery={handleRetryJobQuery}
          />
        )}
        {result.status === "canceled" && (
          <div className="mt-3 border border-amber-700/20 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <p>{result.message}</p>
            {currentJobId && (
              <button
                type="button"
                className="ui-button-secondary mt-2 inline-flex h-8 items-center gap-1.5 border px-2.5 text-xs"
                onClick={handleRetryJobQuery}
              >
                <i className="fa-solid fa-rotate" aria-hidden="true" /> 重新查询任务
              </button>
            )}
          </div>
        )}

        {result.status === "ready" && (
          <div className="mt-3">
            {result.text && (
              <div className="border border-blue-900/15 bg-white p-3">
                <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-sm leading-6 text-clay-700">
                  {result.text}
                </pre>
                <div className="mt-2 flex flex-wrap gap-2 text-xs">
                  <button
                    type="button"
                    className="ui-button-secondary inline-flex h-8 items-center gap-1.5 border px-2.5"
                    onClick={() => void handleCopyText(result.text ?? "")}
                  >
                    <i className="fa-regular fa-copy" aria-hidden="true" /> 复制文本
                  </button>
                  <button
                    type="button"
                    className="ui-button-secondary inline-flex h-8 items-center gap-1.5 border px-2.5"
                    onClick={() => handleDownloadText(result.text ?? "")}
                  >
                    <i className="fa-solid fa-download" aria-hidden="true" /> 下载 .txt
                  </button>
                </div>
              </div>
            )}

            {result.asset && (
              <div>
                {result.asset.kind === "audio" && <p className="mt-3 text-sm font-medium text-clay-700">
                  {originalAudio ? "模型原始音频 · 已保留" : "音频成果 · 原始来源未确认"}
                </p>}
                {result.asset.kind === "video" && <p className="mt-3 text-sm font-medium text-clay-700">
                  {originalVideo ? "模型原始视频 · 已保留" : "视频成果 · 原始来源未确认"}
                </p>}
                <AssetPreview asset={result.asset} />
                <AssetFacts asset={result.asset} />
                {result.asset.kind === "audio" && !originalAudio &&
                  <p className="mt-2 text-xs text-amber-900">服务端尚未确认这是模型原始音频；请勿把该文件当成原音，格式转换需待新服务加载。</p>}
                {result.asset.kind === "video" && !originalVideo &&
                  <p className="mt-2 text-xs text-amber-900">当前结果不是已确认的模型原始视频；请等新服务加载，或保留现有成品。</p>}
                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                  <a
                    href={result.asset.url}
                    download={result.asset.name}
                    className="ui-button-secondary inline-flex h-8 items-center gap-1.5 border px-2.5"
                  >
                    <i className="fa-solid fa-download" aria-hidden="true" /> 下载素材
                  </a>
                  <span className="ui-muted">
                    {result.model ? `模型：${result.model}` : "服务端未返回模型标识。"}
                  </span>
                </div>
              </div>
            )}

            {audioConversionSource && (
              <section className="mt-4 border border-blue-900/20 bg-white p-3" aria-label="音频格式转换">
                <h3 className="font-medium text-clay-700">{originalVideo ? "满意后提取音轨并转换" : "满意后转换交付格式"}</h3>
                <p className="ui-muted mt-1 text-xs">{originalVideo ? "只在点击时从上方原视频提取已有音轨；若视频无音轨则不会生成音频。" : "只处理上方原始音频。"}不再请求模型，原始文件保留。</p>
                <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <label className="text-xs">封装
                    <select value={speechContainer} onChange={(event) => {
                      const next = event.target.value === "mp3" ? "mp3" : "wav";
                      setSpeechContainer(next); setSpeechCodec(next === "mp3" ? "mp3" : "pcm");
                    }} className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                      <option value="wav">WAV</option><option value="mp3">MP3</option>
                    </select>
                  </label>
                  <label className="text-xs">编码
                    <select value={speechCodec} onChange={(event) => setSpeechCodec(event.target.value as "pcm" | "mp2" | "mp3")}
                      className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                      {speechContainer === "wav" ? <><option value="pcm">PCM</option><option value="mp2">MPEG-1 Layer II (MP2)</option></> : <option value="mp3">MP3</option>}
                    </select>
                  </label>
                  <label className="text-xs">采样率
                    <select value={speechSampleRate} onChange={(event) => setSpeechSampleRate(event.target.value)}
                      className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                      <option value="48000">48 kHz</option><option value="44100">44.1 kHz</option><option value="32000">32 kHz</option>
                    </select>
                  </label>
                  <label className="text-xs">位深
                    {speechCodec === "pcm" ? <select value={speechBitDepth} onChange={(event) => setSpeechBitDepth(event.target.value)}
                      className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                      <option value="24">24 bit</option><option value="16">16 bit</option>
                    </select> : <span className="ui-muted mt-2 block text-sm">压缩编码不适用</span>}
                  </label>
                  <label className="text-xs">声道
                    <select value={channel} onChange={(event) => setChannel(event.target.value === "mono" ? "mono" : "stereo")}
                      className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                      <option value="stereo">立体声</option><option value="mono">单声道</option>
                    </select>
                  </label>
                  <label className="text-xs">交付时长（秒）
                    <input type="number" min="1" max="120" step="0.1" value={speechDuration}
                      onChange={(event) => setSpeechDuration(event.target.value)} placeholder="留空＝自然时长"
                      className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm" />
                  </label>
                </div>
                <p className="ui-muted mt-2 text-xs">裁剪或补静音仅用于明确选择的交付时长。MP2 的时长按音频帧对齐，部分浏览器不能直接播放 MP2-in-WAV，可下载文件核验。</p>
                <button type="button" disabled={conversionBusy} onClick={() => void handleConvertAudio()}
                  className="ui-button-secondary mt-3 border px-3 py-1.5 text-sm disabled:opacity-50">
                  {conversionBusy ? "正在本地转换…" : originalVideo ? "提取音轨并转换" : "转换格式"}
                </button>
                {conversionError && <p className="mt-2 text-xs text-rose-800" role="alert">{conversionError}</p>}
                {convertedAsset && <div className="mt-3 border-t border-blue-900/15 pt-3">
                  <p className="font-medium text-clay-700">本次转换成品</p>
                  <AssetPreview asset={convertedAsset} />
                  <AssetFacts asset={convertedAsset} />
                  <a href={convertedAsset.url} download={convertedAsset.name} className="ui-primary mt-2 inline-block text-sm underline">下载转换成品</a>
                </div>}
                {audioConversions.length > 0 && <div className="mt-3 border-t border-blue-900/15 pt-3 text-xs">
                  <p className="font-medium text-clay-700">此原始素材的音频转换记录</p>
                  <ul className="mt-2 space-y-1">{audioConversions.map((item) => <li key={item.id}>
                    <a href={item.url} download={item.name} className="ui-primary underline">{item.name} · {formatBytes(item.bytes)} · 下载</a>
                  </li>)}</ul>
                </div>}
              </section>
            )}

            {originalVideo && (
              <section className="mt-4 border border-blue-900/20 bg-white p-3" aria-label="视频格式转换">
                <h3 className="font-medium text-clay-700">满意后转换视频交付规格</h3>
                <p className="ui-muted mt-1 text-xs">只在点击转换时处理上方原始视频，不再次请求模型；原始文件永久保留。宽高为本地交付规格，非模型原生能力。</p>
                <div className="mt-3 grid gap-3 sm:grid-cols-3">
                  <label className="text-xs">分辨率等级
                    <select value={videoPreset} onChange={event => setVideoPreset(event.target.value)}
                      className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                      {DELIVERY_PRESETS.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
                    </select>
                  </label>
                  <label className="text-xs">交付画幅
                    <select value={videoPreset.startsWith("dci") ? "dci" : videoDeliveryRatio}
                      disabled={videoPreset.startsWith("dci")}
                      onChange={event => setVideoDeliveryRatio(event.target.value)}
                      className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                      {videoPreset.startsWith("dci")
                        ? <option value="dci">DCI 标准画幅</option>
                        : FIRST_FRAME_RATIOS.map(value => <option key={value} value={value}>{value}</option>)}
                    </select>
                  </label>
                  <label className="text-xs">适配方式
                    <select value={videoDeliveryFit} onChange={event => setVideoDeliveryFit(event.target.value === "crop" ? "crop" : "contain")}
                      className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                      <option value="contain">完整保留 · 留边</option><option value="crop">居中裁剪</option>
                    </select>
                  </label>
                </div>
                <p className="ui-muted mt-2 text-xs">目标尺寸：{deliveryDimensions(videoPreset, videoPreset.startsWith("dci") ? "dci" : videoDeliveryRatio)?.join(" × ")} 像素；H.264 / MP4、30fps 后处理；原片有音轨时转为 AAC，不补造音频。</p>
                <button type="button" disabled={videoConversionBusy} onClick={() => void handleConvertVideo()}
                  className="ui-button-secondary mt-3 border px-3 py-1.5 text-sm disabled:opacity-50">
                  {videoConversionBusy ? "正在本地转换…" : "转换交付视频"}
                </button>
                {videoConversionError && <p className="mt-2 text-xs text-rose-800" role="alert">{videoConversionError}</p>}
                {videoConvertedAsset && <div className="mt-3 border-t border-blue-900/15 pt-3">
                  <p className="font-medium text-clay-700">本次转换成品</p>
                  <AssetPreview asset={videoConvertedAsset} /><AssetFacts asset={videoConvertedAsset} />
                  <a href={videoConvertedAsset.url} download={videoConvertedAsset.name} className="ui-primary mt-2 inline-block text-sm underline">下载转换成品</a>
                </div>}
                {videoConversions.length > 0 && <div className="mt-3 border-t border-blue-900/15 pt-3 text-xs">
                  <p className="font-medium text-clay-700">此原始视频的转换记录</p>
                  <ul className="mt-2 space-y-1">{videoConversions.map(item => <li key={item.id}>
                    <a href={item.url} download={item.name} className="ui-primary underline">{item.name} · {item.width}×{item.height} · 下载</a>
                  </li>)}</ul>
                </div>}
              </section>
            )}

            {result.processing !== undefined && (
              <ProcessingDetails processing={result.processing} />
            )}
          </div>
        )}

        {copyNotice && (
          <p className="ui-muted mt-2 text-xs" role="status" aria-live="polite">
            {copyNotice}
          </p>
        )}

        {kind === "video" && (
          <p className="ui-muted mt-3 text-xs leading-5">
            输出标注：H.264 / AAC / MP4 为后处理交付，不是模型原生输出。
          </p>
        )}
        {kind === "sound" && (
          <p className="ui-muted mt-3 text-xs leading-5">
            提示中的时序是生成意图；精确到第3秒需回听确认。
          </p>
        )}
      </>
    );
  };

  return (
    <div className="min-h-[calc(100vh-65px)] bg-white">
      <div className="ui-surface flex flex-wrap items-center gap-3 border-b px-4 py-3">
        <div className="mr-auto min-w-0">
          <h1 className="flex items-center gap-2 font-serif text-xl">
            <i
              className={`fa-solid ${isUnderstanding ? "fa-eye" : "fa-layer-group"} ui-primary text-base`}
              aria-hidden="true"
            />
            {isUnderstanding ? "多模态理解" : "多模态生成"}
          </h1>
          <p className="ui-muted mt-0.5 text-xs">
            {isUnderstanding
              ? "上传素材或输入文字，获取描述、提取信息并继续追问。"
              : "生成文字、图片、视频、朗读配音或环境音效；任务结果以服务端返回为准。"}
          </p>
        </div>
        <button
          type="button"
          onClick={refreshCapabilities}
          disabled={capabilitiesState === "loading"}
          className="ui-button-secondary inline-flex h-8 items-center gap-1.5 border px-2.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
        >
          <i
            className={`fa-solid fa-rotate ${capabilitiesState === "loading" ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          刷新能力
        </button>
      </div>

      <div className="mx-auto max-w-[1500px] p-4 lg:p-6">
        <div className="mb-3 text-xs leading-5" role="status" aria-live="polite">
          {capabilitiesState === "loading" && (
            <p className="ui-muted">正在加载模型能力…</p>
          )}
          {capabilitiesState === "error" && (
            <p className="border border-rose-700/20 bg-rose-50 px-3 py-2 text-rose-900">
              模型能力加载失败：{capabilitiesError ?? "未知错误"}
              {capabilities && " 当前仍显示上一次成功加载的模型清单。"}
            </p>
          )}
          {capabilitiesState === "ready" && capabilities && (
            <p className="ui-muted">
              已配置 {capabilities.selections.length} 个模型；当前账号实测状态按每项操作单独标注，参数随模型自动调整。
            </p>
          )}
          {relevantUnavailable.length > 0 && (
            <div className="mt-2 border border-amber-700/20 bg-amber-50 px-3 py-2 text-amber-900">
              <div className="font-medium">不可用能力</div>
              <ul className="mt-1 list-disc pl-4">
                {relevantUnavailable.map((entry, index) => (
                  <li key={index}>{describeUnavailable(entry)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <form
            className="border border-blue-900/20 bg-blue-50/30 p-4"
            onSubmit={isUnderstanding ? handleUnderstandSubmit : handleGenerateSubmit}
            aria-busy={busy || assetUploading}
          >
            <h2 className="font-serif text-lg">输入</h2>

            <div className="mt-3">
              <label htmlFor={`${idPrefix}-kind`} className="text-xs font-medium text-clay-700">
                {isUnderstanding ? "输入类型" : "生成类型"}
              </label>
              <select
                id={`${idPrefix}-kind`}
                value={kind}
                onChange={(event) => resetForKind(event.target.value as AnyStudioKind)}
                className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
              >
                {kindOptions.map((entry) => (
                  <option key={entry.value} value={entry.value}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="mt-3">
              <label
                htmlFor={`${idPrefix}-selection`}
                className="text-xs font-medium text-clay-700"
              >
                模型
              </label>
              <select
                id={`${idPrefix}-selection`}
                value={effectiveSelection?.id ?? ""}
                onChange={handleSelectionChange}
                disabled={matchingSelections.length === 0}
                className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm disabled:bg-blue-50/40 disabled:text-clay-500"
              >
                {matchingSelections.length === 0 ? (
                  <option value="">无可选模型</option>
                ) : (
                  matchingSelections.map((selection) => (
                    <option key={selection.id} value={selection.id}>
                      {formatModelLabel(selection.label, selection.model)} · {selection.verifiedOperations?.includes(requestedOperation) ? "当前账号已验证" : "待验证"}
                    </option>
                  ))
                )}
              </select>
              {modelReason && <p className="ui-muted mt-1 text-xs">{modelReason}</p>}
              {!isUnderstanding && kind === "sound" && <StudioSoundConfiguration onSaved={refreshCapabilities} />}
              {effectiveSelection && !currentOperationVerified && (
                <p className="ui-muted mt-1 text-xs">当前配置的这项操作尚无绑定本机密钥和地址的成功证据。下一次提交是实际验证，可能产生模型费用；成功后才标为已验证。</p>
              )}
            </div>

            {isUnderstanding ? (
              <>
                {kind === "text" ? (
                  <div className="mt-3">
                    <label
                      htmlFor={`${idPrefix}-question`}
                      className="text-xs font-medium text-clay-700"
                    >
                      指令与内容
                    </label>
                    <textarea
                      id={`${idPrefix}-question`}
                      value={question}
                      disabled={busy || assetUploading}
                      maxLength={12000}
                      onChange={(event) => setQuestion(event.target.value)}
                      rows={8}
                      className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm leading-6"
                      placeholder="把提示词、原文和问题一起粘贴到这里；发送后可继续追问。"
                    />
                    <p className="ui-muted mt-1 text-xs">
                      最多 12000 字符；发送成功后清空输入，回答保留在右侧对话中。
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="mt-3">
                      <label
                        htmlFor={`${idPrefix}-file`}
                        className="text-xs font-medium text-clay-700"
                      >
                        {kind === "image" ? "上传图片" : kind === "video" ? "上传视频" : "上传音频"}
                      </label>
                      <input
                        ref={fileInputRef}
                        id={`${idPrefix}-file`}
                        type="file"
                        accept={uploadKind ? ACCEPT_BY_KIND[uploadKind] : undefined}
                        onChange={handleFileChange}
                        disabled={busy || assetUploading}
                        className="mt-1 block w-full border border-blue-900/20 bg-white px-2 py-1.5 text-xs file:mr-3 file:border-0 file:bg-blue-50 file:px-2 file:py-1"
                      />
                      {assetUploading && (
                        <p className="ui-muted mt-1 text-xs">正在上传素材…</p>
                      )}
                      {uploadError && (
                        <p className="mt-1 border border-rose-700/20 bg-rose-50 px-2 py-1 text-xs text-rose-900" role="alert">
                          {uploadError}
                        </p>
                      )}
                      {displayedAsset && (
                        <div className="mt-2">
                          <AssetPreview asset={displayedAsset} />
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                            <span className="ui-muted">
                              {displayedAsset.name} · {formatBytes(displayedAsset.bytes)}
                            </span>
                            <button
                              type="button"
                              className="ui-button-secondary inline-flex h-7 items-center gap-1 border px-2"
                              onClick={handleRemoveAsset}
                              disabled={busy || assetUploading}
                            >
                              移除素材
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

                    {kind === "video" && (
                      <div className="mt-3">
                        <label
                          htmlFor={`${idPrefix}-fps`}
                          className="text-xs font-medium text-clay-700"
                        >
                          采样帧率
                        </label>
                        <input
                          id={`${idPrefix}-fps`}
                          type="number"
                          min={0.2}
                          max={5}
                          step={0.1}
                          value={fps}
                          onChange={(event) => setFps(event.target.value)}
                          className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
                        />
                        <p className="ui-muted mt-1 text-xs">范围 0.2 到 5，默认 1。</p>
                      </div>
                    )}

                    <div className="mt-3">
                      <label
                        htmlFor={`${idPrefix}-question`}
                        className="text-xs font-medium text-clay-700"
                      >
                        问题
                      </label>
                      <textarea
                        id={`${idPrefix}-question`}
                        value={question}
                        onChange={(event) => setQuestion(event.target.value)}
                        rows={5}
                        className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm leading-6"
                        placeholder="描述你想了解的内容；可使用下方预设调整问法。"
                      />
                      {activePresets.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {activePresets.map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => setQuestion(preset)}
                              className="ui-button-secondary inline-flex h-7 items-center border px-2 text-xs"
                            >
                              {preset}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </>
                )}

                {history.length > 0 && (
                  <p className="ui-muted mt-2 text-xs">
                    当前对话可继续追问，使用最近 6 轮上下文；更换素材或输入类型会开始新对话。
                  </p>
                )}
              </>
            ) : (
              <>
                <div className="mt-3">
                  <label
                    htmlFor={`${idPrefix}-prompt`}
                    className="text-xs font-medium text-clay-700"
                  >
                    提示词
                  </label>
                  <textarea
                    id={`${idPrefix}-prompt`}
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                    rows={5}
                    className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm leading-6"
                    placeholder="描述要生成的内容、风格、镜头与节奏。"
                  />
                </div>

                {kind === "image" && (
                  <>
                    <div className="mt-3">
                      <label
                        htmlFor={`${idPrefix}-image-size`}
                        className="text-xs font-medium text-clay-700"
                      >
                        图片尺寸
                      </label>
                      <select
                        id={`${idPrefix}-image-size`}
                        value={effectiveImageSize}
                        disabled={allowedImageSizes.length === 0}
                        onChange={(event) => setImageSize(event.target.value)}
                        className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
                      >
                        {allowedImageSizes.map((size) => (
                          <option key={size} value={size}>
                            {size}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="mt-3">
                      <label
                        htmlFor={`${idPrefix}-file`}
                        className="text-xs font-medium text-clay-700"
                      >
                        参考图（可选）
                      </label>
                      <input
                        ref={fileInputRef}
                        id={`${idPrefix}-file`}
                        type="file"
                        accept={ACCEPT_BY_KIND.image}
                        onChange={handleFileChange}
                        disabled={busy || assetUploading}
                        className="mt-1 block w-full border border-blue-900/20 bg-white px-2 py-1.5 text-xs file:mr-3 file:border-0 file:bg-blue-50 file:px-2 file:py-1"
                      />
                      {assetUploading && (
                        <p className="ui-muted mt-1 text-xs">正在上传素材…</p>
                      )}
                      {uploadError && (
                        <p className="mt-1 border border-rose-700/20 bg-rose-50 px-2 py-1 text-xs text-rose-900" role="alert">
                          {uploadError}
                        </p>
                      )}
                      {displayedAsset && (
                        <div className="mt-2">
                          <AssetPreview asset={displayedAsset} />
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                            <span className="ui-muted">
                              {displayedAsset.name} · {formatBytes(displayedAsset.bytes)}
                            </span>
                            <button
                              type="button"
                              className="ui-button-secondary inline-flex h-7 items-center gap-1 border px-2"
                              onClick={handleRemoveAsset}
                              disabled={busy || assetUploading}
                            >
                              移除素材
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                )}

                {kind === "video" && (
                  <>
                    <div className="mt-3">
                      <div>
                        <label
                          htmlFor={`${idPrefix}-resolution`}
                          className="text-xs font-medium text-clay-700"
                        >
                          模型原生分辨率
                        </label>
                        <select
                          id={`${idPrefix}-resolution`}
                          value={effectiveResolution}
                          disabled={allowedResolutions.length === 0}
                          onChange={(event) => setVideoResolution(event.target.value)}
                          className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
                        >
                          {allowedResolutions.map((resolution) => (
                            <option key={resolution} value={resolution}>
                              {resolution === "4k" && native4k ? "4K（原生；宽高以成片为准）"
                                : `${resolution}（原生；宽高以成片为准）`}
                            </option>
                          ))}
                        </select>
                        {nominalNativeSize && <p className="ui-muted mt-1 text-xs">当前比例的官方标称尺寸：{nominalNativeSize[0]} × {nominalNativeSize[1]}；实际成片以探针为准。</p>}
                        {fastModel && (
                          <p className="ui-muted mt-1 text-xs">
                            当前模型为快速模型，仅提供 480p / 720p。
                          </p>
                        )}
                      </div>
                      <div>
                        <label
                          htmlFor={`${idPrefix}-ratio`}
                          className="text-xs font-medium text-clay-700"
                        >
                          模型原生比例（无首帧时）
                        </label>
                        <select
                          id={`${idPrefix}-ratio`}
                          value={effectiveRatio}
                          disabled={seedance25FirstFrame || (matchReference && !!asset)}
                          onChange={(event) => setRatio(event.target.value)}
                          className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
                        >
                          {(seedance25FirstFrame || (matchReference && !!asset) ? ["adaptive"] : allowedRatios).map((item) => (
                            <option key={item} value={item}>
                              {item}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-3">
                      <div>
                        <label
                          htmlFor={`${idPrefix}-duration`}
                          className="text-xs font-medium text-clay-700"
                        >
                          时长（秒）
                        </label>
                        <input
                          id={`${idPrefix}-duration`}
                          type="number"
                          min={durationRange.min}
                          max={durationRange.max}
                          step={1}
                          value={duration}
                          onChange={(event) => setDuration(event.target.value)}
                          className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
                        />
                        <p className="ui-muted mt-1 text-xs">
                          允许范围 {durationRange.min}–{durationRange.max} 秒；本次按 {effectiveDuration} 秒提交。
                        </p>
                      </div>
                      <p className="ui-muted self-end text-xs">原始帧率由模型输出决定；30fps 可在成片确认后转换。</p>
                    </div>

                    <div className="mt-3">
                      <label
                        htmlFor={`${idPrefix}-file`}
                        className="text-xs font-medium text-clay-700"
                      >
                        首帧图（可选）
                      </label>
                      <input
                        ref={fileInputRef}
                        id={`${idPrefix}-file`}
                        type="file"
                        accept={ACCEPT_BY_KIND.image}
                        onChange={handleFileChange}
                        disabled={busy || assetUploading || !videoOptions.supportsFirstFrame}
                        className="mt-1 block w-full border border-blue-900/20 bg-white px-2 py-1.5 text-xs file:mr-3 file:border-0 file:bg-blue-50 file:px-2 file:py-1"
                      />
                      <p className="ui-muted mt-1 text-xs">
                        {videoOptions.supportsFirstFrame
                          ? "留空为文生视频。上传后先确认原图或选择画幅预览；原始图片保留，不覆盖。"
                          : "当前模型未声明支持首帧输入，仅可使用文生视频。"}
                      </p>
                      {displayedAsset && <div className="mt-3 border border-blue-900/15 bg-white p-3">
                        <p className="text-xs font-medium text-clay-700">首帧画幅构图（本地处理，不调用模型）</p>
                        <div className="mt-2 grid gap-2 sm:grid-cols-2">
                          <label className="text-xs">目标比例
                            <select value={frameRatio} disabled={assetUploading || busy}
                              onChange={event => { setFrameRatio(event.target.value); setPreparedFrame(null); }}
                              className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                              <option value="original">原图比例 · 不调整</option>
                              {FIRST_FRAME_RATIOS.map(value => <option key={value} value={value}>{value}</option>)}
                            </select>
                          </label>
                          <label className="text-xs">构图方式
                            <select value={frameFit} disabled={frameRatio === "original" || assetUploading || busy}
                              onChange={event => { setFrameFit(event.target.value === "crop" ? "crop" : "contain"); setPreparedFrame(null); }}
                              className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm">
                              <option value="contain">完整保留 · 留边</option><option value="crop">居中裁剪</option>
                            </select>
                          </label>
                        </div>
                        <button type="button" onClick={() => void handlePrepareFrame()}
                          disabled={assetUploading || busy} className="ui-button-secondary mt-2 border px-3 py-1.5 text-sm disabled:opacity-50">
                          {assetUploading ? "正在准备首帧…" : frameRatio === "original" ? "确认使用原图首帧" : "生成并预览首帧构图"}
                        </button>
                        {preparedFrame && <div className="mt-2">
                          <p className="text-xs font-medium text-clay-700">本次提交首帧 · {frameRatio === "original" ? "原图比例" : frameRatio} · {preparedFrame.width}×{preparedFrame.height}</p>
                          <AssetPreview asset={preparedFrame} />
                          <p className="ui-muted text-xs">确认画面后再点开始生成。Seedance 2.5 提交 adaptive，模型跟随此首帧画幅。</p>
                        </div>}
                      </div>}
                      {assetUploading && (
                        <p className="ui-muted mt-1 text-xs">正在上传素材…</p>
                      )}
                      {uploadError && (
                        <p className="mt-1 border border-rose-700/20 bg-rose-50 px-2 py-1 text-xs text-rose-900" role="alert">
                          {uploadError}
                        </p>
                      )}
                      {displayedAsset && (
                        <div className="mt-2">
                          <AssetPreview asset={displayedAsset} />
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                            <span className="ui-muted">
                              {displayedAsset.name} · {formatBytes(displayedAsset.bytes)}
                            </span>
                            <button
                              type="button"
                              className="ui-button-secondary inline-flex h-7 items-center gap-1 border px-2"
                              onClick={handleRemoveAsset}
                              disabled={busy || assetUploading}
                            >
                              移除素材
                            </button>
                          </div>
                        </div>
                      )}
                      {seedance25FirstFrame && <p className="ui-muted mt-2 text-xs">Seedance 2.5 首帧请求按官方规则使用 adaptive；输出画幅跟随上方确认过的首帧，不会改写原图。</p>}
                      {displayedAsset?.width && displayedAsset?.height && <p className="ui-muted mt-1 text-xs">原图尺寸：{displayedAsset.width} × {displayedAsset.height}。</p>}
                      {videoSpecificationWarning && <p className="mt-2 text-xs text-amber-900" role="alert">{videoSpecificationWarning}</p>}
                    </div>

                    <p className="ui-muted mt-3 text-xs leading-5">
                      本次先保存模型原始视频。QHD 1440p、DCI 2K、3:2 等交付规格在生成完成后由你明确点击转换，绝不再次请求模型。
                    </p>
                  </>
                )}

                {kind === "speech" && (
                  <>
                    <div className="mt-3">
                      <label
                        htmlFor={`${idPrefix}-voice`}
                        className="text-xs font-medium text-clay-700"
                      >
                        音色
                      </label>
                      {voiceOptions.length > 0 ? (
                        <select
                          id={`${idPrefix}-voice`}
                          value={effectiveVoice}
                          onChange={(event) => setVoice(event.target.value)}
                          className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
                        >
                          {voiceOptions.map((option) => (
                            <option key={option.id} value={option.id}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          id={`${idPrefix}-voice`}
                          type="text"
                          value={effectiveVoice}
                          onChange={(event) => setVoice(event.target.value)}
                          placeholder="输入服务端支持的音色标识"
                          className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
                        />
                      )}
                    </div>

                    <div className="mt-3 grid grid-cols-2 gap-3">
                      <div>
                        <label
                          htmlFor={`${idPrefix}-speed`}
                          className="text-xs font-medium text-clay-700"
                        >
                          语速
                        </label>
                        <input
                          id={`${idPrefix}-speed`}
                          type="number"
                          min={0.5}
                          max={2}
                          step={0.1}
                          value={speed}
                          onChange={(event) => setSpeed(event.target.value)}
                          className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
                        />
                        <p className="ui-muted mt-1 text-xs">范围 0.5 到 2。</p>
                      </div>
                    </div>
                    <p className="ui-muted mt-2 text-xs leading-5">先生成并保留模型原始音频；满意后可在结果区单独选择交付格式，不会再次调用模型。</p>
                    <label className="mt-2 flex items-center gap-2 text-xs text-clay-700 opacity-60">
                      <input type="checkbox" disabled />
                      三维声（不可用）
                    </label>
                    <p className="ui-muted mt-1 text-xs">当前模型未验证支持三维声</p>
                  </>
                )}

                {kind === "sound" && (
                  <>
                    <div className="mt-3">
                      <label
                        htmlFor={`${idPrefix}-sound-duration`}
                        className="text-xs font-medium text-clay-700"
                      >
                        时长（秒）
                      </label>
                      <input
                        id={`${idPrefix}-sound-duration`}
                        type="number"
                        min={durationRange.min}
                        max={durationRange.max}
                        step={1}
                        value={duration}
                        onChange={(event) => setDuration(event.target.value)}
                        className="mt-1 w-full border border-blue-900/20 bg-white px-2 py-1.5 text-sm"
                      />
                      <p className="ui-muted mt-1 text-xs">
                        允许范围 {durationRange.min}–{durationRange.max} 秒；本次按 {effectiveDuration} 秒提交。
                      </p>
                    </div>
                    <p className="ui-muted mt-3 text-xs leading-5">
                      这里的时长是模型生成意图。生成后先播放和下载原始文件；交付格式由结果区的独立转换操作选择。
                    </p>
                    <p className="ui-muted mt-2 text-xs leading-5">
                      提示中的时序是生成意图；精确到第3秒需回听确认。
                    </p>
                    <label className="mt-2 flex items-center gap-2 text-xs text-clay-700 opacity-60">
                      <input type="checkbox" disabled />
                      三维声（不可用）
                    </label>
                    <p className="ui-muted mt-1 text-xs">当前模型未验证支持三维声</p>
                  </>
                )}

                {kind === "text" && (
                  <p className="ui-muted mt-3 text-xs leading-5">
                    文本结果由服务端返回；复制与下载仅作用于已返回的文本。
                  </p>
                )}
              </>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button
                type="submit"
                disabled={submitBlockReason !== null}
                title={submitBlockReason ?? undefined}
                aria-busy={busy}
                className="ui-button-secondary inline-flex h-9 items-center gap-2 border border-ember-500 bg-ember-500 px-3 text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                <i
                  className={`fa-solid ${busy ? "fa-circle-notch animate-spin" : "fa-paper-plane"}`}
                  aria-hidden="true"
                />
                {currentOperationVerified ? (isUnderstanding ? "开始理解" : "开始生成") : (isUnderstanding ? "验证并理解" : "验证并生成")}
              </button>
              {submitBlockReason && (
                <span className="ui-muted text-xs">{submitBlockReason}</span>
              )}
            </div>
          </form>

          <section
            className="border border-blue-900/20 bg-blue-50/30 p-4"
            aria-live="polite"
            aria-busy={busy || pollSession !== null}
          >
            {renderResultPanel()}
          </section>
        </div>
        {!isUnderstanding && (
          <section className="mt-4 border border-blue-900/20 bg-blue-50/30 p-4" aria-label="进行中的视频任务">
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-serif text-lg">进行中的视频任务</h2>
              <button type="button" onClick={() => void refreshActiveVideoJobs()} disabled={activeVideoLoading}
                className="ui-button-secondary border px-3 py-1.5 text-xs disabled:opacity-50">刷新任务</button>
            </div>
            <p className="ui-muted mt-1 text-xs">这里只查询当前工作区的原任务；提交不确定时不会重新发起生成。</p>
            {activeVideoMessage && <p role="status" className="mt-2 text-xs text-clay-700">{activeVideoMessage}</p>}
            {!activeVideoLoading && activeVideoJobs.length === 0 && <p className="ui-muted mt-2 text-xs">当前没有进行中的视频任务。</p>}
            {activeVideoJobs.length > 0 && <ul className="mt-2 space-y-2">
              {activeVideoJobs.map(job => <li key={job.id} className="flex flex-wrap items-center justify-between gap-2 border bg-white p-2 text-xs">
                <span>{job.model || "视频模型"} · {job.resolution ?? "尺寸待核对"} · {job.duration ?? "?"} 秒 ·
                  {job.status === "submission_uncertain" ? "提交待核对" : job.status === "running" ? "制作中" : job.status === "queued" ? "排队中" : "提交处理中"}
                  <span className="ui-muted ml-1">{new Date(job.createdAt).toLocaleString("zh-CN")}</span></span>
                <button type="button" onClick={() => void inspectActiveVideoJob(job.id)} disabled={Boolean(activeVideoChecking)}
                  className="ui-button-secondary border px-2 py-1 disabled:opacity-50">
                  {activeVideoChecking === job.id ? "查询中…" : job.hasProviderTask ? "查询原任务" : "核对提交状态"}
                </button>
              </li>)}
            </ul>}
          </section>
        )}
        {!isUnderstanding && (
          <section className="mt-4 border border-blue-900/20 bg-blue-50/30 p-4" aria-label="历史生成记录">
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-serif text-lg">最近 5 次成功生成</h2>
              <button type="button" onClick={() => void refreshGenerationHistory()}
                disabled={historyLoading}
                className="ui-button-secondary border px-3 py-1.5 text-xs disabled:opacity-50">
                {historyLoading ? "读取中…" : "刷新记录"}
              </button>
            </div>
            <p className="ui-muted mt-1 text-xs">仅显示当前工作区保存成功的内容；超过五条时按时间显示最新五条。失败任务不列出。</p>
            {historyError && <p className="mt-2 text-xs text-rose-800" role="alert">历史记录暂不可用：{historyError}</p>}
            {!historyError && !historyLoading && recentGenerations.length === 0 && (
              <p className="ui-muted mt-3 text-sm">当前工作区还没有已保存的成功生成结果。</p>
            )}
            {recentGenerations.length > 0 && (
              <ol className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
                {recentGenerations.map((entry) => {
                  return <li key={entry.id} className="min-w-0 border border-blue-900/15 bg-white p-3 text-xs">
                    <div className="font-medium text-clay-700">{({text:"文字",image:"图片",video:"视频",speech:"朗读配音",sound:"环境音效"} as Record<string,string>)[entry.kind]} · 已完成</div>
                    <div className="ui-muted mt-1">{new Date(entry.createdAt).toLocaleString("zh-CN")}</div>
                    <div className="ui-muted mt-1 truncate" title={entry.model}>{entry.model || "模型未标明"}</div>
                    {entry.asset ? (
                      <div className="mt-2 flex flex-wrap gap-2">
                        <a href={entry.asset.url} target="_blank" rel="noopener noreferrer" className="ui-primary underline">播放/查看</a>
                        <a href={entry.asset.url} download={entry.asset.name} className="ui-primary underline">下载</a>
                        {entry.asset.kind === "audio" && entry.nativeAudio === true && <button type="button" className="ui-primary underline"
                          onClick={() => {
                            setKind(entry.kind);
                            setResult({status:"ready",asset:entry.asset,model:entry.model,processing:{status:"native"}});
                            window.scrollTo({top:0,behavior:"smooth"});
                          }}>载入原音转换</button>}
                        {entry.kind === "video" && entry.originalAsset && <button type="button" className="ui-primary underline"
                          onClick={() => {
                            setKind("video");
                            setAsset(null);
                            setPreparedFrame(null);
                            setResult({ status: "ready", asset: entry.originalAsset, model: entry.model,
                              processing: { operation: "video", status: "native",
                                notes: entry.nativeVideo ? [] : ["restored_provider_original_from_legacy_delivery"] } });
                            window.scrollTo({ top: 0, behavior: "smooth" });
                          }}>载入原始视频转换</button>}
                      </div>
                    ) : entry.text ? (
                      <div className="mt-2">
                        <details><summary className="ui-primary cursor-pointer underline">查看内容</summary>
                          <p className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words">{entry.text}</p>
                        </details>
                        <button type="button" onClick={() => handleDownloadText(entry.text ?? "")}
                          className="ui-primary mt-2 underline">下载 .txt</button>
                      </div>
                    ) : null}
                  </li>;
                })}
              </ol>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
