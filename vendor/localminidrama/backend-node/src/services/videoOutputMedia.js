/**
 * 视频输出媒体处理（真实 ffmpeg/ffprobe，CPU）：
 * - 低档（480p/720p/1080p）：保留下载原文件，不擅自升采样。
 * - 4k：只校验真实尺寸/音轨，原文件字节保持不变（不转码）。
 * - 2k：基于 4K 原片独立派生新文件（原片永不覆盖/删除），libx264 缩放，
 *        音轨优先 copy，失败回退 aac，绝不 -an；派生后再 probe 尺寸与音轨。
 * 任一步失败均返回可读 error，由调用方标记任务失败，不写 completed。
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { randomUUID } = require('crypto');
const { getFfmpegPath, getFfprobePath } = require('../utils/ffmpegPath');
const policy = require('./videoOutputPolicy');

function safeSlice(s, n) {
  return String(s || '').slice(-(n || 400));
}

function removeQuiet(p) {
  try {
    if (p && fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {}
}

/**
 * 通过文件描述符收集子进程输出（不使用管道，兼容受限运行环境）。
 * @returns {{status:number|null, error:Error|undefined, stdout:string, stderr:string}}
 */
function runWithFiles(bin, args, dir, captureStdout) {
  const base = path.join(dir, '.vg-io-' + randomUUID());
  const outFile = base + '.out';
  const errFile = base + '.err';
  let outFd = 'ignore';
  let errFd = 'ignore';
  try {
    if (captureStdout) outFd = fs.openSync(outFile, 'w');
    errFd = fs.openSync(errFile, 'w');
    const r = spawnSync(bin, args, { stdio: ['ignore', outFd, errFd], timeout:15000, windowsHide:true });
    let stdout = '';
    let stderr = '';
    if (captureStdout) {
      try {
        stdout = fs.readFileSync(outFile, 'utf8');
      } catch (_) {}
    }
    try {
      stderr = fs.readFileSync(errFile, 'utf8');
    } catch (_) {}
    return { status: r.status, error: r.error, stdout, stderr };
  } finally {
    if (typeof outFd === 'number') {
      try {
        fs.closeSync(outFd);
      } catch (_) {}
    }
    if (typeof errFd === 'number') {
      try {
        fs.closeSync(errFd);
      } catch (_) {}
    }
    removeQuiet(outFile);
    removeQuiet(errFile);
  }
}

function probeVideo(absPath) {
  if (!absPath || !fs.existsSync(absPath)) {
    return { ok: false, error: '文件不存在' };
  }
  const ffprobe = getFfprobePath();
  const r = runWithFiles(
    ffprobe,
    ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', absPath],
    path.dirname(absPath),
    true
  );
  if (r.status !== 0) {
    return { ok: false, error: 'ffprobe 解析失败: ' + safeSlice(r.stderr, 400) };
  }
  let data;
  try {
    data = JSON.parse(r.stdout || '{}');
  } catch (e) {
    return { ok: false, error: 'ffprobe 输出解析失败: ' + e.message };
  }
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find((s) => s && s.codec_type === 'video' && s.width && s.height);
  if (!video) return { ok: false, error: '未检测到视频流' };
  const hasAudio = streams.some((s) => s && s.codec_type === 'audio');
  return {
    ok: true,
    width: Number(video.width),
    height: Number(video.height),
    duration: Number(data.format && data.format.duration) || null,
    hasAudio,
    videoCodec: video.codec_name || '',
  };
}

async function runFfmpeg(args, dir) {
  const errFile = path.join(dir, '.vg-ffmpeg-' + randomUUID() + '.err');
  const fd = fs.openSync(errFile, 'w');
  try {
    const result = await new Promise(resolve => {
      let settled = false;
      const child = spawn(getFfmpegPath(), ['-v','error',...args], {windowsHide:true, stdio:['ignore','ignore',fd]});
      const finish = result => {if(settled)return;settled=true;clearTimeout(timer);resolve(result);};
      const timer = setTimeout(()=>{child.kill('SIGKILL');},600000);
      child.on('error',error=>finish({status:-1,error}));
      child.on('close',code=>finish({status:code}));
    });
    const stderr = fs.readFileSync(errFile,'utf8').slice(-32768);
    return {...result, stderr:stderr || result.error?.message || '转码未完成'};
  } finally {fs.closeSync(fd); removeQuiet(errFile);}
}

function buildDerivedAbs(absPath, suffix) {
  const ext = path.extname(absPath) || '.mp4';
  return absPath.slice(0, absPath.length - ext.length) + suffix + ext;
}

function buildDerivedRel(relPath, suffix) {
  const norm = String(relPath).replace(/\\/g, '/');
  const ext = path.extname(norm) || '.mp4';
  return norm.slice(0, norm.length - ext.length) + suffix + ext;
}

/**
 * 将 source 缩放/补边到 target，输出到 targetAbs。音轨优先 copy，失败回退 aac。
 * 不使用 -an，源有音轨时必须保留。
 */
async function renderScaledVideo(sourceAbs, targetAbs, targetW, targetH, log, videoGenId) {
  const vf =
    `scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,` +
    `pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black`;
  const base = [
    '-y',
    '-i', sourceAbs,
    '-vf', vf,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-map', '0:v:0',
    '-map', '0:a?',
  ];
  removeQuiet(targetAbs);
  const dir = path.dirname(targetAbs);
  let r = await runFfmpeg([...base, '-c:a', 'copy', targetAbs], dir);
  if (r.status !== 0) {
    if (log) log.warn('[视频] 2K 派生音轨 copy 失败，回退 aac', { videoGenId, stderr: safeSlice(r.stderr, 300) });
    removeQuiet(targetAbs);
    r = await runFfmpeg([...base, '-c:a', 'aac', '-b:a', '192k', targetAbs], dir);
  }
  if (r.status !== 0) {
    removeQuiet(targetAbs);
    return { ok: false, error: 'ffmpeg 缩放失败: ' + safeSlice(r.stderr, 500) };
  }
  return { ok: true };
}

/**
 * 下载完成后按 resolution 处理成片。
 * @param {object} input
 * @param {string} input.storagePath 本地存储根
 * @param {string} input.localPath 相对 storage 的原始下载路径
 * @param {string} input.resolution 480p/720p/1080p/2k/4k
 * @param {string} input.aspectRatio
 * @returns {{ok:true, local_path:string, original_local_path:string|null,
 *   source_resolution:string|null, width:number|null, height:number|null,
 *   has_audio:boolean, derived:boolean} | {ok:false, error:string}}
 */
async function finalizeVideoOutput(input = {}) {
  const rel = String(input.localPath || '').replace(/\\/g, '/');
  if (!rel) return { ok: false, error: '成片下载失败：本地文件路径为空' };
  const abs = path.isAbsolute(rel) ? rel : path.join(input.storagePath, rel);
  if (!fs.existsSync(abs)) return { ok: false, error: '成片下载失败：本地文件不存在' };

  const probe = probeVideo(abs);
  if (!probe.ok) return { ok: false, error: '成片校验失败：' + probe.error };

  const res = policy.normalizeVideoResolution(input.resolution);
  if (!policy.isHighTierResolution(res)) {
    // 显式低档：保留原下载文件，不升采样、不转码
    return {
      ok: true,
      local_path: rel,
      original_local_path: rel,
      source_resolution: null,
      width: probe.width,
      height: probe.height,
      has_audio: probe.hasAudio,
      derived: false,
    };
  }

  const expected4k = policy.expected4kDimensions(input.aspectRatio);
  if (!expected4k) {
    return { ok: false, error: `高档分辨率不支持的画幅比例：${input.aspectRatio || '未指定'}` };
  }
  if (probe.width !== expected4k.w || probe.height !== expected4k.h) {
    return {
      ok: false,
      error: `高档成片尺寸校验失败：实际 ${probe.width}x${probe.height}，期望 ${expected4k.w}x${expected4k.h}`,
    };
  }

  if (res === '4k') {
    // 原生 4K：不转码，原文件字节保持不变
    return {
      ok: true,
      local_path: rel,
      original_local_path: rel,
      source_resolution: '4k',
      width: probe.width,
      height: probe.height,
      has_audio: probe.hasAudio,
      derived: false,
    };
  }

  // 2k：独立派生文件，原片永不覆盖/删除
  const dims = policy.expected2kDimensions(input.aspectRatio, probe.width, probe.height);
  if (!dims) return { ok: false, error: '2K 目标尺寸计算失败' };
  const derivedAbs = buildDerivedAbs(abs, '.2k');
  const derivedRel = buildDerivedRel(rel, '.2k');
  const rendered = await renderScaledVideo(abs, derivedAbs, dims.w, dims.h, input.log, input.videoGenId);
  if (!rendered.ok) return { ok: false, error: rendered.error };

  const outProbe = probeVideo(derivedAbs);
  if (!outProbe.ok) {
    removeQuiet(derivedAbs);
    return { ok: false, error: '2K 派生文件校验失败：' + outProbe.error };
  }
  if (outProbe.width !== dims.w || outProbe.height !== dims.h) {
    removeQuiet(derivedAbs);
    return {
      ok: false,
      error: `2K 派生尺寸校验失败：实际 ${outProbe.width}x${outProbe.height}，期望 ${dims.w}x${dims.h}`,
    };
  }
  if (probe.hasAudio && !outProbe.hasAudio) {
    removeQuiet(derivedAbs);
    return { ok: false, error: '2K 派生文件丢失音轨' };
  }
  return {
    ok: true,
    local_path: derivedRel,
    original_local_path: rel,
    source_resolution: '4k',
    width: outProbe.width,
    height: outProbe.height,
    has_audio: outProbe.hasAudio || probe.hasAudio,
    derived: true,
  };
}

module.exports = {
  probeVideo,
  renderScaledVideo,
  finalizeVideoOutput,
};
