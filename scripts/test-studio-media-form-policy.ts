import test from "node:test";
import assert from "node:assert/strict";

import {
  appendUnderstandingExchange,
  buildUnderstandingRequest,
  formatModelLabel,
  isUnavailableRelevant,
  resolveEffectiveVoice,
  snapshotUnderstandingHistory,
  SOUND_UNCONFIGURED_MESSAGE,
  SPEECH_VOICE_REQUIRED_MESSAGE,
  speechVoiceBlockReason,
} from "../lib/studio-media/formPolicy.ts";

type UnderstandingTurn = {
  readonly role: "user" | "assistant";
  readonly content: string;
};

type VoiceOption = { readonly id: string; readonly label: string };

const VOICE_NEWS_ANCHOR = "Chinese (Mandarin)_News_Anchor";
const VOICE_OTHER = "Chinese (Mandarin)_Warm_Girl";

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

test("text understanding sends the unified draft once as question and never as text", () => {
  const history = deepFreeze<UnderstandingTurn[]>([
    { role: "user", content: "上一轮问题" },
    { role: "assistant", content: "上一轮回答" },
  ]);

  const body = buildUnderstandingRequest({
    kind: "text",
    selectionId: "selection-text",
    input: "  请总结下面这段原文。原文…… 最后回答：作者想表达什么？  ",
    history,
  });

  assert.equal(body.question, "请总结下面这段原文。原文…… 最后回答：作者想表达什么？");
  assert.equal("text" in body, false);
  assert.equal("assetId" in body, false);
  assert.equal("fps" in body, false);
  assert.deepEqual(Object.keys(body).sort(), [
    "history",
    "kind",
    "question",
    "selectionId",
  ]);
  assert.equal((JSON.stringify(body).match(/"question"/g) ?? []).length, 1);

  // No hidden guidance or canned answer is added anywhere.
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes("请客观描述"), false);
  assert.equal(serialized.includes(SPEECH_VOICE_REQUIRED_MESSAGE), false);

  // Input history is copied, not mutated or aliased in place.
  assert.deepEqual(body.history, history);
  assert.notEqual(body.history, history);
  assert.equal(Object.isFrozen(history), true);
  assert.deepEqual(history[0], { role: "user", content: "上一轮问题" });
});

test("non-text understanding keeps the media upload and sends the question once", () => {
  const body = buildUnderstandingRequest({
    kind: "video",
    selectionId: "selection-video",
    input: "视频里发生了什么？",
    history: [],
    assetId: "asset-1",
    fps: 2,
  });

  assert.equal(body.kind, "video");
  assert.equal(body.assetId, "asset-1");
  assert.equal(body.question, "视频里发生了什么？");
  assert.equal(body.fps, 2);
  assert.equal("text" in body, false);
  assert.equal((JSON.stringify(body).match(/"question"/g) ?? []).length, 1);
});

test("follow-up history is preserved in order and the prior turns stay intact", () => {
  const firstExchange = appendUnderstandingExchange([], "第一问", "第一答");
  const secondExchange = appendUnderstandingExchange(firstExchange, "第二问", "第二答");

  assert.deepEqual(secondExchange, [
    { role: "user", content: "第一问" },
    { role: "assistant", content: "第一答" },
    { role: "user", content: "第二问" },
    { role: "assistant", content: "第二答" },
  ]);
  assert.equal(firstExchange.length, 2);
  assert.notEqual(secondExchange, firstExchange);

  const snapshot = snapshotUnderstandingHistory(secondExchange);
  const body = buildUnderstandingRequest({
    kind: "text",
    selectionId: "selection-text",
    input: "第三问",
    history: snapshot,
  });

  assert.deepEqual(body.history, secondExchange);
  assert.equal(body.question, "第三问");
  assert.equal(secondExchange.length, 4);
});

test("Chinese follow-ups fit the proxy byte limit while retaining the newest complete exchange", () => {
  const history = deepFreeze<UnderstandingTurn[]>(Array.from({ length: 4 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `${index}${"中".repeat(11999)}`,
  })));
  const input = "文".repeat(12000);
  const body = buildUnderstandingRequest({ kind: "text", selectionId: "selection-text", input, history });
  assert.ok(Buffer.byteLength(JSON.stringify(body), "utf8") <= 160 * 1024);
  assert.equal(body.question, input);
  assert.deepEqual(body.history, history.slice(2));
  assert.equal(history.length, 4);
});

test("JSON escaping and media metadata count toward the follow-up byte budget", () => {
  const history = deepFreeze<UnderstandingTurn[]>(Array.from({ length: 4 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `${index}${"\u0000".repeat(11999)}`,
  })));
  const body = buildUnderstandingRequest({
    kind: "video", selectionId: "selection-video", input: "继续分析", history,
    assetId: "a".repeat(32), fps: 1,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(body), "utf8") <= 160 * 1024);
  assert.deepEqual(body.history, history.slice(2));
  assert.equal(body.assetId, "a".repeat(32));
  assert.equal(body.fps, 1);
});

test("voice: a declared default that is not the first entry is visibly selected", () => {
  const options = deepFreeze<VoiceOption[]>([
    { id: VOICE_OTHER, label: "普通话·温柔女声" },
    { id: VOICE_NEWS_ANCHOR, label: "普通话·新闻播报" },
  ]);

  assert.equal(
    resolveEffectiveVoice({
      options,
      manual: "",
      defaultVoice: VOICE_NEWS_ANCHOR,
    }),
    VOICE_NEWS_ANCHOR,
  );
  assert.equal(
    resolveEffectiveVoice({ options, manual: "", defaultVoice: VOICE_OTHER }),
    VOICE_OTHER,
  );
});

test("voice: a valid manual choice overrides the declared default; invalid falls back", () => {
  const options: VoiceOption[] = [
    { id: VOICE_OTHER, label: "A" },
    { id: VOICE_NEWS_ANCHOR, label: "B" },
  ];
  const defaultVoice = VOICE_NEWS_ANCHOR;

  assert.equal(
    resolveEffectiveVoice({ options, manual: VOICE_OTHER, defaultVoice }),
    VOICE_OTHER,
  );
  assert.equal(
    resolveEffectiveVoice({ options, manual: "not-in-list", defaultVoice }),
    VOICE_NEWS_ANCHOR,
  );
  assert.equal(
    resolveEffectiveVoice({ options, manual: "", defaultVoice: "also-not-in-list" }),
    VOICE_OTHER,
  );
  assert.equal(
    resolveEffectiveVoice({ options, manual: "", defaultVoice: undefined }),
    VOICE_OTHER,
  );
});

test("voice: no list prefers a non-empty manual, otherwise the declared default", () => {
  assert.equal(
    resolveEffectiveVoice({ options: [], manual: VOICE_OTHER, defaultVoice: VOICE_NEWS_ANCHOR }),
    VOICE_OTHER,
  );
  assert.equal(
    resolveEffectiveVoice({ options: [], manual: "   ", defaultVoice: VOICE_NEWS_ANCHOR }),
    VOICE_NEWS_ANCHOR,
  );
  assert.equal(resolveEffectiveVoice({ options: [], manual: "", defaultVoice: "" }), "");
});

test("voice: no available voice blocks speech generation with the Chinese guard", () => {
  assert.equal(resolveEffectiveVoice({ options: [], manual: "", defaultVoice: "" }), "");
  assert.equal(speechVoiceBlockReason(""), SPEECH_VOICE_REQUIRED_MESSAGE);
  assert.equal(speechVoiceBlockReason("   "), SPEECH_VOICE_REQUIRED_MESSAGE);
  assert.equal(speechVoiceBlockReason(SOUND_UNCONFIGURED_MESSAGE), null);
  assert.equal(speechVoiceBlockReason(VOICE_NEWS_ANCHOR), null);
});

test("voice IDs with spaces and parentheses are preserved verbatim", () => {
  const options = deepFreeze<VoiceOption[]>([
    { id: VOICE_NEWS_ANCHOR, label: "普通话·新闻播报" },
    { id: "Chinese (Mandarin)_Warm_Girl", label: "普通话·温柔女声" },
  ]);

  assert.equal(
    resolveEffectiveVoice({
      options,
      manual: VOICE_NEWS_ANCHOR,
      defaultVoice: undefined,
    }),
    VOICE_NEWS_ANCHOR,
  );
  assert.equal(
    resolveEffectiveVoice({
      options,
      manual: "",
      defaultVoice: "Chinese (Mandarin)_Warm_Girl",
    }),
    "Chinese (Mandarin)_Warm_Girl",
  );
  assert.equal(VOICE_NEWS_ANCHOR.includes(" "), true);
  assert.equal(VOICE_NEWS_ANCHOR.includes("("), true);
});

test("unavailable entries are scoped to the requested operation", () => {
  const soundObject = {
    operation: "generate-sound",
    code: "UNAVAILABLE",
    message: "请在本机工具页面配置独立豆包语音密钥",
  };
  const scopedArray = { operations: ["understand-image"], message: "图片模型暂不可用" };
  const legacySoundString = "音效需要独立的语音密钥";
  const globalString = "服务维护中，请稍后重试。";

  assert.equal(isUnavailableRelevant(soundObject, "generate-sound"), true);
  assert.equal(isUnavailableRelevant(soundObject, "understand-text"), false);
  assert.equal(isUnavailableRelevant(soundObject, "understand-image"), false);
  assert.equal(isUnavailableRelevant(soundObject, "generate-speech"), false);

  assert.equal(isUnavailableRelevant(scopedArray, "understand-image"), true);
  assert.equal(isUnavailableRelevant(scopedArray, "generate-sound"), false);

  // Legacy unscoped sound warnings must never leak to understanding pages.
  assert.equal(isUnavailableRelevant(legacySoundString, "generate-sound"), true);
  assert.equal(isUnavailableRelevant(legacySoundString, "understand-text"), false);
  assert.equal(isUnavailableRelevant(legacySoundString, "understand-image"), false);

  // Truly global warnings still show everywhere.
  assert.equal(isUnavailableRelevant(globalString, "understand-text"), true);
  assert.equal(isUnavailableRelevant(globalString, "generate-sound"), true);

  // Unknown shapes are ignored instead of leaking.
  assert.equal(isUnavailableRelevant(null, "generate-sound"), false);
  assert.equal(isUnavailableRelevant(42, "generate-sound"), false);
  assert.equal(isUnavailableRelevant({}, "generate-sound"), true);
});

test("model label shows the model name only once", () => {
  assert.equal(formatModelLabel("doubao-model", "doubao-model"), "doubao-model");
  assert.equal(
    formatModelLabel("火山 / doubao-model", "doubao-model"),
    "火山 / doubao-model",
  );
  assert.equal(formatModelLabel("火山", "doubao-model"), "火山 · doubao-model");
  assert.equal(formatModelLabel("  doubao-model  ", "doubao-model"), "doubao-model");
  assert.equal(formatModelLabel("", "doubao-model"), "doubao-model");
  assert.equal(formatModelLabel("火山", ""), "火山");
});

test("helpers never mutate their inputs", () => {
  const options = deepFreeze<VoiceOption[]>([
    { id: VOICE_OTHER, label: "A" },
    { id: VOICE_NEWS_ANCHOR, label: "B" },
  ]);
  const entries = deepFreeze<unknown[]>([
    { operation: "generate-sound", message: "请配置独立语音密钥" },
    "服务维护中",
    null,
  ]);
  const history = deepFreeze<UnderstandingTurn[]>([
    { role: "user", content: "问" },
    { role: "assistant", content: "答" },
  ]);
  const draft = deepFreeze({
    kind: "text" as const,
    selectionId: "selection",
    input: "指令",
    history,
  });
  const snapshot = JSON.stringify({ options, entries, history, draft });

  resolveEffectiveVoice({ options, manual: VOICE_OTHER, defaultVoice: VOICE_NEWS_ANCHOR });
  for (const entry of entries) isUnavailableRelevant(entry, "understand-text");
  formatModelLabel("火山 / doubao-model", "doubao-model");
  appendUnderstandingExchange(history, "追问", "回答");
  snapshotUnderstandingHistory(history);
  buildUnderstandingRequest(draft);

  assert.equal(JSON.stringify({ options, entries, history, draft }), snapshot);
  assert.equal(Object.isFrozen(options), true);
  assert.equal(Object.isFrozen(entries), true);
  assert.equal(Object.isFrozen(history), true);
});

test("the sound-unconfigured message names the configuration entry point", () => {
  assert.equal(
    SOUND_UNCONFIGURED_MESSAGE,
    "尚未配置音效模型，请先在下方配置独立音效密钥。",
  );
});
