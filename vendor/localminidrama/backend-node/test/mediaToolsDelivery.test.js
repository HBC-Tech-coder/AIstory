'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { probeMedia, prepareVideo, prepareAudio, _internals } = require('../src/services/mediaToolsDelivery');

const TMP_ROOT = path.join(__dirname, '.tmp-delivery');
let counter = 0;

test('explicit 10 second delivery trims a 10.08 second source and verifies output duration', async () => {
  const cfg=await freshCfg();const inputPath=await inputFile(cfg,'long.mp4');
  const source=videoDoc({hasAudio:true}); source.format.duration='10.08'; source.streams.forEach(s=>s.duration='10.08');
  const output=videoDoc({hasAudio:true}); output.format.duration='10'; output.streams.forEach(s=>s.duration='10');
  const spawn=fakeSpawn({probes:[source,output]});
  const result=await prepareVideo({inputPath,cfg,options:{fps:30,duration:10},spawn});
  const args=spawn.ffmpegCalls()[0].args;assert.equal(args[args.indexOf('-t')+1],'10');
  assert.equal(result.metadata.duration,10);assert.ok(result.processing.notes.includes('duration_trim_postprocess'));
  assert.equal((await fsp.readFile(inputPath)).toString(),'source-media');
  const noTrimArgs=_internals.buildVideoArgs({inputPath,outputPath:path.join(cfg.mediaToolsRoot,'out.mp4')});assert.equal(noTrimArgs.includes('-t'),false);
});
test('explicit video fit keeps aspect by padding or cropping and never stretches', () => {
  const base = { inputPath: 'C:/fixture/source.mp4', outputPath: 'C:/fixture/delivery.mp4',
    targetWidth: 1080, targetHeight: 720 };
  const contain = _internals.buildVideoArgs({ ...base, fit: 'contain' });
  const crop = _internals.buildVideoArgs({ ...base, fit: 'crop' });
  assert.match(contain[contain.indexOf('-vf') + 1], /force_original_aspect_ratio=decrease.*pad=1080:720/);
  assert.match(crop[crop.indexOf('-vf') + 1], /force_original_aspect_ratio=increase.*crop=1080:720/);
  assert.match(contain[contain.indexOf('-vf') + 1], /setsar=1$/);
  assert.match(crop[crop.indexOf('-vf') + 1], /setsar=1$/);
  assert.equal(contain.includes('-t'), false);
  assert.equal(crop.includes('-t'), false);
});
test('short source does not fabricate frames to fill requested duration', async()=>{
 const cfg=await freshCfg();const inputPath=await inputFile(cfg,'short.mp4');const spawn=fakeSpawn({probes:[videoDoc({})]});
 await assert.rejects(prepareVideo({inputPath,cfg,options:{duration:10,fps:30},spawn}),e=>e.code==='source_duration_too_short');
 assert.equal(spawn.ffmpegCalls().length,0);
});

after(async () => {
  await fsp.rm(TMP_ROOT, { recursive: true, force: true });
});

async function freshCfg() {
  await fsp.mkdir(TMP_ROOT, { recursive: true });
  const root = await fsp.mkdtemp(path.join(TMP_ROOT, 'case-'));
  return { mediaToolsRoot: root };
}

async function inputFile(cfg, name, contents) {
  const dir = await fsp.mkdtemp(path.join(cfg.mediaToolsRoot, 'in-'));
  const file = path.join(dir, name);
  await fsp.writeFile(file, contents === undefined ? Buffer.from('source-media') : contents);
  return file;
}

function videoDoc(options) {
  const opts = options || {};
  const streams = [];
  if (opts.hasVideo !== false) {
    streams.push({
      codec_type: 'video',
      codec_name: opts.videoCodec || 'h264',
      width: opts.width || 1280,
      height: opts.height || 720,
      avg_frame_rate: opts.fps || '30/1',
      r_frame_rate: opts.fps || '30/1',
      duration: '5.000000',
    });
  }
  if (opts.hasAudio) {
    streams.push({
      codec_type: 'audio',
      codec_name: opts.audioCodec || 'aac',
      sample_rate: String(opts.sampleRate || 48000),
      channels: opts.channels || 2,
      bits_per_raw_sample: String(opts.bitDepth || 16),
      duration: '5.000000',
    });
  }
  return {
    format: { format_name: opts.format || 'mov,mp4,m4a,3gp,3g2,mj2', duration: '5.000000', size: '1024' },
    streams,
  };
}

function audioDoc(options) {
  const opts = options || {};
  return {
    format: { format_name: opts.format || 'wav', duration: '2.000000' },
    streams: [{
      codec_type: 'audio',
      codec_name: opts.codec || 'pcm_s24le',
      sample_rate: String(opts.sampleRate || 48000),
      channels: opts.channels || 1,
      bits_per_raw_sample: String(opts.bitDepth || 24),
      duration: '2.000000',
    }],
  };
}

function fakeSpawn(options) {
  const opts = options || {};
  const probes = (opts.probes || []).slice();
  const calls = [];
  let ffmpegCount = 0;

  const spawn = (file, args, spawnOptions) => {
    calls.push({ file, args, options: spawnOptions, index: ++counter });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};

    setImmediate(() => {
      try {
        if (/ffprobe/i.test(file)) {
          const doc = probes.length > 1 ? probes.shift() : probes[0];
          child.stdout.end(JSON.stringify(doc || {}));
          child.emit('close', 0);
          return;
        }
        ffmpegCount += 1;
        if (opts.ffmpegError) {
          child.stderr.end(opts.ffmpegError);
          child.emit('close', 1);
          return;
        }
        const outputPath = args[args.length - 1];
        if (outputPath && path.isAbsolute(outputPath)) {
          fs.writeFileSync(outputPath, Buffer.from('processed-media-bytes'));
        }
        child.stdout.end('');
        child.emit('close', 0);
      } catch (err) {
        child.emit('error', err);
      }
    });
    return child;
  };
  spawn.calls = calls;
  spawn.ffmpegCalls = () => calls.filter((call) => !/ffprobe/i.test(call.file));
  return spawn;
}

test('probeMedia returns structured, path-free metadata', async () => {
  const spawn = fakeSpawn({ probes: [videoDoc({ hasAudio: true, width: 1920, height: 1080, fps: '30000/1001' })] });
  const metadata = await probeMedia(path.join(TMP_ROOT, 'any.mp4'), { cfg: {}, spawn });

  assert.equal(metadata.hasVideo, true);
  assert.equal(metadata.hasAudio, true);
  assert.equal(metadata.videoCodec, 'h264');
  assert.equal(metadata.width, 1920);
  assert.equal(metadata.height, 1080);
  assert.ok(Math.abs(metadata.fps - 29.97) < 0.02);
  assert.equal(metadata.audioCodec, 'aac');
  assert.equal(metadata.sampleRate, 48000);
  assert.equal(metadata.channels, 2);
  assert.equal(metadata.bitDepth, 16);
  assert.equal(metadata.duration, 5);
  assert.equal(JSON.stringify(metadata).includes('TMP'), false);
});

test('prepareVideo uses fixed libx264 args, shell:false and verifies the output', async () => {
  const cfg = await freshCfg();
  const inputPath = await inputFile(cfg, 'input.mov');
  const spawn = fakeSpawn({
    probes: [
      videoDoc({ hasAudio: true, width: 1920, height: 1080 }),
      videoDoc({ hasAudio: true, width: 1280, height: 720, fps: '30/1' }),
    ],
  });

  const result = await prepareVideo({
    inputPath,
    cfg,
    options: { matchInputSize: true, targetWidth: 1280, targetHeight: 720, fps: 30 },
    spawn,
  });

  assert.equal(result.mime, 'video/mp4');
  assert.equal(result.name, 'video.mp4');
  assert.ok(result.buffer.length > 0);
  assert.equal(result.processing.applied.videoCodec, 'h264');
  assert.equal(result.processing.applied.width, 1280);
  assert.equal(result.processing.applied.height, 720);
  assert.equal(result.processing.applied.fps, 30);
  assert.equal(result.processing.source.width, 1920);

  const ffmpegCall = spawn.ffmpegCalls()[0];
  assert.ok(ffmpegCall);
  assert.equal(ffmpegCall.options.shell, false);
  assert.equal(ffmpegCall.options.windowsHide, true);
  const args = ffmpegCall.args;
  assert.ok(args.includes('-map'));
  assert.ok(args.includes('0:v:0'));
  assert.ok(args.includes('0:a?'));
  assert.ok(args.includes('libx264'));
  assert.ok(args.includes('yuv420p'));
  assert.ok(args.includes('-movflags'));
  assert.ok(args.includes('+faststart'));
  assert.ok(args.includes('-c:a'));
  assert.ok(args.includes('aac'));
  assert.equal(args.some((arg) => /hwaccel|h264_nvenc|hevc|h265/i.test(arg)), false);
  assert.ok(args.includes('scale=1280:720:flags=lanczos'));
  assert.ok(args.includes('30'));
});

test('prepareVideo reports missing_audio instead of claiming synthesized audio', async () => {
  const cfg = await freshCfg();
  const inputPath = await inputFile(cfg, 'silent.mov');
  const spawn = fakeSpawn({
    probes: [
      videoDoc({ hasAudio: false, width: 640, height: 480 }),
      videoDoc({ hasAudio: false, width: 640, height: 480 }),
    ],
  });

  const result = await prepareVideo({ inputPath, cfg, options: { fps: 30 }, spawn });
  assert.ok(result.processing.notes.includes('missing_audio'));
  assert.equal(result.processing.applied.audioCodec, null);
  assert.equal(result.metadata.hasAudio, false);
});

test('prepareVideo rejects odd target dimensions for yuv420p before running ffmpeg', async () => {
  const cfg = await freshCfg();
  const inputPath = await inputFile(cfg, 'input.mov');
  const spawn = fakeSpawn({ probes: [videoDoc({ hasAudio: false })] });

  await assert.rejects(
    prepareVideo({ inputPath, cfg, options: { matchInputSize: false, targetWidth: 1281, targetHeight: 720 }, spawn }),
    (err) => err.code === 'even_dimensions_required',
  );
  assert.equal(spawn.ffmpegCalls().length, 0);
});

test('prepareVideo rejects unverifiable output (HEVC / wrong fps) and never relabels it', async () => {
  const cfg = await freshCfg();
  const inputPath = await inputFile(cfg, 'input.mov');

  const hevcSpawn = fakeSpawn({
    probes: [
      videoDoc({ hasAudio: false }),
      videoDoc({ hasAudio: false, videoCodec: 'hevc' }),
    ],
  });
  await assert.rejects(
    prepareVideo({ inputPath, cfg, options: { fps: 30 }, spawn: hevcSpawn }),
    (err) => err.code === 'media_processing_failed',
  );

  const slowSpawn = fakeSpawn({
    probes: [
      videoDoc({ hasAudio: false }),
      videoDoc({ hasAudio: false, fps: '25/1' }),
    ],
  });
  await assert.rejects(
    prepareVideo({ inputPath, cfg, options: { fps: 30 }, spawn: slowSpawn }),
    (err) => err.code === 'media_processing_failed',
  );
});

test('prepareVideo rejects unsupported fps before spawning anything', async () => {
  const cfg = await freshCfg();
  const inputPath = await inputFile(cfg, 'input.mov');
  const spawn = fakeSpawn({ probes: [videoDoc({ hasAudio: false })] });

  await assert.rejects(
    prepareVideo({ inputPath, cfg, options: { fps: 60 }, spawn }),
    (err) => err.code === 'unsupported_fps',
  );
  assert.equal(spawn.calls.length, 0);
});

test('prepareVideo redacts ffmpeg stderr and exec errors', async () => {
  const cfg = await freshCfg();
  const inputPath = await inputFile(cfg, 'input.mov');
  const spawn = fakeSpawn({
    probes: [videoDoc({ hasAudio: true })],
    ffmpegError: 'failed C:\\secret\\key.txt sk-secret-token',
  });

  await assert.rejects(
    prepareVideo({ inputPath, cfg, options: { fps: 30 }, spawn }),
    (err) => {
      assert.equal(err.code, 'media_processing_failed');
      assert.equal(err.message, 'media processing failed');
      assert.equal(err.message.includes('secret'), false);
      assert.equal(err.message.includes('C:'), false);
      return true;
    },
  );
});

test('prepareAudio converts to explicit pcm_s24le 48000 mono WAV and reports measured output', async () => {
  const cfg = await freshCfg();
  const inputPath = await inputFile(cfg, 'speech.mp3', Buffer.from('mp3-data'));
  const spawn = fakeSpawn({
    probes: [
      audioDoc({ codec: 'mp3', sampleRate: 32000, channels: 1, bitDepth: 16, format: 'mp3' }),
      audioDoc({ codec: 'pcm_s24le', sampleRate: 48000, channels: 1, bitDepth: 24, format: 'wav' }),
    ],
  });

  const result = await prepareAudio({
    inputPath,
    cfg,
    options: { format: 'wav', sampleRate: 48000, bitDepth: 24, channels: 1 },
    spawn,
  });

  assert.equal(result.mime, 'audio/wav');
  assert.equal(result.name, 'audio.wav');
  assert.equal(result.processing.applied.sampleRate, 48000);
  assert.equal(result.processing.applied.bitDepth, 24);
  assert.equal(result.processing.applied.channels, 1);

  const args = spawn.ffmpegCalls()[0].args;
  assert.ok(args.includes('pcm_s24le'));
  assert.ok(args.includes('-ar'));
  assert.ok(args.includes('48000'));
  assert.ok(args.includes('-ac'));
  assert.ok(args.includes('1'));
  assert.ok(args.includes('-f'));
  assert.ok(args.includes('wav'));
});

test('prepareAudio rejects 24-bit MP3 and unverifiable measured specs', async () => {
  const cfg = await freshCfg();
  const inputPath = await inputFile(cfg, 'speech.mp3', Buffer.from('mp3-data'));
  const spawn = fakeSpawn({
    probes: [
      audioDoc({ codec: 'mp3', sampleRate: 32000, channels: 1, bitDepth: 16, format: 'mp3' }),
      audioDoc({ codec: 'pcm_s24le', sampleRate: 44100, channels: 1, bitDepth: 24, format: 'wav' }),
    ],
  });

  await assert.rejects(
    prepareAudio({ inputPath, cfg, options: { format: 'mp3', bitDepth: 24, channels: 1, sampleRate: 48000 }, spawn }),
    (err) => err.code === 'bit_depth_not_applicable',
  );
  assert.equal(spawn.calls.length, 0);

  await assert.rejects(
    prepareAudio({ inputPath, cfg, options: { format: 'wav', sampleRate: 48000, bitDepth: 24, channels: 1 }, spawn }),
    (err) => err.code === 'media_processing_failed',
  );
});

test('prepareAudio measures 48 kHz MP2 in WAV with frame-aligned ten seconds and no bit depth', async () => {
  const cfg = await freshCfg();
  const inputPath = await inputFile(cfg, 'speech.mp3', Buffer.from('mp3-data'));
  const source = audioDoc({codec:'mp3',sampleRate:32000,channels:1,format:'mp3'});
  const output = audioDoc({codec:'mp2',sampleRate:48000,channels:2,format:'wav'});
  delete output.streams[0].bits_per_raw_sample;
  output.format.duration = '10.008'; output.streams[0].duration = '10.008';
  const spawn = fakeSpawn({probes:[source,output]});
  const result = await prepareAudio({inputPath,cfg,options:{format:'wav',codec:'mp2',sampleRate:48000,channels:2,duration:10},spawn});
  assert.equal(result.mime,'audio/wav');
  assert.equal(result.metadata.audioCodec,'mp2');
  assert.equal(result.metadata.bitDepth,null);
  assert.equal(result.processing.desired.bitDepth,null);
  assert.equal(result.processing.applied.duration,10.008);
  assert.ok(result.processing.notes.includes('mp2_frame_aligned_duration'));
  const args=spawn.ffmpegCalls()[0].args;
  assert.ok(args.includes('mp2'));assert.ok(args.includes('384k'));
  assert.ok(args.includes('apad,atrim=duration=10'));
  assert.equal(args[args.indexOf('-f')+1],'wav');
});

test('internal helpers expose exact fixed argument builders', () => {
  const videoArgs = _internals.buildVideoArgs({ inputPath: 'in.mp4', outputPath: 'out.mp4', targetWidth: 640, targetHeight: 360 });
  assert.ok(videoArgs.includes('-nostdin'));
  assert.ok(videoArgs.includes('scale=640:360:flags=lanczos'));
  assert.equal(videoArgs[videoArgs.length - 1], 'out.mp4');

  const audioArgs = _internals.buildAudioArgs({ inputPath: 'in.mp3', outputPath: 'out.wav', format: 'wav', sampleRate: 48000, bitDepth: 24, channels: 2 });
  assert.ok(audioArgs.includes('pcm_s24le'));
  assert.ok(audioArgs.includes('-ac'));
  assert.ok(audioArgs.includes('2'));
  assert.equal(audioArgs[audioArgs.length - 1], 'out.wav');
});
