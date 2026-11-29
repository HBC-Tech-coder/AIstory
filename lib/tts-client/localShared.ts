// ──────────────────────────────────────────────────────────────────────
//  Shared local-model TTS adapter.
//
//  The shared backend exposes ONE same-origin speech proxy
//  (/api/local-models/speech) that accepts { text, voiceId } and returns
//  { audioBase64, mimeType }. No provider credentials ever reach the browser.
//
//  Voice provisioning is a pure, local function: the structured voiceProfile
//  gender (or the free-form description as a fallback) maps to a provider
//  preset id. No network request is made while provisioning, so the old
//  Xiaomi voicedesign / BeatFun / Bailian provisioning flow is untouched for
//  every existing voice provider.
// ──────────────────────────────────────────────────────────────────────

import type {
  CharacterVoice,
  CharacterVoiceProfile,
  TtsConfig,
} from "@infiplot/types";
import {
  isLocalSharedTtsConfig,
  localSharedEndpoint,
} from "../local-models/client";

const VOICE_MALE = "Chinese (Mandarin)_Gentleman";
const VOICE_FEMALE = "Chinese (Mandarin)_Warm_Girl";
const VOICE_NEUTRAL = "Chinese (Mandarin)_News_Anchor";

/** Public mapping used by tests and the Settings surface (no secrets). */
export const LOCAL_SHARED_VOICE_IDS = {
  male: VOICE_MALE,
  female: VOICE_FEMALE,
  neutral: VOICE_NEUTRAL,
} as const;

const DEFAULT_LOCAL_SHARED_MIME = "audio/mpeg";

const MALE_HINT =
  /(?:男(?:性|声|人|孩|士|主角|生)|少年|大叔|哥哥|弟弟|公子|gentleman|\bmale\b|\bman\b|\bboy\b)/i;
const FEMALE_HINT =
  /(?:女(?:性|声|人|孩|士|主角|生)|少女|姑娘|小姐|御姐|萝莉|姐姐|妹妹|温柔|\bfemale\b|\bwoman\b|\bgirl\b|\blady\b)/i;
const NEUTRAL_HINT =
  /(?:中性|旁白|叙述|解说|朗读|news|anchor|narrator|neutral|androgynous)/i;

export type LocalSharedVoiceResolutionInput = {
  /** Structured casting constraints win over free-form text. */
  profile?: CharacterVoiceProfile;
  /** Free-form 中文 voiceDescription. Only used when gender is unstructured. */
  description?: string;
  narrator?: boolean;
};

function genderFromDescription(description: string | undefined): string {
  const text = description?.trim() ?? "";
  if (!text) return VOICE_NEUTRAL;
  if (NEUTRAL_HINT.test(text)) return VOICE_NEUTRAL;
  if (MALE_HINT.test(text)) return VOICE_MALE;
  if (FEMALE_HINT.test(text)) return VOICE_FEMALE;
  return VOICE_NEUTRAL;
}

/**
 * Pure preset resolution. A structured `voiceProfile.gender` always takes
 * priority over a contradictory free-form description; neutral/narrator maps
 * to the news-anchor preset.
 */
export function resolveLocalSharedVoiceId(
  input: LocalSharedVoiceResolutionInput,
): string {
  const profile = input.profile;
  if (profile?.gender === "male") return VOICE_MALE;
  if (profile?.gender === "female") return VOICE_FEMALE;
  if (profile?.gender === "neutral") return VOICE_NEUTRAL;
  if (profile?.narrator || profile?.style === "narrator" || input.narrator) {
    return VOICE_NEUTRAL;
  }
  return genderFromDescription(input.description);
}

export type LocalSharedProvisionOptions = {
  voiceProfile?: CharacterVoiceProfile;
  /** Accepted for interface parity with the other providers; ignored. */
  stepfunVoiceId?: string;
};

/**
 * Provision a shared local_shared voice WITHOUT any network call. The model
 * comes from the shared capabilities response (embedded in TtsConfig).
 */
export function provisionLocalSharedVoice(
  cfg: TtsConfig,
  description: string,
  _salt?: string,
  opts?: LocalSharedProvisionOptions,
): CharacterVoice {
  if (!isLocalSharedTtsConfig(cfg)) {
    throw new Error("Shared local speech is not configured for this request.");
  }
  if (cfg.provider !== "local_shared") {
    throw new Error("Shared local speech requires provider 'local_shared'.");
  }
  const voiceId = resolveLocalSharedVoiceId({
    profile: opts?.voiceProfile,
    description,
  });
  return {
    provider: "local_shared",
    voiceId,
    model: cfg.speechModel,
    mimeType: DEFAULT_LOCAL_SHARED_MIME,
  };
}

type SharedSpeechResponse = {
  audioBase64?: unknown;
  mimeType?: unknown;
};

/**
 * Synthesize against the fixed same-origin speech endpoint only. Never sends
 * an Authorization header and never appends a provider-specific path.
 */
export async function synthesizeLocalShared(
  cfg: TtsConfig,
  voice: Extract<CharacterVoice, { provider: "local_shared" }>,
  text: string,
  _delivery?: string,
  signal?: AbortSignal,
): Promise<{ audioBase64: string; mimeType: string }> {
  if (!isLocalSharedTtsConfig(cfg)) {
    throw new Error("Shared local speech is not configured for this request.");
  }
  if (voice.provider !== "local_shared") {
    throw new Error("Shared local speech can only synthesize local_shared voices.");
  }
  const endpoint = localSharedEndpoint("speech");
  if (!endpoint) {
    throw new Error("Shared local speech endpoint is unavailable.");
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, voiceId: voice.voiceId }),
    credentials: "same-origin",
    mode: "same-origin",
    signal,
  });
  if (!response.ok) {
    throw new Error(`Shared speech HTTP ${response.status}`);
  }

  const data = (await response.json().catch(() => null)) as
    | SharedSpeechResponse
    | null;
  const audioBase64 =
    typeof data?.audioBase64 === "string" ? data.audioBase64 : "";
  if (!audioBase64.trim()) {
    throw new Error("Shared speech returned no audio.");
  }
  const mimeType =
    typeof data?.mimeType === "string" && data.mimeType.trim()
      ? data.mimeType.trim()
      : voice.mimeType || DEFAULT_LOCAL_SHARED_MIME;
  return { audioBase64, mimeType };
}
