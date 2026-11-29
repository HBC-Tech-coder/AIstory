/**
 * Pure form/UI policy helpers for the multimodal studio panel.
 *
 * This module uses only browser-safe contracts and standard Web APIs.
 * Every helper is pure and never mutates its inputs.
 */

import type {
  StudioMediaVoiceOption,
  UnderstandingInputKind,
  UnderstandingRequest,
  UnderstandingTurn,
} from "./contracts";
import { STUDIO_MEDIA_JSON_BODY_MAX_BYTES } from "./contracts";

/* ----------------------------- understanding ----------------------------- */

/** Message shown when a voice is required but missing (speech generation). */
export const SPEECH_VOICE_REQUIRED_MESSAGE = "请选择或输入音色后再生成配音。";

/** Message shown when sound generation has no configured model. */
export const SOUND_UNCONFIGURED_MESSAGE =
  "尚未配置音效模型，请先在下方配置独立音效密钥。";

export const UNDERSTANDING_HISTORY_MAX_TURNS = 12;
export const UNDERSTANDING_HISTORY_TURN_MAX_CHARS = 12000;
export const UNDERSTANDING_HISTORY_MAX_CHARS = 60000;

export type UnderstandingRequestInput = {
  readonly kind: UnderstandingInputKind;
  readonly selectionId: string;
  /** Unified user draft: pasted instruction/source/question, or a follow-up. */
  readonly input: string;
  readonly history: readonly UnderstandingTurn[];
  readonly assetId?: string;
  readonly fps?: number;
};

function copyTurn(turn: UnderstandingTurn): UnderstandingTurn {
  return { role: turn.role, content: turn.content };
}

/**
 * Build the `/understand` request body.
 *
 * For `kind: "text"` the unified draft is delivered ONLY as `question`; no
 * `text` field is emitted, so a backend that concatenates `text` and
 * `question` can never duplicate the user's content. Other kinds keep the
 * media asset and (video only) fps fields while still sending the user's
 * question exactly once.
 */
export function buildUnderstandingRequest(
  draft: UnderstandingRequestInput,
): UnderstandingRequest {
  const input = draft.input.trim();
  const history = draft.history.map(copyTurn);
  const request: UnderstandingRequest = {
    kind: draft.kind,
    selectionId: draft.selectionId,
    ...(draft.kind !== "text" && draft.assetId ? { assetId: draft.assetId } : {}),
    question: input,
    history,
    ...(draft.kind === "video" && draft.fps !== undefined ? { fps: draft.fps } : {}),
  };
  // Character budgets alone do not bound Chinese UTF-8 or JSON escapes. Keep
  // the current question intact and drop oldest complete exchanges until the
  // exact serialized request fits the same byte ceiling enforced by the proxy.
  const encoder = new TextEncoder();
  while (history.length > 0 &&
    encoder.encode(JSON.stringify(request)).byteLength > STUDIO_MEDIA_JSON_BODY_MAX_BYTES) {
    history.splice(0, 2);
  }
  return request;
}

/**
 * Copy and bound the conversation history that is sent to the server. The
 * previous turns are kept in order; only the oldest turns are dropped when the
 * summary size budget is exceeded.
 */
export function snapshotUnderstandingHistory(
  history: readonly UnderstandingTurn[],
): UnderstandingTurn[] {
  const snapshot = history
    .slice(-UNDERSTANDING_HISTORY_MAX_TURNS)
    .map((turn) => ({
      role: turn.role,
      content: turn.content.slice(0, UNDERSTANDING_HISTORY_TURN_MAX_CHARS),
    }));
  while (
    snapshot.length > 0 &&
    snapshot.reduce((total, turn) => total + turn.content.length, 0) >
      UNDERSTANDING_HISTORY_MAX_CHARS
  ) {
    snapshot.splice(0, 2);
  }
  return snapshot;
}

/** Append one user/assistant exchange without mutating the previous history. */
export function appendUnderstandingExchange(
  history: readonly UnderstandingTurn[],
  userContent: string,
  assistantContent: string,
): UnderstandingTurn[] {
  return [
    ...history.map(copyTurn),
    { role: "user", content: userContent },
    { role: "assistant", content: assistantContent },
  ];
}

/* --------------------------------- voice --------------------------------- */

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Resolve the effective voice ID.
 *
 * Priority with a declared list: a valid current manual choice, then a valid
 * declared `defaultVoice`, then the first listed voice. Without a list: a
 * non-empty manual value, otherwise the declared server default (which stays
 * visible in the free-text input). IDs are returned verbatim — spaces and
 * parentheses are meaningful and never stripped.
 */
export function resolveEffectiveVoice(input: {
  readonly options: readonly StudioMediaVoiceOption[];
  readonly manual: string;
  readonly defaultVoice?: string | null;
}): string {
  const ids = input.options
    .filter(
      (option) =>
        option !== null &&
        typeof option === "object" &&
        isNonEmptyString(option.id),
    )
    .map((option) => option.id);

  if (ids.length > 0) {
    if (isNonEmptyString(input.manual) && ids.includes(input.manual)) {
      return input.manual;
    }
    const declared = isNonEmptyString(input.defaultVoice)
      ? input.defaultVoice.trim()
      : "";
    if (declared.length > 0 && ids.includes(declared)) return declared;
    return ids[0] ?? "";
  }

  if (isNonEmptyString(input.manual)) return input.manual;
  return isNonEmptyString(input.defaultVoice) ? input.defaultVoice.trim() : "";
}

/** Blocking reason for speech generation when no voice is selected/entered. */
export function speechVoiceBlockReason(voice: string): string | null {
  return isNonEmptyString(voice) ? null : SPEECH_VOICE_REQUIRED_MESSAGE;
}

/* ------------------------------ model label ------------------------------ */

/**
 * Compose a model option label without duplicating the model name. Labels
 * such as `火山 / doubao-model` already contain the model, so they are shown
 * as-is; otherwise the model is appended once.
 */
export function formatModelLabel(label: string, model: string): string {
  const trimmedLabel = typeof label === "string" ? label.trim() : "";
  const trimmedModel = typeof model === "string" ? model.trim() : "";
  if (trimmedModel.length === 0) return trimmedLabel;
  if (trimmedLabel.length === 0) return trimmedModel;
  if (trimmedLabel === trimmedModel) return trimmedLabel;
  if (trimmedLabel.includes(trimmedModel)) return trimmedLabel;
  return `${trimmedLabel} · ${trimmedModel}`;
}

/* ----------------------------- unavailable ------------------------------ */

const SOUND_SPECIFIC_MARKER = /音效|独立语音密钥|独立语音|声效|sound/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readOwnString(
  record: Record<string, unknown>,
  key: string,
): string | null {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return null;
  const value = record[key];
  return isNonEmptyString(value) ? value.trim() : null;
}

function readOperationList(record: Record<string, unknown>): string[] {
  const value = record.operations;
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );
}

function describeKnownFields(record: Record<string, unknown>): string {
  const keys = [
    "operation",
    "message",
    "reason",
    "error",
    "label",
    "name",
    "model",
    "id",
    "code",
  ];
  return keys
    .map((key) => readOwnString(record, key) ?? "")
    .filter((value) => value.length > 0)
    .join(" ");
}

/**
 * Whether an `unavailable` entry applies to the requested operation.
 *
 * - Entries scoped by `operation` or `operations` apply only to that operation.
 * - Unscoped legacy strings that clearly describe sound / 音效 / an independent
 *   voice key apply only to `generate-sound`.
 * - Other truly global strings apply everywhere.
 *
 * Unknown shapes are never trusted and never leak raw private payloads.
 */
export function isUnavailableRelevant(
  entry: unknown,
  requestedOperation: string,
): boolean {
  if (typeof entry === "string") {
    const text = entry.trim();
    if (text.length === 0) return false;
    return SOUND_SPECIFIC_MARKER.test(text)
      ? requestedOperation === "generate-sound"
      : true;
  }

  const record = asRecord(entry);
  if (!record) return false;

  const operation = readOwnString(record, "operation");
  if (operation !== null) return operation === requestedOperation;

  const operations = readOperationList(record);
  if (operations.length > 0) return operations.includes(requestedOperation);

  const text = describeKnownFields(record);
  if (text.length === 0) return true;
  return SOUND_SPECIFIC_MARKER.test(text)
    ? requestedOperation === "generate-sound"
    : true;
}
