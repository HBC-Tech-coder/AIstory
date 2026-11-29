'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { buildSelections } = require('../src/services/mediaToolsCatalog');
const { VOICES, DEFAULT_VOICE } = require('../src/services/mediaToolsVoices');

function fakeDb(rows) {
  return {
    prepare() {
      return {
        all: () => rows,
        get: () => rows[0],
      };
    },
  };
}

test('catalog speech selectionLimits exposes the same frozen voice list and default as generation', () => {
  const db = fakeDb([{
    id: 7,
    service_type: 'tts',
    provider: 'minimax',
    api_protocol: 'openai',
    name: 'MiniMax 语音',
    base_url: 'https://api.minimax.cn',
    model: 'speech-02-hd',
    default_model: 'speech-02-hd',
    endpoint: '',
    settings: null,
    is_active: 1,
    deleted_at: null,
  }]);

  const selections = buildSelections(db);
  const speech = selections.find((item) => item.model === 'speech-02-hd');
  assert.ok(speech, 'speech selection should exist');
  assert.ok(speech.operations.includes('generate-speech'));
  assert.deepEqual(speech.limits.voices, VOICES.map((voice) => ({ id: voice.id, label: voice.label })));
  assert.equal(speech.limits.defaultVoice, DEFAULT_VOICE);
  assert.equal(speech.limits.defaultVoice, 'Chinese (Mandarin)_News_Anchor');
  assert.deepEqual(speech.limits.formats, ['mp3']);
  assert.deepEqual(speech.limits.sampleRates, [32000]);
  assert.deepEqual(speech.limits.channels, ['mono']);
  assert.equal('bitDepths' in speech.limits, false);
  assert.ok(speech.limits.voices.some((voice) => voice.id === 'Chinese (Mandarin)_News_Anchor'));
  assert.equal(JSON.stringify(speech.limits).includes('api_key'), false);
});
