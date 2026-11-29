/**
 * Shared client-side contracts for the native studio media modules.
 *
 * These types describe the same-origin `/api/studio-media/...` surface only.
 * They intentionally contain no server implementation, provider keys, or
 * execution details. The API may evolve; unknown metadata is accepted by the
 * runtime guards below instead of being trusted blindly.
 */

export const STUDIO_MEDIA_API_BASE = "/api/studio-media" as const;
export const STUDIO_MEDIA_ASSET_PATH_PREFIX = "/api/studio-media/files/" as const;
/** Shared wire-size ceiling; UTF-8 bytes include JSON escaping and metadata. */
export const STUDIO_MEDIA_JSON_BODY_MAX_BYTES = 160 * 1024;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Processing metadata is JSON, but the server may attach extra object keys. */
export type StudioMediaProcessing = JsonValue | { readonly [key: string]: unknown };

export type StudioMediaKind = "image" | "video" | "audio";

export type StudioMediaAsset = {
  readonly id: string;
  readonly kind: StudioMediaKind;
  readonly name: string;
  readonly url: string;
  readonly mime: string;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly duration?: number;
  readonly sampleRate?: number;
  readonly channels?: number;
};

export type StudioMediaVoiceOption = {
  readonly id: string;
  readonly label: string;
};

export type StudioMediaNumberRange = {
  readonly min?: number;
  readonly max?: number;
};

export type StudioMediaSelectionLimits = {
  readonly resolution?: readonly string[];
  readonly resolutions?: readonly string[];
  readonly ratio?: readonly string[];
  readonly ratios?: readonly string[];
  readonly voices?: readonly (string | StudioMediaVoiceOption)[];
  /** Server-declared preferred voice ID; a UI preference, not a claim. */
  readonly defaultVoice?: string;
  readonly duration?: StudioMediaNumberRange | number[];
  readonly durations?: readonly number[];
  readonly minDuration?: number;
  readonly maxDuration?: number;
  readonly minDurationSeconds?: number;
  readonly maxDurationSeconds?: number;
  readonly speed?: StudioMediaNumberRange;
  readonly speeds?: readonly number[];
  readonly fps?: readonly number[];
  readonly sizes?: readonly string[];
  readonly channels?: readonly string[];
  readonly sampleRate?: number | readonly number[];
  readonly sampleRates?: readonly number[];
  readonly bitDepth?: number | readonly number[];
  readonly bitDepths?: readonly number[];
  readonly format?: string | readonly string[];
  readonly formats?: readonly string[];
  readonly fast?: boolean;
  readonly supportsFirstFrame?: boolean;
  readonly native4k?: boolean;
  readonly nativeResolutions?: readonly string[];
  readonly threeDimensionalAudio?: boolean;
};

export type StudioMediaSelection = {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  readonly operations: readonly string[];
  readonly verifiedOperations?: readonly string[];
  readonly activationUnknown?: boolean;
  readonly limits?: StudioMediaSelectionLimits;
};

export type StudioMediaUploadLimits = {
  readonly imageBytes: number;
  readonly videoBytes: number;
  readonly audioBytes: number;
};

/** Unavailable entries are strings or arbitrary objects with a useful reason. */
export type StudioMediaUnavailableEntry = string | { readonly [key: string]: unknown };

export type StudioMediaCapabilities = {
  readonly selections: readonly StudioMediaSelection[];
  readonly limits: StudioMediaUploadLimits;
  readonly unavailable: readonly StudioMediaUnavailableEntry[];
  readonly defaults?: UnderstandingDefaults;
};

export type StudioMediaApiSuccess<T> = {
  readonly ok: true;
  readonly data: T;
};

export type StudioMediaApiFailure = {
  readonly ok: false;
  readonly error: string;
  readonly code?: string;
};

export type StudioMediaApiEnvelope<T> = StudioMediaApiSuccess<T> | StudioMediaApiFailure;

/* ------------------------------ understanding ----------------------------- */

export type UnderstandingInputKind = "text" | "image" | "video" | "audio";

/** Exact understanding operations that may carry a server-provided model default. */
export type UnderstandingOperation =
  | "understand-text"
  | "understand-image"
  | "understand-video"
  | "understand-audio";

/** Optional per-operation preferred model IDs. Missing keys have no default. */
export type UnderstandingDefaults = Partial<Record<UnderstandingOperation, string>>;

export type UnderstandingTurn = {
  readonly role: "user" | "assistant";
  readonly content: string;
};

export type UnderstandingRequest = {
  readonly kind: UnderstandingInputKind;
  readonly selectionId: string;
  readonly assetId?: string;
  readonly text?: string;
  readonly question: string;
  readonly history: readonly UnderstandingTurn[];
  readonly fps?: number;
};

export type UnderstandingResult = {
  readonly text: string;
  readonly model?: string;
  /** Tolerated server alias; `text` is always preferred when present. */
  readonly answer?: string;
};

/* ------------------------------- generation ------------------------------- */

export type GenerationKind = "text" | "image" | "video" | "speech" | "sound";

export type GenerationRequest = {
  readonly kind: GenerationKind;
  readonly selectionId: string;
  readonly prompt: string;
  readonly assetId?: string;
  readonly resolution?: string;
  readonly ratio?: string;
  readonly duration?: number;
  readonly fps?: number;
  /** Image dimensions such as `2048x2048`, or `match-reference` for video. */
  readonly size?: string;
  readonly matchInputSize?: boolean;
  /** New video flow keeps the provider bytes until an explicit local conversion. */
  readonly deliveryMode?: "native";
  readonly voice?: string;
  readonly speed?: number;
  readonly channel?: "mono" | "stereo";
  readonly sampleRate?: number;
  readonly bitDepth?: number;
  readonly format?: string;
  readonly codec?: "pcm" | "mp2" | "mp3";
};

export type StudioMediaJobStatus = "queued" | "running" | "completed" | "failed";

export type StudioMediaJob = {
  readonly id: string;
  readonly status: StudioMediaJobStatus;
  readonly asset?: StudioMediaAsset;
  readonly error?: string;
  readonly processing?: StudioMediaProcessing;
  /**
   * True only when the raw server job is `delivery_failed` and the server
   * marks the provider result as retrievable. It permits the narrow explicit
   * "retry delivery" query; it never means the job can be regenerated here.
   */
  readonly retrievable?: boolean;
};

export type TextGenerationResult = {
  readonly text: string;
  readonly model?: string;
};

export type AssetGenerationResult = {
  readonly asset: StudioMediaAsset;
  readonly model?: string;
  readonly processing?: StudioMediaProcessing;
};

export type JobGenerationResult = {
  readonly job: StudioMediaJob;
};

export type GenerationResult =
  | TextGenerationResult
  | AssetGenerationResult
  | JobGenerationResult;

export type JobQueryResult = {
  readonly job: StudioMediaJob;
};

/* -------------------------------- runtime -------------------------------- */

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

export function isStudioMediaKind(value: unknown): value is StudioMediaKind {
  return value === "image" || value === "video" || value === "audio";
}

export function isUnderstandingInputKind(value: unknown): value is UnderstandingInputKind {
  return value === "text" || value === "image" || value === "video" || value === "audio";
}

export function isGenerationKind(value: unknown): value is GenerationKind {
  return (
    value === "text" ||
    value === "image" ||
    value === "video" ||
    value === "speech" ||
    value === "sound"
  );
}

export function isStudioMediaJobStatus(value: unknown): value is StudioMediaJobStatus {
  return (
    value === "queued" ||
    value === "running" ||
    value === "completed" ||
    value === "failed"
  );
}

/**
 * Only a same-origin relative path under the controlled files route is usable.
 * Absolute URLs, protocol-relative URLs, backslashes, encoded separators, and
 * dot segments are rejected rather than passed to the browser.
 */
export function isSafeStudioMediaAssetUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (!value.startsWith(STUDIO_MEDIA_ASSET_PATH_PREFIX)) return false;
  if (value.length <= STUDIO_MEDIA_ASSET_PATH_PREFIX.length) return false;
  if (value.includes("//")) return false;
  if (value.includes("\\")) return false;
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return false;
  if (/%2e|%2f|%5c/i.test(value)) return false;
  const rest = value.slice(STUDIO_MEDIA_ASSET_PATH_PREFIX.length);
  if (rest.length === 0 || rest.startsWith("/")) return false;
  return rest.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export function isStudioMediaAsset(value: unknown): value is StudioMediaAsset {
  const record = asRecord(value);
  if (!record) return false;
  if (!isNonEmptyString(record.id)) return false;
  if (!isStudioMediaKind(record.kind)) return false;
  if (!isNonEmptyString(record.name)) return false;
  if (!isNonEmptyString(record.mime)) return false;
  if (!isSafeStudioMediaAssetUrl(record.url)) return false;
  if (!isFiniteNumber(record.bytes) || record.bytes < 0) return false;
  if (!isOptionalNumber(record.width) || !isOptionalNumber(record.height)) return false;
  if (!isOptionalNumber(record.duration) || !isOptionalNumber(record.sampleRate)) return false;
  if (!isOptionalNumber(record.channels)) return false;
  return true;
}

export function isStudioMediaJob(value: unknown): value is StudioMediaJob {
  const record = asRecord(value);
  if (!record) return false;
  if (!isNonEmptyString(record.id)) return false;
  if (!isStudioMediaJobStatus(record.status)) return false;
  if (record.asset !== undefined && !isStudioMediaAsset(record.asset)) return false;
  if (record.error !== undefined && typeof record.error !== "string") return false;
  if (record.retrievable !== undefined && typeof record.retrievable !== "boolean") return false;
  return true;
}

export function isStudioMediaJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (depth > 32) return false;
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    return value.every((item) => isStudioMediaJsonValue(item, depth + 1));
  }
  const record = asRecord(value);
  if (!record) return false;
  return Object.values(record).every((item) => isStudioMediaJsonValue(item, depth + 1));
}
