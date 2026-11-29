'use strict';

/**
 * mediaToolsDelivery
 *
 * CPU-only, dependency-free post-processing helpers for generated media.
 * All external processes are spawned with `shell: false` and fixed argument
 * arrays. Nothing here performs network access.
 *
 * Public API:
 *   probeMedia(inputPath, { cfg, ...deps }) -> metadata
 *   prepareVideo({ inputPath, cfg, options, ...deps }) -> delivery result
 *   prepareAudio({ inputPath, cfg, options, ...deps }) -> delivery result
 */

const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULTS = Object.freeze({
  probeTimeoutMs: 30 * 1000,
  transcodeTimeoutMs: 10 * 60 * 1000,
  maxProbeBytes: 4 * 1024 * 1024,
  maxTranscodeBytes: 64 * 1024 * 1024,
  maxInputBytes: 512 * 1024 * 1024,
  maxOutputBytes: 512 * 1024 * 1024,
});

const MIME = Object.freeze({
  mp4: 'video/mp4',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
});

const VIDEO_CODEC = 'h264';
const VIDEO_FPS = 30;

function deliveryError(code, message, status) {
  const err = new Error(message);
  err.name = 'MediaToolError';
  err.code = code;
  err.status = typeof status === 'number' ? status : 422;
  err.expose = true;
  return err;
}

function processingFailed() {
  return deliveryError('media_processing_failed', 'media processing failed', 422);
}

function toolUnavailable() {
  return deliveryError('media_tool_unavailable', 'media processing tool is unavailable', 503);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof num === 'number' && Number.isFinite(num) ? num : null;
}

function positiveInt(value) {
  const num = finiteNumber(value);
  return num !== null && Number.isInteger(num) && num > 0 ? num : null;
}

/**
 * Spawn one process with bounded stdout/stderr, bounded wall time, no shell.
 * Resolves with a result object; never rejects for non-zero exit.
 */
function runProcess(options) {
  const {
    file,
    args,
    timeoutMs = DEFAULTS.probeTimeoutMs,
    maxOutputBytes = DEFAULTS.maxProbeBytes,
    spawnImpl = spawn,
    cwd,
  } = options || {};

  return new Promise((resolve) => {
    if (!isNonEmptyString(file) || !Array.isArray(args)) {
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, overflow: false, spawnFailed: true, durationMs: 0 });
      return;
    }

    const startedAt = Date.now();
    let child;
    try {
      child = spawnImpl(file, args, {
        shell: false,
        windowsHide: true,
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, overflow: false, spawnFailed: true, durationMs: Date.now() - startedAt });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outSize = 0;
    let errSize = 0;
    let settled = false;
    let timedOut = false;
    let overflow = false;

    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const stream of [child.stdout, child.stderr]) {
        if (stream && typeof stream.destroy === 'function') {
          try { stream.destroy(); } catch { /* ignore */ }
        }
      }
      resolve(result);
    };

    const kill = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      settle({ code: null, stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks), timedOut: true, overflow, spawnFailed: false, durationMs: Date.now() - startedAt });
    }, Math.max(1000, Number(timeoutMs) || DEFAULTS.probeTimeoutMs));
    if (timer && typeof timer.unref === 'function') timer.unref();

    const onData = (chunk, isStdout) => {
      if (settled || overflow) return;
      const size = chunk.length;
      if (isStdout) {
        outSize += size;
        if (outSize > maxOutputBytes) {
          overflow = true;
          kill();
          settle({ code: null, stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks), timedOut, overflow: true, spawnFailed: false, durationMs: Date.now() - startedAt });
          return;
        }
        outChunks.push(chunk);
      } else {
        errSize += size;
        if (errSize <= 256 * 1024) errChunks.push(chunk);
      }
    };

    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => onData(Buffer.from(chunk), true));
      child.stdout.on('error', () => { /* ignore */ });
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => onData(Buffer.from(chunk), false));
      child.stderr.on('error', () => { /* ignore */ });
    }
    child.on('error', () => {
      settle({ code: null, stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks), timedOut, overflow: false, spawnFailed: true, durationMs: Date.now() - startedAt });
    });
    child.on('close', (code) => {
      settle({
        code: typeof code === 'number' ? code : null,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks),
        timedOut,
        overflow,
        spawnFailed: false,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

function parseFraction(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('/');
  if (parts.length !== 2) return null;
  const num = Number(parts[0]);
  const den = Number(parts[1]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return Math.round((num / den) * 1000) / 1000;
}

function inferBitDepth(stream) {
  if (!stream || typeof stream !== 'object') return null;
  const raw = positiveInt(stream.bits_per_raw_sample);
  if (raw !== null) return raw;
  const sample = positiveInt(stream.bits_per_sample);
  if (sample !== null) return sample;
  const codec = typeof stream.codec_name === 'string' ? stream.codec_name : '';
  const match = /^pcm_([usf])(8|16|24|32)/.exec(codec);
  if (match) return Number(match[2]);
  return null;
}

/**
 * Parse the JSON emitted by ffprobe. The returned object is path-free and
 * suitable for safe projection/logging.
 */
function parseProbeJson(raw) {
  let doc;
  try {
    doc = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw));
  } catch {
    throw processingFailed();
  }
  if (!isPlainObject(doc)) throw processingFailed();

  const streams = Array.isArray(doc.streams) ? doc.streams.filter(isPlainObject) : [];
  const format = isPlainObject(doc.format) ? doc.format : {};
  const video = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1)) || streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');

  const videoDuration = video ? finiteNumber(video.duration) : null;
  const audioDuration = audio ? finiteNumber(audio.duration) : null;
  const duration = finiteNumber(format.duration) ?? videoDuration ?? audioDuration;

  return {
    format: typeof format.format_name === 'string' ? format.format_name : null,
    duration,
    size: finiteNumber(format.size),
    bitRate: finiteNumber(format.bit_rate),
    hasVideo: !!video,
    hasAudio: !!audio,
    videoCodec: video && typeof video.codec_name === 'string' ? video.codec_name : null,
    pixelFormat: video && typeof video.pix_fmt === 'string' ? video.pix_fmt : null,
    width: video ? positiveInt(video.width) : null,
    height: video ? positiveInt(video.height) : null,
    fps: video ? (parseFraction(video.avg_frame_rate) ?? parseFraction(video.r_frame_rate)) : null,
    videoDuration,
    audioCodec: audio && typeof audio.codec_name === 'string' ? audio.codec_name : null,
    sampleRate: audio ? positiveInt(audio.sample_rate) : null,
    channels: audio ? positiveInt(audio.channels) : null,
    bitDepth: audio ? inferBitDepth(audio) : null,
    audioDuration,
  };
}

async function probeMedia(inputPath, options) {
  const opts = options || {};
  if (!isNonEmptyString(inputPath) || !path.isAbsolute(inputPath)) {
    throw deliveryError('invalid_input', 'invalid media input', 400);
  }
  const cfg = isPlainObject(opts.cfg) ? opts.cfg : {};
  const ffprobePath = isNonEmptyString(opts.ffprobePath) ? opts.ffprobePath : (isNonEmptyString(cfg.ffprobePath) ? cfg.ffprobePath : 'ffprobe');
  const spawnImpl = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const timeoutMs = finiteNumber(opts.timeoutMs) ?? finiteNumber(cfg.probeTimeoutMs) ?? DEFAULTS.probeTimeoutMs;
  const maxOutputBytes = finiteNumber(opts.maxOutputBytes) ?? DEFAULTS.maxProbeBytes;

  const result = await runProcess({
    file: ffprobePath,
    args: ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-print_format', 'json', '-show_format', '-show_streams', '-i', inputPath],
    timeoutMs,
    maxOutputBytes,
    spawnImpl,
    cwd: opts.cwd,
  });

  if (result.spawnFailed) throw toolUnavailable();
  if (result.timedOut) throw deliveryError('media_probe_timeout', 'media probe timed out', 504);
  if (result.overflow) throw deliveryError('media_probe_failed', 'media probe failed', 422);
  if (result.code !== 0) throw deliveryError('media_probe_failed', 'media probe failed', 422);

  return parseProbeJson(result.stdout);
}

function buildVideoArgs(params) {
  const { inputPath, outputPath, targetWidth, targetHeight, pixFmt = 'yuv420p', duration, fit = 'stretch' } = params || {};
  const args = [
    '-hide_banner', '-nostdin', '-y',
    '-protocol_whitelist', 'file,pipe', '-i', inputPath,
    '-map', '0:v:0',
    '-map', '0:a?',
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', '20',
    '-pix_fmt', pixFmt,
  ];
  if (targetWidth && targetHeight) {
    const filter = fit === 'contain'
      ? `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`
      : fit === 'crop'
        ? `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=increase:force_divisible_by=2:flags=lanczos,crop=${targetWidth}:${targetHeight},setsar=1`
        : `scale=${targetWidth}:${targetHeight}:flags=lanczos`;
    args.push('-vf', filter);
  }
  if (duration !== undefined) args.push('-t', String(duration));
  args.push(
    '-r', String(VIDEO_FPS),
    '-fps_mode', 'cfr',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-movflags', '+faststart',
    '-max_muxing_queue_size', '1024',
    '-fs', '536870912',
    outputPath,
  );
  return args;
}

function buildAudioArgs(params) {
  const { inputPath, outputPath, format, sampleRate, bitDepth, channels, duration } = params || {};
  const codec = params.codec || (format === 'wav' ? 'pcm' : 'mp3');
  const args = ['-hide_banner', '-nostdin', '-y', '-protocol_whitelist', 'file,pipe', '-i', inputPath, '-vn', '-map', '0:a:0'];
  if (codec === 'pcm') {
    args.push('-c:a', bitDepth === 16 ? 'pcm_s16le' : 'pcm_s24le');
  } else if (codec === 'mp2') {
    args.push('-c:a', 'mp2', '-b:a', '384k');
  } else {
    args.push('-c:a', 'libmp3lame', '-b:a', '128k');
  }
  if (duration !== undefined) args.push('-af', `apad,atrim=duration=${duration}`, '-t', String(duration));
  args.push('-ar', String(sampleRate), '-ac', String(channels), '-f', format, '-fs', '536870912', outputPath);
  return args;
}

async function makeTempDir(cfg) {
  const root = isPlainObject(cfg) && isNonEmptyString(cfg.mediaToolsRoot) && path.isAbsolute(cfg.mediaToolsRoot)
    ? path.join(cfg.mediaToolsRoot, 'tmp')
    : os.tmpdir();
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await fsp.mkdtemp(path.join(root, 'delivery-'));
  try { await fsp.chmod(dir, 0o700); } catch { /* best effort on platforms without chmod */ }
  return dir;
}

async function removeDir(dir) {
  if (!dir) return;
  try { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore cleanup failure */ }
}

async function readBoundedFile(filePath, maxBytes) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    throw deliveryError('invalid_input', 'invalid media input', 400);
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
    throw deliveryError('invalid_input', 'invalid media input', 400);
  }
  try {
    return await fsp.readFile(filePath);
  } catch {
    throw deliveryError('invalid_input', 'invalid media input', 400);
  }
}

function evenDimension(value, name, allowOdd = false) {
  if (!Number.isInteger(value) || value < 2 || value > 8192) {
    throw deliveryError('invalid_target_dimensions', 'invalid target dimensions', 400);
  }
  if (value % 2 !== 0 && !allowOdd) {
    throw deliveryError('even_dimensions_required', 'target dimensions must be even', 422);
  }
  return value;
}

function ensureFfmpegResult(result) {
  if (result.spawnFailed) throw toolUnavailable();
  if (result.timedOut) throw deliveryError('media_transcode_timeout', 'media processing timed out', 504);
  if (result.overflow) throw processingFailed();
  if (result.code !== 0) throw processingFailed();
}

async function prepareVideo(params) {
  const opts = params || {};
  const { inputPath, options } = opts;
  const cfg = isPlainObject(opts.cfg) ? opts.cfg : {};
  const settings = isPlainObject(options) ? options : {};
  const deps = opts;

  if (!isNonEmptyString(inputPath) || !path.isAbsolute(inputPath)) {
    throw deliveryError('invalid_input', 'invalid media input', 400);
  }

  const requestedFps = settings.fps === undefined ? VIDEO_FPS : settings.fps;
  if (requestedFps !== VIDEO_FPS) {
    throw deliveryError('unsupported_fps', 'only 30 fps delivery is supported', 400);
  }
  const duration = settings.duration;
  const fit = settings.fit === undefined ? 'stretch' : settings.fit;
  if (!['stretch', 'contain', 'crop'].includes(fit)) {
    throw deliveryError('invalid_fit', 'invalid video fit', 400);
  }
  if (duration !== undefined && (!Number.isFinite(duration) || duration <= 0 || duration > 120)) {
    throw deliveryError('invalid_duration', 'invalid video delivery duration', 400);
  }

  const source = await probeMedia(inputPath, { cfg, ...deps });
  if (!source.hasVideo) throw deliveryError('invalid_input', 'invalid media input', 400);
  const sourceVideoDuration = source.videoDuration ?? source.duration;
  if (duration !== undefined && (!Number.isFinite(sourceVideoDuration) || sourceVideoDuration < duration - (1 / VIDEO_FPS + 0.005))) {
    throw deliveryError('source_duration_too_short', '原视频短于目标时长，已保留原片；未补造画面', 422);
  }

  let targetWidth = null;
  let targetHeight = null;
  if (settings.matchInputSize || settings.targetWidth !== undefined || settings.targetHeight !== undefined) {
    targetWidth = settings.targetWidth === undefined ? source.width : Number(settings.targetWidth);
    targetHeight = settings.targetHeight === undefined ? source.height : Number(settings.targetHeight);
    targetWidth = evenDimension(targetWidth, 'width', settings.matchInputSize === true);
    targetHeight = evenDimension(targetHeight, 'height', settings.matchInputSize === true);
  }
  const pixFmt = settings.matchInputSize === true && (targetWidth % 2 || targetHeight % 2) ? 'yuv444p' : 'yuv420p';

  const ffmpegPath = isNonEmptyString(deps.ffmpegPath) ? deps.ffmpegPath : (isNonEmptyString(cfg.ffmpegPath) ? cfg.ffmpegPath : 'ffmpeg');
  const spawnImpl = typeof deps.spawn === 'function' ? deps.spawn : spawn;
  const timeoutMs = finiteNumber(deps.timeoutMs) ?? finiteNumber(cfg.transcodeTimeoutMs) ?? DEFAULTS.transcodeTimeoutMs;
  const maxOutputBytes = finiteNumber(deps.maxOutputBytes) ?? DEFAULTS.maxTranscodeBytes;

  const tempDir = await makeTempDir(cfg);
  try {
    const outputPath = path.join(tempDir, 'output.mp4');
    const result = await runProcess({
      file: ffmpegPath,
      args: buildVideoArgs({ inputPath, outputPath, targetWidth, targetHeight, pixFmt, duration, fit }),
      timeoutMs,
      maxOutputBytes: 8 * 1024 * 1024,
      spawnImpl,
      cwd: tempDir,
    });
    ensureFfmpegResult(result);

    const metadata = await probeMedia(outputPath, { cfg, ...deps });

    if (!metadata.hasVideo || metadata.videoCodec !== VIDEO_CODEC) throw processingFailed();
    if (pixFmt === 'yuv444p' && metadata.pixelFormat !== 'yuv444p') throw processingFailed();
    if (targetWidth && targetHeight && (metadata.width !== targetWidth || metadata.height !== targetHeight)) throw processingFailed();
    if (metadata.fps === null || Math.abs(metadata.fps - VIDEO_FPS) > 0.05) throw processingFailed();
    if (settings.duration !== undefined && (!Number.isFinite(settings.duration) || !Number.isFinite(metadata.duration) || Math.abs(metadata.duration - settings.duration) > 1 / VIDEO_FPS + 0.005)) throw processingFailed();
    if (source.hasAudio) {
      if (!metadata.hasAudio || metadata.audioCodec !== 'aac') throw processingFailed();
    } else if (metadata.hasAudio) {
      throw processingFailed();
    }

    const buffer = await readBoundedFile(outputPath, DEFAULTS.maxOutputBytes);
    const notes = [];
    if (!source.hasAudio) notes.push('missing_audio');
    if (pixFmt === 'yuv444p') notes.push('h264_yuv444p_browser_compatibility');
    if (duration !== undefined) notes.push('duration_trim_postprocess');

    const sourceConformant = source.videoCodec === VIDEO_CODEC
      && source.fps !== null && Math.abs(source.fps - VIDEO_FPS) <= 0.05
      && (targetWidth ? source.width === targetWidth && source.height === targetHeight : true);

    const applied = {
      container: 'mp4',
      videoCodec: metadata.videoCodec,
      pixelFormat: metadata.pixelFormat,
      width: metadata.width,
      height: metadata.height,
      fps: metadata.fps,
      duration: metadata.duration,
      audioCodec: metadata.hasAudio ? metadata.audioCodec : null,
      sampleRate: metadata.hasAudio ? metadata.sampleRate : null,
      channels: metadata.hasAudio ? metadata.channels : null,
      bitDepth: metadata.hasAudio ? metadata.bitDepth : null,
    };

    const processing = {
      operation: 'video',
      status: 'ok',
      desired: {
        container: 'mp4',
        videoCodec: VIDEO_CODEC,
        pixFmt,
        fps: VIDEO_FPS,
        ...(duration === undefined ? {} : { duration }),
        width: targetWidth,
        height: targetHeight,
        audio: 'aac',
      },
      applied,
      source: {
        videoCodec: source.videoCodec,
        width: source.width,
        height: source.height,
        fps: source.fps,
        hasAudio: source.hasAudio,
        audioCodec: source.audioCodec,
        duration: source.duration,
      },
      sourceConformant,
      notes,
    };

    return {
      buffer,
      mime: MIME.mp4,
      name: 'video.mp4',
      metadata,
      processing,
    };
  } finally {
    await removeDir(tempDir);
  }
}

async function prepareAudio(params) {
  const opts = params || {};
  const { inputPath, options } = opts;
  const cfg = isPlainObject(opts.cfg) ? opts.cfg : {};
  const settings = isPlainObject(options) ? options : {};
  const deps = opts;
  const duration = settings.duration;
  if (duration !== undefined && (!Number.isFinite(duration) || duration < 0.5 || duration > 120)) throw deliveryError('invalid_duration', 'invalid audio duration', 400);

  if (!isNonEmptyString(inputPath) || !path.isAbsolute(inputPath)) {
    throw deliveryError('invalid_input', 'invalid media input', 400);
  }

  const format = settings.format === undefined ? 'wav' : settings.format;
  if (format !== 'wav' && format !== 'mp3') {
    throw deliveryError('unsupported_format', 'unsupported audio format', 400);
  }
  const codec = settings.codec === undefined ? (format === 'wav' ? 'pcm' : 'mp3') : settings.codec;
  if (!((format === 'wav' && (codec === 'pcm' || codec === 'mp2')) ||
        (format === 'mp3' && codec === 'mp3'))) {
    throw deliveryError('unsupported_codec_container', 'unsupported audio codec/container combination', 400);
  }

  const sampleRate = settings.sampleRate === undefined ? 48000 : Number(settings.sampleRate);
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
    throw deliveryError('invalid_sample_rate', 'invalid sample rate', 400);
  }
  if (codec === 'mp2' && ![32000,44100,48000].includes(sampleRate)) {
    throw deliveryError('invalid_sample_rate', 'MP2 sample rate must be 32, 44.1 or 48 kHz', 400);
  }

  const channels = settings.channels === undefined ? 1 : Number(settings.channels);
  if (channels !== 1 && channels !== 2) {
    throw deliveryError('invalid_channel', 'invalid audio channel layout', 400);
  }

  let bitDepth;
  if (codec === 'pcm') {
    bitDepth = settings.bitDepth === undefined ? 24 : Number(settings.bitDepth);
    if (bitDepth !== 16 && bitDepth !== 24) {
      throw deliveryError('invalid_bit_depth', 'invalid audio bit depth', 400);
    }
  } else {
    if (settings.bitDepth !== undefined) {
      throw deliveryError('bit_depth_not_applicable', 'bit depth is not applicable to compressed audio', 400);
    }
    bitDepth = null;
  }

  const source = await probeMedia(inputPath, { cfg, ...deps });
  if (!source.hasAudio) throw deliveryError('invalid_input', 'invalid media input', 400);

  const ffmpegPath = isNonEmptyString(deps.ffmpegPath) ? deps.ffmpegPath : (isNonEmptyString(cfg.ffmpegPath) ? cfg.ffmpegPath : 'ffmpeg');
  const spawnImpl = typeof deps.spawn === 'function' ? deps.spawn : spawn;
  const timeoutMs = finiteNumber(deps.timeoutMs) ?? finiteNumber(cfg.transcodeTimeoutMs) ?? DEFAULTS.transcodeTimeoutMs;
  const maxOutputBytes = finiteNumber(deps.maxOutputBytes) ?? DEFAULTS.maxTranscodeBytes;

  const tempDir = await makeTempDir(cfg);
  try {
    const outputPath = path.join(tempDir, format === 'wav' ? 'output.wav' : 'output.mp3');
    const result = await runProcess({
      file: ffmpegPath,
      args: buildAudioArgs({ inputPath, outputPath, format, codec, sampleRate, bitDepth, channels, duration }),
      timeoutMs,
      maxOutputBytes: 4 * 1024 * 1024,
      spawnImpl,
      cwd: tempDir,
    });
    ensureFfmpegResult(result);

    const metadata = await probeMedia(outputPath, { cfg, ...deps });
    if (!metadata.hasAudio) throw processingFailed();
    if (metadata.sampleRate !== sampleRate) throw processingFailed();
    if (metadata.channels !== channels) throw processingFailed();
    if (codec === 'pcm' && metadata.bitDepth !== bitDepth) throw processingFailed();
    if (codec === 'mp2' && metadata.audioCodec !== 'mp2') throw processingFailed();
    if (codec === 'mp3' && metadata.audioCodec !== 'mp3') throw processingFailed();
    if (duration !== undefined && (!Number.isFinite(metadata.duration) || Math.abs(metadata.duration - duration) > 0.05)) throw processingFailed();

    const buffer = await readBoundedFile(outputPath, DEFAULTS.maxOutputBytes);
    const notes = [];
    if (codec !== 'pcm') notes.push('bit_depth_not_applicable');
    if (codec === 'mp2') notes.push('mp2_frame_aligned_duration');
    if (duration !== undefined) notes.push('duration_trim_pad_postprocess');

    const processing = {
      operation: 'audio',
      status: 'ok',
      desired: { format, codec, sampleRate, bitDepth, channels, ...(duration === undefined ? {} : { duration }) },
      applied: {
        format,
        codec: metadata.audioCodec,
        sampleRate: metadata.sampleRate,
        channels: metadata.channels,
        bitDepth: metadata.bitDepth,
        duration: metadata.duration,
      },
      source: {
        audioCodec: source.audioCodec,
        sampleRate: source.sampleRate,
        channels: source.channels,
        bitDepth: source.bitDepth,
        duration: source.duration,
      },
      sourceConformant: source.sampleRate === sampleRate && source.channels === channels &&
        source.audioCodec === (codec === 'pcm' ? `pcm_s${bitDepth}le` : codec),
      notes,
    };

    return {
      buffer,
      mime: format === 'wav' ? MIME.wav : MIME.mp3,
      name: format === 'wav' ? 'audio.wav' : 'audio.mp3',
      metadata,
      processing,
    };
  } finally {
    await removeDir(tempDir);
  }
}

module.exports = {
  probeMedia,
  prepareVideo,
  prepareAudio,
  _internals: {
    DEFAULTS,
    MIME,
    runProcess,
    parseProbeJson,
    parseFraction,
    inferBitDepth,
    buildVideoArgs,
    buildAudioArgs,
    makeTempDir,
    deliveryError,
  },
};
