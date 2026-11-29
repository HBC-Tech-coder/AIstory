'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createMediaToolsGeneration, recordSucceededResult } = require('../src/services/mediaToolsGeneration');

test('last five are owner scoped, ordered and never poll or expose absent assets', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aistory-history-'));
  const owner = 'synthetic-owner-A';
  const other = 'synthetic-owner-B';
  const hash = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
  const dir = value => path.join(root, 'jobs', hash(value));
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  try {
    await fs.mkdir(dir(owner), {recursive:true});
    await fs.mkdir(dir(other), {recursive:true});
    for (let n = 1; n <= 9; n++) {
      const assetId = id(100 + n);
      const job = {id:id(n), ownerHash:hash(owner), kind:'video',
        status:n === 7 ? 'failed' : n === 8 ? 'submission_uncertain' : n === 9 ? 'running' : 'succeeded',
        model:'synthetic-model', createdAt:new Date(Date.UTC(2026, 10, 24, 0, n)).toISOString(),
        ...(n === 9 ? { remoteId:'synthetic_remote_12345678', request:{resolution:'720p',duration:10} } : {}),
        asset:n <= 6 ? {id:assetId, kind:'video', name:'test.mp4', mime:'video/mp4', bytes:10,
          url:`/api/studio-media/files/${assetId}`} : undefined};
      await fs.writeFile(path.join(dir(owner), job.id+'.json'), JSON.stringify(job));
    }
    await fs.writeFile(path.join(dir(other), id(7)+'.json'), JSON.stringify({
      id:id(7), ownerHash:hash(other), kind:'video', status:'succeeded', model:'other-owner',
      createdAt:new Date().toISOString(),
    }));
    const service = createMediaToolsGeneration();
    let assetReads = 0;
    const read = () => service.listJobs({cfg:{mediaToolsRoot:root},owner,assets:{
      readAsset(_owner,assetId) {assetReads++; return {asset:{id:assetId}};},
    }});
    const first = await read();
    assert.equal(first.jobs.length,5);
    assert.deepEqual(first.jobs.map(x=>x.id),[6,5,4,3,2].map(id));
    assert.equal(first.jobs[0].asset.url,`/api/studio-media/files/${id(106)}`);
    assert.equal(first.jobs.every(x=>x.status==='succeeded' && x.asset),true);
    assert.equal(first.jobs.some(x=>x.id===id(7) || x.id===id(8)),false);
    assert.equal(first.jobs.some(x=>x.model==='other-owner'),false);
    assert.equal(assetReads,6);
    const active = await service.listActiveJobs({cfg:{mediaToolsRoot:root},owner});
    assert.deepEqual(active.jobs.map(x=>x.id),[id(9),id(8)]);
    assert.equal(active.jobs[0].hasProviderTask,true);
    assert.equal(active.jobs[1].hasProviderTask,false);
    assert.equal(active.jobs.some(x=>x.id===id(7) || x.model==='other-owner'),false);
    const missingNewest = await service.listJobs({cfg:{mediaToolsRoot:root},owner,assets:{
      readAsset(_owner,assetId) { return assetId === id(106) ? null : {asset:{id:assetId}}; },
    }});
    assert.deepEqual(missingNewest.jobs.map(x=>x.id),[5,4,3,2,1].map(id));
    const absent = await service.listJobs({cfg:{mediaToolsRoot:root},owner:'synthetic-owner-C',assets:{}});
    assert.deepEqual(absent.jobs,[]);
    assert.deepEqual((await service.listActiveJobs({cfg:{mediaToolsRoot:root},owner:'synthetic-owner-C'})).jobs,[]);
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});

test('successful text and image use the same durable owner history without a provider call', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aistory-history-sync-'));
  const owner = 'synthetic-owner-A';
  const imageId = '11111111-1111-4111-8111-111111111111';
  const image = {id:imageId,kind:'image',name:'generated.png',mime:'image/png',bytes:20,
    url:`/api/studio-media/files/${imageId}`};
  try {
    await recordSucceededResult({cfg:{mediaToolsRoot:root},owner,kind:'text',model:'text-model',text:'生成的文字'});
    await recordSucceededResult({cfg:{mediaToolsRoot:root},owner,kind:'image',model:'image-model',asset:image});
    const service = createMediaToolsGeneration();
    const list = () => service.listJobs({cfg:{mediaToolsRoot:root},owner,assets:{
      readAsset(_owner,id) {return id === imageId ? {asset:{id:imageId}} : null;},
    }});
    const first = await list();
    assert.equal(first.jobs.length,2);
    assert.equal(first.jobs.find(x=>x.kind==='text').text,'生成的文字');
    assert.equal(first.jobs.find(x=>x.kind==='image').asset.url,image.url);
    assert.deepEqual((await list()).jobs,first.jobs,'restart-style reread retains results');
    assert.deepEqual((await service.listJobs({cfg:{mediaToolsRoot:root},owner:'synthetic-owner-B',assets:{}})).jobs,[]);
    const withoutImage = await service.listJobs({cfg:{mediaToolsRoot:root},owner,assets:{readAsset(){return null;}}});
    assert.deepEqual(withoutImage.jobs.map(x=>x.kind),['text']);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('audio history requires explicit native provenance and never labels an old delivery as original', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aistory-history-audio-'));
  const owner = 'synthetic-owner-A';
  const audioId = '22222222-2222-4222-8222-222222222222';
  const asset = {id:audioId,kind:'audio',name:'source.mp3',mime:'audio/mpeg',bytes:12,
    url:`/api/studio-media/files/${audioId}`};
  try {
    await assert.rejects(recordSucceededResult({cfg:{mediaToolsRoot:root},owner,kind:'speech',asset}),
      error => error.code === 'invalid_result');
    await recordSucceededResult({cfg:{mediaToolsRoot:root},owner,kind:'speech',asset,nativeAudio:true});
    const list = await createMediaToolsGeneration().listJobs({cfg:{mediaToolsRoot:root},owner,
      assets:{readAsset(){return {asset:{id:audioId}};}}});
    assert.equal(list.jobs.length,1);
    assert.equal(list.jobs[0].nativeAudio,true);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('video history exposes a verified original source for explicit conversion, not a failed task', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aistory-history-video-source-'));
  const owner = 'synthetic-owner-A', hash = crypto.createHash('sha256').update(owner).digest('hex').slice(0, 32);
  const jobId = '33333333-3333-4333-8333-333333333333';
  const sourceId = '44444444-4444-4444-8444-444444444444';
  const deliveredId = '55555555-5555-4555-8555-555555555555';
  const originalAsset = { id: sourceId, kind: 'video', name: 'source.mp4', mime: 'video/mp4', bytes: 10,
    url: `/api/studio-media/files/${sourceId}` };
  const asset = { ...originalAsset, id: deliveredId, name: 'legacy-delivery.mp4',
    url: `/api/studio-media/files/${deliveredId}` };
  try {
    const dir = path.join(root, 'jobs', hash);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, jobId + '.json'), JSON.stringify({
      id: jobId, ownerHash: hash, kind: 'video', status: 'succeeded', createdAt: new Date().toISOString(),
      model: 'synthetic-model', asset, originalAsset, processing: { status: 'ok' },
    }));
    const service = createMediaToolsGeneration();
    const args = { cfg: { mediaToolsRoot: root }, owner,
      assets: { readAsset(_owner, id) { return { asset: { id } }; } } };
    const result = await service.listJobs(args);
    assert.equal(result.jobs[0].asset.id, deliveredId);
    assert.equal(result.jobs[0].originalAsset.id, sourceId);
    assert.equal(result.jobs[0].nativeVideo, undefined);
    const hidden = await service.listJobs({ ...args, assets: { readAsset(_owner, id) {
      return id === deliveredId ? { asset: { id } } : null;
    } } });
    assert.equal(hidden.jobs[0].originalAsset, undefined);
    assert.deepEqual((await service.listJobs({ ...args, owner: 'synthetic-owner-B' })).jobs, []);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
