'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { createMediaToolsGeneration } = require('../src/services/mediaToolsGeneration');

const TMP_ROOT = path.join(__dirname, '.tmp-retrieval');

after(async () => {
  await fsp.rm(TMP_ROOT, { recursive: true, force: true });
});

async function freshCfg() {
  await fsp.mkdir(TMP_ROOT, { recursive: true });
  const root = await fsp.mkdtemp(path.join(TMP_ROOT, 'case-'));
  return { mediaToolsRoot: root };
}

function createAssets() {
  const calls = [];
  let counter = 0;
  return {
    calls,
    storeBuffer: async (params) => {
      calls.push(params);
      const id = 'asset-' + (++counter);
      return { id, url: '/media/' + id };
    },
    readAsset: async () => { throw new Error('not used'); },
  };
}

function arkSelection() {
  return {
    model: 'doubao-seedance-2-5-260628',
    config: { api_key: 'sk-secret-key-do-not-leak', base_url: 'https://ark.cn-beijing.volces.com', provider: 'ark' },
  };
}

function catalogReturning(selection) {
  return { resolveSelection: async () => selection };
}

function requestScript(handler) {
  const calls = [];
  const fn = async (req) => {
    calls.push(req);
    return handler(req, calls.length);
  };
  fn.calls = calls;
  return fn;
}

function preparedVideo() {
  return {
    buffer: Buffer.from('processed-video'),
    mime: 'video/mp4',
    name: 'video.mp4',
    metadata: { hasVideo: true, videoCodec: 'h264', width: 1920, height: 1080, fps: 30 },
    processing: { operation: 'video', status: 'ok', applied: { videoCodec: 'h264', width: 1920, height: 1080, fps: 30 }, notes: [] },
  };
}

function videoBody() {
  return {
    kind: 'video',
    selectionId: 'sel-video',
    prompt: 'a private test prompt',
    resolution: '720p',
    ratio: '16:9',
    duration: 5,
  };
}

test('blocked/failed downloads are retrievable via getJob using only existing remote GETs and never a new POST', async () => {
  const cfg = await freshCfg();
  let remoteUrl = 'https://127.0.0.1/private-video.mp4?token=private-token';
  let downloadMode = 'ok';
  let downloads = 0;

  const request = requestScript((req) => {
    if (req.method === 'POST') {
      return { status: 200, body: Buffer.from(JSON.stringify({ id: 'task_retry_1' })) };
    }
    return { status: 200, body: Buffer.from(JSON.stringify({ status: 'succeeded', content: { video_url: remoteUrl } })) };
  });
  const download = async () => {
    downloads += 1;
    if (downloadMode === 'fail') throw new Error('download failed at https://127.0.0.1/?key=private');
    return Buffer.from('original-video-bytes');
  };
  const deps = { request, download, prepareVideo: async () => preparedVideo(), probeMedia: async () => ({ width: 1080, height: 1920 }) };
  const generation = createMediaToolsGeneration(deps);
  const assets = createAssets();
  const catalog = catalogReturning(arkSelection());

  const generated = await generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: videoBody() });
  assert.equal(generated.job.status, 'queued');
  assert.equal(request.calls.filter((call) => call.method === 'POST').length, 1);

  const blocked = await generation.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(blocked.job.status, 'delivery_failed');
  assert.equal(blocked.job.errorCode, 'unsafe_download_url');
  assert.equal(blocked.job.retrievable, true);
  assert.match(blocked.job.error, /生成已完成/);
  assert.match(blocked.job.error, /重试获取/);
  assert.equal(blocked.job.error.includes('生成失败'), false);
  assert.equal(downloads, 0);
  const blockedJson = JSON.stringify(blocked.job);
  assert.equal(blockedJson.includes('127.0.0.1'), false);
  assert.equal(blockedJson.includes('private-token'), false);
  assert.equal(blockedJson.includes('task_retry_1'), false);
  assert.equal(request.calls.filter((call) => call.method === 'POST').length, 1);
  assert.equal(request.calls.filter((call) => call.method === 'GET').length, 1);

  // The signed provider URL must not be persisted; the private remote id may be.
  const ownerHash = crypto.createHash('sha256').update('owner-a').digest('hex').slice(0, 32);
  const jobFile = path.join(cfg.mediaToolsRoot, 'jobs', ownerHash, generated.job.id + '.json');
  const persisted = await fsp.readFile(jobFile, 'utf8');
  assert.equal(persisted.includes('https://'), false);
  assert.equal(persisted.includes('127.0.0.1'), false);
  assert.equal(persisted.includes('private-token'), false);
  assert.equal(persisted.includes('sk-secret-key-do-not-leak'), false);
  assert.equal(JSON.parse(persisted).remoteId, 'task_retry_1');

  // Owner scoping: a different owner cannot recover or inspect the job.
  const ownerCallsBefore = request.calls.length;
  await assert.rejects(
    generation.getJob({ db: {}, cfg, owner: 'owner-b', id: generated.job.id, assets, catalog }),
    (err) => err.code === 'job_not_found' && err.status === 404,
  );
  assert.equal(request.calls.length, ownerCallsBefore);

  // A restarted worker may still recover the already failed legacy job.
  remoteUrl = 'https://cdn.example.com/video.mp4?signature=do-not-persist';
  downloadMode = 'fail';
  const restarted = createMediaToolsGeneration(deps);
  const beforeRetry = request.calls.length;
  await restarted.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(request.calls.length, beforeRetry);
  const failedDownload = await restarted.getJob({ retryDelivery: true, db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(failedDownload.job.status, 'delivery_failed');
  assert.equal(failedDownload.job.errorCode, 'download_failed');
  assert.equal(failedDownload.job.retrievable, true);
  assert.match(failedDownload.job.error, /生成已完成/);
  assert.equal(downloads, 1);
  assert.equal(request.calls.filter((call) => call.method === 'POST').length, 1);

  downloadMode = 'ok';
  const recovered = await restarted.getJob({ retryDelivery: true, db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(recovered.job.status, 'succeeded');
  assert.equal(recovered.job.error, undefined);
  assert.equal(recovered.job.errorCode, undefined);
  assert.equal(recovered.job.retrievable, undefined);
  assert.equal(recovered.job.asset.id, 'asset-2');
  assert.equal(recovered.job.originalAsset.id, 'asset-1');
  assert.equal(downloads, 2);
  assert.equal(request.calls.filter((call) => call.method === 'POST').length, 1);
  const recoveredJson = JSON.stringify(recovered.job);
  assert.equal(recoveredJson.includes('cdn.example.com'), false);
  assert.equal(recoveredJson.includes('do-not-persist'), false);
  assert.equal(recoveredJson.includes('task_retry_1'), false);

  const beforeStable = request.calls.length;
  const stable = await restarted.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(stable.job.status, 'succeeded');
  assert.equal(request.calls.length, beforeStable);
});

test('expired TOS output is a non-retrievable delivery failure; a fresh 403 remains retrievable', async () => {
  const cfg = await freshCfg();
  const stamp = date => date.toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
  const signed = date => `https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/video.mp4?X-Tos-Date=${stamp(date)}&X-Tos-Expires=86400`;
  let url = signed(new Date(Date.now() - 2 * 86400000));
  let downloads = 0;
  const request = requestScript(req => req.method === 'POST'
    ? { status: 200, body: Buffer.from(JSON.stringify({ id: 'task_expiry_1' })) }
    : { status: 200, body: Buffer.from(JSON.stringify({ status: 'succeeded', content: { video_url: url } })) });
  const generation = createMediaToolsGeneration({
    request,
    download: async () => { downloads++; throw new Error('HTTP 403'); },
    prepareVideo: async () => preparedVideo(),
  });
  const assets = createAssets();
  const catalog = catalogReturning(arkSelection());
  const generated = await generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: videoBody() });
  const expired = await generation.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(expired.job.status, 'delivery_failed');
  assert.equal(expired.job.errorCode, 'provider_output_expired');
  assert.equal(expired.job.retrievable, undefined);
  assert.equal(downloads, 0);
  const before = request.calls.length;
  await generation.getJob({ retryDelivery: true, db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(request.calls.length, before);

  url = signed(new Date());
  const second = await generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: videoBody() });
  const forbidden = await generation.getJob({ db: {}, cfg, owner: 'owner-a', id: second.job.id, assets, catalog });
  assert.equal(forbidden.job.status, 'delivery_failed');
  assert.equal(forbidden.job.errorCode, 'download_failed');
  assert.equal(forbidden.job.retrievable, true);
  assert.equal(downloads, 1);
});

test('a true provider failure is terminal and is not re-fetched as a download retry', async () => {
  const cfg = await freshCfg();
  const request = requestScript((req) => {
    if (req.method === 'POST') return { status: 200, body: Buffer.from(JSON.stringify({ id: 'task_remote_failed' })) };
    return { status: 200, body: Buffer.from(JSON.stringify({ status: 'failed' })) };
  });
  const generation = createMediaToolsGeneration({ request, download: async () => Buffer.from('never'), prepareVideo: async () => preparedVideo() });
  const assets = createAssets();
  const catalog = catalogReturning(arkSelection());

  const generated = await generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: videoBody() });
  const failed = await generation.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(failed.job.status, 'failed');
  assert.equal(failed.job.errorCode, 'remote_failed');
  assert.equal(failed.job.retrievable, undefined);

  const before = request.calls.length;
  const stable = await generation.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(stable.job.status, 'failed');
  assert.equal(request.calls.length, before);
});
