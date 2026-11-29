'use strict';

// Exact host observed in authenticated Ark task responses. This is deliberately
// not a wildcard and never admits arbitrary user/provider private destinations.
const ARK_CDN_HOST = 'ark-acg-cn-beijing.tos-cn-beijing.volces.com';
const ARK_API_HOST = 'ark.cn-beijing.volces.com';
const ARK_HOSTS = new Set([ARK_CDN_HOST, ARK_API_HOST]);
// Only the official, already allowlisted MiniMax TTS origins may use the same
// bounded public-DNS fallback when the workstation resolver returns a TUN IP.
const MINIMAX_TTS_HOSTS = new Set(['api.minimaxi.com','api-bj.minimaxi.com','api.minimax.cn','api.minimax.chat']);
// The configured Beijing Model Studio OpenAI-compatible chat endpoint. Keep
// this exact host instead of accepting user-provided provider domains.
const DASHSCOPE_CHAT_HOST = 'dashscope.aliyuncs.com';
const RECOVERY_HOSTS = new Set([...ARK_HOSTS,...MINIMAX_TTS_HOSTS,DASHSCOPE_CHAT_HOST]);
const STALE_IF_ERROR_MS = 10 * 60 * 1000;
const REFRESH_BACKOFF_MS = 30 * 1000;
const dns = require('node:dns');
const https = require('node:https');

function safeError() {
  const err = new Error('素材安全下载暂未完成，请检查下载状态，避免重复生成。');
  err.code = 'media_download_unavailable'; err.status = 502; return err;
}
function isFakeIp(value) {
  return typeof value === 'string' && /^198\.(18|19)\.(\d{1,3})\.(\d{1,3})$/.test(value)
    && value.split('.').every(x => Number(x) <= 255);
}
function fetchAliDns(hostname) {
  if (!RECOVERY_HOSTS.has(hostname)) return Promise.reject(safeError());
  return new Promise((resolve,reject) => {
    let settled=false; const chunks=[]; let bytes=0; let timer;
    const done=(err,value)=>{ if(settled)return;settled=true;clearTimeout(timer);err?reject(safeError()):resolve(value); };
    // The resolver URL is fixed, verified TLS, no redirects/credentials/custom
    // URL. Only the public provider hostname (never its signed URL) is sent.
    const req=https.request({hostname:'dns.alidns.com',port:443,path:'/resolve?name='+encodeURIComponent(hostname)+'&type=A',method:'GET',servername:'dns.alidns.com',rejectUnauthorized:true,headers:{accept:'application/dns-json'}},res=>{
      if(res.statusCode!==200){res.resume();done(safeError());return;}
      res.on('data',chunk=>{bytes+=chunk.length;if(bytes>65536){res.destroy();req.destroy();done(safeError());return;}chunks.push(chunk);});
      res.on('end',()=>{try{done(null,JSON.parse(Buffer.concat(chunks).toString('utf8')));}catch{done(safeError());}});
      res.on('error',()=>done(safeError()));
    });
    timer=setTimeout(()=>{req.destroy();done(safeError());},5000);
    req.on('error',()=>done(safeError()));req.end();
  });
}
function validateAliDns(doc, isPublicAddress) {
  if(!doc || doc.Status!==0 || !Array.isArray(doc.Answer) || doc.Answer.length<1 || doc.Answer.length>32) throw safeError();
  const result=[];
  for(const item of doc.Answer){
    if(!item || ![1,5].includes(item.type))throw safeError();
    if(item.type===5){if(typeof item.data!=='string'||item.data.length>253)throw safeError();continue;}
    if(typeof item.data!=='string'||require('node:net').isIP(item.data)!==4||!isPublicAddress(item.data))throw safeError();
    result.push({address:item.data,family:4});
  }
  if(!result.length)throw safeError();return result;
}
function createProviderLookup({lookup,resolvePublic,isPublicAddress}={}) {
  const cache=new Map(), refreshes=new Map(), retryAfter=new Map();
  const refresh=hostname=>{
    if(refreshes.has(hostname))return refreshes.get(hostname);
    const task=Promise.resolve((resolvePublic||fetchAliDns)(hostname)).then(doc=>{
      const publicCheck=isPublicAddress||require('./mediaToolsGeneration')._internals.isPublicAddress;
      const addresses=validateAliDns(doc,publicCheck);
      const ttls=Array.isArray(doc.Answer)?doc.Answer.filter(x=>x&&x.type===1&&Number.isFinite(x.TTL)).map(x=>Math.max(0,Math.min(300,Number(x.TTL)))):[];
      const ttl=ttls.length?Math.min(...ttls):0, now=Date.now();
      cache.set(hostname,{addresses,expires:now+ttl*1000,staleUntil:now+ttl*1000+STALE_IF_ERROR_MS});
      retryAfter.delete(hostname);return addresses;
    }).finally(()=>refreshes.delete(hostname));
    refreshes.set(hostname,task);return task;
  };
  return async hostname=>{
    const ordinary=await (lookup||((name)=>dns.promises.lookup(name,{all:true,verbatim:true})))(hostname);
    const values=Array.isArray(ordinary)?ordinary:[ordinary];
    if(RECOVERY_HOSTS.has(hostname) && values.length>0 && values.every(x=>isFakeIp(typeof x==='string'?x:x&&x.address))){
      const now=Date.now(), previous=cache.get(hostname);
      if(previous&&previous.expires>now)return previous.addresses;
      if(previous&&previous.staleUntil>now&&Number(retryAfter.get(hostname)||0)>now)return previous.addresses;
      try{return await refresh(hostname);}catch(error){
        if(previous&&previous.staleUntil>now){retryAfter.set(hostname,now+REFRESH_BACKOFF_MS);return previous.addresses;}
        throw error;
      }
    }
    return ordinary;
  };
}
async function downloadProviderMedia(options,deps={}) {
  // Lazy import avoids a module initialization cycle: generation delegates only
  // at request time; low-level pinning, bounds and redirect checks remain shared.
  const safe=require('./mediaToolsGeneration')._internals;
  return safe.safeDownload(options,{lookup:createProviderLookup({...deps,isPublicAddress:safe.isPublicAddress}),lowLevelRequest:deps.lowLevelRequest});
}
module.exports={downloadProviderMedia,createProviderLookup,validateAliDns,isFakeIp,ARK_CDN_HOST,ARK_API_HOST,MINIMAX_TTS_HOSTS,DASHSCOPE_CHAT_HOST};
