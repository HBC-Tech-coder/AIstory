'use strict';

/**
 * Shared MiniMax speech voice contract.
 *
 * MiniMax official system voice IDs contain spaces and parentheses, e.g.
 * "Chinese (Mandarin)_News_Anchor". This module is the single frozen source of
 * truth for the selectable voice list, the default voice and the validation of
 * safe custom (account-owned) voice IDs. The catalog exposes it to the UI and
 * the generation service uses it to resolve the actual voice ID before any paid
 * upstream request is made.
 *
 * Rules:
 *  - missing / empty / whitespace-only value -> default voice
 *  - exact listed official ID -> that ID (outer whitespace trimmed, inner
 *    spaces and letter case preserved)
 *  - any other "safe" custom ID -> explicit user selection, never substituted
 *  - anything else -> clear Chinese validation error
 */

const VOICE_ID_MAX_LENGTH = 128;

/** Only ASCII letters, digits, underscore, hyphen, period, spaces and parentheses. */
const SAFE_VOICE_RE = /^[A-Za-z0-9_.() -]{1,128}$/;

const VOICES = Object.freeze([
  Object.freeze({ id: 'Chinese (Mandarin)_News_Anchor', label: '中文（普通话）新闻主播' }),
  Object.freeze({ id: 'Chinese (Mandarin)_Gentleman', label: '中文（普通话）绅士男声' }),
  Object.freeze({ id: 'Chinese (Mandarin)_Warm_Girl', label: '中文（普通话）温暖女声' }),
]);

const DEFAULT_VOICE = 'Chinese (Mandarin)_News_Anchor';

const VOICE_IDS = Object.freeze(VOICES.map((voice) => voice.id));

/** Single frozen contract object shared by the catalog and generation service. */
const VOICE_CONTRACT = Object.freeze({
  voices: VOICES,
  defaultVoice: DEFAULT_VOICE,
  maxLength: VOICE_ID_MAX_LENGTH,
});

const INVALID_VOICE_MESSAGE = '音色 ID 无效：请使用官方音色，或使用仅包含字母、数字、空格、下划线、连字符、句点和括号的 128 字符以内 ID';

function isListedVoice(value) {
  return typeof value === 'string' && VOICE_IDS.includes(value);
}

function isSafeCustomVoice(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= VOICE_ID_MAX_LENGTH
    && SAFE_VOICE_RE.test(value);
}

/**
 * Resolve the voice ID that will actually be sent to MiniMax.
 *
 * Returns the canonical voice ID; throws a 400 MediaToolError-shaped error with
 * code `invalid_voice` for values that are neither the default, a listed voice
 * nor a safe custom voice ID. Callers must invoke this BEFORE any paid POST.
 */
function resolveVoice(value) {
  if (value === undefined || value === null) return DEFAULT_VOICE;
  if (typeof value !== 'string') throw invalidVoiceError();
  const trimmed = value.trim();
  if (trimmed.length === 0) return DEFAULT_VOICE;
  if (isListedVoice(trimmed)) return trimmed;
  if (isSafeCustomVoice(trimmed)) return trimmed;
  throw invalidVoiceError();
}

function invalidVoiceError() {
  const err = new Error(INVALID_VOICE_MESSAGE);
  err.name = 'MediaToolError';
  err.code = 'invalid_voice';
  err.status = 400;
  err.expose = true;
  return err;
}

module.exports = {
  VOICES,
  VOICE_IDS,
  VOICE_CONTRACT,
  DEFAULT_VOICE,
  VOICE_ID_MAX_LENGTH,
  SAFE_VOICE_RE,
  INVALID_VOICE_MESSAGE,
  isListedVoice,
  isSafeCustomVoice,
  resolveVoice,
};
