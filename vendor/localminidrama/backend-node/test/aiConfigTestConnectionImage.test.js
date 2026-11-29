// Focused tests for aiConfigService.testConnection image (OpenAI-compatible) branch.
// All network is mocked: global.fetch is replaced, no provider/DB/config access.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { testConnection } = require('../src/services/aiConfigService');

const originalFetch = global.fetch;

function mockResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => {
      try { return JSON.parse(text || '{}'); } catch { return {}; }
    },
  };
}

function imageOpts() {
  return {
    base_url: 'https://ark.example.invalid/api/v3',
    api_key: 'sk-test-image',
    model: 'doubao-seedream-4-0',
    service_type: 'image',
  };
}

async function withFetch(status, body) {
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return mockResponse(status, body);
  };
  try {
    let error = null;
    try { await testConnection(imageOpts()); } catch (e) { error = e; }
    return { error, calls };
  } finally {
    global.fetch = originalFetch;
  }
}

afterEach(() => { global.fetch = originalFetch; });

describe('aiConfigService.testConnection image branch rejects every non-2xx safely', () => {
  it('accepts 200 and 201 as success', async () => {
    for (const status of [200, 201]) {
      global.fetch = async () => mockResponse(status, { data: [{ url: 'https://cdn.invalid/x.png' }] });
      await testConnection(imageOpts());
    }
    global.fetch = originalFetch;
  });

  it('rejects 400 as a safe configuration/model error', async () => {
    const { error } = await withFetch(400, { error: { message: 'bad request accountID=acct_FAKE_400' } });
    assert.ok(error instanceof Error);
    assert.match(error.message, /模型或 AI 配置有误/);
    assert.ok(!error.message.includes('acct_FAKE_400'));
  });

  it('rejects 401/403 as auth failures without echoing provider text', async () => {
    for (const status of [401, 403]) {
      const { error } = await withFetch(status, { error: { message: 'token sk-FAKE_LEAK forbidden' } });
      assert.ok(error instanceof Error);
      assert.match(error.message, /API Key 无效/);
      assert.match(error.message, new RegExp(String(status)));
      assert.ok(!error.message.includes('sk-FAKE_LEAK'));
      assert.ok(!error.message.includes('forbidden'));
    }
  });

  it('rejects 404 ModelNotOpen without raw accountID/requestID/endpoint', async () => {
    const fakeAccount = 'acct_FAKE_9f3c';
    const fakeRequest = 'req_FAKE_7a1b';
    const fakeEndpoint = 'https://ark.example.invalid/v3/images/generations';
    const body = {
      error: {
        code: 'ModelNotOpen',
        message: `ModelNotOpen404 accountID=${fakeAccount} requestId=${fakeRequest} endpoint=${fakeEndpoint}`,
      },
    };
    const { error } = await withFetch(404, body);
    assert.ok(error instanceof Error);
    assert.match(error.message, /模型未开通.*AI 配置/);
    for (const marker of [fakeAccount, fakeRequest, 'ark.example.invalid', 'ModelNotOpen404', 'accountID']) {
      assert.ok(!error.message.includes(marker), `must not include ${marker}: ${error.message}`);
    }
  });

  it('rejects 429 as rate/limit and 500 as temporary unavailability', async () => {
    const rate = await withFetch(429, { error: { message: 'rate limit accountID=acct_FAKE_429' } });
    assert.match(rate.error.message, /频繁|额度/);
    assert.match(rate.error.message, /429/);
    assert.ok(!rate.error.message.includes('acct_FAKE_429'));

    const server = await withFetch(500, { error: { message: 'upstream exploded requestId=req_FAKE_500' } });
    assert.match(server.error.message, /暂时不可用/);
    assert.ok(!server.error.message.includes('req_FAKE_500'));
    assert.ok(!server.error.message.includes('upstream'));
  });

  it('rejects generic 404 and other unknown 4xx (never treated as connectivity)', async () => {
    const notFound = await withFetch(404, { error: { message: 'Not Found' } });
    assert.ok(notFound.error instanceof Error);
    assert.match(notFound.error.message, /模型或 AI 配置有误/);

    const teapot = await withFetch(418, 'short and stout');
    assert.ok(teapot.error instanceof Error);
    assert.match(teapot.error.message, /模型或 AI 配置有误/);
    assert.ok(!teapot.error.message.includes('short and stout'));
  });
});

describe('non-image testConnection branches stay unchanged', () => {
  it('video branch still treats non-auth 400 as reachable (legacy behaviour untouched)', async () => {
    global.fetch = async () => mockResponse(400, { error: { message: 'model not found' } });
    await testConnection({
      base_url: 'https://video.example.invalid/v1',
      api_key: 'sk-test-video',
      model: 'some-video-model',
      service_type: 'video',
    });
    global.fetch = originalFetch;
  });

  it('default text branch still reports the request status (legacy path untouched)', async () => {
    global.fetch = async () => mockResponse(400, { error: { message: 'bad text request' } });
    await assert.rejects(
      () => testConnection({
        base_url: 'https://text.example.invalid/v1',
        api_key: 'sk-test-text',
        model: 'some-text-model',
        service_type: 'text',
      }),
      (e) => /请求失败: 400/.test(e.message),
    );
    global.fetch = originalFetch;
  });
});
