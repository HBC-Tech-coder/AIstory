'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const http = require('node:http');
const aiClient = require('../src/services/aiClient');

test('all three chat POST paths pin exact Ark and DashScope HTTPS:443 without retry', async () => {
  const originalHttps = https.request;
  const originalHttp = http.request;
  const seen = [];
  const fakeRequest = (options, onResponse) => {
    seen.push(options);
    const request = new EventEmitter();
    request.write = () => {};
    request.destroy = () => {};
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      queueMicrotask(() => {
        onResponse(response);
        response.emit('data', Buffer.from(options.headers['X-Test-Stream']
          ? 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
          : '{"choices":[{"message":{"content":"ok"}}]}'));
        response.emit('end');
      });
    };
    return request;
  };
  https.request = fakeRequest;
  http.request = fakeRequest;
  try {
    const ark = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
    const cases = [
      () => aiClient.postJSONNonStream(ark, {}, {}, 1000),
      () => aiClient.postJSONWithTimeout(ark, {}, {}, 1000),
      () => aiClient.postJSONStream(ark, {'X-Test-Stream':'1'}, {}, 1000),
    ];
    for (const run of cases) {
      const before = seen.length;
      await run();
      assert.equal(seen.length, before + 1, 'an ambiguous POST is never retried');
      assert.equal(typeof seen.at(-1).lookup, 'function');
      assert.equal(seen.at(-1).hostname, 'ark.cn-beijing.volces.com');
      assert.equal(seen.at(-1).port, 443);
    }
    const qwen = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
    for (const run of [
      () => aiClient.postJSONNonStream(qwen, {}, {}, 1000),
      () => aiClient.postJSONWithTimeout(qwen, {}, {}, 1000),
      () => aiClient.postJSONStream(qwen, {'X-Test-Stream':'1'}, {}, 1000),
    ]) {
      const before = seen.length;
      await run();
      assert.equal(seen.length, before + 1);
      assert.equal(typeof seen.at(-1).lookup, 'function');
      assert.equal(seen.at(-1).hostname, 'dashscope.aliyuncs.com');
      assert.equal(seen.at(-1).port, 443);
    }
    for (const url of [
      'https://ark.cn-beijing.volces.com:8443/api/v3/chat/completions',
      'https://example.com/api/v3/chat/completions',
      'http://ark.cn-beijing.volces.com/api/v3/chat/completions',
      'https://dashscope.aliyuncs.com:8443/compatible-mode/v1/chat/completions',
      'http://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      'https://dashscope.aliyuncs.com.evil.example/compatible-mode/v1/chat/completions',
      'https://dashscope.aliyuncs.com/compatible-mode/v1/other',
    ]) {
      await aiClient.postJSONStream(url, {'X-Test-Stream':'1'}, {}, 1000);
      assert.equal(seen.at(-1).lookup, undefined);
    }
  } finally {
    https.request = originalHttps;
    http.request = originalHttp;
  }
});
