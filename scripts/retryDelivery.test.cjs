'use strict';

/**
 * Narrow retry-delivery tests.
 *
 * TypeScript/TSX is transpiled with the read-only TypeScript already present in
 * the live checkout. Required imports are mocked; no Next server, network, DB or
 * install is used.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const TS_PATH = 'D:/aistory-park-comfy-20261120/node_modules/typescript/lib/typescript.js';
const ts = require(TS_PATH);

const OWNER = 'a'.repeat(64);
const JOB_ID = 'job-1234567890abcdef';
const ASSET = {
  id: 'asset-1',
  kind: 'video',
  name: 'result.mp4',
  url: '/api/studio-media/files/asset-1',
  mime: 'video/mp4',
  bytes: 10,
};

function compile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
    },
    fileName: file,
  }).outputText;
  const mod = new Module(file, module);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(output, file);
  return mod.exports;
}

/* ------------------------------- React shim ------------------------------- */

const react = {
  Fragment: Symbol('Fragment'),
  createElement(type, props, ...children) {
    const next = props ? { ...props } : {};
    if (children.length === 1) next.children = children[0];
    else if (children.length > 1) next.children = children;
    return { type, props: next };
  },
};

let activeRuntime = null;

function currentRuntime() {
  assert.ok(activeRuntime, 'React hook called outside a harness render');
  return activeRuntime;
}

function useState(initial) {
  const rt = currentRuntime();
  const index = rt.cursor++;
  if (!(index in rt.slots)) {
    rt.slots[index] = {
      value: typeof initial === 'function' ? initial() : initial,
    };
  }
  const slot = rt.slots[index];
  return [slot.value, (next) => {
    slot.value = typeof next === 'function' ? next(slot.value) : next;
  }];
}

function useMemo(factory) {
  const rt = currentRuntime();
  rt.cursor++;
  return factory();
}

function useCallback(fn) {
  const rt = currentRuntime();
  rt.cursor++;
  return fn;
}

function useRef(initial) {
  const rt = currentRuntime();
  const index = rt.cursor++;
  if (!(index in rt.slots)) rt.slots[index] = { value: { current: initial } };
  return rt.slots[index].value;
}

function useEffect(fn, deps) {
  const rt = currentRuntime();
  const index = rt.cursor++;
  const previous = rt.slots[index];
  const changed = !previous || !deps || !previous.deps ||
    deps.length !== previous.deps.length ||
    deps.some((dep, i) => !Object.is(dep, previous.deps[i]));
  if (!changed) return;
  if (previous && typeof previous.cleanup === 'function') previous.cleanup();
  const cleanup = fn();
  rt.slots[index] = { deps, cleanup };
}

const ReactMock = { ...react, useState, useMemo, useCallback, useRef, useEffect };
global.React = ReactMock;

/* ------------------------------- loaded TS -------------------------------- */

const contracts = compile(path.join(ROOT, 'lib/studio-media/contracts.ts'));
const defaultSelection = compile(path.join(ROOT, 'lib/studio-media/defaultSelection.ts'));
const formPolicy = compile(path.join(ROOT, 'lib/studio-media/formPolicy.ts'));

let panelModule = null;
let proxyModule = null;

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'react') return ReactMock;
  if (request === 'next/image') return { __esModule: true, default: () => null };
  if (request === 'server-only') return {};
  if (request === '@/components/StudioSoundConfiguration') {
    return { StudioSoundConfiguration: () => null };
  }
  if (request === '@/lib/studio-media/contracts') return contracts;
  if (request === '@/lib/studio-media/defaultSelection') return defaultSelection;
  if (request === '../lib/studio-media/formPolicy' || request.endsWith('/formPolicy')) {
    return formPolicy;
  }
  return originalLoad.apply(this, arguments);
};

function getPanel() {
  if (!panelModule) {
    panelModule = compile(path.join(ROOT, 'components/StudioMultimodalPanel.tsx'));
  }
  return panelModule;
}

/* ------------------------------ small helpers ----------------------------- */

function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (typeof node === 'object') {
    visit(node);
    const children = node.props ? node.props.children : undefined;
    if (Array.isArray(children)) children.forEach((child) => walk(child, visit));
    else walk(children, visit);
  }
}

function findBy(tree, predicate) {
  let found = null;
  walk(tree, (node) => {
    if (!found && predicate(node)) found = node;
  });
  return found;
}

function textOf(node) {
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);
  if (!node || typeof node !== 'object') return '';
  const children = node.props ? node.props.children : undefined;
  if (Array.isArray(children)) return children.map(textOf).join('');
  return textOf(children);
}

function envelope(data) {
  return { ok: true, status: 200, json: async () => ({ ok: true, data }) };
}

async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const CAPABILITIES = {
  selections: [
    {
      id: 'selection-video',
      label: 'Video Model',
      model: 'video-model',
      operations: ['generate-video'],
    },
  ],
  limits: { imageBytes: 1, videoBytes: 1, audioBytes: 1 },
  unavailable: [],
};

/**
 * Minimal re-render harness for the exported client component. Effects run on
 * render (with dependency comparison); state setters are observable through a
 * manual rerender. Only the pieces needed by these tests are implemented.
 */
function createHarness({ generateJob, jobResponses, timers }) {
  const runtime = { cursor: 0, slots: [] };
  const calls = { fetch: [] };
  let tree = null;

  const fetchMock = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.fetch.push({ url, method });
    if (url.endsWith('/capabilities')) return envelope(CAPABILITIES);
    if (url.endsWith('/generate')) {
      return envelope({ job: generateJob() });
    }
    if (url.includes('/jobs/')) {
      const next = jobResponses.length > 1 ? jobResponses.shift() : jobResponses[0];
      return envelope({ job: next });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };

  const render = () => {
    activeRuntime = runtime;
    runtime.cursor = 0;
    tree = getPanel().StudioMultimodalPanel({ mode: 'generation' });
    return tree;
  };

  const setup = async () => {
    global.fetch = fetchMock;
    render();
    await flush();
    render();
    const kind = findBy(tree, (n) => n.props && n.props.id === 'studio-multimodal-generation-kind');
    assert.ok(kind, 'kind select rendered');
    kind.props.onChange({ target: { value: 'video' } });
    render();
    const prompt = findBy(tree, (n) => n.props && n.props.id === 'studio-multimodal-generation-prompt');
    assert.ok(prompt, 'prompt textarea rendered');
    prompt.props.onChange({ target: { value: 'a cat walking' } });
    render();
  };

  const submit = async () => {
    const form = findBy(tree, (n) => n.type === 'form' && typeof n.props.onSubmit === 'function');
    assert.ok(form, 'generation form rendered');
    await form.props.onSubmit({ preventDefault() {} });
    render();
  };

  const findButton = (label) => findBy(tree, (n) => {
    if (n.type !== 'button' || typeof n.props.onClick !== 'function') return false;
    return textOf(n).includes(label);
  });

  const hasText = (label) => {
    let found = false;
    walk(tree, (node) => {
      if (!found && node.props && textOf(node).includes(label)) found = true;
    });
    return found;
  };

  const rerender = render;

  return { calls, setup, submit, findButton, hasText, rerender, runtime, timers };
}

/* -------------------------------- contracts ------------------------------- */

test('contracts keep retrievable optional and boolean-only', () => {
  assert.equal(contracts.isStudioMediaJob({ id: 'j', status: 'failed' }), true);
  assert.equal(contracts.isStudioMediaJob({ id: 'j', status: 'failed', retrievable: true }), true);
  assert.equal(contracts.isStudioMediaJob({ id: 'j', status: 'failed', retrievable: false }), true);
  assert.equal(contracts.isStudioMediaJob({ id: 'j', status: 'failed', retrievable: 'true' }), false);
  assert.equal(contracts.isStudioMediaJob({ id: 'j', status: 'failed', retrievable: 1 }), false);
});

/* ------------------------------- proxy gate ------------------------------- */

function loadProxy() {
  if (proxyModule) return proxyModule;
  class MockNextResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status ?? 200;
      this.headers = init.headers ?? {};
      this.cookies = { set() {} };
    }
    static json(body, init) {
      return new MockNextResponse(body, init);
    }
  }
  class MockNextRequest {
    constructor(url) {
      this.url = url;
    }
  }
  const saved = Module._load;
  Module._load = function load(request) {
    if (request === 'next/server') {
      return { NextRequest: MockNextRequest, NextResponse: MockNextResponse };
    }
    if (request === 'server-only') return {};
    if (request === '@/lib/localminidrama/server') {
      return { getLocalMiniDramaConfig: () => ({ backendUrl: 'http://127.0.0.1:4567' }) };
    }
    if (request === '@/lib/creator-studio/capabilities') {
      return { isLoopbackServiceUrl: (url) => url.startsWith('http://127.0.0.1:') };
    }
    if (request === '@/lib/security/localMutation') {
      return { isLoopbackReadRequest: () => true, isTrustedLoopbackMutationRequest: () => true };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    proxyModule = compile(path.join(ROOT, 'lib/studio-media/proxy.ts'));
  } finally {
    Module._load = saved;
  }
  return proxyModule;
}

function proxyRequest(method, pathAndQuery) {
  return {
    method,
    url: `http://localhost:3000${pathAndQuery}`,
    headers: new Headers(),
    cookies: { get: () => ({ value: OWNER }) },
    signal: { addEventListener() {}, removeEventListener() {} },
    nextUrl: { protocol: 'http:' },
  };
}

async function runProxy(method, pathAndQuery) {
  const { proxyStudioMedia } = loadProxy();
  const parts = pathAndQuery.split('?')[0].split('/').filter(Boolean).slice(2);
  return proxyStudioMedia(proxyRequest(method, pathAndQuery), parts);
}

function installFetchRecorder() {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method });
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      body: null,
    };
  };
  return calls;
}

test('proxy accepts only the exact sole retryDelivery=1 job query and forwards it once', async () => {
  const calls = installFetchRecorder();
  const response = await runProxy('GET', `/api/studio-media/jobs/${JOB_ID}?retryDelivery=1`);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    `http://127.0.0.1:4567/api/v1/media-tools/jobs/${JOB_ID}?retryDelivery=1`,
  );
});

test('proxy forwards an ordinary job read without any query', async () => {
  const calls = installFetchRecorder();
  const response = await runProxy('GET', `/api/studio-media/jobs/${JOB_ID}`);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `http://127.0.0.1:4567/api/v1/media-tools/jobs/${JOB_ID}`);
});

test('proxy rejects invalid, duplicate, extra, encoded and non-job queries', async () => {
  const cases = [
    ['GET', `/api/studio-media/jobs/${JOB_ID}?retryDelivery=true`],
    ['GET', `/api/studio-media/jobs/${JOB_ID}?retryDelivery=0`],
    ['GET', `/api/studio-media/jobs/${JOB_ID}?retryDelivery=%31`],
    ['GET', `/api/studio-media/jobs/${JOB_ID}?retryDelivery=1&retryDelivery=1`],
    ['GET', `/api/studio-media/jobs/${JOB_ID}?retryDelivery=1&extra=1`],
    ['GET', `/api/studio-media/jobs/${JOB_ID}?other=1`],
    ['GET', `/api/studio-media/capabilities?retryDelivery=1`],
    ['GET', `/api/studio-media/files/${JOB_ID}?retryDelivery=1`],
  ];
  for (const [method, url] of cases) {
    const calls = installFetchRecorder();
    const response = await runProxy(method, url);
    assert.equal(response.status, 404, `expected 404 for ${url}`);
    assert.equal(calls.length, 0, `upstream must not be called for ${url}`);
  }
});

/* ---------------------------- vendor route flag --------------------------- */

test('vendor /jobs/:id forwards retryDelivery only for the exact string "1"', async () => {
  const routes = new Map();
  const router = {
    use() {},
    get(route, handler) { routes.set(route, handler); },
    post() {},
    head() {},
    delete() {},
  };
  const expressMock = () => router;
  expressMock.Router = () => router;
  const multerMock = () => ({ single: () => (req, res, next) => next() });
  multerMock.memoryStorage = () => ({});

  const calls = [];
  const generation = {
    getJob(args) {
      calls.push(args);
      return { job: { id: args.id, status: 'failed' } };
    },
  };

  const saved = Module._load;
  Module._load = function load(request) {
    if (request === 'express') return expressMock;
    if (request === 'multer') return multerMock;
    if (request === '../services/mediaToolsCatalog') return {};
    if (request === '../services/mediaToolsCore') {
      return {
        MediaToolsError: class MediaToolsError extends Error {},
        createMediaToolsCore: () => ({}),
      };
    }
    if (request === '../services/mediaToolsAssets') {
      return { OWNER_RE: /^[a-f0-9]{32,64}$/, createMediaToolsAssets: () => ({ root: '/tmp' }) };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    delete require.cache[path.join(ROOT, 'vendor/localminidrama/backend-node/src/routes/mediaTools.js')];
    const { createMediaToolsRouter } = require(
      path.join(ROOT, 'vendor/localminidrama/backend-node/src/routes/mediaTools.js'),
    );
    createMediaToolsRouter({ db: {}, log: {}, cfg: {}, generation, assets: { root: '/tmp' } });
  } finally {
    Module._load = saved;
  }

  const handler = routes.get('/jobs/:id');
  assert.equal(typeof handler, 'function');

  const invoke = async (retryDelivery) => {
    calls.length = 0;
    const res = {
      headersSent: false,
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json() { this.headersSent = true; return this; },
    };
    const req = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-aistory-media-owner': OWNER },
      params: { id: 'job-1' },
      query: retryDelivery === undefined ? {} : { retryDelivery },
    };
    await handler(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 1);
    return calls[0].retryDelivery;
  };

  assert.equal(await invoke('1'), true);
  assert.equal(await invoke('true'), false);
  assert.equal(await invoke('0'), false);
  assert.equal(await invoke(1), false);
  assert.equal(await invoke(undefined), false);
});

/* ------------------------------ UI behaviour ------------------------------ */

test('parser/UI offer retry only for raw delivery_failed with retrievable===true', async () => {
  for (const [job, expected] of [
    [{ id: 'job-1', status: 'delivery_failed', retrievable: true, error: 'delivery failed' }, true],
    [{ id: 'job-1', status: 'processing_failed', retrievable: true, error: 'processing failed' }, false],
    [{ id: 'job-1', status: 'delivery_failed', error: 'delivery failed' }, false],
    [{ id: 'job-1', status: 'delivery_failed', retrievable: false, error: 'delivery failed' }, false],
  ]) {
    const harness = createHarness({
      generateJob: () => job,
      jobResponses: [job],
      timers: [],
    });
    await harness.setup();
    await harness.submit();
    const button = harness.findButton('重新获取结果');
    assert.equal(Boolean(button), expected, `retry button for ${job.status}/${job.retrievable}`);
  }
});

test('explicit retry sends exactly one GET with the flag, never POSTs generate, and is duplicate-safe', async () => {
  let generatePosts = 0;
  const harness = createHarness({
    generateJob: () => {
      generatePosts += 1;
      return { id: JOB_ID, status: 'delivery_failed', retrievable: true, error: 'delivery failed' };
    },
    jobResponses: [{ id: JOB_ID, status: 'succeeded', asset: ASSET }],
    timers: [],
  });
  await harness.setup();
  await harness.submit();
  const button = harness.findButton('重新获取结果');
  assert.ok(button, 'retry button visible');
  assert.equal(harness.findButton('重新查询任务'), null, 'ordinary query button distinct');

  const fetchCountBefore = harness.calls.fetch.length;
  const first = button.props.onClick();
  const second = button.props.onClick();
  await Promise.all([first, second]);
  await flush();
  harness.rerender();

  const retryReads = harness.calls.fetch
    .slice(fetchCountBefore)
    .filter((call) => call.url.includes('/jobs/'));
  assert.equal(retryReads.length, 1, 'duplicate click issues one retry read');
  assert.equal(retryReads[0].method, 'GET');
  assert.equal(
    retryReads[0].url,
    `/api/studio-media/jobs/${JOB_ID}?retryDelivery=1`,
  );
  assert.equal(generatePosts, 1, 'retry never POSTs generate again');
  assert.ok(harness.hasText('下载素材'), 'ready asset rendered from retry result');
  assert.equal(harness.findButton('重新获取结果'), null, 'retry button gone after success');
});

test('retry on a non-terminal job resumes ordinary polling without the query flag', async () => {
  const timers = [];
  const harness = createHarness({
    generateJob: () => ({ id: JOB_ID, status: 'delivery_failed', retrievable: true, error: 'delivery failed' }),
    jobResponses: [
      { id: JOB_ID, status: 'processing', retrievable: true },
      { id: JOB_ID, status: 'succeeded', asset: ASSET },
    ],
    timers,
  });
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  global.setTimeout = (fn) => { timers.push(fn); return 0; };
  global.clearTimeout = () => {};
  try {
    await harness.setup();
    await harness.submit();
    await harness.findButton('重新获取结果').props.onClick();
    await flush();
    harness.rerender();

    const jobCallsAfterRetry = harness.calls.fetch.filter((call) => call.url.includes('/jobs/'));
    assert.equal(jobCallsAfterRetry.length, 1);
    assert.ok(jobCallsAfterRetry[0].url.endsWith('?retryDelivery=1'));
    assert.equal(timers.length, 1, 'ordinary poll scheduled after non-terminal retry');

    timers.shift()();
    await flush();
    harness.rerender();

    const jobCalls = harness.calls.fetch.filter((call) => call.url.includes('/jobs/'));
    assert.equal(jobCalls.length, 2);
    assert.equal(jobCalls[1].url, `/api/studio-media/jobs/${JOB_ID}`);
    assert.equal(jobCalls[1].method, 'GET');
    assert.ok(harness.hasText('下载素材'));
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});
