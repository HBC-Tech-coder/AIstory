'use strict';

/**
 * 本地 GPU 图片适配器测试。
 * 全部使用本机 synthetic HTTP 服务器与 tmpdir fixture，不访问真实 GPU / 8188。
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const sharp = require('sharp');

const localGpu = require('../src/services/localGpuImageClient');

const ENV = 'AISTORY_LOCAL_GPU_IMAGE_CONFIG';
const MODEL_ID = 'fixture-local-model-v1';
const silentLog = { info() {}, warn() {}, error() {} };

const tmpDirs = [];
after(() => {
  delete process.env[ENV];
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
});

function defaultWorkflow() {
  return {
    10: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'fixture-checkpoint.safetensors' } },
    6: { class_type: 'CLIPTextEncode', inputs: { text: 'TEMPLATE_POSITIVE_PLACEHOLDER', clip: ['10', 1] } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['10', 1] } },
    5: { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 1024, batch_size: 1 } },
    3: {
      class_type: 'KSampler',
      inputs: {
        seed: 42, steps: 8, cfg: 1,
        model: ['10', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0],
      },
    },
    8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['10', 2] } },
    9: { class_type: 'SaveImage', inputs: { filename_prefix: 'out', images: ['8', 0] } },
  };
}

function defaultBindings() {
  return {
    prompt: { nodeId: '6', input: 'text' },
    negativePrompt: { nodeId: '7', input: 'text' },
    width: { nodeId: '5', input: 'width' },
    height: { nodeId: '5', input: 'height' },
    seed: { nodeId: '3', input: 'seed' },
  };
}

/** 写入私有 JSON + workflow fixture，并把 env 指向它。返回 { dir, config, workflowPath, workflowSha256 }。 */
function installFixture(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmd-localgpu-'));
  tmpDirs.push(dir);
  const workflowPath = path.join(dir, 'workflow-api.json');
  const workflowText = JSON.stringify(opts.workflow || defaultWorkflow(), null, 2);
  fs.writeFileSync(workflowPath, workflowText);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(workflowPath)).digest('hex');
  const config = {
    baseUrl: opts.baseUrl,
    modelId: opts.modelId || MODEL_ID,
    workflowPath,
    workflowSha256: opts.workflowSha256 || sha,
    outputNodeId: '9',
    inputs: opts.inputs || defaultBindings(),
    timeoutMs: opts.timeoutMs || 800,
    pollIntervalMs: opts.pollIntervalMs || 15,
    maxImageBytes: opts.maxImageBytes || 2 * 1024 * 1024,
    maxQueue: opts.maxQueue == null ? 2 : opts.maxQueue,
  };
  const configPath = path.join(dir, 'local-gpu-config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  process.env[ENV] = configPath;
  return { dir, config, configPath, workflowPath, workflowSha256: sha, workflowText };
}

function aiConfig(baseUrl, extra = {}) {
  return {
    provider: 'local_gpu',
    base_url: baseUrl,
    api_protocol: '',
    model: [MODEL_ID],
    default_model: MODEL_ID,
    is_active: 1,
    is_default: 1,
    ...extra,
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function withServer(handler, fn) {
  const s = await startServer(handler);
  try { return await fn(s.baseUrl); } finally { await s.close(); }
}

let png1x1 = null;
async function getPng() {
  if (!png1x1) {
    png1x1 = await sharp({
      create: { width: 1, height: 1, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    }).png().toBuffer();
  }
  return png1x1;
}

const IMAGE = { filename: 'out_00001_.png', subfolder: '', type: 'output' };

/** 标准成功 handler 生成器：counters 可观测 POST 次数与并发。 */
function makeSuccessHandler(png, counters = {}) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/prompt') {
      counters.post = (counters.post || 0) + 1;
      const raw = await readBody(req);
      try { counters.lastPromptBody = JSON.parse(raw.toString('utf8')); } catch (_) {}
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ prompt_id: 'pid-1', number: 1, node_errors: {} }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/history/pid-1') {
      counters.history = (counters.history || 0) + 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        'pid-1': {
          outputs: { 9: { images: [IMAGE] } },
          status: { completed: true, status_str: 'success' },
        },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/view') {
      counters.view = (counters.view || 0) + 1;
      res.setHeader('Content-Type', 'image/png');
      res.end(png);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  };
}

// ── 1. 正常成功链路 ────────────────────────────────────────────────────
test('synthetic 正常：POST /prompt → 仅该 prompt_id 轮询 → /view 1px PNG → dataURL', async () => {
  const png = await getPng();
  const counters = {};
  await withServer(makeSuccessHandler(png, counters), async (baseUrl) => {
    const fx = installFixture({ baseUrl });
    const result = await localGpu.generateImage({
      config: aiConfig(baseUrl),
      model: MODEL_ID,
      prompt: 'A tiny synthetic test image',
      negativePrompt: 'blurry',
      size: '512x640',
      log: silentLog,
    });
    assert.equal(result.image_url, 'data:image/png;base64,' + png.toString('base64'));
    assert.equal(counters.post, 1, '仅允许一次 POST /prompt');
    assert.equal(counters.view, 1);

    const submitted = counters.lastPromptBody;
    assert.equal(typeof submitted.client_id, 'string');
    assert.ok(submitted.client_id.length > 8);
    assert.equal(submitted.prompt['6'].inputs.text, 'A tiny synthetic test image');
    assert.equal(submitted.prompt['7'].inputs.text, 'blurry');
    assert.equal(submitted.prompt['5'].inputs.width, 512);
    assert.equal(submitted.prompt['5'].inputs.height, 640);
    assert.ok(Number.isSafeInteger(submitted.prompt['3'].inputs.seed));
    assert.ok(submitted.prompt['3'].inputs.seed >= 0);
    // 拓扑 / linked input 保持原样
    assert.deepEqual(submitted.prompt['6'].inputs.clip, ['10', 1]);
    assert.deepEqual(submitted.prompt['3'].inputs.positive, ['6', 0]);
    assert.equal(submitted.prompt['10'].inputs.ckpt_name, 'fixture-checkpoint.safetensors');
    // 模板文件未被覆盖
    const afterText = fs.readFileSync(fx.workflowPath, 'utf8');
    assert.equal(afterText, fx.workflowText);
  });
});

// ── 2. baseUrl / model 严格校验 ───────────────────────────────────────
test('非法 baseUrl/远端/路径与 model 不匹配：零 POST 明确拒绝', async () => {
  const png = await getPng();
  const counters = {};
  await withServer(makeSuccessHandler(png, counters), async (baseUrl) => {
    // 远端 baseUrl 私有配置直接拒绝
    installFixture({ baseUrl: 'http://10.0.0.5:8188' });
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig('http://10.0.0.5:8188'), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'config_invalid'
    );

    // loopback 但带 path / query 也拒绝
    installFixture({ baseUrl: 'http://127.0.0.1:8188/v1' });
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig('http://127.0.0.1:8188/v1'), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'config_invalid'
    );

    // AI 配置 base_url 不等于私配 baseUrl
    installFixture({ baseUrl });
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig('http://127.0.0.1:1'), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'base_url_mismatch'
    );
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl + '/v1'), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'base_url_mismatch'
    );

    // model 不等于私配 modelId
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: 'some-other-model', prompt: 'x', log: silentLog }),
      (e) => e.code === 'model_mismatch'
    );

    // 私有配置缺失 / 不可读
    process.env[ENV] = path.join(os.tmpdir(), 'missing-local-gpu-config-test.json');
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'config_unreadable'
    );
    assert.equal(counters.post || 0, 0, '所有配置类失败必须零 POST');
  });
});

// ── 3. redirect 拒绝 ──────────────────────────────────────────────────
test('禁止 redirect：/view 302 被拒绝且不跟随，只提交一次', async () => {
  const png = await getPng();
  let post = 0;
  await withServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/prompt') {
      post += 1;
      await readBody(req);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ prompt_id: 'pid-1', node_errors: {} }));
      return;
    }
    if (url.pathname === '/history/pid-1') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ 'pid-1': { outputs: { 9: { images: [IMAGE] } }, status: { completed: true, status_str: 'success' } } }));
      return;
    }
    if (url.pathname === '/view') {
      res.statusCode = 302;
      res.setHeader('Location', 'http://example.com/evil.png');
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  }, async (baseUrl) => {
    installFixture({ baseUrl });
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'redirect_refused'
    );
    assert.equal(post, 1);
    void png;
  });
});

// ── 4. SHA 不符 / 坏 mapping：零 POST ─────────────────────────────────
test('SHA 不符与坏 mapping（缺节点 / linked input）均零 POST', async () => {
  const png = await getPng();
  let post = 0;
  await withServer(async (req, res) => {
    if (req.method === 'POST' && req.url.startsWith('/prompt')) post += 1;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ prompt_id: 'pid-1', node_errors: {} }));
  }, async (baseUrl) => {
    installFixture({ baseUrl, workflowSha256: '0'.repeat(64) });
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'workflow_sha_mismatch'
    );

    const badNode = defaultBindings();
    badNode.prompt = { nodeId: '9999', input: 'text' };
    installFixture({ baseUrl, inputs: badNode });
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'workflow_mapping_invalid'
    );

    const linked = defaultBindings();
    linked.prompt = { nodeId: '6', input: 'clip' }; // 该 input 是 linked array
    installFixture({ baseUrl, inputs: linked });
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'workflow_mapping_invalid'
    );

    const badField = defaultBindings();
    badField.negativePrompt = { nodeId: '7', input: 'not_there' };
    installFixture({ baseUrl, inputs: badField });
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'workflow_mapping_invalid'
    );

    assert.equal(post, 0, '模板类失败必须零 POST');
    void png;
  });
});

// ── 5. reference_image_urls 明确拒绝 ─────────────────────────────────
test('reference_image_urls 非空立即拒绝且零 POST（不静默忽略）', async () => {
  const png = await getPng();
  const counters = {};
  await withServer(makeSuccessHandler(png, counters), async (baseUrl) => {
    installFixture({ baseUrl });
    await assert.rejects(
      localGpu.generateImage({
        config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x',
        reference_image_urls: ['characters/ig_1.png'], log: silentLog,
      }),
      (e) => e.code === 'reference_unsupported'
    );
    await assert.rejects(
      localGpu.generateImage({
        config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x',
        reference_image_urls: ['a.png', 'b.png'], log: silentLog,
      }),
      (e) => e.code === 'reference_unsupported'
    );
    assert.equal(counters.post || 0, 0, '参考图拒绝必须零 POST');
  });
});

// ── 6. 执行失败 / 空输出 / 不得 fallback ─────────────────────────────
test('执行 error 与空 output 明确报错，不取其它节点/其它 prompt 的图', async () => {
  const png = await getPng();
  let mode = 'exec-error';
  let post = 0;
  await withServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/prompt') {
      post += 1;
      await readBody(req);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ prompt_id: 'pid-1', node_errors: {} }));
      return;
    }
    if (url.pathname === '/history/pid-1') {
      res.setHeader('Content-Type', 'application/json');
      if (mode === 'exec-error') {
        res.end(JSON.stringify({
          'pid-1': {
            outputs: {},
            status: { completed: true, status_str: 'error', messages: [['execution_error', { node_id: '3' }]] },
          },
        }));
      } else {
        res.end(JSON.stringify({
          'pid-1': {
            outputs: {
              9: { images: [{ filename: 'out.png', subfolder: '', type: 'temp' }] },
              8: { images: [{ filename: 'other.png', subfolder: '', type: 'output' }] },
            },
            status: { completed: true, status_str: 'success' },
          },
        }));
      }
      return;
    }
    if (url.pathname === '/view') {
      res.setHeader('Content-Type', 'image/png');
      res.end(png);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  }, async (baseUrl) => {
    installFixture({ baseUrl });
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'execution_error'
    );
    mode = 'empty';
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'output_empty'
    );
    assert.equal(post, 2, '失败不重投，每次调用仅一次提交');
  });
});

// ── 7. 错误 mime / 坏图片 ────────────────────────────────────────────
test('错误 Content-Type、gif、假 PNG、坏 PNG 均拒绝', async () => {
  const png = await getPng();
  let mode = 'html';
  let post = 0;
  await withServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/prompt') {
      post += 1;
      await readBody(req);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ prompt_id: 'pid-1', node_errors: {} }));
      return;
    }
    if (url.pathname === '/history/pid-1') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ 'pid-1': { outputs: { 9: { images: [IMAGE] } }, status: { completed: true, status_str: 'success' } } }));
      return;
    }
    if (url.pathname === '/view') {
      if (mode === 'html') {
        res.setHeader('Content-Type', 'text/html');
        res.end(png);
      } else if (mode === 'gif') {
        res.setHeader('Content-Type', 'image/gif');
        res.end(Buffer.from('GIF89a....', 'ascii'));
      } else if (mode === 'fake-png') {
        res.setHeader('Content-Type', 'image/png');
        res.end(Buffer.from('this is definitely not an image', 'utf8'));
      } else {
        res.setHeader('Content-Type', 'image/png');
        res.end(Buffer.concat([png.subarray(0, 24), Buffer.from('garbage-after-header', 'utf8')]));
      }
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  }, async (baseUrl) => {
    installFixture({ baseUrl });
    const call = () => localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog });
    await assert.rejects(call(), (e) => e.code === 'view_bad_mime');
    mode = 'gif';
    await assert.rejects(call(), (e) => e.code === 'view_bad_mime');
    mode = 'fake-png';
    await assert.rejects(call(), (e) => e.code === 'image_bad_magic');
    mode = 'corrupt';
    await assert.rejects(call(), (e) => e.code === 'image_undecodable');
    assert.equal(post, 4);
  });
});

// ── 8. 超时：有界且不重复 POST ───────────────────────────────────────
test('轮询超时：有界报错且仅一次 POST，不自动重投', async () => {
  let post = 0;
  let history = 0;
  await withServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/prompt') {
      post += 1;
      await readBody(req);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ prompt_id: 'pid-timeout', node_errors: {} }));
      return;
    }
    if (url.pathname === '/history/pid-timeout') {
      history += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end('{}'); // 永远没有结果
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  }, async (baseUrl) => {
    installFixture({ baseUrl, timeoutMs: 350, pollIntervalMs: 25 });
    const started = Date.now();
    await assert.rejects(
      localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog }),
      (e) => e.code === 'timeout'
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3000, `超时应有限，实际 ${elapsed}ms`);
    assert.equal(post, 1, '超时不得重复 POST /prompt');
    assert.ok(history >= 1);
  });
});

// ── 9. 队列：单并发串行 + 队满拒绝 + 失败释放 ───────────────────────
test('进程内单并发串行、maxQueue 有界、失败后释放槽位', async () => {
  const png = await getPng();
  let postCount = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  let failSubmit = false;
  const submitOrder = [];
  await withServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/prompt') {
      postCount += 1;
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      submitOrder.push(postCount);
      await readBody(req);
      await new Promise((r) => setTimeout(r, 130));
      concurrent -= 1;
      if (failSubmit) {
        res.statusCode = 500;
        res.end('{}');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ prompt_id: 'pid-' + postCount, node_errors: {} }));
      return;
    }
    if (url.pathname.startsWith('/history/pid-')) {
      const pid = url.pathname.split('/').pop();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ [pid]: { outputs: { 9: { images: [IMAGE] } }, status: { completed: true, status_str: 'success' } } }));
      return;
    }
    if (url.pathname === '/view') {
      res.setHeader('Content-Type', 'image/png');
      res.end(png);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  }, async (baseUrl) => {
    installFixture({ baseUrl, maxQueue: 1, timeoutMs: 4000, pollIntervalMs: 15 });
    const call = () => localGpu.generateImage({ config: aiConfig(baseUrl), model: MODEL_ID, prompt: 'x', log: silentLog });

    const p1 = call();
    const p2 = call();
    await assert.rejects(call(), (e) => e.code === 'queue_full', 'maxQueue=1 时第三个请求应明确拒绝');
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.image_url.slice(0, 22), 'data:image/png;base64,');
    assert.equal(r2.image_url.slice(0, 22), 'data:image/png;base64,');
    assert.equal(maxConcurrent, 1, '同一时刻只允许一个在途请求');
    assert.deepEqual(localGpu._queueDepth(), { active: 0, waiting: 0 });

    // 失败也必须释放槽位，后续可继续运行
    failSubmit = true;
    await assert.rejects(call(), (e) => e.code === 'submit_failed');
    assert.deepEqual(localGpu._queueDepth(), { active: 0, waiting: 0 });
    failSubmit = false;
    const r3 = await call();
    assert.equal(r3.image_url.slice(0, 22), 'data:image/png;base64,');
    assert.equal(maxConcurrent, 1);
    void submitOrder;
  });
});

// ── 10. imageClient 接入（路由 / 显式选择不回退） ────────────────────
test('imageClient.callImageApi：provider=local_gpu 走本地模块，显式本地无匹配不回退外部', async () => {
  const png = await getPng();
  const counters = {};
  await withServer(makeSuccessHandler(png, counters), async (baseUrl) => {
    installFixture({ baseUrl });
    const aiConfigService = require('../src/services/aiConfigService');
    const original = aiConfigService.listConfigs;
    const imageClient = require('../src/services/imageClient');
    try {
      aiConfigService.listConfigs = () => [aiConfig(baseUrl)];
      const result = await imageClient.callImageApi({}, silentLog, {
        prompt: 'routed local prompt',
        size: '512x640',
        image_gen_id: 'ig-test-1',
      });
      assert.equal(result.image_url, 'data:image/png;base64,' + png.toString('base64'));
      assert.equal(counters.post, 1);

      // 参考图通过 imageClient 也被明确拒绝（不会假成功）
      await assert.rejects(
        imageClient.callImageApi({}, silentLog, {
          prompt: 'with ref', size: '512x640', reference_image_urls: ['characters/a.png'],
        }),
        (e) => e.code === 'reference_unsupported'
      );

      // 显式选择 local_gpu 但匹配到的是外部配置 → 明确报错，不静默替换
      aiConfigService.listConfigs = () => [aiConfig(baseUrl, { provider: 'openai' })];
      await assert.rejects(
        imageClient.callImageApi({}, silentLog, { prompt: 'x', preferred_provider: 'local_gpu' }),
        /未找到匹配的 local_gpu\/comfyui 配置/
      );
    } finally {
      aiConfigService.listConfigs = original;
    }
  });
});

test('尺寸、YAML fallback 与缺失 success 状态边界', async () => {
  const png = await getPng(); const counters = {}; let noStatus=false;
  await withServer((req,res)=> {
    if(noStatus && req.url.startsWith('/history/')) {res.setHeader('Content-Type','application/json');res.end(JSON.stringify({'pid-1':{outputs:{9:{images:[IMAGE]}}}}));return;}
    return makeSuccessHandler(png,counters)(req,res);
  }, async baseUrl=> {
    installFixture({baseUrl,timeoutMs:150,pollIntervalMs:15});
    const configModule=require('../src/config'); const old=configModule.loadConfig; const file=process.env[ENV];
    configModule.loadConfig=()=>({local_gpu_image:{config_path:file}});delete process.env[ENV];
    try {
      await localGpu.generateImage({config:aiConfig(baseUrl),model:MODEL_ID,prompt:'x',size:'1792x1024',log:silentLog});
      await assert.rejects(localGpu.generateImage({config:aiConfig(baseUrl),model:MODEL_ID,prompt:'x',size:'4096x4096',log:silentLog}),e=>e.code==='size_invalid');
      noStatus=true;const before=counters.view||0;
      await assert.rejects(localGpu.generateImage({config:aiConfig(baseUrl),model:MODEL_ID,prompt:'x',log:silentLog}),e=>e.code==='timeout');
      assert.equal(counters.view||0,before);
    } finally {configModule.loadConfig=old;process.env[ENV]=file;}
  });
});

test('角色本地成功清旧错并保存受控URL；保存失败不完成', async()=>{
 const imageClient=require('../src/services/imageClient');
 const configs=require('../src/services/aiConfigService'),task=require('../src/services/taskService'),upload=require('../src/services/uploadService'),layout=require('../src/services/storageLayout'),cfg=require('../src/config');
 const saved=[configs.listConfigs,task.createTask,task.updateTaskResult,task.updateTaskError,upload.downloadImageToLocal,layout.getProjectStorageSubdir,cfg.loadConfig,localGpu.generateImage];
 try {
  configs.listConfigs=()=>[aiConfig('http://127.0.0.1:1')];task.createTask=()=>({id:'test-task'});layout.getProjectStorageSubdir=()=>'';cfg.loadConfig=()=>({storage:{local_path:'D:/unused-test'}});
  localGpu.generateImage=async()=>({image_url:'data:image/png;base64,dGVzdA=='});
  for(const savedPath of ['characters/test.png',null]) {
   const writes=[];let terminal;
   upload.downloadImageToLocal=async()=>savedPath;
   task.updateTaskResult=(_db,_id,result)=>{terminal={ok:true,result}};task.updateTaskError=(_db,_id,error)=>{terminal={ok:false,error}};
   const db={prepare(sql){return {run(...args){writes.push({sql,args});return {lastInsertRowid:3}},get(){return undefined}}}};
   imageClient.createAndGenerateImage(db,silentLog,{drama_id:1,character_id:16,prompt:'test',provider:'openai',size:'1792x1024'});
   await new Promise(r=>setImmediate(r));await new Promise(r=>setImmediate(r));
   const insert=writes.find(x=>x.sql.startsWith('INSERT'));
   assert.equal(insert.args[3],'local_gpu');assert.equal(insert.args[6],MODEL_ID);
   if(savedPath){assert.equal(terminal.ok,true);assert.equal(terminal.result.image_url,'/static/characters/test.png');assert.ok(writes.some(x=>x.sql.includes('characters SET error_msg = NULL')));assert.ok(writes.every(x=>!JSON.stringify(x.args).includes('base64')));}
   else {assert.equal(terminal.ok,false);assert.ok(!writes.some(x=>x.args[0]==='completed'));}
  }
 }finally{[configs.listConfigs,task.createTask,task.updateTaskResult,task.updateTaskError,upload.downloadImageToLocal,layout.getProjectStorageSubdir,cfg.loadConfig,localGpu.generateImage]=saved;}
});
