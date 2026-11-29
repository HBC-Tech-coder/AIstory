'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {createMediaToolsAssets}=require('../src/services/mediaToolsAssets');
const catalog=require('../src/services/mediaToolsCatalog');
const {createMediaToolsGeneration}=require('../src/services/mediaToolsGeneration');
const owner='a'.repeat(64), other='b'.repeat(64);
function assertAsset(asset,kind){
  assert.match(asset.id,/^[0-9a-f-]{36}$/);
  assert.equal(asset.kind,kind); assert.equal(typeof asset.name,'string');
  assert.equal(asset.url,'/api/studio-media/files/'+asset.id);
  assert.equal(typeof asset.mime,'string'); assert.ok(asset.bytes>0);
  for(const key of ['owner','path','api_key','config','filename']) assert.equal(asset[key],undefined);
}
test('real assets + real catalog integrate speech, sound, video polling with unchanged runtime cfg',async()=>{
 const root=await fs.mkdtemp(path.join(__dirname,'integration-'));
 try{
  const cfg={database:{path:path.join(root,'db.sqlite')}};
  const assets=createMediaToolsAssets({cfg});
  const rows=[
   {id:1,service_type:'video',provider:'volcengine',base_url:'https://ark.cn-beijing.volces.com/api/v3',model:'["doubao-seedance-2-5-260628"]'},
   {id:2,service_type:'tts',provider:'minimax',base_url:'https://api.minimax.cn/v1',model:'["speech-02-turbo"]'},
   {id:3,service_type:'sound',provider:'volcengine-audio',base_url:'https://openspeech.bytedance.com',model:'["seed-audio-1.0"]'},
  ].map(r=>({...r,api_key:'fixture-only-key',is_active:1,deleted_at:null}));
  const db={prepare(sql){assert.match(sql,/^SELECT /);return{get(id){return rows.find(r=>r.id===id);},all(){return rows;}};}};
  const wav=Buffer.alloc(44);wav.write('RIFF');wav.write('WAVE',8);
  let posts=0;
  const gen=createMediaToolsGeneration({request:async req=>{
    if(req.method==='POST')posts++;
    if(req.url.includes('t2a_v2'))return{status:200,body:Buffer.from(JSON.stringify({base_resp:{status_code:0},data:{audio:Buffer.from('mp3-source').toString('hex')}}))};
    if(req.url.includes('tts/create'))return{status:200,body:Buffer.from(JSON.stringify({audio:wav.toString('base64')}))};
    return{status:200,body:Buffer.from(JSON.stringify(req.method==='POST'?{id:'real_bridge_job'}:{status:'succeeded',content:{video_url:'https://cdn.example.com/video.mp4'}}))};
  },download:async()=>Buffer.from('original-video'),
  probeMedia:async file=>file.endsWith('.mp3')?{hasAudio:true,audioCodec:'mp3',sampleRate:32000,channels:1,duration:10}:
    {hasAudio:true,audioCodec:'pcm_s24le',sampleRate:48000,channels:2,bitDepth:24,duration:10},
  prepareAudio:async()=>({buffer:wav,name:'audio.wav',mime:'audio/wav',metadata:{sampleRate:48000,channels:2,duration:10,bitDepth:24},processing:{status:'ok',applied:{duration:10},notes:[]}}),prepareVideo:async()=>({buffer:Buffer.from('delivered-video'),name:'video.mp4',mime:'video/mp4',metadata:{width:1920,height:1080,duration:10},processing:{status:'ok',applied:{width:1920,height:1080},notes:[]}})});
  const ctx={cfg,assets,catalog,db,owner};
  for(const body of [{kind:'speech',selectionId:'c2:speech-02-turbo',prompt:'你好',voice:'male-qn-qingse'}, {kind:'sound',selectionId:'c3:seed-audio-1.0',prompt:'鸟鸣和风声',duration:10}]){
    const result=await gen.generate({...ctx,body});assertAsset(result.asset,'audio');assert.equal(result.asset.duration,10);
    assert.ok(assets.readAsset(owner,result.asset.id));assert.equal(assets.readAsset(other,result.asset.id),null);
    assert.equal(result.processing.status,'native');
    const converted=await gen.convertAudio({cfg,owner,assets,body:{assetId:result.asset.id,format:'wav',codec:'pcm',sampleRate:48000,bitDepth:24,channels:2}});
    assertAsset(converted.conversion.asset,'audio');
    assert.equal(converted.conversion.sourceAssetId,result.asset.id);
    assert.ok(assets.readAsset(owner,result.asset.id));
  }
  const submitted=await gen.generate({...ctx,body:{kind:'video',selectionId:'c1:doubao-seedance-2-5-260628',prompt:'海浪',duration:10,resolution:'720p',ratio:'16:9'}});
  const finished=await gen.getJob({...ctx,id:submitted.job.id});
  assert.equal(finished.job.status,'succeeded');assertAsset(finished.job.asset,'video');assertAsset(finished.job.originalAsset,'video');
  assert.equal(finished.job.asset.width,1920);assert.equal(finished.job.asset.height,1080);
  await assert.rejects(gen.getJob({...ctx,owner:other,id:submitted.job.id}),e=>e.status===404);
  assert.deepEqual((await gen.getJob({...ctx,id:submitted.job.id})).job,finished.job);
  assert.equal(posts,3);assert.equal(cfg.mediaToolsRoot,undefined);
  assert.ok((await fs.readdir(path.join(assets.root,'jobs'))).length);
  assert.ok(!JSON.stringify(finished).includes('fixture-only-key'));
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
