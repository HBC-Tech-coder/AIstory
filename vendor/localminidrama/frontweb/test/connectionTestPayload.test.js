import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildConnectionTestPayload,
  resolveTestModel,
} from '../src/utils/connectionTestPayload.js'

const baseRow = () => ({
  id: 7,
  service_type: 'text',
  name: '主配置',
  provider: 'deepseek',
  base_url: 'https://api.example.com/v1',
  api_key: 'sk-secret-123',
  endpoint: '/chat/completions',
  model: ['deepseek-v4-flash', 'deepseek-v4-pro'],
  default_model: 'deepseek-v4-pro',
  settings: { temperature: 0.7, nested: { a: 1 } },
  priority: 10,
  is_default: true,
  is_active: true,
})

test('real counterexample: default Pro wins even though model list starts with Flash', () => {
  const row = baseRow()
  const payload = buildConnectionTestPayload(row)
  assert.equal(payload.model, 'deepseek-v4-pro')

  // the old buggy behavior took model[0]
  assert.notEqual(payload.model, row.model[0])
})

test('default_model is trimmed before use', () => {
  const row = { ...baseRow(), default_model: '  deepseek-v4-pro \n' }
  assert.equal(buildConnectionTestPayload(row).model, 'deepseek-v4-pro')
})

test('blank or missing default_model falls back to first valid model list entry', () => {
  for (const default_model of ['', '   ', undefined, null]) {
    const row = { ...baseRow(), default_model }
    assert.equal(buildConnectionTestPayload(row).model, 'deepseek-v4-flash')
  }
})

test('falls back to first valid string when blank default and array has blanks/non-strings', () => {
  const row = {
    ...baseRow(),
    default_model: '',
    model: ['', '   ', 42, null, { name: 'x' }, ' qwen-plus ', 'qwen-max'],
  }
  assert.equal(buildConnectionTestPayload(row).model, 'qwen-plus')
})

test('supports a legacy JSON array string in model', () => {
  const row = {
    ...baseRow(),
    default_model: '',
    model: '["deepseek-v4-flash", "deepseek-v4-pro"]',
  }
  assert.equal(buildConnectionTestPayload(row).model, 'deepseek-v4-flash')

  const withDefault = {
    ...baseRow(),
    default_model: 'deepseek-v4-pro',
    model: '["deepseek-v4-flash"]',
  }
  assert.equal(buildConnectionTestPayload(withDefault).model, 'deepseek-v4-pro')
})

test('supports plain, comma and newline separated model strings', () => {
  assert.equal(
    buildConnectionTestPayload({ ...baseRow(), default_model: '', model: 'qwen-plus' }).model,
    'qwen-plus',
  )
  assert.equal(
    buildConnectionTestPayload({ ...baseRow(), default_model: '', model: 'qwen-plus, qwen-max' }).model,
    'qwen-plus',
  )
  assert.equal(
    buildConnectionTestPayload({ ...baseRow(), default_model: '', model: 'qwen-plus\nqwen-max' }).model,
    'qwen-plus',
  )
  assert.equal(
    buildConnectionTestPayload({ ...baseRow(), default_model: '', model: 'qwen-plus，qwen-max' }).model,
    'qwen-plus',
  )
})

test('invalid legacy JSON array string is treated as plain text', () => {
  const row = { ...baseRow(), default_model: '', model: '[not-json]' }
  assert.equal(buildConnectionTestPayload(row).model, '[not-json]')
})

test('JSON array of non-strings yields no model instead of stringifying objects', () => {
  const row = { ...baseRow(), default_model: '', model: '[1, 2, {"a":1}]' }
  assert.equal(buildConnectionTestPayload(row).model, undefined)
})

test('non-string default_model is never coerced with String(object)', () => {
  for (const default_model of [{ name: 'Pro' }, ['Pro'], 123, true, () => 'Pro']) {
    const row = { ...baseRow(), model: ['flash', 'pro'], default_model }
    const payload = buildConnectionTestPayload(row)
    assert.equal(payload.model, 'flash')
  }
  const noModel = { ...baseRow(), model: [], default_model: { name: 'Pro' } }
  assert.equal(buildConnectionTestPayload(noModel).model, undefined)
  assert.equal(resolveTestModel({ model: {}, default_model: {} }), undefined)
})

test('returns undefined model when no valid model exists', () => {
  assert.equal(resolveTestModel({ default_model: '', model: [] }), undefined)
  assert.equal(resolveTestModel({ model: null }), undefined)
  assert.equal(resolveTestModel({ model: 123 }), undefined)
  assert.equal(resolveTestModel({}), undefined)
  assert.equal(resolveTestModel(null), undefined)
  assert.equal(buildConnectionTestPayload({}).model, undefined)
})

test('payload preserves base_url/api_key/provider/endpoint/service_type/settings verbatim', () => {
  const row = baseRow()
  const payload = buildConnectionTestPayload(row)
  assert.deepEqual(payload, {
    base_url: row.base_url,
    api_key: row.api_key,
    model: 'deepseek-v4-pro',
    provider: row.provider,
    endpoint: row.endpoint,
    service_type: row.service_type,
    settings: row.settings,
  })
  assert.equal(payload.api_key, 'sk-secret-123')
  assert.equal(payload.settings, row.settings) // same reference, not cloned
  assert.deepEqual(payload.settings, { temperature: 0.7, nested: { a: 1 } })
})

test('payload keeps falsy and unusual field values as-is', () => {
  const row = {
    ...baseRow(),
    base_url: '  https://api.example.com/v1  ',
    api_key: '',
    provider: undefined,
    endpoint: null,
    service_type: 'image',
    settings: null,
  }
  const payload = buildConnectionTestPayload(row)
  assert.equal(payload.base_url, '  https://api.example.com/v1  ')
  assert.equal(payload.api_key, '')
  assert.equal(payload.provider, undefined)
  assert.equal(payload.endpoint, null)
  assert.equal(payload.service_type, 'image')
  assert.equal(payload.settings, null)
})

test('does not mutate the config row', () => {
  for (const row of [
    baseRow(),
    { ...baseRow(), default_model: '', model: '["a","b"]' },
    { ...baseRow(), default_model: '', model: ['', 'x'] },
  ]) {
    const before = JSON.parse(JSON.stringify(row))
    const modelRef = row.model
    buildConnectionTestPayload(row)
    resolveTestModel(row)
    assert.equal(row.model, modelRef)
    assert.deepEqual(row, before)
  }
})
