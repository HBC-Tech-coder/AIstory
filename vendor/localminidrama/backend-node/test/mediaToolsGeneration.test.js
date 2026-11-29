'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');

const {
  createMediaToolsGeneration,
  _internals,
} = require('../src/services/mediaToolsGeneration');
const modelVerification = require('../src/services/mediaToolsModelVerification');
const { createMediaToolsAssets } = require('../src/services/mediaToolsAssets');

const TMP_ROOT = path.join(__dirname, '.tmp-generation');

test('matching size rejects conflicting explicit ratio before paid request', async () => {
  const cfg = await freshCfg();
  const file = await imageFixture(cfg, 1080, 1920);
  const request = requestScript(() => { throw Error('must not pay'); });
  const generation = createMediaToolsGeneration({ request, probeMedia: async () => ({width:1080,height:1920}) });
  await assert.rejects(generation.generate({cfg,owner:'a',assets:createAssets({readAsset:async()=>({asset:{id:'img'},path:file})}),catalog:catalogReturning(arkSelection('doubao-seedance-2-5-260628')),body:videoBody({assetId:'img',matchInputSize:true,ratio:'16:9'})}), e=>e.code==='aspect_ratio_conflict');
  assert.equal(request.calls.length,0);
});

test('Volcengine sound uses independent key and preserves native WAV without delivery conversion', async () => {
  const cfg = await freshCfg();
  const wav = Buffer.alloc(44); wav.write('RIFF');wav.write('WAVE',8);
  const request = requestScript(() => ({status:200,body:Buffer.from(JSON.stringify({audio:wav.toString('base64'),duration:12}))}));
  const generation = createMediaToolsGeneration({request,
    probeMedia:async()=>({hasAudio:true,audioCodec:'pcm_s16le',sampleRate:48000,channels:1,bitDepth:16,duration:12}),
    prepareAudio:async()=>{throw Error('conversion must be explicit');}});
  const assets = createAssets();
  const selection = {model:'seed-audio-1.0',config:{provider:'volcengine-audio',base_url:'https://openspeech.bytedance.com',api_key:'voice-secret'}};
  const args = {cfg,owner:'a',assets,catalog:catalogReturning(selection),body:{kind:'sound',selectionId:'sound',prompt:'鸟鸣，第3秒起风',duration:10}};
  const result = await generation.generate(args);
  assert.equal(request.calls.length,1);
  const req=request.calls[0]; const body=JSON.parse(req.body);
  assert.equal(req.url,'https://openspeech.bytedance.com/api/v3/tts/create');
  assert.equal(req.headers['X-Api-Key'],'voice-secret');
  assert.equal(req.headers.authorization,undefined);
  assert.deepEqual(body.audio_config,{format:'wav',sample_rate:48000});
  assert.equal(body.duration,undefined);assert.equal(body.model,'seed-audio-1.0');
  assert.equal(assets.calls[0].name,'sound-source.wav');
  assert.equal(assets.calls.length,1);
  assert.equal(result.processing.status,'native');
  assert.ok(result.processing.notes.includes('conversion_not_started'));
  assert.ok(!JSON.stringify(result).includes('voice-secret'));
  await assert.rejects(generation.generate({...args,catalog:catalogReturning({...selection,config:{...selection.config,provider:'ark'}})}));
  assert.equal(request.calls.length,1);
});

after(async () => {
  await fsp.rm(TMP_ROOT, { recursive: true, force: true });
});

async function freshCfg() {
  await fsp.mkdir(TMP_ROOT, { recursive: true });
  const root = await fsp.mkdtemp(path.join(TMP_ROOT, 'case-'));
  return { mediaToolsRoot: root };
}

function arkSelection(model, overrides) {
  return {
    model,
    config: {
      api_key: 'sk-secret-key-do-not-leak',
      base_url: 'https://ark.cn-beijing.volces.com',
      provider: 'ark',
      ...(overrides || {}),
    },
  };
}

function catalogReturning(selection, calls) {
  return {
    resolveSelection: async (db, selectionId, operation) => {
      if (calls) calls.push({ db, selectionId, operation });
      return typeof selection === 'function' ? selection(selectionId, operation) : selection;
    },
  };
}

function createAssets(overrides) {
  const calls = [];
  let counter = 0;
  const opts = overrides || {};
  return {
    calls,
    storeBuffer: async (params) => {
      calls.push(params);
      const id = 'asset-' + (++counter);
      return { id, url: '/media/' + id };
    },
    readAsset: async (owner, id) => {
      calls.push({ readAsset: true, owner, id });
      if (opts.readAsset) return opts.readAsset(owner, id);
      throw new Error('not found');
    },
  };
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

function pngBuffer(width, height) {
  const buf = Buffer.alloc(96);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

async function imageFixture(cfg, width, height) {
  const dir = await fsp.mkdtemp(path.join(cfg.mediaToolsRoot, 'img-'));
  const file = path.join(dir, 'frame.png');
  await fsp.writeFile(file, pngBuffer(width, height));
  return file;
}

function videoBody(overrides) {
  return {
    kind: 'video',
    selectionId: 'sel-video',
    prompt: 'a top secret cat prompt',
    resolution: '720p',
    ratio: '16:9',
    duration: 5,
    ...(overrides || {}),
  };
}

test('video rejects unsupported model/resolution/duration/fps before any POST', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => ({ status: 200, body: Buffer.from(JSON.stringify({ id: 'task_never' })) }));
  const generation = createMediaToolsGeneration({ request, probeMedia: async () => ({ width: 1080, height: 1920 }) });
  const assets = createAssets();

  await assert.rejects(
    generation.generate({
      db: {}, cfg, owner: 'owner-a', assets,
      catalog: catalogReturning(arkSelection('doubao-seedance-2-5-flash-261115')),
      body: videoBody({ resolution: '1080p' }),
    }),
    (err) => err.code === 'unsupported_resolution' && err.status === 400,
  );
  await assert.rejects(
    generation.generate({
      db: {}, cfg, owner: 'owner-a', assets,
      catalog: catalogReturning(arkSelection('unknown-model-xyz')),
      body: videoBody(),
    }),
    (err) => err.code === 'unsupported_model',
  );
  await assert.rejects(
    generation.generate({
      db: {}, cfg, owner: 'owner-a', assets,
      catalog: catalogReturning(arkSelection('doubao-seedance-2-5-260628')),
      body: videoBody({ duration: 9.5 }),
    }),
    (err) => err.code === 'invalid_duration',
  );
  await assert.rejects(
    generation.generate({
      db: {}, cfg, owner: 'owner-a', assets,
      catalog: catalogReturning(arkSelection('doubao-seedance-2-0-260128')),
      body: videoBody({ duration: 16 }),
    }),
    (err) => err.code === 'invalid_duration',
  );
  await assert.rejects(
    generation.generate({
      db: {}, cfg, owner: 'owner-a', assets,
      catalog: catalogReturning(arkSelection('doubao-seedance-2-5-260628')),
      body: videoBody({ fps: 60 }),
    }),
    (err) => err.code === 'unsupported_fps',
  );
  await assert.rejects(
    generation.generate({
      db: {}, cfg, owner: 'owner-a', assets,
      catalog: catalogReturning(arkSelection('doubao-seedance-2-5-260628')),
      body: videoBody({ ratio: '2:1' }),
    }),
    (err) => err.code === 'unsupported_ratio',
  );

  assert.equal(request.calls.length, 0);
});

test('2.5 first frame normalizes ratio to adaptive and never sends fps upstream', async () => {
  const cfg = await freshCfg();
  const file = await imageFixture(cfg, 1080, 1920);
  const request = requestScript(() => ({ status: 200, body: Buffer.from(JSON.stringify({ id: 'task_abc123' })) }));
  const generation = createMediaToolsGeneration({
    request,
    probeMedia: async () => ({ width: 1080, height: 1920, hasVideo: true }),
  });
  const assets = createAssets({
    readAsset: async (owner, id) => ({ asset: { id, owner }, path: file }),
  });
  const catalogCalls = [];
  const catalog = catalogReturning(arkSelection('doubao-seedance-2-5-260628'), catalogCalls);

  const result = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets, catalog,
    body: videoBody({ assetId: 'img-1', ratio: '9:16', duration: 6, matchInputSize: true }),
  });

  assert.equal(request.calls.length, 1);
  const sent = request.calls[0];
  assert.equal(sent.method, 'POST');
  assert.equal(sent.url, _internals.ARK_TASKS_URL);
  assert.match(sent.headers.authorization, /^Bearer sk-secret-key/);
  const payload = JSON.parse(sent.body);
  assert.equal(payload.ratio, 'adaptive');
  assert.equal(payload.model, 'doubao-seedance-2-5-260628');
  assert.equal(payload.duration, 6);
  assert.equal(payload.generate_audio, true);
  assert.equal(payload.watermark, true);
  assert.equal(Object.prototype.hasOwnProperty.call(payload, 'fps'), false);
  assert.equal(payload.content[0].type, 'text');
  assert.equal(payload.content[1].type, 'image_url');
  assert.equal(payload.content[1].role, 'first_frame');
  assert.match(payload.content[1].image_url.url, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);

  assert.equal(result.job.status, 'queued');
  assert.deepEqual(result.job.notes, ['ratio_normalized_adaptive']);
  const publicJson = JSON.stringify(result.job);
  assert.equal(publicJson.includes('task_abc123'), false);
  assert.equal(publicJson.includes('sk-secret-key-do-not-leak'), false);
  assert.equal(publicJson.includes('a top secret cat prompt'), false);
  assert.equal(catalogCalls[0].operation, 'video');

  const reads = assets.calls.filter((c) => c.readAsset);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].owner, 'owner-a');
  assert.equal(reads[0].id, 'img-1');
});

test('2.5 odd exact dimensions queue with explicit browser compatibility note', async () => {
  const cfg = await freshCfg(); const file = await imageFixture(cfg, 2237, 977);
  const request = requestScript(() => ({status:200,body:Buffer.from('{"id":"task_odd"}')}));
  const generation = createMediaToolsGeneration({request,probeMedia:async()=>({width:2237,height:977})});
  const result = await generation.generate({cfg,owner:'a',assets:createAssets({readAsset:async()=>({asset:{id:'img'},path:file})}),catalog:catalogReturning(arkSelection('doubao-seedance-2-5-260628')),body:videoBody({assetId:'img',ratio:'adaptive',matchInputSize:true})});
  assert.equal(result.job.status,'queued');assert.ok(result.job.notes.includes('h264_yuv444p_browser_compatibility'));assert.equal(request.calls.length,1);
});

test('owner isolation: jobs and assets stay scoped to the owner', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => ({ status: 200, body: Buffer.from(JSON.stringify({ id: 'task_owner' })) }));
  const generation = createMediaToolsGeneration({ request, probeMedia: async () => ({ width: 1080, height: 1920 }) });
  const assets = createAssets();

  const generated = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets,
    catalog: catalogReturning(arkSelection('doubao-seedance-2-5-260628')),
    body: videoBody(),
  });

  await assert.rejects(
    generation.getJob({ db: {}, cfg, owner: 'owner-b', id: generated.job.id, assets, catalog: catalogReturning(arkSelection('doubao-seedance-2-5-260628')) }),
    (err) => err.code === 'job_not_found' && err.status === 404,
  );
  await assert.rejects(
    generation.getJob({ db: {}, cfg, owner: 'owner-b', id: 'not-a-uuid', assets, catalog: catalogReturning(arkSelection('doubao-seedance-2-5-260628')) }),
    (err) => err.code === 'job_not_found',
  );
  await assert.rejects(
    generation.getJob({ db: {}, cfg, owner: 'owner-a', id: crypto.randomUUID(), assets, catalog: catalogReturning(arkSelection('doubao-seedance-2-5-260628')) }),
    (err) => err.code === 'job_not_found',
  );

  const ownerHash = crypto.createHash('sha256').update('owner-a').digest('hex').slice(0, 32);
  const jobFiles = await fsp.readdir(path.join(cfg.mediaToolsRoot, 'jobs', ownerHash));
  assert.deepEqual(jobFiles, [generated.job.id + '.json']);
});

test('getJob after restart performs only GETs, never resubmits, and terminal states are stable', async () => {
  const cfg = await freshCfg();
  let mode = 'running';
  const request = requestScript((req) => {
    if (req.method === 'POST') {
      return { status: 200, body: Buffer.from(JSON.stringify({ id: 'task_restart_1' })) };
    }
    if (mode === 'failed') {
      return { status: 200, body: Buffer.from(JSON.stringify({ status: 'failed', error: { message: 'sk-secret-key-do-not-leak' } })) };
    }
    return { status: 200, body: Buffer.from(JSON.stringify({ status: 'running' })) };
  });
  const generation = createMediaToolsGeneration({ request, probeMedia: async () => ({ width: 1080, height: 1920 }) });
  const assets = createAssets();
  const catalog = catalogReturning(arkSelection('doubao-seedance-2-5-260628'));

  const generated = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets, catalog, body: videoBody(),
  });
  assert.equal(generated.job.status, 'queued');
  assert.equal(request.calls.length, 1);

  const restarted = createMediaToolsGeneration({ request, probeMedia: async () => ({ width: 1080, height: 1920 }) });
  const first = await restarted.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(first.job.status, 'running');
  const second = await restarted.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(second.job.status, 'running');
  assert.equal(request.calls.filter((c) => c.method === 'POST').length, 1);
  assert.equal(request.calls.filter((c) => c.method === 'GET').length, 2);
  assert.match(request.calls[1].url, /\/api\/v3\/contents\/generations\/tasks\/task_restart_1$/);

  mode = 'failed';
  const failed = await restarted.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(failed.job.status, 'failed');
  assert.equal(failed.job.errorCode, 'remote_failed');
  const json = JSON.stringify(failed.job);
  assert.equal(json.includes('sk-secret-key-do-not-leak'), false);
  assert.equal(json.includes('task_restart_1'), false);

  const before = request.calls.length;
  const stable = await restarted.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(stable.job.status, 'failed');
  assert.equal(request.calls.length, before);
});

test('submission timeout becomes submission_uncertain and is never retried', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => {
    const err = new Error('network failure with sk-secret-key-do-not-leak');
    err.code = 'timeout';
    throw err;
  });
  const generation = createMediaToolsGeneration({ request, probeMedia: async () => ({ width: 1080, height: 1920 }) });
  const assets = createAssets();
  const catalog = catalogReturning(arkSelection('doubao-seedance-2-5-260628'));

  const result = await generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: videoBody() });
  assert.equal(result.job.status, 'submission_uncertain');
  assert.equal(result.job.errorCode, 'submission_uncertain');
  assert.equal(request.calls.length, 1);

  const restarted = createMediaToolsGeneration({ request, probeMedia: async () => ({ width: 1080, height: 1920 }) });
  const again = await restarted.getJob({ db: {}, cfg, owner: 'owner-a', id: result.job.id, assets, catalog });
  assert.equal(again.job.status, 'submission_uncertain');
  assert.equal(request.calls.length, 1);
  assert.equal(JSON.stringify(again.job).includes('sk-secret-key-do-not-leak'), false);
  await assert.rejects(restarted.generate({ db: {}, cfg, owner:'owner-b', assets, catalog, body:videoBody() }), e => e.code === 'provider_model_busy');
  assert.equal(request.calls.length, 1);
  // Older jobs without credentialScope are conservatively held as well.
  const fs = require('node:fs');
  const jobPath = path.join(cfg.mediaToolsRoot,'jobs',crypto.createHash('sha256').update('owner-a').digest('hex').slice(0,32),result.job.id+'.json');
  const old = JSON.parse(fs.readFileSync(jobPath,'utf8'));
  delete old.credentialScope;
  fs.writeFileSync(jobPath,JSON.stringify(old));
  await assert.rejects(restarted.generate({ db: {}, cfg, owner:'owner-b', assets, catalog, body:videoBody() }), e => e.code === 'provider_model_busy');
  assert.equal(request.calls.length, 1);
});

test('video admission is scoped by credential/model/4k and 429 stays a definitive safe failure', async () => {
  const cfg = await freshCfg();
  const selection = { ...arkSelection('doubao-seedance-2-5-260628'), configId: 24 };
  const request = requestScript(() => ({ status: 429, headers: { 'retry-after': '21' }, body: Buffer.from('private provider details') }));
  const generation = createMediaToolsGeneration({ request });
  const args = { cfg, owner: 'owner-a', assets: createAssets(), catalog: catalogReturning(selection), body: videoBody({resolution:'4k'}) };
  const first = await generation.generate(args);
  assert.equal(first.job.status, 'failed');
  assert.equal(first.job.errorCode, 'provider_rate_limited');
  assert.equal(first.job.retryAfterSeconds, 21);
  assert.ok(!JSON.stringify(first).includes('private provider details'));
  const secondRequest = requestScript(() => ({status:200,body:Buffer.from('{"id":"accepted_task"}')}));
  const another = createMediaToolsGeneration({request:secondRequest});
  await assert.rejects(another.generate(args), e => e.code === 'provider_rate_limited');
  assert.equal(secondRequest.calls.length, 0);
  const otherCredential = {...selection,config:{...selection.config,api_key:'different-key'}};
  const queued = await another.generate({...args,catalog:catalogReturning(otherCredential)});
  assert.equal(queued.job.status, 'queued');
  await assert.rejects(another.generate({...args,owner:'owner-b',catalog:catalogReturning(otherCredential)}), e => e.code === 'provider_model_busy');
  assert.equal(secondRequest.calls.length, 1);
  // The separate image model/standard video class never consumes the 4k slot.
  const standard = await another.generate({...args,catalog:catalogReturning(otherCredential),body:videoBody({resolution:'1080p'})});
  assert.equal(standard.job.status, 'queued');
});

test('a running video model does not occupy a different model slot for the same credential', async () => {
  const cfg = await freshCfg();
  const request = requestScript((_, call) => ({ status: 200,
    body: Buffer.from(JSON.stringify({ id: `accepted_model_${call}` })) }));
  const generation = createMediaToolsGeneration({ request });
  const catalog = catalogReturning(selectionId => ({ ...arkSelection(
    selectionId === 'sel-fast' ? 'doubao-seedance-2-0-fast-260128' : 'doubao-seedance-2-5-260628'),
    configId: 24 }));
  const assets = createAssets();
  const first = await generation.generate({ cfg, owner: 'owner-a', assets, catalog,
    body: videoBody({ selectionId: 'sel-standard', resolution: '1080p' }) });
  const second = await generation.generate({ cfg, owner: 'owner-a', assets, catalog,
    body: videoBody({ selectionId: 'sel-fast', resolution: '720p' }) });
  assert.equal(first.job.status, 'queued');
  assert.equal(second.job.status, 'queued');
  assert.equal(request.calls.length, 2);
});

test('verified resolution is invalidated by a credential or endpoint change', async () => {
  const cfg = await freshCfg();
  const current = modelVerification.credentialScope({base_url:'https://ark.cn-beijing.volces.com',api_key:'current-key'});
  assert.equal(modelVerification.record(cfg.mediaToolsRoot,{configId:24,model:'doubao-seedance-2-5-260628',credentialScope:current,remoteId:'task-1',resolution:'4k'}),true);
  assert.deepEqual(modelVerification.resolutions(cfg.mediaToolsRoot,24,'doubao-seedance-2-5-260628',current),['4k']);
  const rotated = modelVerification.credentialScope({base_url:'https://ark.cn-beijing.volces.com',api_key:'rotated-key'});
  const otherEndpoint = modelVerification.credentialScope({base_url:'https://other.example',api_key:'current-key'});
  assert.equal(modelVerification.find(cfg.mediaToolsRoot,24,'doubao-seedance-2-5-260628','4k',rotated),null);
  assert.equal(modelVerification.find(cfg.mediaToolsRoot,24,'doubao-seedance-2-5-260628','4k',otherEndpoint),null);
  assert.ok(!JSON.stringify(modelVerification.read(cfg.mediaToolsRoot)).includes('current-key'));
});

test('video poll records only the submission credential, never a rotated key or legacy unknown scope', async () => {
  for (const omitSubmissionScope of [false, true]) {
    const cfg = await freshCfg();
    const selection = {...arkSelection('doubao-seedance-2-5-260628', {api_key:'original-key'}), configId:24};
    const originalScope = modelVerification.credentialScope(selection.config);
    const request = requestScript(req => req.method === 'POST'
      ? {status:200,body:Buffer.from(JSON.stringify({id:'task_rotation'}))}
      : {status:200,body:Buffer.from(JSON.stringify({status:'succeeded',content:{video_url:'https://127.0.0.1/private.mp4'}}))});
    const generation = createMediaToolsGeneration({request});
    const assets = createAssets();
    const result = await generation.generate({db:{},cfg,owner:'owner-a',assets,
      catalog:catalogReturning(selection),body:videoBody({resolution:'1080p'})});
    if (omitSubmissionScope) {
      const jobPath = path.join(cfg.mediaToolsRoot,'jobs',crypto.createHash('sha256').update('owner-a').digest('hex').slice(0,32),result.job.id+'.json');
      const job = JSON.parse(await fsp.readFile(jobPath,'utf8'));
      delete job.credentialScope;
      await fsp.writeFile(jobPath,JSON.stringify(job));
    }
    selection.config.api_key = 'rotated-key';
    const rotatedScope = modelVerification.credentialScope(selection.config);
    await generation.getJob({db:{},cfg,owner:'owner-a',id:result.job.id,assets,catalog:catalogReturning(selection)});
    assert.equal(modelVerification.find(cfg.mediaToolsRoot,24,selection.model,'1080p',rotatedScope),null);
    assert.equal(Boolean(modelVerification.find(cfg.mediaToolsRoot,24,selection.model,'1080p',originalScope)),!omitSubmissionScope);
    assert.deepEqual(request.calls.map(call=>call.method),['POST','GET']);
  }
});

test('a current-account model proof cannot authorize a different native resolution', async () => {
  const cfg = await freshCfg();
  const model = 'doubao-seedance-2-5-260628';
  const config = {base_url:'https://ark.cn-beijing.volces.com',api_key:'current-key',provider:'ark'};
  const scope = modelVerification.credentialScope(config);
  assert.equal(modelVerification.record(cfg.mediaToolsRoot,{configId:24,model,credentialScope:scope,remoteId:'verified-4k-task',resolution:'4k'}),true);
  const generation = createMediaToolsGeneration({});
  const selection = {...arkSelection(model,config),configId:24};
  await assert.rejects(generation.generate({db:{},cfg,owner:'owner-a',assets:createAssets(),
    catalog:catalogReturning(selection),body:videoBody({resolution:'1080p'})}),
    error => error.code === 'model_resolution_unverified');
});

test('unsafe download URLs are rejected without calling the downloader', async () => {
  const cfg = await freshCfg();
  const request = requestScript((req) => {
    if (req.method === 'POST') return { status: 200, body: Buffer.from(JSON.stringify({ id: 'task_dl' })) };
    return { status: 200, body: Buffer.from(JSON.stringify({ status: 'succeeded', content: { video_url: 'https://127.0.0.1/private.mp4' } })) };
  });
  let downloads = 0;
  const download = async () => { downloads += 1; return Buffer.from('never'); };
  const generation = createMediaToolsGeneration({ request, download, probeMedia: async () => ({ width: 1080, height: 1920 }) });
  const assets = createAssets();
  const catalog = catalogReturning(arkSelection('doubao-seedance-2-5-260628'));

  const generated = await generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: videoBody() });
  const polled = await generation.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(polled.job.status, 'delivery_failed');
  assert.equal(polled.job.errorCode, 'unsafe_download_url');
  assert.equal(polled.job.retrievable, true);
  assert.equal(downloads, 0);
});

test('delivery failure keeps the original asset and reports processing_failed with no new paid call', async () => {
  const cfg = await freshCfg();
  const request = requestScript((req) => {
    if (req.method === 'POST') return { status: 200, body: Buffer.from(JSON.stringify({ id: 'task_delivery' })) };
    return { status: 200, body: Buffer.from(JSON.stringify({ status: 'succeeded', content: { video_url: 'https://cdn.example.com/video.mp4' } })) };
  });
  let downloads = 0;
  const download = async () => { downloads += 1; return Buffer.from('original-video-bytes'); };
  const prepareVideo = async () => { throw new Error('ffmpeg exploded: C:\\secret\\key'); };
  const generation = createMediaToolsGeneration({
    request, download, prepareVideo,
    probeMedia: async () => ({ width: 1080, height: 1920 }),
  });
  const assets = createAssets();
  const catalog = catalogReturning(arkSelection('doubao-seedance-2-5-260628'));

  const generated = await generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: videoBody() });
  const polled = await generation.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });

  assert.equal(polled.job.status, 'delivery_failed');
  assert.equal(polled.job.asset.id, 'asset-1');
  assert.equal(polled.job.originalAsset.id, 'asset-1');
  assert.deepEqual(polled.job.processing.notes, ['processing_failed']);
  assert.equal(assets.calls[0].name, 'video-source.mp4');
  assert.equal(assets.calls.length, 1);
  assert.equal(downloads, 1);
  assert.equal(request.calls.filter((c) => c.method === 'POST').length, 1);
  assert.equal(JSON.stringify(polled.job).includes('secret'), false);

  const before = request.calls.length;
  const stable = await generation.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });
  assert.equal(stable.job.status, 'delivery_failed');
  assert.equal(request.calls.length, before);
  assert.equal(downloads, 1);
});

test('video success stores original before delivery and returns a safe public job', async () => {
  const cfg = await freshCfg();
  const request = requestScript((req) => {
    if (req.method === 'POST') return { status: 200, body: Buffer.from(JSON.stringify({ id: 'task_success' })) };
    return { status: 200, body: Buffer.from(JSON.stringify({ status: 'succeeded', content: { video_url: 'https://cdn.example.com/video.mp4' } })) };
  });
  const download = async () => Buffer.from('downloaded-video');
  const prepareVideo = async () => ({
    buffer: Buffer.from('processed-video'),
    mime: 'video/mp4',
    name: 'video.mp4',
    metadata: { hasVideo: true, videoCodec: 'h264', width: 1920, height: 1080, fps: 30 },
    processing: { operation: 'video', status: 'ok', applied: { videoCodec: 'h264', width: 1920, height: 1080, fps: 30 }, notes: [] },
  });
  const generation = createMediaToolsGeneration({
    request, download, prepareVideo,
    probeMedia: async () => ({ width: 1080, height: 1920 }),
  });
  const assets = createAssets();
  const catalog = catalogReturning(arkSelection('doubao-seedance-2-5-260628'));

  const generated = await generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: videoBody() });
  const polled = await generation.getJob({ db: {}, cfg, owner: 'owner-a', id: generated.job.id, assets, catalog });

  assert.equal(polled.job.status, 'succeeded');
  assert.equal(polled.job.asset.id, 'asset-2');
  assert.equal(polled.job.originalAsset.id, 'asset-1');
  assert.equal(polled.job.processing.originalAsset.id, 'asset-1');
  assert.equal(assets.calls[0].name, 'video-source.mp4');
  assert.equal(assets.calls[1].name, 'video.mp4');
  const json = JSON.stringify(polled.job);
  assert.equal(json.includes('task_success'), false);
  assert.equal(json.includes('cdn.example.com'), false);
  assert.equal(json.includes('sk-secret-key-do-not-leak'), false);
});

test('native video delivery preserves provider bytes and never starts automatic transcoding', async () => {
  const cfg = await freshCfg();
  const request = requestScript(req => req.method === 'POST'
    ? { status: 200, body: Buffer.from(JSON.stringify({ id: 'task_native' })) }
    : { status: 200, body: Buffer.from(JSON.stringify({ status: 'succeeded', content: { video_url: 'https://cdn.example.com/native.mp4' } })) });
  const generation = createMediaToolsGeneration({ request,
    download: async () => Buffer.from('original-provider-mp4'),
    probeMedia: async () => ({ hasVideo: true, width: 1620, height: 1080, duration: 5, fps: 24, videoCodec: 'hevc', hasAudio: true }),
    prepareVideo: async () => { throw Error('automatic conversion must not run'); },
  });
  const assets = createAssets();
  const catalog = catalogReturning(arkSelection('doubao-seedance-2-5-260628'));
  const created = await generation.generate({ db: {}, cfg, owner: 'native-owner', assets, catalog,
    body: videoBody({ ratio: 'adaptive', deliveryMode: 'native' }) });
  const result = await generation.getJob({ db: {}, cfg, owner: 'native-owner', id: created.job.id, assets, catalog });
  assert.equal(result.job.status, 'succeeded');
  assert.equal(result.job.asset.id, result.job.originalAsset.id);
  assert.equal(result.job.processing.status, 'native');
  assert.equal(result.job.processing.source.width, 1620);
  assert.equal(assets.calls.length, 1);
  assert.equal(request.calls.filter(call => call.method === 'POST').length, 1);
});

test('explicit video delivery is owner scoped, deterministic and never calls provider', async () => {
  const cfg = await freshCfg(), owner = 'a'.repeat(64), other = 'b'.repeat(64);
  const assets = createMediaToolsAssets({ root: path.join(cfg.mediaToolsRoot, 'assets') });
  const source = assets.storeBuffer({ owner, buffer: Buffer.from('original-video'), kind: 'video',
    name: 'original.mp4', mime: 'video/mp4', width: 1920, height: 1080, duration: 5 });
  let conversions = 0;
  const generation = createMediaToolsGeneration({
    request: async () => { throw Error('provider must not be called'); },
    prepareVideo: async ({ options }) => {
      conversions++;
      assert.deepEqual(options, { targetWidth: 2160, targetHeight: 1440, fit: 'contain', fps: 30 });
      return { buffer: Buffer.from('delivered-video'), mime: 'video/mp4', name: 'video.mp4',
        metadata: { hasVideo: true, videoCodec: 'h264', width: 2160, height: 1440, fps: 30, duration: 5 },
        processing: { operation: 'video', status: 'ok' } };
    },
  });
  const body = { assetId: source.id, preset: 'qhd1440', ratio: '3:2', fit: 'contain' };
  await assert.rejects(generation.convertVideo({ cfg, owner: other, assets, body }), e => e.code === 'job_not_found');
  await assert.rejects(generation.convertVideo({ cfg, owner, assets, body: { ...body, preset: '2k' } }), e => e.code === 'invalid_conversion');
  const first = await generation.convertVideo({ cfg, owner, assets, body });
  const second = await generation.convertVideo({ cfg, owner, assets, body });
  assert.equal(first.conversion.id, second.conversion.id);
  assert.equal(first.conversion.asset.width, 2160);
  assert.equal(first.conversion.asset.height, 1440);
  assert.equal(conversions, 1);
  assert.equal((await generation.listVideoConversions({ cfg, owner, assets, sourceAssetId: source.id })).conversions.length, 1);
  assert.equal((await generation.listVideoConversions({ cfg, owner: other, assets, sourceAssetId: source.id })).conversions.length, 0);
  assert.deepEqual(assets.readBytes(owner, source.id).buffer, Buffer.from('original-video'));
});

test('download safety helpers reject private, mapped and rebinding addresses', async () => {
  assert.equal(_internals.isPublicAddress('127.0.0.1'), false);
  assert.equal(_internals.isPublicAddress('10.1.2.3'), false);
  assert.equal(_internals.isPublicAddress('172.20.0.1'), false);
  assert.equal(_internals.isPublicAddress('192.168.1.1'), false);
  assert.equal(_internals.isPublicAddress('169.254.169.254'), false);
  assert.equal(_internals.isPublicAddress('100.64.0.1'), false);
  assert.equal(_internals.isPublicAddress('8.8.8.8'), true);
  assert.equal(_internals.isPublicAddress('::1'), false);
  assert.equal(_internals.isPublicAddress('::ffff:10.0.0.1'), false);
  assert.equal(_internals.isPublicAddress('fe80::1'), false);
  assert.equal(_internals.isPublicAddress('fc00::1'), false);
  assert.equal(_internals.isPublicAddress('2001:4860:4860::8888'), true);

  assert.throws(() => _internals.parseSafeUrl('http://example.com/v.mp4'), (err) => err.code === 'unsafe_url');
  assert.throws(() => _internals.parseSafeUrl('https://user:pass@example.com/v.mp4'), (err) => err.code === 'unsafe_url');
  assert.throws(() => _internals.parseSafeUrl('https://127.0.0.1/v.mp4'), (err) => err.code === 'unsafe_url');
  assert.throws(() => _internals.parseSafeUrl('https://[::1]/v.mp4'), (err) => err.code === 'unsafe_url');
  assert.throws(() => _internals.parseSafeUrl('https://localhost/v.mp4'), (err) => err.code === 'unsafe_url');

  await assert.rejects(
    _internals.resolveSafeTarget('https://rebind.example/v.mp4', { lookup: async () => [{ address: '10.0.0.5', family: 4 }] }),
    (err) => err.code === 'unsafe_url',
  );
  const pinned = await _internals.resolveSafeTarget('https://media.example/v.mp4', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(pinned.address, '93.184.216.34');

  const seen = [];
  let lookups = 0;
  await assert.rejects(
    _internals.safeDownload({ url: 'https://media.example/a.mp4', maxBytes: 1024, timeoutMs: 5000 }, {
      lookup: async () => {
        lookups += 1;
        return lookups === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '10.0.0.9', family: 4 }];
      },
      lowLevelRequest: async (opts) => {
        seen.push(opts);
        return { status: 302, headers: { location: 'https://elsewhere.example/b.mp4' }, body: Buffer.alloc(0) };
      },
    }),
    (err) => err.code === 'unsafe_url',
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].address, '93.184.216.34');
  assert.equal(seen[0].headers.authorization, undefined);
});

test('speech validators and MiniMax request shape preserve native MP3', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => ({
    status: 200,
    body: Buffer.from(JSON.stringify({ base_resp: { status_code: 0 }, data: { audio: Buffer.from('fake-mp3').toString('hex') } })),
  }));
  const generation = createMediaToolsGeneration({ request,
    probeMedia:async()=>({hasAudio:true,audioCodec:'mp3',sampleRate:32000,channels:1,duration:3}),
    prepareAudio:async()=>{throw Error('conversion must be explicit');} });
  const assets = createAssets();
  const selection = {
    configId: 14,
    model: 'speech-02-turbo',
    config: { api_key: 'mm-secret-key', base_url: 'https://api.minimax.cn/v1', provider: 'minimax' },
  };
  const catalog = catalogReturning(selection);
  const speechBody = {
    kind: 'speech',
    selectionId: 'sel-speech',
    prompt: 'hello world',
    voice: 'safe_voice_1',
    speed: 1,
  };

  await assert.rejects(
    generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: { ...speechBody, channel: 'quad' } }),
    (err) => err.code === 'conversion_requires_explicit_step',
  );
  await assert.rejects(
    generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: { ...speechBody, format: 'mp3', bitDepth: 24 } }),
    (err) => err.code === 'conversion_requires_explicit_step',
  );
  await assert.rejects(
    generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: { ...speechBody, codec: 'mp2' } }),
    (err) => err.code === 'conversion_requires_explicit_step',
  );
  await assert.rejects(
    generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: { ...speechBody, codec: 'mp3' } }),
    (err) => err.code === 'conversion_requires_explicit_step',
  );
  await assert.rejects(
    generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: { ...speechBody, speed: 2.5 } }),
    (err) => err.code === 'invalid_speed',
  );
  await assert.rejects(
    generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: { ...speechBody, spatial: true } }),
    (err) => err.code === 'spatial_audio_unsupported',
  );
  assert.equal(request.calls.length, 0);

  const result = await generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: speechBody });
  assert.equal(request.calls.length, 1);
  const sent = request.calls[0];
  assert.equal(sent.url, 'https://api.minimax.cn/v1/t2a_v2');
  assert.match(sent.headers.authorization, /^Bearer mm-secret-key/);
  const payload = JSON.parse(sent.body);
  assert.equal(payload.model, 'speech-02-turbo');
  assert.equal(payload.stream, false);
  assert.equal(payload.voice_setting.voice_id, 'safe_voice_1');
  assert.equal(payload.audio_setting.sample_rate, 32000);
  assert.equal(payload.audio_setting.format, 'mp3');
  assert.equal(payload.audio_setting.channel, 1);
  assert.equal(payload.audio_setting.bitrate, 128000);

  assert.equal(result.asset.id, 'asset-1');
  assert.ok(modelVerification.findOperation(cfg.mediaToolsRoot, 14, 'speech-02-turbo',
    'generate-speech', modelVerification.credentialScope(selection.config)));
  assert.equal(result.processing.status, 'native');
  assert.equal(assets.calls[0].name, 'speech-source.mp3');
  assert.equal(assets.calls.length, 1);
  assert.equal(JSON.stringify(result).includes('mm-secret-key'), false);
});

test('speech proof stays bound to the credential captured before an in-flight config change', async () => {
  const cfg = await freshCfg();
  const selection = {configId:14,model:'speech-02-hd',
    config:{api_key:'old-key',base_url:'https://api.minimax.cn/v1',provider:'minimax'}};
  const oldScope = modelVerification.credentialScope(selection.config);
  const request = requestScript(() => {
    selection.config.api_key = 'new-key';
    return {status:200,body:Buffer.from(JSON.stringify({base_resp:{status_code:0},
      data:{audio:Buffer.from('fake-mp3').toString('hex')}}))};
  });
  const generation = createMediaToolsGeneration({request,
    probeMedia:async()=>({hasAudio:true,audioCodec:'mp3',sampleRate:32000,channels:1,duration:2})});
  const result = await generation.generate({db:{},cfg,owner:'owner-a',assets:createAssets(),
    catalog:catalogReturning(selection),body:{kind:'speech',selectionId:'sel',prompt:'hello'}});
  assert.equal(result.asset.id,'asset-1');
  assert.equal(request.calls.length,1);
  assert.ok(modelVerification.findOperation(cfg.mediaToolsRoot,14,selection.model,'generate-speech',oldScope));
  assert.equal(modelVerification.findOperation(cfg.mediaToolsRoot,14,selection.model,'generate-speech',
    modelVerification.credentialScope(selection.config)),null);
});

test('sound: no provider config is reported and paid request is never made', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => ({ status: 200, body: Buffer.from('mp3') }));
  const generation = createMediaToolsGeneration({ request, prepareAudio: async () => { throw new Error('should not run'); } });
  const assets = createAssets();
  const soundBody = { kind: 'sound', selectionId: 'sel-sound', prompt: 'volcano erupting', duration: 10 };

  await assert.rejects(
    generation.generate({
      db: {}, cfg, owner: 'owner-a', assets,
      catalog: catalogReturning({ model: 'eleven_text_to_sound_v3', config: null }),
      body: soundBody,
    }),
    (err) => err.code === 'provider_not_configured',
  );
  await assert.rejects(
    generation.generate({
      db: {}, cfg, owner: 'owner-a', assets,
      catalog: catalogReturning({
        model: 'eleven_text_to_sound_v3',
        config: { api_key: 'el-secret-key', base_url: 'https://api.elevenlabs.io', provider: 'elevenlabs' },
      }),
      body: { ...soundBody, prompt: 'calm background music' },
    }),
    (err) => err.code === 'sound_content_invalid',
  );
  await assert.rejects(
    generation.generate({
      db: {}, cfg, owner: 'owner-a', assets,
      catalog: catalogReturning({
        model: 'eleven_text_to_sound_v3',
        config: { api_key: 'el-secret-key', base_url: 'https://api.elevenlabs.io', provider: 'elevenlabs' },
      }),
      body: { ...soundBody, duration: 31 },
    }),
    (err) => err.code === 'invalid_duration',
  );
  assert.equal(request.calls.length, 0);
});

test('sound success uses the exact ElevenLabs contract and preserves native MP3', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => ({ status: 200, headers: {}, body: Buffer.from('eleven-mp3-bytes') }));
  const generation = createMediaToolsGeneration({ request,
    probeMedia:async()=>({hasAudio:true,audioCodec:'mp3',sampleRate:44100,channels:1,duration:10}),
    prepareAudio:async()=>{throw Error('conversion must be explicit');} });
  const assets = createAssets();
  const catalog = catalogReturning({
    model: 'eleven_text_to_sound_v3',
    config: { api_key: 'el-secret-key', base_url: 'https://api.elevenlabs.io', provider: 'elevenlabs' },
  });

  const result = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets, catalog,
    body: { kind: 'sound', selectionId: 'sel-sound', prompt: 'volcano erupting with ash', duration: 10 },
  });

  assert.equal(request.calls.length, 1);
  const sent = request.calls[0];
  assert.equal(sent.url, 'https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128');
  assert.equal(sent.headers['xi-api-key'], 'el-secret-key');
  const payload = JSON.parse(sent.body);
  assert.deepEqual(payload, {
    text: 'volcano erupting with ash',
    model_id: 'eleven_text_to_sound_v3',
    duration_seconds: 10,
    loop: false,
    prompt_influence: 0.3,
  });
  assert.equal(result.asset.id, 'asset-1');
  assert.equal(result.processing.status, 'native');
  assert.ok(result.processing.notes.includes('timing_requires_review'));
  assert.equal(assets.calls[0].name, 'sound-source.mp3');
  assert.equal(JSON.stringify(result).includes('el-secret-key'), false);
});

test('explicit audio conversion reuses one owner source, keeps original, and never calls provider', async () => {
  const cfg = await freshCfg();
  const owner = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  const assets = createMediaToolsAssets({ root: path.join(cfg.mediaToolsRoot, 'assets') });
  const source = assets.storeBuffer({ owner, buffer: Buffer.from('original-mp3'), kind: 'audio',
    name: 'original.mp3', mime: 'audio/mpeg', sampleRate: 32000, channels: 1 });
  let conversionCalls = 0;
  const generation = createMediaToolsGeneration({
    request: async () => { throw Error('provider must not be called'); },
    prepareAudio: async ({options}) => {
      conversionCalls++;
      assert.deepEqual(options, {format:'wav',codec:'pcm',sampleRate:48000,channels:2,bitDepth:24,duration:10});
      return {buffer:Buffer.from('converted-wav'),name:'delivery.wav',mime:'audio/wav',
        metadata:{hasAudio:true,audioCodec:'pcm_s24le',sampleRate:48000,channels:2,bitDepth:24,duration:10},
        processing:{operation:'audio',status:'ok',applied:{sampleRate:48000,channels:2,bitDepth:24,duration:10}}};
    },
  });
  const body = {assetId:source.id,format:'wav',codec:'pcm',sampleRate:48000,channels:2,bitDepth:24,duration:10};
  await assert.rejects(generation.convertAudio({cfg,owner:other,assets,body}),e=>e.code==='job_not_found');
  await assert.rejects(generation.convertAudio({cfg,owner,assets,body:{...body,codec:'mp2'}}),
    e=>e.code==='invalid_conversion');
  assert.equal(conversionCalls,0);
  const first = await generation.convertAudio({cfg,owner,assets,body});
  const second = await generation.convertAudio({cfg,owner,assets,body});
  assert.equal(first.conversion.id,second.conversion.id);
  assert.equal(conversionCalls,1);
  assert.deepEqual(assets.readBytes(owner,source.id).buffer,Buffer.from('original-mp3'));
  assert.equal((await generation.listAudioConversions({cfg,owner,assets,sourceAssetId:source.id})).conversions.length,1);
  assert.deepEqual((await generation.listJobs({cfg,owner,assets})).jobs,[]);
  assert.deepEqual((await generation.listAudioConversions({cfg,owner:other,assets,sourceAssetId:source.id})).conversions,[]);
});

test('explicit audio extraction accepts only the same owner video and preserves its source', async () => {
  const cfg = await freshCfg();
  const owner = 'c'.repeat(64), other = 'd'.repeat(64);
  const assets = createMediaToolsAssets({ root: path.join(cfg.mediaToolsRoot, 'assets') });
  const sourceBytes = Buffer.from('owned-video-with-audio');
  const source = assets.storeBuffer({ owner, buffer: sourceBytes, kind: 'video',
    name: 'source.mp4', mime: 'video/mp4', duration: 5 });
  let cpuCalls = 0;
  const generation = createMediaToolsGeneration({
    request: async () => { throw Error('video audio extraction must not call a provider'); },
    prepareAudio: async ({ inputPath, options }) => {
      cpuCalls++;
      assert.ok(inputPath.endsWith('.mp4'));
      assert.equal(options.format, 'mp3');
      return { buffer: Buffer.from('extracted-mp3'), name: 'output.mp3', mime: 'audio/mpeg',
        metadata: { hasAudio: true, audioCodec: 'mp3', sampleRate: 48000, channels: 2, duration: 5 },
        processing: { operation: 'audio', status: 'ok' } };
    },
  });
  const body = { assetId: source.id, format: 'mp3', codec: 'mp3', sampleRate: 48000, channels: 2 };
  await assert.rejects(generation.convertAudio({ cfg, owner: other, assets, body }), e => e.code === 'job_not_found');
  const result = await generation.convertAudio({ cfg, owner, assets, body });
  const replay = await generation.convertAudio({ cfg, owner, assets, body });
  assert.equal(cpuCalls, 1);
  assert.equal(result.conversion.id, replay.conversion.id);
  assert.equal(result.conversion.processing.sourceKind, 'video');
  assert.deepEqual(assets.readBytes(owner, source.id).buffer, sourceBytes);
  assert.equal((await generation.listAudioConversions({ cfg, owner, assets, sourceAssetId: source.id })).conversions.length, 1);
});
