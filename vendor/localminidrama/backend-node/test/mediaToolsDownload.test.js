'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const helper=require('../src/services/mediaToolsDownload');
const {isPublicAddress}=require('../src/services/mediaToolsGeneration')._internals;
test('exact official CDN Fake-IP fallback validates and pins public answer',async()=>{
 let dnsCalls=0,request;
 const out=await helper.downloadProviderMedia({url:'https://'+helper.ARK_CDN_HOST+'/x?signature=private',maxBytes:1000,timeoutMs:1000},{lookup:async()=>[{address:'198.18.1.1',family:4}],resolvePublic:async host=>{dnsCalls++;assert.equal(host,helper.ARK_CDN_HOST);return{Status:0,Answer:[{type:5,data:'tos.public.example'},{type:1,data:'36.144.112.105'}]};},lowLevelRequest:async opts=>{request=opts;return{status:200,body:Buffer.from('video'),headers:{}};}});
 assert.equal(out.toString(),'video');assert.equal(dnsCalls,1);assert.equal(request.address,'36.144.112.105');assert.equal(new URL(request.url).hostname,helper.ARK_CDN_HOST);assert.equal(request.headers.authorization,undefined);
});
test('fallback never applies to mixed/private/arbitrary host and does not weaken redirects',async()=>{
 let calls=0;const resolvePublic=async()=>{calls++;throw Error('must not resolve');};
 for(const [host,answers]of [['evil.example',[{address:'198.18.1.1'}]],[helper.ARK_CDN_HOST,[{address:'127.0.0.1'}]],[helper.ARK_CDN_HOST,[{address:'198.18.1.1'},{address:'10.0.0.1'}]]]){
  await assert.rejects(helper.downloadProviderMedia({url:'https://'+host+'/'},{lookup:async()=>answers,resolvePublic,lowLevelRequest:async()=>{throw Error('must not connect');}}));
 }
 assert.equal(calls,0);
 await assert.rejects(helper.downloadProviderMedia({url:'https://'+helper.ARK_CDN_HOST+'/'},{lookup:async()=>[{address:'36.144.112.105'}],lowLevelRequest:async()=>({status:302,headers:{location:'https://127.0.0.1/private'},body:Buffer.alloc(0)})}));
});
test('AliDNS status/malformed/private answer fails closed',()=>{
 for(const doc of [{Status:1,Answer:[{type:1,data:'8.8.8.8'}]},{Status:0,Answer:[{type:1,data:'198.18.1.1'}]},{Status:0,Answer:[{type:1,data:'127.0.0.1'}]},{Status:0,Answer:[{type:5,data:'cname.example'}]},{Status:0,Answer:[{type:28,data:'::1'}]}]) assert.throws(()=>helper.validateAliDns(doc,isPublicAddress));
});
test('exact Ark API host uses one public DNS refresh and bounded stale fallback',async()=>{
 let calls=0;
 const provider=helper.createProviderLookup({
  lookup:async()=>[{address:'198.18.1.1',family:4}],
  resolvePublic:async()=>{calls++;if(calls>1)throw Error('fixture timeout');return{Status:0,Answer:[{name:helper.ARK_API_HOST,type:1,data:'36.144.112.105',TTL:0}]};},
  isPublicAddress,
 });
 assert.deepEqual(await provider(helper.ARK_API_HOST),[{address:'36.144.112.105',family:4}]);
 assert.deepEqual(await provider(helper.ARK_API_HOST),[{address:'36.144.112.105',family:4}]);
 assert.deepEqual(await provider(helper.ARK_API_HOST),[{address:'36.144.112.105',family:4}]);
 assert.equal(calls,2,'failed refresh enters backoff and reuses only the validated stale address');
});
test('Ark API cold refresh is singleflight and default request pins before POST dispatch',async()=>{
 let calls=0,release;
 const gate=new Promise(resolve=>{release=resolve;});
 const provider=helper.createProviderLookup({lookup:async()=>[{address:'198.18.1.1',family:4}],resolvePublic:async()=>{calls++;await gate;return{Status:0,Answer:[{name:helper.ARK_API_HOST,type:1,data:'36.144.112.105',TTL:15}]};},isPublicAddress});
 const first=provider(helper.ARK_API_HOST),second=provider(helper.ARK_API_HOST);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);release();await Promise.all([first,second]);
 let dispatched;
 await require('../src/services/mediaToolsGeneration')._internals.defaultRequest({method:'POST',url:'https://'+helper.ARK_API_HOST+'/api/v3/contents/generations/tasks',body:'{}'},{lookup:provider,lowLevelRequest:async options=>{dispatched=options;return{status:200,headers:{},body:Buffer.from('{}')}}});
 assert.equal(dispatched.address,'36.144.112.105');assert.equal(dispatched.family,4);
});
test('exact MiniMax TTS origin recovers fake IP before one POST and preserves TLS host',async()=>{
 let dnsCalls=0,dispatches=0,dispatched;
 const host='api.minimaxi.com';
 const lookup=helper.createProviderLookup({
  lookup:async()=>[{address:'198.18.0.247',family:4}],
  resolvePublic:async name=>{dnsCalls++;assert.equal(name,host);return{Status:0,Answer:[{name:host,type:1,data:'101.132.45.96',TTL:15}]};},
  isPublicAddress,
 });
 const result=await require('../src/services/mediaToolsGeneration')._internals.defaultRequest(
  {method:'POST',url:'https://api.minimaxi.com/v1/t2a_v2',body:'{}'},
  {lookup,lowLevelRequest:async options=>{dispatches++;dispatched=options;return{status:200,headers:{},body:Buffer.from('{}')}}});
 assert.equal(result.status,200);assert.equal(dnsCalls,1);assert.equal(dispatches,1);
 assert.equal(dispatched.address,'101.132.45.96');assert.equal(new URL(dispatched.url).hostname,host);
 const arbitrary=await require('../src/services/mediaToolsGeneration')._internals.defaultRequest(
  {method:'POST',url:'https://example.com/v1/t2a_v2',body:'{}'},
  {lookup:async()=>{throw Error('must not DNS-pin arbitrary host');},lowLevelRequest:async options=>{dispatches++;return{status:401,headers:{},body:Buffer.alloc(0),options}}});
 assert.equal(arbitrary.status,401);assert.equal(dispatches,2);
});
test('exact DashScope chat host rejects private DoH and recovers a public address',async()=>{
 const host=helper.DASHSCOPE_CHAT_HOST;
 const fake=[{address:'198.18.0.223',family:4}];
 const valid=helper.createProviderLookup({lookup:async()=>fake,
  resolvePublic:async name=>{assert.equal(name,host);return{Status:0,Answer:[{name:host,type:1,data:'47.88.10.20',TTL:15}]};},
  isPublicAddress});
 assert.deepEqual(await valid(host),[{address:'47.88.10.20',family:4}]);
 const privateAnswer=helper.createProviderLookup({lookup:async()=>fake,
  resolvePublic:async()=>({Status:0,Answer:[{name:host,type:1,data:'10.0.0.1',TTL:15}]}),
  isPublicAddress});
 await assert.rejects(privateAnswer(host));
 const arbitrary=helper.createProviderLookup({lookup:async()=>fake,
  resolvePublic:async()=>{throw Error('must not resolve arbitrary host');},isPublicAddress});
 assert.deepEqual(await arbitrary('lookalike.dashscope.aliyuncs.com'),fake);
});
