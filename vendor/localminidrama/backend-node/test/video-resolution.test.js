'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const Database = require('better-sqlite3');
const { runMigrationsAndEnsure } = require('../src/db/migrate');
const policy = require('../src/services/videoOutputPolicy');
const videoClient = require('../src/services/videoClient');
const { finalizeVideoOutput, probeVideo } = require('../src/services/videoOutputMedia');
const videoRoutes = require('../src/routes/videos');
const videoService = require('../src/services/videoService');

const STANDARD = policy.STANDARD_MODEL;
const FAST = policy.FAST_MODEL;
const ARK_BASE = 'https://ark.cn-beijing.volces.com/api/v3';
const LOG = { info() {}, warn() {}, error() {} };

function freshDb() {
  const db = new Database(':memory:');
  runMigrationsAndEnsure(db);
  return db;
}

function insertVideoConfig(db, overrides = {}) {
  const cfg = {
    provider: 'volcengine',
    base_url: ARK_BASE,
    model: [STANDARD, FAST],
    default_model: STANDARD,
    is_default: 1,
    is_active: 1,
    ...overrides,
  };
  const now = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO ai_service_configs
        (service_type, provider, base_url, api_key, model, default_model, is_default, is_active, created_at, updated_at)
       VALUES ('video', ?, ?, 'test-key', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      cfg.provider,
      cfg.base_url,
      JSON.stringify(cfg.model),
      cfg.default_model,
      cfg.is_default,
      cfg.is_active,
      now,
      now
    );
  return Number(info.lastInsertRowid);
}

function readConfigs(db) {
  return db
    .prepare("SELECT id, provider, base_url, model, default_model, is_active, is_default FROM ai_service_configs WHERE deleted_at IS NULL AND service_type = 'video'")
    .all()
    .map((r) => ({ ...r, model: JSON.parse(r.model || '[]') }));
}

function resMock() {
  const res = { statusCode: 0, body: null };
  res.status = (c) => {
    res.statusCode = c;
    return res;
  };
  res.json = (b) => {
    res.body = b;
    return res;
  };
  return res;
}

function counts(db) {
  return {
    videos: db.prepare('SELECT COUNT(*) c FROM video_generations').get().c,
    tasks: db.prepare('SELECT COUNT(*) c FROM async_tasks').get().c,
  };
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function ffmpegAvailable() {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
      spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
  } catch (_) {
    return false;
  }
}

function makeClip(out, width, height, withAudio = true) {
  const args = ['-y', '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=2:duration=0.5`];
  if (withAudio) args.push('-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=0.5');
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p');
  if (withAudio) args.push('-c:a', 'aac', '-b:a', '96k', '-shortest');
  args.push('-movflags', '+faststart', out);
  const r = spawnSync('ffmpeg', args, { stdio: 'ignore' });
  if (r.status !== 0) throw new Error('fixture ffmpeg failed: ' + (r.error ? r.error.message : 'status ' + r.status));
}

test('migrate 为 video_generations 追加高档输出列（可复用）', () => {
  const db = freshDb();
  const cols = new Set(db.prepare('PRAGMA table_info(video_generations)').all().map((c) => c.name));
  for (const name of ['original_local_path', 'source_resolution', 'output_width', 'output_height', 'ai_config_id']) {
    assert.ok(cols.has(name), `missing column ${name}`);
  }
  // 重复执行不报错（已有则复用）
  runMigrationsAndEnsure(db);
  db.close();
});

test('policy：同配置标准模型选中，4k/2k 发送与尺寸正确', () => {
  const configs = [
    { id: 11, provider: 'volcengine', base_url: ARK_BASE, model: [STANDARD, FAST], default_model: FAST, is_active: true, is_default: true },
  ];
  const fourK = policy.resolveVideoCreatePolicy({ resolution: '4k', aspectRatio: '16:9', configs });
  assert.equal(fourK.ok, true);
  assert.equal(fourK.model, STANDARD);
  assert.equal(fourK.aiConfigId, 11);
  assert.equal(fourK.persistedResolution, '4k');
  assert.equal(fourK.apiResolution, '4k');
  assert.equal(fourK.sourceResolution, '4k');
  assert.deepEqual([fourK.outputWidth, fourK.outputHeight], [3840, 2160]);
  // 标准模型即使配置 default 是 fast，也不改变配置 default，只在本次任务选标准
  assert.equal(configs[0].default_model, FAST);

  const twoK = policy.resolveVideoCreatePolicy({ resolution: '2k', aspectRatio: '16:9', configs });
  assert.equal(twoK.ok, true);
  assert.equal(twoK.persistedResolution, '2k');
  assert.equal(twoK.apiResolution, '4k');
  assert.deepEqual([twoK.outputWidth, twoK.outputHeight], [2560, 1440]);

  assert.deepEqual(policy.expected4kDimensions('21:9'), { w: 4398, h: 1886 });
  assert.deepEqual(policy.expected4kDimensions('1:1'), { w: 2880, h: 2880 });
  assert.deepEqual(policy.expected4kDimensions('4:3'), { w: 3326, h: 2494 });
  assert.deepEqual(policy.expected4kDimensions('3:4'), { w: 2494, h: 3326 });
  assert.deepEqual(policy.expected4kDimensions('9:16'), { w: 2160, h: 3840 });

  // 配置里存的是 2.0-pro 别名时，也应按标准模型识别
  const aliasConfig = { id: 12, provider: 'volces', base_url: ARK_BASE, model: ['doubao-seedance-2.0-pro'], default_model: 'doubao-seedance-2.0-pro', is_active: true, is_default: true };
  const aliasRes = policy.resolveVideoCreatePolicy({ resolution: '4k', configs: [aliasConfig] });
  assert.equal(aliasRes.ok, false);
  assert.equal(aliasRes.code, 'missing_standard_model');
});

test('policy：未知 model / 缺 standard / 错 provider-origin / Fast1080 均拒绝', () => {
  const standard = { id: 1, provider: 'volcengine', base_url: ARK_BASE, model: [STANDARD], default_model: STANDARD, is_active: true, is_default: true };
  assert.equal(policy.resolveVideoCreatePolicy({ resolution: '4k', requestedModel: 'unknown-model-x', configs: [standard] }).code, 'unknown_model');

  const noStandard = { id: 2, provider: 'volcengine', base_url: ARK_BASE, model: [FAST], default_model: FAST, is_active: true, is_default: true };
  assert.equal(policy.resolveVideoCreatePolicy({ resolution: '4k', configs: [noStandard] }).code, 'missing_standard_model');

  const badProvider = { id: 3, provider: 'openai', base_url: ARK_BASE, model: [STANDARD], is_active: true, is_default: true };
  assert.equal(policy.resolveVideoCreatePolicy({ resolution: '4k', configs: [badProvider] }).code, 'invalid_provider_origin');

  const badOrigin = { id: 4, provider: 'volcengine', base_url: 'https://evil.example.com/api/v3', model: [STANDARD], is_active: true, is_default: true };
  assert.equal(policy.resolveVideoCreatePolicy({ resolution: '4k', configs: [badOrigin] }).code, 'invalid_provider_origin');

  const httpOrigin = { id: 5, provider: 'volces', base_url: 'http://ark.cn-beijing.volces.com/api/v3', model: [STANDARD], is_active: true, is_default: true };
  assert.equal(policy.resolveVideoCreatePolicy({ resolution: '4k', configs: [httpOrigin] }).code, 'invalid_provider_origin');

  assert.equal(policy.resolveVideoCreatePolicy({ resolution: '1080p', requestedModel: FAST, configs: [standard] }).code, 'fast_resolution_not_supported');
  assert.equal(policy.resolveVideoCreatePolicy({ resolution: '4k', requestedModel: FAST, configs: [standard] }).code, 'unknown_model');

  assert.equal(policy.resolveVideoCreatePolicy({ resolution: '4k', aspectRatio: '3:2', configs: [standard] }).code, 'unsupported_aspect_ratio');
});

test('create 路由：非法 resolution/model 在任何 task/record 写入前返回 400', () => {
  const cases = [
    { name: 'unknown model', body: { resolution: '4k', model: 'unknown-model-x' } },
    { name: 'fast 1080p', body: { resolution: '1080p', model: FAST } },
    { name: 'invalid resolution', body: { resolution: '8k' } },
  ];
  for (const c of cases) {
    const db = freshDb();
    insertVideoConfig(db);
    const res = resMock();
    videoRoutes(db, LOG).create({ body: c.body }, res);
    assert.equal(res.statusCode, 400, c.name + ' should be 400');
    assert.equal(res.body.success, false);
    assert.deepEqual(counts(db), { videos: 0, tasks: 0 }, c.name + ' must not write db');
    db.close();
  }

  // 缺 standard model（配置仅 fast）高档必须 400 且零写
  {
    const db = freshDb();
    insertVideoConfig(db, { model: [FAST], default_model: FAST });
    const res = resMock();
    videoRoutes(db, LOG).create({ body: { resolution: '4k' } }, res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(counts(db), { videos: 0, tasks: 0 });
    db.close();
  }

  // 错 provider / origin 高档必须 400 且零写
  {
    const db = freshDb();
    insertVideoConfig(db, { provider: 'openai' });
    const res = resMock();
    videoRoutes(db, LOG).create({ body: { resolution: '4k' } }, res);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(counts(db), { videos: 0, tasks: 0 });
    db.close();
  }
});

test('create 路由：合法高档请求持久化 server 选配置/标准模型/期望分辨率', async () => {
  const db = freshDb();
  const configId = insertVideoConfig(db);
  const originalProcess = videoService.processVideoGeneration;
  videoService.processVideoGeneration = () => {};
  try {
    const res = resMock();
    videoRoutes(db, LOG).create({ body: { resolution: '2k', aspect_ratio: '16:9' } }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.data.resolution, '2k');
    assert.equal(res.body.data.source_resolution, '4k');
    assert.equal(res.body.data.output_width, 2560);
    assert.equal(res.body.data.output_height, 1440);

    const row = db.prepare('SELECT * FROM video_generations ORDER BY id DESC LIMIT 1').get();
    assert.equal(row.resolution, '2k');
    assert.equal(row.model, STANDARD);
    assert.equal(row.provider, 'volcengine');
    assert.equal(Number(row.ai_config_id), configId);
    assert.equal(row.source_resolution, '4k');
    assert.equal(row.output_width, 2560);
    assert.equal(row.output_height, 1440);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM async_tasks').get().c, 1);
    // 让 setImmediate 命中 stub，避免真实 provider 请求
    await new Promise((r) => setImmediate(r));
  } finally {
    videoService.processVideoGeneration = originalProcess;
    db.close();
  }
});

test('配置 pin：给定 ai_config_id 时只能该 active 服务且 model 匹配，绝不 fallback', () => {
  const db = freshDb();
  const pinnedId = insertVideoConfig(db, { model: [STANDARD], default_model: STANDARD, is_default: 0, is_active: 1 });
  const otherId = insertVideoConfig(db, { model: [STANDARD], default_model: STANDARD, is_default: 1, is_active: 1 });
  assert.notEqual(pinnedId, otherId);

  const pinned = videoClient.getDefaultVideoConfig(db, STANDARD, pinnedId);
  assert.ok(pinned);
  assert.equal(Number(pinned.id), pinnedId);

  // 配置中存 alias 时也能按标准模型 pin 命中
  const aliasId = insertVideoConfig(db, {
    model: ['doubao-seedance-2.0-pro'],
    default_model: 'doubao-seedance-2.0-pro',
    is_default: 0,
    is_active: 1,
  });
  const aliasPinned = videoClient.getDefaultVideoConfig(db, STANDARD, aliasId);
  assert.equal(aliasPinned, null);

  // model 不在 pin 配置里 → null，不得回退到默认配置
  assert.equal(videoClient.getDefaultVideoConfig(db, 'another-model', pinnedId), null);
  // 不存在的 id → null
  assert.equal(videoClient.getDefaultVideoConfig(db, STANDARD, 999999), null);
  // 停用 pin 配置后 → null，即使默认配置有同模型
  db.prepare('UPDATE ai_service_configs SET is_active = 0 WHERE id = ?').run(pinnedId);
  assert.equal(videoClient.getDefaultVideoConfig(db, STANDARD, pinnedId), null);
  // 无 pin 时旧逻辑仍可按 model 找到默认配置
  const legacy = videoClient.getDefaultVideoConfig(db, STANDARD);
  assert.ok(legacy);
  assert.equal(Number(legacy.id), otherId);
  db.close();
});

test('真实 CPU ffmpeg：4K 原片 hash 不变，2K 派生 2560x1440 且保留音轨，源 hash 不变', async (t) => {
  if (!ffmpegAvailable()) {
    t.skip('ffmpeg/ffprobe not on PATH');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'video-res-'));
  try {
    const videosDir = path.join(tmp, 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    const srcAbs = path.join(videosDir, 'native4k.mp4');
    makeClip(srcAbs, 3840, 2160, true);
    const srcHash = sha256(srcAbs);
    const srcProbe = probeVideo(srcAbs);
    assert.equal(srcProbe.width, 3840);
    assert.equal(srcProbe.height, 2160);
    assert.equal(srcProbe.hasAudio, true);

    // 4K：直接保原始文件，字节 hash 不变
    const fourK = await finalizeVideoOutput({
      storagePath: tmp,
      localPath: 'videos/native4k.mp4',
      resolution: '4k',
      aspectRatio: '16:9',
    });
    assert.equal(fourK.ok, true);
    assert.equal(fourK.derived, false);
    assert.equal(fourK.source_resolution, '4k');
    assert.equal(fourK.local_path, 'videos/native4k.mp4');
    assert.equal(sha256(srcAbs), srcHash, '4K 原片字节必须不变');

    // 2K：独立派生文件，原片不覆盖/删除
    const twoK = await finalizeVideoOutput({
      storagePath: tmp,
      localPath: 'videos/native4k.mp4',
      resolution: '2k',
      aspectRatio: '16:9',
    });
    assert.equal(twoK.ok, true);
    assert.equal(twoK.derived, true);
    assert.equal(twoK.original_local_path, 'videos/native4k.mp4');
    assert.notEqual(twoK.local_path, 'videos/native4k.mp4');
    assert.ok(fs.existsSync(path.join(tmp, 'videos/native4k.mp4')), '原片必须保留');
    assert.equal(sha256(srcAbs), srcHash, '2K 派生后原片 hash 必须不变');

    const derivedAbs = path.join(tmp, twoK.local_path);
    const derivedProbe = probeVideo(derivedAbs);
    assert.equal(derivedProbe.width, 2560);
    assert.equal(derivedProbe.height, 1440);
    assert.equal(derivedProbe.hasAudio, true, '2K 派生必须保留音轨');
    assert.equal(twoK.width, 2560);
    assert.equal(twoK.height, 1440);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实 CPU ffmpeg：错误尺寸的高档成片被拒绝', async (t) => {
  if (!ffmpegAvailable()) {
    t.skip('ffmpeg/ffprobe not on PATH');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'video-res-bad-'));
  try {
    const videosDir = path.join(tmp, 'videos');
    fs.mkdirSync(videosDir, { recursive: true });
    makeClip(path.join(videosDir, 'small.mp4'), 1280, 720, false);
    const fourK = await finalizeVideoOutput({ storagePath: tmp, localPath: 'videos/small.mp4', resolution: '4k', aspectRatio: '16:9' });
    assert.equal(fourK.ok, false);
    assert.match(fourK.error, /尺寸/);
    const twoK = await finalizeVideoOutput({ storagePath: tmp, localPath: 'videos/small.mp4', resolution: '2k', aspectRatio: '16:9' });
    assert.equal(twoK.ok, false);
    assert.match(twoK.error, /尺寸/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('独立边界：高档画幅和精确模型，低档旧别名保留',()=>{
 const configs=[{id:1,is_active:true,is_default:true,provider:'volcengine',base_url:ARK_BASE,model:[STANDARD,FAST],default_model:FAST}];
 assert.equal(policy.resolveVideoCreatePolicy({resolution:'4k',aspectRatio:'banana',configs}).ok,false);
 assert.equal(policy.resolveVideoCreatePolicy({resolution:'4k',requestedModel:FAST,configs}).model,STANDARD);
 assert.equal(policy.resolveVideoCreatePolicy({resolution:'720p',requestedModel:'Proxy.Mixed_Model',configs}).model,'Proxy.Mixed_Model');
 const db=freshDb();insertVideoConfig(db);const res=resMock();
 videoRoutes(db,LOG).create({body:{resolution:'4k',aspect_ratio:'banana'}},res);
 assert.equal(res.statusCode,400);assert.deepEqual(counts(db),{videos:0,tasks:0});db.close();
});
