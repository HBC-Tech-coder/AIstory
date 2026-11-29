'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { createMediaToolsGeneration } = require('../src/services/mediaToolsGeneration');
const { VOICES, DEFAULT_VOICE, resolveVoice } = require('../src/services/mediaToolsVoices');

const TMP_ROOT = path.join(__dirname, '.tmp-voices');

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

function minimaxSelection(model) {
  return {
    model: model || 'speech-02-hd',
    config: { api_key: 'mm-secret-key-do-not-leak', base_url: 'https://api.minimax.cn', provider: 'minimax' },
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

function speechAudioResponse() {
  return {
    status: 200,
    body: Buffer.from(JSON.stringify({
      base_resp: { status_code: 0 },
      data: { audio: Buffer.from('fake-mp3-bytes').toString('hex') },
    })),
  };
}

function preparedAudio() {
  return {
    buffer: Buffer.from('converted-wav'),
    mime: 'audio/wav',
    name: 'audio.wav',
    metadata: { hasAudio: true, sampleRate: 48000, channels: 1, bitDepth: 24 },
    processing: { operation: 'audio', status: 'ok', applied: { sampleRate: 48000, channels: 1, bitDepth: 24 }, notes: [] },
  };
}

function speechBody(overrides) {
  return {
    kind: 'speech',
    selectionId: 'sel-speech',
    prompt: 'hello world',
    voice: 'safe_voice_1',
    speed: 1,
    channel: 'mono',
    sampleRate: 48000,
    bitDepth: 24,
    format: 'wav',
    ...(overrides || {}),
  };
}

test('official MiniMax China /v1 endpoint is accepted once and foreign origins are rejected', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => speechAudioResponse());
  const generation = createMediaToolsGeneration({ request, prepareAudio: async () => preparedAudio() });
  for (const origin of ['https://api.minimaxi.com', 'https://api-bj.minimaxi.com']) {
    const selection = minimaxSelection(); selection.config.base_url = origin + '/v1';
    await generation.generate({ db:{}, cfg, owner:'voice-test', assets:createAssets(), catalog:catalogReturning(selection), body:speechBody() });
    assert.equal(request.calls.at(-1).url, origin + '/v1/t2a_v2');
  }
  const count = request.calls.length;
  const selection = minimaxSelection(); selection.config.base_url = 'https://api.minimaxi.com.evil.test/v1';
  await assert.rejects(generation.generate({ db:{}, cfg, owner:'voice-test', assets:createAssets(), catalog:catalogReturning(selection), body:speechBody() }), e => e.code === 'invalid_provider_config');
  assert.equal(request.calls.length, count);
});

test('blank MiniMax voice submits the official default and reports it in processing', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => speechAudioResponse());
  const generation = createMediaToolsGeneration({ request, prepareAudio: async () => preparedAudio() });
  const assets = createAssets();
  const catalog = catalogReturning(minimaxSelection('speech-02-hd'));

  const result = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets, catalog, body: speechBody({ voice: undefined }),
  });

  assert.equal(request.calls.length, 1);
  const payload = JSON.parse(request.calls[0].body);
  assert.equal(payload.model, 'speech-02-hd');
  assert.equal(payload.voice_setting.voice_id, DEFAULT_VOICE);
  assert.equal(DEFAULT_VOICE, 'Chinese (Mandarin)_News_Anchor');
  assert.equal(result.processing.voice, DEFAULT_VOICE);
  assert.equal(JSON.stringify(result).includes('mm-secret-key-do-not-leak'), false);
});

test('whitespace-only voice uses the default and official spaced IDs are preserved after trimming', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => speechAudioResponse());
  const generation = createMediaToolsGeneration({ request, prepareAudio: async () => preparedAudio() });
  const assets = createAssets();
  const catalog = catalogReturning(minimaxSelection('speech-02-hd'));

  const blank = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets, catalog, body: speechBody({ voice: '   \t  ' }),
  });
  assert.equal(blank.processing.voice, DEFAULT_VOICE);
  assert.equal(JSON.parse(request.calls.at(-1).body).voice_setting.voice_id, DEFAULT_VOICE);

  const official = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets, catalog,
    body: speechBody({ voice: '  Chinese (Mandarin)_Warm_Girl  ' }),
  });
  assert.equal(official.processing.voice, 'Chinese (Mandarin)_Warm_Girl');
  assert.equal(JSON.parse(request.calls.at(-1).body).voice_setting.voice_id, 'Chinese (Mandarin)_Warm_Girl');

  const gentleman = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets, catalog,
    body: speechBody({ voice: 'Chinese (Mandarin)_Gentleman' }),
  });
  assert.equal(gentleman.processing.voice, 'Chinese (Mandarin)_Gentleman');
  assert.equal(JSON.parse(request.calls.at(-1).body).voice_setting.voice_id, 'Chinese (Mandarin)_Gentleman');
});

test('existing safe custom voice IDs remain explicit user selections', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => speechAudioResponse());
  const generation = createMediaToolsGeneration({ request, prepareAudio: async () => preparedAudio() });
  const assets = createAssets();
  const catalog = catalogReturning(minimaxSelection('speech-02-hd'));
  const custom = 'My Custom Voice (v1.2)_x-y';

  const result = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets, catalog, body: speechBody({ voice: custom }),
  });

  assert.equal(result.processing.voice, custom);
  assert.equal(JSON.parse(request.calls[0].body).voice_setting.voice_id, custom);
  assert.equal(resolveVoice(custom), custom);
});

test('unsafe voice values fail with a clear Chinese error before any paid POST', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => speechAudioResponse());
  const generation = createMediaToolsGeneration({ request, prepareAudio: async () => preparedAudio() });
  const assets = createAssets();
  const catalog = catalogReturning(minimaxSelection('speech-02-hd'));
  const unsafe = [
    'bad/voice',
    'bad\\voice',
    'line\nbreak',
    'tab\tinside',
    'a'.repeat(129),
    123,
    {},
    'voice:colon',
  ];

  for (const voice of unsafe) {
    await assert.rejects(
      generation.generate({ db: {}, cfg, owner: 'owner-a', assets, catalog, body: speechBody({ voice }) }),
      (err) => {
        assert.equal(err.code, 'invalid_voice');
        assert.equal(err.status, 400);
        assert.match(err.message, /音色/);
        assert.equal(err.message.includes('invalid voice'), false);
        return true;
      },
      'voice should be rejected: ' + String(voice),
    );
  }
  assert.equal(request.calls.length, 0);
});

test('delivery failure still reports the actually chosen voice', async () => {
  const cfg = await freshCfg();
  const request = requestScript(() => speechAudioResponse());
  const generation = createMediaToolsGeneration({
    request,
    prepareAudio: async () => { throw new Error('ffmpeg exploded C:\\secret\\key'); },
  });
  const assets = createAssets();
  const catalog = catalogReturning(minimaxSelection('speech-02-hd'));
  const voice = 'Chinese (Mandarin)_News_Anchor';

  const result = await generation.generate({
    db: {}, cfg, owner: 'owner-a', assets, catalog, body: speechBody({ voice }),
  });

  assert.equal(request.calls.length, 1);
  assert.equal(result.processing.status, 'failed');
  assert.equal(result.processing.voice, voice);
  assert.deepEqual(result.processing.notes, ['processing_failed']);
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('frozen voice contract contains the exact official IDs', () => {
  assert.deepEqual(VOICES.map((voice) => voice.id), [
    'Chinese (Mandarin)_News_Anchor',
    'Chinese (Mandarin)_Gentleman',
    'Chinese (Mandarin)_Warm_Girl',
  ]);
  assert.equal(Object.isFrozen(VOICES), true);
  assert.equal(Object.isFrozen(VOICES[0]), true);
  assert.ok(VOICES.every((voice) => typeof voice.label === 'string' && voice.label.length > 0));
});
