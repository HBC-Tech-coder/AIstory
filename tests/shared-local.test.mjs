import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { loadTs, ROOT } from "./ts-loader.mjs";

const client = loadTs("lib/local-models/client.ts");
const localShared = loadTs("lib/tts-client/localShared.ts");

const ORIGIN = "https://app.example.com";
const MARKER = client.LOCAL_SHARED_API_KEY;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function rolePath(role) {
  return `${ORIGIN}${client.LOCAL_MODEL_PATHS[role]}`;
}

function sharedProvider(role, overrides = {}) {
  return {
    baseUrl: rolePath(role),
    apiKey: MARKER,
    model: "model-x",
    provider: "openai_compatible",
    ...overrides,
  };
}

function sharedTts(overrides = {}) {
  return {
    baseUrl: rolePath("speech"),
    apiKey: MARKER,
    speechModel: "speech-x",
    provider: "local_shared",
    ...overrides,
  };
}

function staticCapabilitiesFetch(capabilities) {
  let calls = 0;
  const impl = async () => {
    calls += 1;
    return jsonResponse(capabilities);
  };
  impl.calls = () => calls;
  return impl;
}

function reset() {
  client.resetLocalModelCapabilitiesCache();
  delete globalThis.window;
}

test("shared detector accepts each exact same-origin fixed endpoint", () => {
  for (const role of ["text", "image", "vision", "speech"]) {
    const cfg =
      role === "speech"
        ? sharedTts()
        : sharedProvider(role);
    assert.equal(
      client.isLocalSharedConfig(cfg, role, ORIGIN),
      true,
      `${role} exact config must be shared`,
    );
  }
  // Convenience wrappers stay consistent with the strong helper.
  assert.equal(
    client.isLocalSharedProviderConfig(sharedProvider("text"), "text", ORIGIN),
    true,
  );
  assert.equal(client.isLocalSharedTtsConfig(sharedTts(), ORIGIN), true);
});

test("shared detector rejects foreign origins, lookalike paths, query/hash and marker mismatches", () => {
  const negatives = [
    // Foreign host with the exact same path.
    sharedProvider("text", { baseUrl: "https://evil.example.com/api/local-models/text" }),
    // Trailing slash.
    sharedProvider("text", { baseUrl: `${rolePath("text")}/` }),
    // Extra endpoint suffix.
    sharedProvider("text", { baseUrl: `${rolePath("text")}/chat/completions` }),
    // Query string.
    sharedProvider("text", { baseUrl: `${rolePath("text")}?x=1` }),
    // Hash.
    sharedProvider("text", { baseUrl: `${rolePath("text")}#frag` }),
    // Empty hash (href still differs).
    sharedProvider("text", { baseUrl: `${rolePath("text")}#` }),
    // Marker mismatch.
    sharedProvider("text", { apiKey: "sk-real-looking" }),
    // Missing marker.
    sharedProvider("text", { apiKey: "" }),
    // Wrong role path.
    sharedProvider("text", { baseUrl: `${ORIGIN}/api/local-models/vision` }),
    // Scheme downgrade.
    sharedProvider("text", { baseUrl: "http://app.example.com/api/local-models/text" }),
    // Port mismatch.
    sharedProvider("text", { baseUrl: "https://app.example.com:444/api/local-models/text" }),
    // Userinfo.
    sharedProvider("text", { baseUrl: `https://user:pass@app.example.com/api/local-models/text` }),
    // Whitespace-padded URL.
    sharedProvider("text", { baseUrl: ` ${rolePath("text")} ` }),
    // Empty URL.
    sharedProvider("text", { baseUrl: "" }),
  ];

  for (const cfg of negatives) {
    assert.equal(
      client.isLocalSharedConfig(cfg, "text", ORIGIN),
      false,
      `must not treat as shared: ${String(cfg.baseUrl)}`,
    );
  }

  // Same origin, but the caller is testing the wrong role.
  assert.equal(
    client.isLocalSharedConfig(sharedProvider("text"), "vision", ORIGIN),
    false,
  );
});

test("buildLocalSharedProviderConfig uses the exact endpoint and non-secret marker", () => {
  const cfg = client.buildLocalSharedProviderConfig("text", "text-model", ORIGIN);
  assert.ok(cfg);
  assert.equal(cfg.baseUrl, `${ORIGIN}/api/local-models/text`);
  assert.equal(cfg.apiKey, "local-workspace");
  assert.equal(cfg.provider, "openai_compatible");
  assert.equal(cfg.model, "text-model");
  assert.equal(client.isLocalSharedProviderConfig(cfg, "text", ORIGIN), true);
  // Never append an OpenAI suffix when building a base config.
  assert.equal(cfg.baseUrl.includes("/chat/completions"), false);
});

test("capability parsing keeps only real roles and fabricates nothing", () => {
  const parsed = client.parseLocalModelCapabilities({
    enabled: true,
    roles: {
      text: { model: "  text-model  " },
      image: { model: "image-model" },
      vision: { model: "" },
      speech: { model: 42 },
      extra: { model: "ignored" },
    },
  });
  assert.equal(parsed.enabled, true);
  assert.deepEqual(Object.keys(parsed.roles).sort(), ["image", "text"]);
  assert.equal(parsed.roles.text.model, "text-model");
  assert.equal(parsed.roles.vision, undefined);
  assert.equal(parsed.roles.speech, undefined);

  assert.deepEqual(client.parseLocalModelCapabilities({ enabled: false, roles: { text: { model: "x" } } }), {
    enabled: false,
    roles: {},
  });
  for (const malformed of [
    null,
    undefined,
    "enabled",
    42,
    { enabled: "true", roles: { text: { model: "x" } } },
    { enabled: 1, roles: { text: { model: "x" } } },
    { enabled: true, roles: "nope" },
    { enabled: true, roles: [] },
    { enabled: true, roles: null },
    { enabled: true, roles: { text: null, image: "x", vision: {} } },
  ]) {
    const parsedMalformed = client.parseLocalModelCapabilities(malformed);
    assert.equal(parsedMalformed.enabled, Boolean(malformed && malformed.enabled === true));
    if (!(malformed && malformed.enabled === true)) {
      assert.deepEqual(parsedMalformed.roles, {});
    }
  }
});

test("capabilities fetch dedupes in-flight, times out, and never permanently caches failure", async () => {
  reset();
  let resolveFetch;
  let calls = 0;
  const fetchImpl = () => {
    calls += 1;
    return new Promise((resolve) => {
      resolveFetch = resolve;
    });
  };
  const p1 = client.fetchLocalModelCapabilities({ origin: ORIGIN, fetchImpl, timeoutMs: 1_000 });
  const p2 = client.fetchLocalModelCapabilities({ origin: ORIGIN, fetchImpl, timeoutMs: 1_000 });
  assert.equal(calls, 1, "second call must reuse the in-flight promise");
  resolveFetch(jsonResponse({ enabled: true, roles: { text: { model: "m" } } }));
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a.enabled, true);
  assert.equal(a, b);

  reset();
  let failureCalls = 0;
  const failing = async () => {
    failureCalls += 1;
    throw new Error("offline");
  };
  const first = await client.fetchLocalModelCapabilities({ origin: ORIGIN, fetchImpl: failing, timeoutMs: 500 });
  const second = await client.fetchLocalModelCapabilities({ origin: ORIGIN, fetchImpl: failing, timeoutMs: 500 });
  assert.equal(first.enabled, false);
  assert.equal(second.enabled, false);
  assert.equal(failureCalls, 2, "failure must not be cached permanently");

  reset();
  let timeoutCalls = 0;
  const hanging = (_url, init) => {
    timeoutCalls += 1;
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  };
  const started = Date.now();
  const timedOut = await client.fetchLocalModelCapabilities({
    origin: ORIGIN,
    fetchImpl: hanging,
    timeoutMs: 25,
  });
  assert.equal(timedOut.enabled, false);
  assert.equal(timeoutCalls, 1);
  assert.ok(Date.now() - started < 1_000, "timeout is bounded");
});

test("shared engine/TTS fallbacks require real roles and report model names", async () => {
  reset();
  const complete = {
    enabled: true,
    roles: {
      text: { model: "text-model" },
      image: { model: "image-model" },
      vision: { model: "vision-model" },
      speech: { model: "speech-model" },
    },
  };
  const fetchImpl = staticCapabilitiesFetch(complete);
  const engine = await client.resolveSharedEngineConfig({ origin: ORIGIN, fetchImpl });
  assert.ok(engine);
  assert.equal(engine.text.baseUrl, `${ORIGIN}/api/local-models/text`);
  assert.equal(engine.image.baseUrl, `${ORIGIN}/api/local-models/image`);
  assert.equal(engine.vision.baseUrl, `${ORIGIN}/api/local-models/vision`);
  assert.equal(engine.text.apiKey, MARKER);
  assert.equal(engine.tts.provider, "local_shared");
  assert.equal(engine.tts.baseUrl, `${ORIGIN}/api/local-models/speech`);
  assert.equal(engine.tts.speechModel, "speech-model");

  reset();
  const noImage = await client.resolveSharedEngineConfig({
    origin: ORIGIN,
    fetchImpl: staticCapabilitiesFetch({
      enabled: true,
      roles: { text: { model: "text-model" }, vision: { model: "vision-model" } },
    }),
  });
  assert.equal(noImage, null, "missing image role must not fabricate one");

  reset();
  const tts = await client.resolveSharedTtsConfig({
    origin: ORIGIN,
    fetchImpl: staticCapabilitiesFetch({
      enabled: true,
      roles: { text: { model: "text-model" }, speech: { model: "speech-only" } },
    }),
  });
  assert.ok(tts);
  assert.equal(tts.speechModel, "speech-only");
  assert.equal(client.isLocalSharedTtsConfig(tts, ORIGIN), true);

  reset();
  const noSpeech = await client.resolveSharedTtsConfig({
    origin: ORIGIN,
    fetchImpl: staticCapabilitiesFetch({
      enabled: true,
      roles: { text: { model: "text-model" } },
    }),
  });
  assert.equal(noSpeech, null);
});

test("personal configuration keeps precedence over the shared fallback", () => {
  const personal = { source: "personal" };
  const shared = { source: "shared" };
  assert.equal(client.preferPersonalConfiguration(personal, shared), personal);
  assert.equal(client.preferPersonalConfiguration(null, shared), shared);
  assert.equal(client.preferPersonalConfiguration(undefined, shared), shared);
  assert.equal(client.preferPersonalConfiguration(null, null), null);
});

test("shared chat fetch maps to the fixed endpoint, strips credentials and preserves SSE inputs", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, init };
    return new Response("data: {}\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  try {
    const cfg = sharedProvider("text");
    const fetchImpl = client.createLocalSharedChatFetch(cfg, "text", ORIGIN);
    assert.equal(typeof fetchImpl, "function");
    const signal = new AbortController().signal;
    const body = '{"stream":true}';
    await fetchImpl(`${ORIGIN}/api/local-models/text/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: "Bearer super-secret-real-key",
        "Content-Type": "application/json",
        "X-Api-Key": "another-secret",
      },
      body,
      signal,
    });
    assert.equal(captured.url, `${ORIGIN}/api/local-models/text`);
    assert.equal(captured.init.method, "POST");
    const headers = new Headers(captured.init.headers);
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("x-api-key"), null);
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(captured.init.body, body);
    assert.equal(captured.init.signal, signal);
    assert.equal(captured.init.credentials, "same-origin");
    assert.equal(captured.init.mode, "same-origin");
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(
    client.createLocalSharedChatFetch(
      sharedProvider("text", { apiKey: "real-key" }),
      "text",
      ORIGIN,
    ),
    undefined,
  );
});

test("voice gender mapping: structured gender wins, neutral/narrator maps to news anchor", () => {
  const profile = (gender, extra = {}) => ({
    id: "p",
    label: gender,
    gender,
    ageRange: "adult",
    style: "calm",
    timbre: "x",
    ...extra,
  });

  assert.equal(
    localShared.resolveLocalSharedVoiceId({
      profile: profile("male"),
      description: "温柔女声",
    }),
    "Chinese (Mandarin)_Gentleman",
  );
  assert.equal(
    localShared.resolveLocalSharedVoiceId({
      profile: profile("female"),
      description: "低沉男声",
    }),
    "Chinese (Mandarin)_Warm_Girl",
  );
  assert.equal(
    localShared.resolveLocalSharedVoiceId({ profile: profile("neutral") }),
    "Chinese (Mandarin)_News_Anchor",
  );
  assert.equal(
    localShared.resolveLocalSharedVoiceId({
      profile: profile("neutral", { narrator: true, style: "narrator" }),
    }),
    "Chinese (Mandarin)_News_Anchor",
  );
  // Unstructured descriptions still map sensibly.
  assert.equal(
    localShared.resolveLocalSharedVoiceId({ description: "低沉男声，语速偏慢" }),
    "Chinese (Mandarin)_Gentleman",
  );
  assert.equal(
    localShared.resolveLocalSharedVoiceId({ description: "温柔少女音" }),
    "Chinese (Mandarin)_Warm_Girl",
  );
  assert.equal(
    localShared.resolveLocalSharedVoiceId({ description: "中性旁白" }),
    "Chinese (Mandarin)_News_Anchor",
  );
});

test("shared voice provisioning is network-free and synthesis only hits the same-origin speech endpoint", async () => {
  reset();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("tests must not perform HTTP");
  };
  try {
    globalThis.window = { location: { origin: ORIGIN } };
    const cfg = sharedTts();
    const voice = localShared.provisionLocalSharedVoice(
      cfg,
      "温柔女声",
      "角色",
      { voiceProfile: { gender: "male" } },
    );
    assert.equal(voice.provider, "local_shared");
    assert.equal(voice.voiceId, "Chinese (Mandarin)_Gentleman");
    assert.equal(voice.model, "speech-x");
    assert.equal(fetchCalls, 0, "provisioning must not use the network");

    let captured;
    globalThis.fetch = async (url, init) => {
      fetchCalls += 1;
      captured = { url, init };
      return jsonResponse({ audioBase64: "QUJD", mimeType: "audio/wav" });
    };
    const audio = await localShared.synthesizeLocalShared(
      cfg,
      voice,
      "你好",
      "低沉",
      new AbortController().signal,
    );
    assert.deepEqual(audio, { audioBase64: "QUJD", mimeType: "audio/wav" });
    assert.equal(captured.url, `${ORIGIN}/api/local-models/speech`);
    assert.equal(captured.init.method, "POST");
    assert.equal(captured.init.credentials, "same-origin");
    assert.equal(new Headers(captured.init.headers).get("authorization"), null);
    assert.deepEqual(JSON.parse(captured.init.body), {
      text: "你好",
      voiceId: "Chinese (Mandarin)_Gentleman",
    });

    // A lookalike foreign config is rejected before any request.
    const foreign = sharedTts({ baseUrl: "https://evil.example.com/api/local-models/speech" });
    const before = fetchCalls;
    await assert.rejects(
      localShared.synthesizeLocalShared(
        foreign,
        voice,
        "你好",
      ),
    );
    assert.equal(fetchCalls, before);
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.window;
  }
});

test("source wiring guards: personal-first config, early shared interception, no local_shared beat-audio requests", () => {
  const read = (relative) =>
    fs.readFileSync(path.join(ROOT, relative), "utf8");

  const engine = read("lib/engineClient.ts");
  assert.match(engine, /async function getClientConfig\(\)/);
  assert.match(engine, /preferPersonalConfiguration/);
  assert.match(engine, /resolveSharedEngineConfig/);
  assert.match(
    engine,
    /if \(modelCfg\) \{[\s\S]*?return preferPersonalConfiguration\(personal, null\);[\s\S]*?\}\s*const shared = await resolveSharedEngineConfig\(\)/,
    "personal config must resolve and return before the shared fallback is fetched",
  );
  assert.match(
    engine,
    /if \(!preferSharedLocalModels\(\) && loadClientTtsConfig\(\)\) return "xiaomi";[\s\S]*?resolveSharedTtsConfig\(\)[\s\S]*?return "local_shared";/,
  );

  const chat = read("lib/ai-client/chat.ts");
  assert.match(chat, /createLocalSharedChatFetch\(config, "text"\)/);
  const vision = read("lib/ai-client/vision.ts");
  assert.match(vision, /createLocalSharedChatFetch\(config, "vision"\)/);
  const image = read("lib/ai-client/image.ts");
  assert.match(image, /isLocalSharedProviderConfig\(config, "image"\)/);

  const play = read("app/[locale]/play/page.tsx");
  assert.match(play, /resolveSharedTtsConfig/);
  assert.match(play, /serverProvider === "local_shared"/);

  const home = read("app/[locale]/page.tsx");
  assert.match(home, /resolveSharedVisionConfig/);

  const settings = read("components/SettingsModal.tsx");
  assert.match(settings, /fetchLocalModelCapabilities/);
  assert.match(settings, /data-shared-local-models/);
});


test("explicit shared source preserves personal keys and personal source never probes shared", async () => {
  const values = new Map([["infiplot:model", "existing-personal-key"]]);
  globalThis.window = { location: {origin: ORIGIN}, localStorage: { getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,v) } };
  try {
    assert.equal(client.readLocalModelSource(), "auto");
    client.writeLocalModelSource("shared");
    assert.equal(client.preferSharedLocalModels(), true);
    assert.equal(values.get("infiplot:model"), "existing-personal-key");
    client.writeLocalModelSource("personal");
    let calls = 0;
    const options = {origin: ORIGIN, fetchImpl: async () => { calls++; throw new Error("must not fetch"); }};
    assert.equal(await client.resolveSharedEngineConfig(options), null);
    assert.equal(await client.resolveSharedTtsConfig(options), null);
    assert.equal(await client.resolveSharedVisionConfig(options), null);
    assert.equal(calls, 0);
    assert.deepEqual(client.parseLocalModelCapabilities({enabled: true, roles: {text: {model: "unavailable", available: false}}}).roles, {});
  } finally { delete globalThis.window; }
});
