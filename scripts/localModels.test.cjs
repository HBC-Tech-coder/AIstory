"use strict";

/**
 * Local model proxy tests.
 *
 * The production handler is TypeScript; these tests transpile the real source
 * with the already-installed TypeScript compiler and replace only the two
 * Next-only imports (`server-only`, `@/lib/security/localMutation`). Every
 * database and network dependency is injected, so the suite opens no real
 * SQLite database and performs no network request.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const TYPESCRIPT_PATH =
  process.env.AISTORY_TYPESCRIPT_PATH ||
  "D:/aistory-park-comfy-20261120/node_modules/typescript";
const ts = require(TYPESCRIPT_PATH);

function loadTsModule(filename, mocks) {
  const source = fs.readFileSync(filename, "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      isolatedModules: true,
    },
    fileName: filename,
  }).outputText;
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    mod._compile(output, filename);
  } finally {
    Module._load = originalLoad;
  }
  return mod.exports;
}

const hostModule = loadTsModule(path.join(ROOT, "lib/security/host.ts"), {});
const localMutationModule = loadTsModule(
  path.join(ROOT, "lib/security/localMutation.ts"),
  { "@/lib/security/host": hostModule },
);
const runtimeTransportModule = loadTsModule(path.join(ROOT, "lib/ai-client/runtimeTransport.ts"), {});
const upstreamDiagnosticsModule = loadTsModule(path.join(ROOT, "lib/local-models/upstreamDiagnostics.ts"), {});
const arkDnsRecoveryModule = loadTsModule(path.join(ROOT, "lib/local-models/arkDnsRecovery.ts"), {});
const server = loadTsModule(path.join(ROOT, "lib/local-models/server.ts"), {
  "server-only": {},
  "@/lib/security/localMutation": localMutationModule,
  "@/lib/ai-client/runtimeTransport": runtimeTransportModule,
  "./upstreamDiagnostics": upstreamDiagnosticsModule,
  "./arkDnsRecovery": arkDnsRecoveryModule,
});

const CONFIG = Object.freeze({
  version: 1,
  enabled: true,
  roles: {
    text: { configId: 11, model: "deepseek-v4-flash-ga-260731" },
    vision: { configId: 12, model: "doubao-seed-2-1-lite-260915" },
    image: { configId: 13, model: "doubao-seedream-5-0-flash-260915" },
    speech: { configId: 14, model: "speech-02-hd" },
  },
});

const ARK_BASE = "https://ark.cn-beijing.volces.com/api/v3";
const SECRETS = [
  "sk-test-secret-text",
  "sk-test-secret-vision",
  "sk-test-secret-image",
  "sk-test-secret-speech",
];
const PNG_BUFFER = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(24, 7),
]);

function pngDataUrl() {
  return `data:image/png;base64,${PNG_BUFFER.toString("base64")}`;
}

function baseRows() {
  return {
    11: {
      id: 11,
      service_type: "text",
      provider: "volcengine",
      base_url: ARK_BASE,
      api_key: "sk-test-secret-text",
      model: "deepseek-v4-flash-ga-260731",
      is_active: 1,
      deleted_at: null,
    },
    12: {
      id: 12,
      service_type: "text",
      provider: "volcengine",
      base_url: ARK_BASE,
      api_key: "sk-test-secret-vision",
      model: "doubao-seed-2-1-lite-260915",
      is_active: 1,
      deleted_at: null,
    },
    13: {
      id: 13,
      service_type: "image",
      provider: "volcengine",
      base_url: ARK_BASE,
      api_key: "sk-test-secret-image",
      model: "doubao-seedream-5-0-flash-260915",
      is_active: 1,
      deleted_at: null,
    },
    14: {
      id: 14,
      service_type: "tts",
      provider: "minimax",
      base_url: "https://api.minimaxi.com/v1",
      api_key: "sk-test-secret-speech",
      model: "speech-02-hd",
      is_active: 1,
      deleted_at: null,
    },
  };
}

function makeHarness(options = {}) {
  const state = {
    fetchCalls: [],
    downloads: [],
    databases: [],
    dbPaths: [],
    configReads: 0,
  };

  const configValue =
    Object.prototype.hasOwnProperty.call(options, "config")
      ? options.config
      : CONFIG;
  const rows = options.rows || baseRows();

  const deps = {
    readConfig: async () => {
      state.configReads += 1;
      if (options.readConfig) return options.readConfig();
      return configValue;
    },
    openDatabase: (databasePath) => {
      state.dbPaths.push(databasePath);
      const log = { ids: [], closed: 0, sql: [] };
      state.databases.push(log);
      return {
        prepare(sql) {
          log.sql.push(sql);
          return {
            get(id) {
              log.ids.push(id);
              return rows[id] ?? null;
            },
          };
        },
        close() {
          log.closed += 1;
        },
      };
    },
    fetchImpl: async (input, init) => {
      const call = { url: String(input), init };
      state.fetchCalls.push(call);
      if (options.fetchImpl) {
        return options.fetchImpl(input, init, state.fetchCalls.length);
      }
      throw new Error("unexpected network request");
    },
    downloadMedia: async (args) => {
      state.downloads.push(args);
      if (options.downloadMedia) return options.downloadMedia(args);
      throw new Error("unexpected media download");
    },
    ...(options.loadServices ? { loadServices: options.loadServices } : {}),
    ...(options.deps || {}),
  };

  const handler = server.createLocalModelsHandler(deps);
  return { handler, state, deps };
}

function makeRequest(operation, options = {}) {
  const method = options.method || (options.body === undefined ? "GET" : "POST");
  const url =
    options.url ||
    `http://127.0.0.1:3000/api/local-models/${operation}`;
  const headers = {};
  if (!options.omitHost) headers.host = options.host || "127.0.0.1:3000";
  if (method === "POST" && !options.omitOrigin) {
    headers.origin = options.origin || "http://127.0.0.1:3000";
  }
  if (options.body !== undefined) {
    headers["content-type"] = options.contentType || "application/json";
  }
  Object.assign(headers, options.headers || {});
  const body =
    options.body === undefined
      ? undefined
      : typeof options.body === "string"
        ? options.body
        : JSON.stringify(options.body);
  return new Request(url, { method, headers, body });
}

async function bodyJson(response) {
  return JSON.parse(await response.text());
}

function chatSuccess() {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      choices: [{ message: { role: "assistant", content: "hello" } }],
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-upstream-secret": "must-not-be-forwarded",
      },
    },
  );
}

function validTextBody(overrides = {}) {
  return {
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  };
}

test("story engine's in-process adapter accepts the real OpenAI SDK JSON and SSE requests", async () => {
  const OpenAI = require("openai");
  const textChunks = ["下一幕", "已经准备好"];
  const harness = makeHarness({ fetchImpl: (_input, init) => {
    const payload = JSON.parse(init.body);
    if (!payload.stream) return chatSuccess();
    const sse = textChunks.map(content => `data: ${JSON.stringify({ id: "chatcmpl-story", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  } });
  const engine = await server.createLocalStoryEngine(harness.deps);
  const transport = runtimeTransportModule.runtimeTransport(engine.config.text);
  assert.equal(typeof transport.chatFetch, "function");
  const client = new OpenAI({ apiKey: engine.config.text.apiKey, baseURL: engine.config.text.baseUrl, fetch: transport.chatFetch, maxRetries: 0 });
  const completion = await client.chat.completions.create({ model: engine.config.text.model, messages: [{ role: "user", content: "下一幕" }], stream: false });
  assert.equal(completion.choices[0].message.content, "hello");
  const stream = await client.chat.completions.create({ model: engine.config.text.model, messages: [{ role: "user", content: "下一幕" }], stream: true, stream_options: { include_usage: true } });
  let result = "";
  for await (const chunk of stream) result += chunk.choices[0]?.delta?.content ?? "";
  assert.equal(result, textChunks.join(""));
  assert.equal(harness.state.fetchCalls.length, 2);
  for (const call of harness.state.fetchCalls) {
    assert.equal(call.url, ARK_BASE + "/chat/completions");
    assert.equal(JSON.parse(call.init.body).model, CONFIG.roles.text.model);
    assert.deepEqual(JSON.parse(call.init.body).thinking, { type: "disabled" });
  }
  assert.equal(JSON.stringify(engine.config).includes(SECRETS[0]), false);
  assert.equal(harness.state.databases.every(db => db.closed === 1), true);
});

test("story image adapter resolves reviewed landscape and portrait references before generation", async () => {
  const harness = makeHarness({
    fetchImpl: () => new Response(JSON.stringify({ data: [{ url: "https://ark.example.invalid/generated.png" }] }), { headers: { "content-type": "application/json" } }),
    downloadMedia: () => PNG_BUFFER,
  });
  const engine = await server.createLocalStoryEngine(harness.deps);
  const transport = runtimeTransportModule.runtimeTransport(engine.config.image);
  let providerStarts = 0;
  for (const suffix of ["", "-portrait"]) {
    const result = await transport.image("A quiet room", {
      orientation: suffix ? "portrait" : "landscape",
      referenceImages: [`/home/firstscene${suffix}/m0.webp`, `/home/firstportrait${suffix}/m0_0.webp`, pngDataUrl()],
      onProviderStarted: () => providerStarts++,
    });
    assert.equal(result.imageUrl, pngDataUrl());
    assert.equal(engine.generatedImages.has(result.imageUrl), true);
  }
  assert.equal(providerStarts, 2);
  assert.equal(harness.state.fetchCalls.length, 2);
  for (const [index, call] of harness.state.fetchCalls.entries()) {
    const body = JSON.parse(call.init.body);
    assert.equal(body.size, index === 0 ? "2560x1440" : "1440x2560");
    assert.equal(body.image.length, 3);
    assert.match(body.image[0], /^data:image\/webp;base64,/);
    assert.match(body.image[1], /^data:image\/webp;base64,/);
    assert.equal(body.image[2], pngDataUrl());
  }
  await assert.rejects(() => transport.image("bad local reference", { referenceImages: ["/home/firstscene/../../private.png"] }));
  assert.equal(harness.state.fetchCalls.length, 2);
});

test("story engine forwards aborts and never records a failed image as generated", async () => {
  const harness = makeHarness({ fetchImpl: (_input, init) => {
    assert.equal(init.signal.aborted, true);
    throw new Error("aborted provider call");
  } });
  const engine = await server.createLocalStoryEngine(harness.deps);
  const transport = runtimeTransportModule.runtimeTransport(engine.config.image);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => transport.image("cancelled image", { signal: controller.signal }));
  assert.equal(engine.generatedImages.size, 0);
  assert.equal(harness.state.fetchCalls.length, 1);
});

test("hosted project mode always returns 403 before config or DB access", async () => {
  const previous = process.env.AISTORY_STUDIO_PROJECTS_MODE;
  process.env.AISTORY_STUDIO_PROJECTS_MODE = "supabase-v1";
  try {
    const harness = makeHarness({
      readConfig: () => {
        throw new Error("must not read config");
      },
    });
    const read = await harness.handler(
      makeRequest("capabilities", { method: "GET" }),
      ["capabilities"],
    );
    assert.equal(read.status, 403);
    assert.deepEqual(await bodyJson(read), {
      ok: false,
      code: "local_workspace_required",
      error: "请从本机工作台或已验证的局域网入口访问。",
    });

    const write = await harness.handler(
      makeRequest("text", { body: validTextBody() }),
      ["text"],
    );
    assert.equal(write.status, 403);
    assert.equal(harness.state.configReads, 0);
    assert.equal(harness.state.dbPaths.length, 0);
    assert.equal(harness.state.fetchCalls.length, 0);
  } finally {
    if (previous === undefined) delete process.env.AISTORY_STUDIO_PROJECTS_MODE;
    else process.env.AISTORY_STUDIO_PROJECTS_MODE = previous;
  }
});

test("absent or disabled config exposes capabilities without secrets and rejects POST", async () => {
  for (const missing of [
    null,
    { version: 1, enabled: false, roles: {} },
  ]) {
    const harness = makeHarness({ config: missing });
    const read = await harness.handler(
      makeRequest("capabilities", { method: "GET" }),
      ["capabilities"],
    );
    assert.equal(read.status, 200);
    assert.deepEqual(await bodyJson(read), { enabled: false, roles: {} });

    const write = await harness.handler(
      makeRequest("text", { body: validTextBody() }),
      ["text"],
    );
    assert.equal(write.status, 503);
    assert.deepEqual(await bodyJson(write), {
      ok: false,
      code: "local_models_disabled",
      error: "本地模型服务暂不可用。",
    });
    assert.equal(harness.state.fetchCalls.length, 0);
    assert.equal(harness.state.dbPaths.length, 0);
  }
});

test("mutation gate rejects missing origin, cross-site metadata and non-loopback hosts", async () => {
  const harness = makeHarness();
  const noOrigin = await harness.handler(
    makeRequest("text", { body: validTextBody(), omitOrigin: true }),
    ["text"],
  );
  assert.equal(noOrigin.status, 403);

  const crossSite = await harness.handler(
    makeRequest("text", {
      body: validTextBody(),
      headers: { "sec-fetch-site": "cross-site" },
    }),
    ["text"],
  );
  assert.equal(crossSite.status, 403);

  const spoofedOrigin = await harness.handler(
    makeRequest("text", {
      body: validTextBody(),
      origin: "http://127.0.0.1:9999",
    }),
    ["text"],
  );
  assert.equal(spoofedOrigin.status, 403);

  const nonLoopbackRead = await harness.handler(
    makeRequest("capabilities", {
      method: "GET",
      host: "evil.example:3000",
    }),
    ["capabilities"],
  );
  assert.equal(nonLoopbackRead.status, 403);
  assert.equal(harness.state.fetchCalls.length, 0);
});

test("private and non-HTTPS image references are rejected before any provider call", async () => {
  const harness = makeHarness();
  const denied = [
    "http://example.com/a.png",
    "https://127.0.0.1/a.png",
    "https://localhost/a.png",
    "https://192.168.1.10/a.png",
    "https://[::1]/a.png",
  ];
  for (const url of denied) {
    const vision = await harness.handler(
      makeRequest("vision", {
        body: {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "what is this" },
                { type: "image_url", image_url: { url } },
              ],
            },
          ],
        },
      }),
      ["vision"],
    );
    assert.equal(vision.status, 400);
    assert.equal((await bodyJson(vision)).ok, false);

    const image = await harness.handler(
      makeRequest("image", {
        body: { prompt: "paint", referenceImages: [url] },
      }),
      ["image"],
    );
    assert.equal(image.status, 400);
  }
  assert.equal(harness.state.fetchCalls.length, 0);
  assert.equal(harness.state.dbPaths.length, 0);
});

test("provider host spoof, credentials, query strings and wrong provider are unavailable", async () => {
  const invalidBases = [
    "https://ark.cn-beijing.volces.com.evil.example/api/v3",
    "https://user:pass@ark.cn-beijing.volces.com/api/v3",
    "https://ark.cn-beijing.volces.com/api/v3?token=leak",
    "http://ark.cn-beijing.volces.com/api/v3",
  ];
  for (const baseUrl of invalidBases) {
    const rows = baseRows();
    rows[11] = { ...rows[11], base_url: baseUrl };
    const harness = makeHarness({ rows });
    const response = await harness.handler(
      makeRequest("text", { body: validTextBody() }),
      ["text"],
    );
    assert.equal(response.status, 503);
    assert.equal(harness.state.fetchCalls.length, 0);
  }

  const mismatchedProvider = baseRows();
  mismatchedProvider[11] = {
    ...mismatchedProvider[11],
    provider: "dashscope",
  };
  const harness = makeHarness({ rows: mismatchedProvider });
  const response = await harness.handler(
    makeRequest("text", { body: validTextBody() }),
    ["text"],
  );
  assert.equal(response.status, 503);

  const capabilities = await harness.handler(
    makeRequest("capabilities", { method: "GET" }),
    ["capabilities"],
  );
  const projected = await bodyJson(capabilities);
  assert.equal(projected.enabled, false);
  assert.equal(projected.roles.text.available, false);
  assert.equal(projected.roles.text.reason, "unavailable");
  assert.equal("model" in projected.roles.text, false);
});

test("capabilities projection contains only model and availability", async () => {
  const harness = makeHarness();
  const response = await harness.handler(
    makeRequest("capabilities", { method: "GET" }),
    ["capabilities"],
  );
  assert.equal(response.status, 200);
  const projected = await bodyJson(response);
  assert.deepEqual(projected, {
    enabled: true,
    roles: {
      text: { model: "deepseek-v4-flash-ga-260731", available: true },
      vision: { model: "doubao-seed-2-1-lite-260915", available: true },
      image: { model: "doubao-seedream-5-0-flash-260915", available: true },
      speech: { model: "speech-02-hd", available: true },
    },
  });

  const serialized = JSON.stringify(projected);
  for (const secret of SECRETS) {
    assert.equal(serialized.includes(secret), false);
  }
  for (const forbidden of [
    "configId",
    "api_key",
    "apiKey",
    "base_url",
    "baseUrl",
    "drama_generator.db",
    "media-tools-private",
    "vendor/localminidrama",
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

test("client cannot override the fixed model and the upstream body is reconstructed strictly", async () => {
  const harness = makeHarness({ fetchImpl: () => chatSuccess() });
  const response = await harness.handler(
    makeRequest("text", {
      body: validTextBody({
        model: "text",
        stream: false,
        temperature: 0.4,
        max_tokens: 128,
        response_format: { type: "json_object" },
      }),
    }),
    ["text"],
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-upstream-secret"), null);
  assert.equal(harness.state.fetchCalls.length, 1);

  const call = harness.state.fetchCalls[0];
  assert.equal(
    call.url,
    "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
  );
  assert.equal(call.init.headers.Authorization, "Bearer sk-test-secret-text");
  assert.equal(call.init.headers.cookie, undefined);
  assert.equal(call.init.redirect, "error");
  const upstreamBody = JSON.parse(call.init.body);
  assert.deepEqual(upstreamBody, {
    model: "deepseek-v4-flash-ga-260731",
    messages: [{ role: "user", content: "hello" }],
    stream: false,
    temperature: 0.4,
    max_tokens: 128,
    response_format: { type: "json_object" },
    thinking: { type: "disabled" },
  });

  const override = await harness.handler(
    makeRequest("text", {
      body: validTextBody({ model: "evil-model" }),
    }),
    ["text"],
  );
  assert.equal(override.status, 400);
  assert.equal(harness.state.fetchCalls.length, 1);

  const injection = await harness.handler(
    makeRequest("text", {
      body: validTextBody({
        tools: [{ type: "function", function: { name: "leak" } }],
        base_url: "https://evil.example/api/v3",
        api_key: "sk-client",
      }),
    }),
    ["text"],
  );
  assert.equal(injection.status, 400);
  assert.equal(harness.state.fetchCalls.length, 1);
});

test("successful paid POST is sent exactly once and upstream errors are generic", async () => {
  const success = makeHarness({ fetchImpl: () => chatSuccess() });
  const ok = await success.handler(
    makeRequest("text", { body: validTextBody() }),
    ["text"],
  );
  assert.equal(ok.status, 200);
  assert.equal(success.state.fetchCalls.length, 1);
  assert.equal((await bodyJson(ok)).id, "chatcmpl-test");

  const failure = makeHarness({
    fetchImpl: () =>
      new Response(JSON.stringify({ error: { message: "secret upstream detail" } }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "x-upstream-key": "sk-leak",
        },
      }),
  });
  const failed = await failure.handler(
    makeRequest("text", { body: validTextBody() }),
    ["text"],
  );
  assert.equal(failed.status, 502);
  assert.equal(failure.state.fetchCalls.length, 1);
  const failedText = await failed.text();
  assert.equal(failedText.includes("secret upstream detail"), false);
  assert.equal(failedText.includes("sk-leak"), false);
  assert.equal(failed.headers.get("x-upstream-key"), null);
});

test("image reference order is preserved exactly and only a data URI is returned", async () => {
  const references = [
    pngDataUrl(),
    "https://images.example.com/reference.png",
    pngDataUrl(),
  ];
  const harness = makeHarness({
    fetchImpl: () =>
      new Response(
        JSON.stringify({
          data: [{ url: "https://ark.example.invalid/signed.png?secret=1" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    downloadMedia: () => PNG_BUFFER,
  });

  const response = await harness.handler(
    makeRequest("image", {
      body: {
        prompt: "a warm room",
        orientation: "portrait",
        referenceImages: references,
      },
    }),
    ["image"],
  );
  assert.equal(response.status, 200);
  assert.equal(harness.state.fetchCalls.length, 1);
  assert.equal(harness.state.downloads.length, 1);

  const upstreamBody = JSON.parse(harness.state.fetchCalls[0].init.body);
  assert.deepEqual(upstreamBody, {
    model: "doubao-seedream-5-0-flash-260915",
    prompt: "a warm room",
    size: "1440x2560",
    response_format: "url",
    watermark: false,
    image: references,
  });
  const download = harness.state.downloads[0];
  assert.equal(download.url, "https://ark.example.invalid/signed.png?secret=1");
  assert.equal(download.maxBytes, 20 * 1024 * 1024);
  assert.equal(download.timeoutMs, 90000);

  const result = await bodyJson(response);
  assert.equal(result.imageUrl, `data:image/png;base64,${PNG_BUFFER.toString("base64")}`);
  assert.match(result.imageUuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(JSON.stringify(result).includes("ark.example.invalid"), false);
});

test("route awaits context.params and forwards the dynamic path array", async () => {
  const received = [];
  const route = loadTsModule(
    path.join(ROOT, "app/api/local-models/[...path]/route.ts"),
    {
      "@/lib/local-models/server": {
        handleLocalModels: async (request, parts) => {
          received.push({ method: request.method, parts });
          return new Response(JSON.stringify({ parts }), { status: 200 });
        },
      },
    },
  );

  const getResponse = await route.GET(
    makeRequest("capabilities", { method: "GET" }),
    { params: Promise.resolve({ path: ["capabilities"] }) },
  );
  assert.equal(getResponse.status, 200);
  assert.deepEqual(await bodyJson(getResponse), { parts: ["capabilities"] });

  const postResponse = await route.POST(
    makeRequest("text", { body: validTextBody() }),
    { params: Promise.resolve({ path: ["text"] }) },
  );
  assert.equal(postResponse.status, 200);
  assert.deepEqual(await bodyJson(postResponse), { parts: ["text"] });
  assert.deepEqual(received, [
    { method: "GET", parts: ["capabilities"] },
    { method: "POST", parts: ["text"] },
  ]);
});

test("speech rejects unknown voices, keeps the DB open for generation and closes it after", async () => {  let harness;
  let generated = null;
  let closedAtGeneration = null;
  harness = makeHarness({
    loadServices: () => ({
      generate: async (args) => {
        generated = args;
        closedAtGeneration = harness.state.databases[0].closed;
        return { asset: { id: "asset-1" } };
      },
      assets: {
        readBytes: (owner, id) => {
          assert.equal(owner, generated.owner);
          assert.equal(id, "asset-1");
          return { buffer: Buffer.from("ID3-test-audio") };
        },
      },
      catalog: {},
    }),
  });

  const invalid = await harness.handler(
    makeRequest("speech", {
      body: { text: "hello", voiceId: "evil-voice" },
    }),
    ["speech"],
  );
  assert.equal(invalid.status, 400);
  assert.equal(generated, null);
  assert.equal(harness.state.dbPaths.length, 0);
  assert.equal(harness.state.fetchCalls.length, 0);

  const response = await harness.handler(
    makeRequest("speech", { body: { text: "你好" } }),
    ["speech"],
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await bodyJson(response), {
    audioBase64: Buffer.from("ID3-test-audio").toString("base64"),
    mimeType: "audio/mpeg",
  });
  assert.equal(closedAtGeneration, 0);
  assert.equal(harness.state.databases[0].closed, 1);
  assert.match(generated.owner, /^[a-f0-9]{64}$/);
  assert.equal(generated.body.kind, "speech");
  assert.equal(generated.body.selectionId, "c14:speech-02-hd");
  assert.equal(generated.body.prompt, "你好");
  assert.equal(generated.body.voice, "Chinese (Mandarin)_News_Anchor");
  assert.equal(generated.body.format, "mp3");
  assert.equal(generated.body.sampleRate, 32000);
  assert.equal(generated.body.channel, "mono");
  assert.equal(generated.body.speed, 1);
  assert.equal(
    generated.cfg.database.path,
    path.join(
      process.cwd(),
      "vendor/localminidrama/backend-node/data/drama_generator.db",
    ),
  );

  const gentleman = await harness.handler(
    makeRequest("speech", {
      body: {
        text: "hello",
        voiceId: "Chinese (Mandarin)_Gentleman",
      },
    }),
    ["speech"],
  );
  assert.equal(gentleman.status, 200);
  assert.equal(generated.body.voice, "Chinese (Mandarin)_Gentleman");
  assert.equal(harness.state.databases[1].closed, 1);
});


test("SDK streaming usage option is accepted only in its exact bounded form", async () => {
  const payload = validTextBody({stream:true,stream_options:{include_usage:true}});
  const normalized = server.validateChatRequest("text",payload,CONFIG.roles.text);
  assert.equal(normalized.stream,true);
  for(const bad of [false, {include_usage:false}, {include_usage:true,untrusted:"x"}]) {
    assert.throws(()=>server.validateChatRequest("text",validTextBody({stream:true,stream_options:bad}),CONFIG.roles.text));
  }
  assert.throws(()=>server.validateChatRequest("text",validTextBody({stream:false,stream_options:{include_usage:true}}),CONFIG.roles.text));
});
