'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const express = require('express');
const sharp = require('sharp');

const {
  createMediaToolsRouter,
  mediaToolsGuard,
  isLoopbackAddress,
  decodeMultipartFilename,
} = require('../src/routes/mediaTools');
const catalog = require('../src/services/mediaToolsCatalog');
const modelVerification = require('../src/services/mediaToolsModelVerification');
const {
  createMediaToolsAssets,
  resolveAssetsRoot,
} = require('../src/services/mediaToolsAssets');
const {
  createMediaToolsCore,
  ARK_CHAT_URL,
  validateHistory,
} = require('../src/services/mediaToolsCore');
const imageClient = require('../src/services/imageClient');
const { createMediaToolsAssets: assetsFactory } = require('../src/services/mediaToolsAssets');

const OWNER_A = 'a'.repeat(32);
const OWNER_B = 'b'.repeat(32);

test('multipart display names repair UTF-8 bytes decoded as latin1 without changing ordinary names', () => {
  const chinese = '云朵首帧.png';
  assert.equal(decodeMultipartFilename(Buffer.from(chinese, 'utf8').toString('latin1')), chinese);
  assert.equal(decodeMultipartFilename('first-frame.png'), 'first-frame.png');
  assert.equal(decodeMultipartFilename('café.png'), 'café.png');
});

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function cfgRow(overrides) {
  return {
    id: 1,
    service_type: 'text',
    provider: 'openai',
    api_protocol: '',
    name: 'Text',
    base_url: 'https://api.example.com/v1',
    api_key: 'sk-secret-A',
    model: JSON.stringify(['gpt-test']),
    default_model: null,
    endpoint: '/chat/completions',
    query_endpoint: null,
    priority: 0,
    settings: '{"max_tokens":4096}',
    is_active: 1,
    deleted_at: null,
    ...overrides,
  };
}

const ROWS = [
  cfgRow({ id: 1 }),
  cfgRow({
    id: 2,
    name: 'Ark Text',
    provider: 'volces',
    base_url: 'https://ark.cn-beijing.volces.com/api/v3',
    api_key: 'sk-secret-ARK',
    model: JSON.stringify(['doubao-seed-2-1-lite-260915']),
  }),
  cfgRow({
    id: 3,
    name: 'Seedream',
    service_type: 'image',
    provider: 'volces',
    base_url: 'https://ark.cn-beijing.volces.com/api/v3',
    api_key: 'sk-secret-IMG',
    model: JSON.stringify(['doubao-seedream-4-5-251128']),
    endpoint: '/images/generations',
  }),
  cfgRow({ id: 4, name: 'Disabled', api_key: 'sk-disabled', model: JSON.stringify(['disabled-model']), is_active: 0 }),
  cfgRow({ id: 5, name: 'Deleted', api_key: 'sk-deleted', model: JSON.stringify(['deleted-model']), deleted_at: '2020-01-01T00:00:00.000Z' }),
];

/** Fake read-only DB: any non-SELECT prepare is a hard failure. */
function makeDb(rows = ROWS) {
  const state = { writes: 0, selects: 0 };
  return {
    _state: state,
    prepare(sql) {
      if (!/^\s*SELECT\b/i.test(sql)) {
        state.writes += 1;
        throw new Error(`DB write attempted: ${sql}`);
      }
      state.selects += 1;
      return {
        all: () => rows.map((r) => ({ ...r })),
        get: (id) => {
          const row = rows.find((r) => Number(r.id) === Number(id));
          return row ? { ...row } : undefined;
        },
      };
    },
  };
}

function makeWav({ sampleRate = 8000, channels = 1, seconds = 0.2 } = {}) {
  const frames = Math.max(1, Math.floor(sampleRate * seconds));
  const data = Buffer.alloc(frames * channels * 2);
  const buffer = Buffer.alloc(44 + data.length);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + data.length, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * channels * 2, 28);
  buffer.writeUInt16LE(channels * 2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(data.length, 40);
  data.copy(buffer, 44);
  return buffer;
}

function ffmpegAvailable() {
  // stdio:'ignore' works under the local sandbox (piped stdio does not).
  const res = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true });
  return res.status === 0;
}

function ffmpegBuffer(args, ext, tmpDir) {
  const out = path.join(tmpDir, `synthetic-${Date.now()}-${Math.random().toString(16).slice(2)}.${ext}`);
  const res = spawnSync('ffmpeg', ['-y', ...args, out], {
    stdio: 'ignore',
    windowsHide: true,
    timeout: 30000,
  });
  if (res.status !== 0 || !fs.existsSync(out)) return null;
  const buffer = fs.readFileSync(out);
  try { fs.unlinkSync(out); } catch (_) {}
  return buffer;
}

async function makePng() {
  return sharp({ create: { width: 8, height: 6, channels: 3, background: { r: 200, g: 10, b: 10 } } })
    .png()
    .toBuffer();
}

function fakeRes() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    end() { return this; },
  };
}

// ---------------------------------------------------------------------------
// catalog / capabilities
// ---------------------------------------------------------------------------

test('capabilities: no secrets and zero DB writes; configured operations only', async () => {
  const db = makeDb();
  const selections = catalog.buildSelections(db);
  const caps = catalog.buildCapabilities(db, { generationAvailable: true });
  const blob = JSON.stringify(caps);

  assert.equal(db._state.writes, 0);
  assert.ok(Array.isArray(caps.selections) && caps.selections.length > 0);
  assert.deepEqual(caps.limits, { imageBytes: 10485760, videoBytes: 47185920, audioBytes: 26214400 });
  assert.ok(caps.unavailable.some((u) => u.operation === 'generate-sound'));

  // no secret material / provider internals in the DTO
  for (const needle of ['sk-secret', 'api_key', 'base_url', 'settings', 'https://api.example.com']) {
    assert.ok(!blob.includes(needle), `capabilities leaked ${needle}`);
  }

  const textSelection = selections.find((s) => s.id === 'c1:gpt-test');
  assert.deepEqual(textSelection.operations, ['understand-text', 'generate-text']);
  assert.equal(textSelection.activationUnknown, true);

  const fixed = selections.find((s) => s.id === 'c2:doubao-seed-2-0-lite-260428');
  assert.equal(fixed, undefined, 'unconfigured fixed name must not confer account access');
  assert.throws(() => catalog.resolveSelection(db, 'c2:doubao-seed-2-0-lite-260428'), /允许列表/);

  const configuredFixed = selections.find((s) => s.id === 'c2:doubao-seed-2-1-lite-260915');
  assert.ok(configuredFixed, 'configured Ark text model should remain selectable');
  assert.deepEqual(configuredFixed.operations, ['understand-text', 'generate-text', 'understand-image', 'understand-video', 'understand-audio']);
  assert.ok(configuredFixed.operations.includes('generate-text'));
  assert.equal(configuredFixed.activationUnknown, true);

  const imageSelection = selections.find((s) => s.id === 'c3:doubao-seedream-4-5-251128');
  assert.deepEqual(imageSelection.operations, ['generate-image']);
  // ordinary text model must never be advertised for image understanding
  assert.ok(!selections.some((s) => s.id === 'c1:gpt-test' && s.operations.includes('understand-image')));

  // disabled / deleted configs never appear and never resolve
  assert.ok(!selections.some((s) => s.id.startsWith('c4:') || s.id.startsWith('c5:')));
  assert.throws(() => catalog.resolveSelection(db, 'c4:disabled-model'), /停用|不存在/);
  assert.throws(() => catalog.resolveSelection(db, 'c5:deleted-model'), /停用|不存在/);
  // no fallback: model not in allowlist is rejected
  assert.throws(() => catalog.resolveSelection(db, 'c1:other-model'), /允许列表/);
});

test('catalog: non-official Ark providers are not treated as official', () => {
  const base = { provider: 'volces', base_url: 'https://ark.cn-beijing.volces.com/api/v3' };
  assert.equal(catalog.isOfficialArkConfig(base), true);
  assert.equal(catalog.isOfficialArkConfig({ ...base, provider: 'openai' }), false);
  assert.equal(catalog.isOfficialArkConfig({ ...base, base_url: 'http://ark.cn-beijing.volces.com/api/v3' }), false);
  assert.equal(catalog.isOfficialArkConfig({ ...base, base_url: 'https://ark.cn-beijing.volces.com.evil.example/api/v3' }), false);
  assert.equal(catalog.isOfficialArkConfig({ ...base, base_url: 'https://proxy.example.com/api/v3' }), false);
});

// ---------------------------------------------------------------------------
// guard
// ---------------------------------------------------------------------------

test('guard: non-loopback / Origin / missing or malformed owner rejected', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('10.1.2.3'), false);

  let res = fakeRes();
  let next = false;
  mediaToolsGuard({ socket: { remoteAddress: '10.1.2.3' }, headers: {} }, res, () => { next = true; });
  assert.equal(next, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'LOOPBACK_REQUIRED');

  res = fakeRes();
  next = false;
  mediaToolsGuard(
    { socket: { remoteAddress: '127.0.0.1' }, headers: { origin: 'https://evil.example', 'x-aistory-media-owner': OWNER_A } },
    res,
    () => { next = true; }
  );
  assert.equal(next, false);
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'ORIGIN_FORBIDDEN');

  res = fakeRes();
  mediaToolsGuard({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }, res, () => {});
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'OWNER_REQUIRED');

  res = fakeRes();
  mediaToolsGuard(
    { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-aistory-media-owner': 'A'.repeat(32) } },
    res,
    () => {}
  );
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'OWNER_INVALID');

  const req = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-aistory-media-owner': OWNER_A } };
  mediaToolsGuard(req, fakeRes(), () => { next = true; });
  assert.equal(next, true);
  assert.equal(req.aistoryOwner, OWNER_A);
});

// ---------------------------------------------------------------------------
// assets store (independent of HTTP)
// ---------------------------------------------------------------------------

test('assets: owner scoped, persisted across restart, private non-static root', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-assets-'));
  const cfg = { database: { path: path.join(tmp, 'data', 'app.db') } };
  const expectedRoot = path.join(tmp, 'data', 'media-tools-private');
  assert.equal(resolveAssetsRoot(cfg), expectedRoot);

  const first = createMediaToolsAssets({ cfg });
  const png = await makePng();
  const asset = first.saveBuffer(OWNER_A, { kind: 'image', name: '../../evil name.png', buffer: png, mime: 'image/png', width: 8, height: 6 });
  assert.match(asset.id, /^[0-9a-f-]{36}$/);
  assert.equal(asset.name, 'evil name.png');
  assert.equal(asset.url, `/api/studio-media/files/${asset.id}`);
  assert.equal(first.getAsset(OWNER_B, asset.id), null);
  assert.ok(first.getAsset(OWNER_A, asset.id));

  // simulate a process restart: brand new instance, same cfg
  const second = createMediaToolsAssets({ cfg });
  const restored = second.getAsset(OWNER_A, asset.id);
  assert.ok(restored, 'metadata should survive restart');
  assert.equal(restored.id, asset.id);
  const bytes = second.readBytes(OWNER_A, asset.id);
  assert.deepEqual(bytes.buffer, png);

  // trusted path construction only; files are not under a public static root
  const filePath = path.join(expectedRoot, 'files');
  assert.ok(fs.existsSync(filePath));
  assert.ok(!first.root.includes(`${path.sep}static${path.sep}`));

  // path traversal style ids are rejected
  assert.equal(second.getAsset(OWNER_A, '../../meta'), null);
  assert.equal(second.readBytes(OWNER_A, '../files/x'), null);
  assert.equal(second.getAsset(OWNER_A, '..'), null);

  // delete is owner scoped
  assert.equal(second.deleteAsset(OWNER_B, asset.id), false);
  assert.equal(second.deleteAsset(OWNER_A, asset.id), true);
  assert.equal(second.getAsset(OWNER_A, asset.id), null);

  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// HTTP integration
// ---------------------------------------------------------------------------

test('HTTP media-tools integration', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-http-'));
  const cfg = { database: { path: path.join(tmp, 'data', 'app.db') } };
  const db = makeDb();
  const assets = createMediaToolsAssets({ cfg });

  let transportHandler = async () => {
    throw new Error('unexpected transport call');
  };
  const transportCalls = [];
  const transport = async (request) => {
    transportCalls.push(request);
    return transportHandler(request);
  };

  let delegated = null;
  const generation = {
    generate: async (args) => {
      delegated = args;
      return { kind: args.body.kind, owner: args.owner };
    },
    recordSucceededResult: args => require('../src/services/mediaToolsGeneration').recordSucceededResult(args),
    listJobs: args => require('../src/services/mediaToolsGeneration').listJobs(args),
  };

  const router = createMediaToolsRouter({ db, log: null, cfg, generation, assets, transport });
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/v1/media-tools', router);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/v1/media-tools`;

  async function request(pathname, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.owner) headers['X-Aistory-Media-owner'] = options.owner;
    let body = options.body;
    if (options.form) body = options.form;
    else if (body != null) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const res = await fetch(base + pathname, {
      method: options.method || 'GET',
      headers,
      body,
      redirect: 'manual',
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    let json = null;
    if (buffer.length) {
      try { json = JSON.parse(buffer.toString('utf8')); } catch (_) {}
    }
    return { status: res.status, headers: res.headers, buffer, json };
  }

  async function upload(owner, kind, buffer, mime, name = 'asset.bin') {
    const form = new FormData();
    form.append('kind', kind);
    form.append('file', new Blob([buffer], { type: mime }), name);
    return request('/uploads', { method: 'POST', owner, form });
  }

  const png = await makePng();
  const wav = makeWav();
  let mp4 = null;
  let mp3 = null;
  if (ffmpegAvailable()) {
    mp4 = ffmpegBuffer(
      ['-f', 'lavfi', '-i', 'testsrc=duration=0.3:size=64x64:rate=10', '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4'],
      'mp4',
      tmp
    );
    mp3 = ffmpegBuffer(
      ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-c:a', 'libmp3lame'],
      'mp3',
      tmp
    );
  }

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await t.test('loopback guard, Origin and owner enforcement', async () => {
    const noOwner = await request('/capabilities');
    assert.equal(noOwner.status, 401);
    assert.equal(noOwner.json.code, 'OWNER_REQUIRED');

    const withOrigin = await request('/capabilities', { owner: OWNER_A, headers: { Origin: 'https://evil.example' } });
    assert.equal(withOrigin.status, 403);
    assert.equal(withOrigin.json.code, 'ORIGIN_FORBIDDEN');

    const upper = await request('/capabilities', { owner: 'A'.repeat(32) });
    assert.equal(upper.status, 403);

    const ok = await request('/capabilities', { owner: OWNER_A });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.ok(Array.isArray(ok.json.data.selections));
    assert.equal(JSON.stringify(ok.json).includes('sk-secret'), false);
    assert.equal(db._state.writes, 0);

    // every JSON route is guarded
    for (const [method, pathname] of [
      ['POST', '/uploads'],
      ['POST', '/understand'],
      ['POST', '/generate'],
      ['POST', '/generate/video'],
      ['DELETE', '/files/00000000-0000-4000-8000-000000000000'],
      ['GET', '/files/00000000-0000-4000-8000-000000000000'],
    ]) {
      const res = await request(pathname, { method });
      assert.equal(res.status, 401, `${method} ${pathname} must require owner`);
    }
  });

  await t.test('upload: real image, MIME forgery, fake PNG, oversize, owner isolation', async () => {
    const up = await upload(OWNER_A, 'image', png, 'image/png', 'photo.png');
    assert.equal(up.status, 200);
    assert.equal(up.json.ok, true);
    assert.equal(up.json.data.asset.kind, 'image');
    assert.equal(up.json.data.asset.mime, 'image/png');
    assert.equal(up.json.data.asset.width, 8);
    assert.equal(up.json.data.asset.height, 6);
    assert.match(up.json.data.asset.url, /^\/api\/studio-media\/files\/[0-9a-f-]{36}$/);
    const assetId = up.json.data.asset.id;

    const ownerB = await request(`/files/${assetId}`, { owner: OWNER_B });
    assert.equal(ownerB.status, 404);

    const forgedMime = await upload(OWNER_A, 'image', png, 'image/jpeg', 'lie.jpg');
    assert.equal(forgedMime.status, 415);
    assert.equal(forgedMime.json.code, 'MIME_MISMATCH');

    const fakePng = await upload(OWNER_A, 'image', Buffer.from('this is not a png'), 'image/png', 'fake.png');
    assert.equal(fakePng.status, 422);
    assert.equal(fakePng.json.code, 'INVALID_IMAGE');

    const oversize = await upload(
      OWNER_A,
      'image',
      Buffer.alloc(catalog.LIMITS.imageBytes + 1, 1),
      'image/png',
      'big.png'
    );
    assert.equal(oversize.status, 413);
    assert.equal(oversize.json.code, 'ASSET_TOO_LARGE');

    const viaCore = await (async () => {
      const core = createMediaToolsCore({ db, log: null, cfg, assets });
      try {
        await core.uploadAsset(OWNER_A, { kind: 'image', buffer: png, mime: 'image/png', declaredMime: 'image/png' });
        return null;
      } catch (err) {
        return err;
      }
    })();
    assert.equal(viaCore, null);
  });

  await t.test('files: GET/HEAD/Range/416 and no path traversal', async () => {
    const up = await upload(OWNER_A, 'image', png, 'image/png', 'range.png');
    const url = up.json.data.asset.url;
    const assetId = up.json.data.asset.id;

    const full = await request(`/files/${assetId}`, { owner: OWNER_A });
    assert.equal(full.status, 200);
    assert.equal(full.buffer.length, png.length);
    assert.equal(full.headers.get('cache-control'), 'private, no-store');
    assert.equal(full.headers.get('accept-ranges'), 'bytes');

    const head = await request(`/files/${assetId}`, { method: 'HEAD', owner: OWNER_A });
    assert.equal(head.status, 200);
    assert.equal(head.buffer.length, 0);
    assert.equal(Number(head.headers.get('content-length')), png.length);

    const ranged = await request(`/files/${assetId}`, { owner: OWNER_A, headers: { Range: 'bytes=0-9' } });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers.get('content-range'), `bytes 0-9/${png.length}`);
    assert.equal(ranged.buffer.length, 10);
    assert.deepEqual(ranged.buffer, png.subarray(0, 10));

    const rangedHead = await request(`/files/${assetId}`, { method: 'HEAD', owner: OWNER_A, headers: { Range: 'bytes=0-9' } });
    assert.equal(rangedHead.status, 206);
    assert.equal(rangedHead.buffer.length, 0);
    assert.equal(Number(rangedHead.headers.get('content-length')), 10);

    const badRange = await request(`/files/${assetId}`, { owner: OWNER_A, headers: { Range: 'bytes=999999-' } });
    assert.equal(badRange.status, 416);
    assert.equal(badRange.headers.get('content-range'), `bytes */${png.length}`);

    const multiRange = await request(`/files/${assetId}`, { owner: OWNER_A, headers: { Range: 'bytes=0-1,3-4' } });
    assert.equal(multiRange.status, 416);

    for (const evil of ['..%2F..%2Fmeta', '..%5C..%5Cmeta', 'C%3A%5CWindows%5Cwin.ini', '%2Fetc%2Fpasswd']) {
      const res = await request(`/files/${evil}`, { owner: OWNER_A });
      assert.equal(res.status, 404, `path traversal must 404: ${evil}`);
    }

    const delB = await request(`/files/${assetId}`, { method: 'DELETE', owner: OWNER_B });
    assert.equal(delB.status, 404);
    const delA = await request(`/files/${assetId}`, { method: 'DELETE', owner: OWNER_A });
    assert.equal(delA.status, 200);
    assert.equal(delA.json.data.deleted, true);
    const gone = await request(`/files/${assetId}`, { owner: OWNER_A });
    assert.equal(gone.status, 404);
  });

  await t.test('upload: real MP4/WAV/MP3 validation and duration limits', async (t2) => {
    if (!mp4) return t2.skip('ffmpeg unavailable for synthetic MP4');
    const video = await upload(OWNER_A, 'video', mp4, 'video/mp4', 'clip.mp4');
    assert.equal(video.status, 200, JSON.stringify(video.json));
    assert.equal(video.json.data.asset.kind, 'video');
    assert.equal(video.json.data.asset.mime, 'video/mp4');
    assert.ok(video.json.data.asset.width > 0);
    assert.ok(video.json.data.asset.duration > 0 && video.json.data.asset.duration <= 120);

    const fakeVideo = await upload(OWNER_A, 'video', Buffer.from('not an mp4'), 'video/mp4', 'fake.mp4');
    assert.equal(fakeVideo.status, 422);

    const audio = await upload(OWNER_A, 'audio', wav, 'audio/wav', 'voice.wav');
    assert.equal(audio.status, 200, JSON.stringify(audio.json));
    assert.equal(audio.json.data.asset.mime, 'audio/wav');
    assert.equal(audio.json.data.asset.sampleRate, 8000);
    assert.equal(audio.json.data.asset.channels, 1);
    assert.ok(audio.json.data.asset.duration > 0 && audio.json.data.asset.duration <= 600);

    const fakeAudio = await upload(OWNER_A, 'audio', Buffer.from('not audio'), 'audio/wav', 'fake.wav');
    assert.equal(fakeAudio.status, 422);

    const wavAsVideo = await upload(OWNER_A, 'video', wav, 'video/mp4', 'wrong.mp4');
    assert.ok([415, 422].includes(wavAsVideo.status));

    if (mp3) {
      const audioMp3 = await upload(OWNER_A, 'audio', mp3, 'audio/mpeg', 'voice.mp3');
      assert.equal(audioMp3.status, 200, JSON.stringify(audioMp3.json));
      assert.equal(audioMp3.json.data.asset.mime, 'audio/mpeg');
    }
  });

  await t.test('understand: real image/video/audio bodies with mock transport', async (t2) => {
    transportHandler = async () => ({
      status: 200,
      raw: JSON.stringify({ choices: [{ message: { content: '  objective answer ' } }] }),
    });
    const image = await upload(OWNER_A, 'image', png, 'image/png', 'understand.png');
    const imageRes = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: {
        kind: 'image',
        assetId: image.json.data.asset.id,
        selectionId: 'c2:doubao-seed-2-1-lite-260915',
        question: '图里有什么？',
        history: [
          { role: 'user', content: '先看这张图' },
          { role: 'assistant', content: '好的' },
        ],
      },
    });
    assert.equal(imageRes.status, 200, JSON.stringify(imageRes.json));
    assert.deepEqual(imageRes.json.data, { text: 'objective answer', model: 'doubao-seed-2-1-lite-260915' });
    const arkConfig = catalog.resolveSelection(db, 'c2:doubao-seed-2-1-lite-260915');
    const arkScope = modelVerification.credentialScope(arkConfig.config);
    assert.ok(modelVerification.findOperation(assets.root, 2, arkConfig.model, 'understand-image', arkScope));
    assert.equal(modelVerification.findOperation(assets.root, 2, arkConfig.model, 'understand-video', arkScope), null);
    assert.equal(modelVerification.findOperation(assets.root, 2, arkConfig.model, 'understand-image',
      modelVerification.credentialScope({...arkConfig.config, api_key:'rotated'})), null);

    const imageCall = transportCalls.at(-1);
    assert.equal(imageCall.url, ARK_CHAT_URL);
    const imageBody = imageCall.body;
    assert.equal(imageBody.model, 'doubao-seed-2-1-lite-260915');
    assert.equal(imageBody.messages[0].role, 'system');
    assert.equal(imageBody.messages.length, 4); // system + 2 history + current
    const imageContent = imageBody.messages.at(-1).content;
    assert.ok(Array.isArray(imageContent));
    assert.equal(imageContent[0].text, '图里有什么？');
    assert.equal(imageContent[1].type, 'image_url');
    assert.equal(imageContent[1].image_url.detail, 'high');
    assert.match(imageContent[1].image_url.url, /^data:image\/png;base64,/);
    assert.ok(imageContent[1].image_url.url.length > 'data:image/png;base64,'.length);

    if (!mp4) {
      t2.diagnostic('ffmpeg unavailable; skipping video body');
    } else {
      const video = await upload(OWNER_A, 'video', mp4, 'video/mp4', 'understand.mp4');
      const videoRes = await request('/understand', {
        method: 'POST',
        owner: OWNER_A,
        body: {
          kind: 'video',
          assetId: video.json.data.asset.id,
          selectionId: 'c2:doubao-seed-2-1-lite-260915',
          text: '描述视频',
          fps: 2,
        },
      });
      assert.equal(videoRes.status, 200, JSON.stringify(videoRes.json));
      const videoCall = transportCalls.at(-1);
      const videoContent = videoCall.body.messages.at(-1).content;
      assert.equal(videoContent[1].type, 'video_url');
      assert.equal(videoContent[1].video_url.fps, 2);
      assert.match(videoContent[1].video_url.url, /^data:video\/mp4;base64,/);
    }

    const audio = await upload(OWNER_A, 'audio', wav, 'audio/wav', 'understand.wav');
    const audioRes = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: {
        kind: 'audio',
        assetId: audio.json.data.asset.id,
        selectionId: 'c2:doubao-seed-2-1-lite-260915',
        question: '音频内容？',
      },
    });
    assert.equal(audioRes.status, 200, JSON.stringify(audioRes.json));
    const audioContent = transportCalls.at(-1).body.messages.at(-1).content;
    assert.equal(audioContent[1].type, 'input_audio');
    assert.equal(audioContent[1].input_audio.format, 'wav');
    assert.match(audioContent[1].input_audio.data, /^[A-Za-z0-9+/=]+$/);

    // text model uses original config URL, never the Ark fixed URL
    const textRes = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'text', selectionId: 'c1:gpt-test', text: '你好' },
    });
    assert.equal(textRes.status, 200);
    const textCall = transportCalls.at(-1);
    assert.equal(textCall.url, 'https://api.example.com/v1/chat/completions');
    assert.equal(textCall.body.messages.at(-1).content, '你好');
  });

  await t.test('understand: history bounds, roles, selection allowlist, asset ownership', async () => {
    transportHandler = async () => ({
      status: 200,
      raw: JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
    });

    const invalidRole = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'text', selectionId: 'c1:gpt-test', text: 'hi', history: [{ role: 'system', content: 'x' }] },
    });
    assert.equal(invalidRole.status, 400);
    assert.equal(invalidRole.json.code, 'INVALID_HISTORY_ROLE');

    const tooMany = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: {
        kind: 'text',
        selectionId: 'c1:gpt-test',
        text: 'hi',
        history: Array.from({ length: 13 }, () => ({ role: 'user', content: 'x' })),
      },
    });
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.json.code, 'HISTORY_TOO_LONG');

    const tooLong = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: {
        kind: 'text',
        selectionId: 'c1:gpt-test',
        text: 'hi',
        history: [{ role: 'user', content: 'x'.repeat(12001) }],
      },
    });
    assert.equal(tooLong.status, 400);
    assert.equal(tooLong.json.code, 'HISTORY_ITEM_TOO_LONG');

    assert.throws(() => validateHistory([{ role: 'tool', content: 'x' }]), /user \/ assistant/);

    const wrongModel = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'text', selectionId: 'c1:other-model', text: 'hi' },
    });
    assert.equal(wrongModel.status, 400);
    assert.equal(wrongModel.json.code, 'SELECTION_MODEL_NOT_ALLOWED');

    const disabled = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'text', selectionId: 'c4:disabled-model', text: 'hi' },
    });
    assert.equal(disabled.status, 400);
    assert.equal(disabled.json.code, 'SELECTION_UNKNOWN');

    // media op on a text-only configured model -> no fallback / no image understand
    const textAsImage = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'image', selectionId: 'c1:gpt-test', assetId: 'x', question: 'q' },
    });
    assert.equal(textAsImage.status, 400);
    assert.equal(textAsImage.json.code, 'SELECTION_OPERATION_UNSUPPORTED');

    // asset ownership isolation
    const image = await upload(OWNER_A, 'image', png, 'image/png', 'owned.png');
    const ownerBMiss = await request('/understand', {
      method: 'POST',
      owner: OWNER_B,
      body: { kind: 'image', assetId: image.json.data.asset.id, selectionId: 'c2:doubao-seed-2-1-lite-260915', question: 'q' },
    });
    assert.equal(ownerBMiss.status, 404);
    assert.equal(ownerBMiss.json.code, 'ASSET_NOT_FOUND');

    const missingAsset = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'image', selectionId: 'c2:doubao-seed-2-1-lite-260915', question: 'q' },
    });
    assert.equal(missingAsset.status, 400);
    assert.equal(missingAsset.json.code, 'MISSING_ASSET');
  });

  await t.test('understand: upstream errors are generic and never leak secrets / payloads', async () => {
    transportHandler = async () => ({
      status: 401,
      raw: JSON.stringify({ error: { message: 'bad key sk-secret-A full upstream payload' } }),
    });
    const res = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'text', selectionId: 'c1:gpt-test', text: 'hi' },
    });
    assert.equal(res.status, 502);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'PROVIDER_UNAUTHORIZED');
    const blob = JSON.stringify(res.json);
    assert.ok(!blob.includes('sk-secret'));
    assert.ok(!blob.includes('full upstream payload'));
    assert.ok(!blob.includes('answer'));

    for (const [status, code, expected] of [[400,'ModelNotOpen','MODEL_NOT_OPEN'],[429,'LimitExceeded','PROVIDER_RATE_LIMITED'],[500,'unknown','UPSTREAM_ERROR']]) {
      transportHandler = async () => ({status, raw:JSON.stringify({error:{code,message:'private sk-secret'}})});
      const checked = await request('/understand',{method:'POST',owner:OWNER_A,body:{kind:'text',selectionId:'c1:gpt-test',text:'hi'}});
      assert.equal(checked.json.code,expected); assert.ok(!JSON.stringify(checked.json).includes('sk-secret'));
    }
    transportHandler = async () => {
      throw new Error('boom sk-secret-A');
    };
    const thrown = await request('/understand', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'text', selectionId: 'c1:gpt-test', text: 'hi' },
    });
    assert.equal(thrown.status, 502);
    assert.equal(thrown.json.code, 'UPSTREAM_UNREACHABLE');
    assert.ok(!JSON.stringify(thrown.json).includes('sk-secret'));
  });

  await t.test('generate text + image: strict config, controlled asset, no external URL', async () => {
    transportHandler = async () => ({
      status: 200,
      raw: JSON.stringify({ choices: [{ message: { content: 'generated text' } }] }),
    });
    const textRes = await request('/generate', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'text', selectionId: 'c1:gpt-test', prompt: '写一句台词' },
    });
    assert.equal(textRes.status, 200, JSON.stringify(textRes.json));
    assert.deepEqual(textRes.json.data, { text: 'generated text', model: 'gpt-test' });
    const textConfig = catalog.resolveSelection(db, 'c1:gpt-test');
    assert.ok(modelVerification.findOperation(assets.root, 1, 'gpt-test', 'generate-text',
      modelVerification.credentialScope(textConfig.config)));
    assert.equal(modelVerification.findOperation(assets.root, 1, 'gpt-test', 'generate-image',
      modelVerification.credentialScope(textConfig.config)), null);
    const textHistory = await request('/jobs', {owner:OWNER_A});
    assert.equal(textHistory.status,200);
    assert.deepEqual(textHistory.json.data.jobs.map(job=>job.kind),['text']);
    assert.equal(textHistory.json.data.jobs[0].text,'generated text');

    const badSize = await request('/generate', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'image', selectionId: 'c3:doubao-seedream-4-5-251128', prompt: 'cat', size: '1024x1024' },
    });
    assert.equal(badSize.status, 400);
    assert.equal(badSize.json.code, 'INVALID_SIZE');

    const textForImage = await request('/generate', {
      method: 'POST',
      owner: OWNER_A,
      body: { kind: 'image', selectionId: 'c1:gpt-test', prompt: 'cat' },
    });
    assert.equal(textForImage.status, 400);
    assert.equal(textForImage.json.code, 'SELECTION_OPERATION_UNSUPPORTED');

    const generatedPng = await makePng();
    const originalCall = imageClient.callImageApi;
    let captured = null;
    imageClient.callImageApi = async (dbArg, logArg, opts) => {
      captured = { dbArg, opts };
      return { image_url: `data:image/png;base64,${generatedPng.toString('base64')}` };
    };
    try {
      const res = await request('/generate', {
        method: 'POST',
        owner: OWNER_A,
        body: {
          kind: 'image',
          selectionId: 'c3:doubao-seedream-4-5-251128',
          prompt: '一只猫',
          size: '2048x2048',
          // browser must never be able to override server config
          api_key: 'browser-key',
          base_url: 'https://evil.example',
          selectedConfig: { id: 999, base_url: 'https://evil.example', api_key: 'browser-key' },
        },
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.ok(captured, 'imageClient.callImageApi should be used');
      assert.equal(captured.opts.model, 'doubao-seedream-4-5-251128');
      assert.equal(captured.opts.selectedConfig.id, 3);
      assert.equal(captured.opts.selectedConfig.base_url, 'https://ark.cn-beijing.volces.com/api/v3');
      assert.equal(captured.opts.api_key, undefined);
      assert.equal(captured.opts.base_url, undefined);

      const data = res.json.data;
      assert.equal(data.model, 'doubao-seedream-4-5-251128');
      assert.match(data.asset.url, /^\/api\/studio-media\/files\//);
      assert.equal(data.asset.mime, 'image/png');
      const imageConfig = catalog.resolveSelection(db, 'c3:doubao-seedream-4-5-251128');
      assert.ok(modelVerification.findOperation(assets.root, 3, imageConfig.model, 'generate-image',
        modelVerification.credentialScope(imageConfig.config)));
      const blob = JSON.stringify(res.json);
      assert.ok(!blob.includes('data:image'));
      assert.ok(!blob.includes('base64'));
      assert.ok(!blob.includes('https://'));
      assert.ok(!blob.includes('browser-key'));

      // bytes are fetchable through the controlled route, owner scoped
      const fetched = await request(`/files/${data.asset.id}`, { owner: OWNER_A });
      assert.equal(fetched.status, 200);
      assert.deepEqual(fetched.buffer, generatedPng);
      const otherOwner = await request(`/files/${data.asset.id}`, { owner: OWNER_B });
      assert.equal(otherOwner.status, 404);
      const history = await request('/jobs', {owner:OWNER_A});
      assert.equal(history.status,200);
      assert.deepEqual(new Set(history.json.data.jobs.map(job=>job.kind)),new Set(['text','image']));
      assert.equal(history.json.data.jobs.find(job=>job.kind==='image').asset.url,data.asset.url);
      const otherHistory = await request('/jobs', {owner:OWNER_B});
      assert.deepEqual(otherHistory.json.data.jobs,[]);
    } finally {
      imageClient.callImageApi = originalCall;
    }

    assert.throws(() => imageClient.resolveSelectedImageModel({ model: ['a'] }, 'b'), /静默替换/);
    assert.equal(imageClient.resolveSelectedImageModel({ model: ['a'] }, 'a'), 'a');
  });

  await t.test('generate video/speech/sound: delegated module contract / 503 when unavailable', async () => {
    const res = await request('/generate/speech', {
      method: 'POST',
      owner: OWNER_A,
      body: {
        selectionId: 'c1:gpt-test',
        prompt: 'hello',
        api_key: 'browser-key',
        base_url: 'https://evil.example',
        config: { api_key: 'browser-key' },
      },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.data.kind, 'speech');
    assert.equal(delegated.owner, OWNER_A);
    assert.equal(delegated.body.kind, 'speech');
    assert.equal(delegated.body.api_key, undefined);
    assert.equal(delegated.body.base_url, undefined);
    assert.equal(delegated.body.config, undefined);
    assert.ok(delegated.assets && delegated.catalog);
    assert.equal(typeof delegated.assets.saveBuffer, 'function');

    // Explicit disabled-generation fixture -> 503, independent of installed modules.
    const standalone = createMediaToolsCore({
      db,
      log: null,
      cfg,
      assets: assetsFactory({ cfg }),
      generation: false,
    });
    await assert.rejects(
      () => standalone.generate(OWNER_A, { kind: 'video' }),
      (err) => err.status === 503 && err.code === 'UNAVAILABLE'
    );
  });
});

// ---------------------------------------------------------------------------
// static hygiene
// ---------------------------------------------------------------------------

test('ttsService no longer logs text or api_key', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'ttsService.js'), 'utf8');
  assert.ok(!src.includes('sxy synthesizeWithOpenai'));
  assert.ok(!/console\.log\([^\n]*api_key/.test(src));
  assert.ok(!/console\.log\([^\n]*ttsConfig\.api_key/.test(src));
});

test('imageClient keeps legacy default path and only adds selectedConfig entry', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'imageClient.js'), 'utf8');
  assert.ok(src.includes('getDefaultImageConfig(db, preferredModel, preferredProvider, imageServiceType)'));
  assert.ok(src.includes('opts.selectedConfig'));
  assert.ok(src.includes('resolveSelectedImageModel'));
});

test('delegated catalog exact supported providers and independent sound key configuration', () => {
 const db=makeDb([
 cfgRow({id:10,service_type:'video',provider:'volces',base_url:'https://ark.cn-beijing.volces.com/api/v3',model:['doubao-seedance-2-0-260128']}),
 cfgRow({id:11,service_type:'tts',provider:'minimax',model:['speech-02-hd']}),
 cfgRow({id:12,service_type:'sound',provider:'volcengine-audio',base_url:'https://openspeech.bytedance.com',model:['seed-audio-1.0']}),
 cfgRow({id:13,service_type:'sound',provider:'volces',base_url:'https://ark.cn-beijing.volces.com',model:['seed-audio-1.0']})]);
 const selections=catalog.buildSelections(db);
 assert.deepEqual([...new Set(selections.map(x=>x.operations[0]))],['generate-video','generate-speech','generate-sound']);
 const standard25=selections.find(x=>x.id==='c10:doubao-seedance-2-5-260628');
 assert.ok(standard25.activationUnknown);
 assert.ok(standard25.limits.resolutions.includes('4k'));
 const fast=selections.find(x=>x.id==='c10:doubao-seedance-2-0-fast-260128');
 assert.deepEqual(fast.limits.resolutions,['480p','720p']);
 assert.throws(()=>catalog.resolveSelection(db,'c10:unreviewed-model'));
 assert.equal(catalog.resolveSelection(db,'c12:seed-audio-1.0').operations[0],'generate-sound');
 assert.throws(()=>catalog.resolveSelection(db,'c13:seed-audio-1.0'));
 assert.equal(db._state.writes,0);
});

test('text understanding retains source text and question together', async () => {
 let sent;
 const core=createMediaToolsCore({db:makeDb(), assets:{}, transport:async input=>{sent=input.body;return {status:200,raw:JSON.stringify({choices:[{message:{content:'ok'}}]})};}});
 await core.understand(OWNER_A,{kind:'text',selectionId:'c1:gpt-test',text:'SOURCE DOCUMENT',question:'QUESTION'});
 const body=JSON.stringify(sent);assert.ok(body.includes('SOURCE DOCUMENT'));assert.ok(body.includes('QUESTION'));
});

test('generated image download rejects declared and streamed oversize without saving', async () => {
 const original=imageClient.callImageApi;
 const https=require('node:https');const {EventEmitter}=require('node:events');const originalRequest=https.request;
 const {downloadProviderMedia}=require('../src/services/mediaToolsDownload');
 imageClient.callImageApi=async()=>({image_url:'https://cdn.example.test/output.png'});
 try {
  for(const declared of [true,false]) {
   let chunks=0,saves=0;
   https.request=(_options,callback)=>{
    const req=new EventEmitter();req.destroy=()=>{};
    req.end=()=>process.nextTick(()=>{
     const res=new EventEmitter();res.statusCode=200;res.headers=declared?{'content-length':String(30*1024*1024)}:{};
     let destroyed=false;res.destroy=()=>{destroyed=true;};callback(res);
     if(!destroyed){chunks++;res.emit('data',Buffer.alloc(21*1024*1024));}
     if(!destroyed){chunks++;res.emit('data',Buffer.alloc(1));res.emit('end');}
    });return req;
   };
   const core=createMediaToolsCore({db:makeDb([cfgRow({id:3,service_type:'image',model:['doubao-seedream-4-5-251128']})]),assets:{saveBuffer(){saves++;}},lookup:async()=>[{address:'8.8.8.8',family:4}],downloadMedia:downloadProviderMedia});
   await assert.rejects(core.generate(OWNER_A,{kind:'image',selectionId:'c3:doubao-seedream-4-5-251128',prompt:'p',size:'2048x2048'}),e=>e.code==='IMAGE_TOO_LARGE');
   assert.equal(saves,0);assert.equal(chunks,declared?0:1);
  }
 } finally {imageClient.callImageApi=original;https.request=originalRequest;}
});

test('image generation rejects an undeclared model size before contacting a provider', async () => {
 const core=createMediaToolsCore({db:makeDb([cfgRow({id:3,service_type:'image',model:['unverified-image']})]),assets:{}});
 await assert.rejects(core.generate(OWNER_A,{kind:'image',selectionId:'c3:unverified-image',prompt:'p',size:'2048x2048'}),
   error=>error.code==='UNSUPPORTED_MODEL_SIZE');
});
