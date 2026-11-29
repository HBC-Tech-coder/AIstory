import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  VIDEO_RESOLUTION_OPTIONS,
  ALLOWED_VIDEO_RESOLUTIONS,
  DEFAULT_VIDEO_RESOLUTION,
  VIDEO_RESOLUTION_STORAGE_KEY,
  normalizeVideoResolution,
  readStoredVideoResolution,
  persistVideoResolution,
  videoResolutionLabel,
} from '../src/utils/videoResolution.js'

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    map,
  }
}

test('允许 480p/720p/1080p/2k/4k，默认 480p', () => {
  assert.deepEqual(ALLOWED_VIDEO_RESOLUTIONS, ['480p', '720p', '1080p', '2k', '4k'])
  assert.equal(DEFAULT_VIDEO_RESOLUTION, '480p')
  assert.equal(VIDEO_RESOLUTION_OPTIONS.length, 5)
  for (const v of ALLOWED_VIDEO_RESOLUTIONS) {
    assert.equal(normalizeVideoResolution(v), v)
  }
  assert.equal(normalizeVideoResolution('2K'), '2k')
  assert.equal(normalizeVideoResolution('4K'), '4k')
  assert.equal(normalizeVideoResolution('1440p'), '480p')
  assert.equal(normalizeVideoResolution(null), '480p')
  assert.equal(normalizeVideoResolution('bogus'), '480p')
})

test('localStorage 持久化 roundtrip', () => {
  const storage = memoryStorage()
  assert.equal(readStoredVideoResolution(storage), '480p')
  assert.equal(persistVideoResolution(storage, '4k'), '4k')
  assert.equal(storage.map.get(VIDEO_RESOLUTION_STORAGE_KEY), '4k')
  assert.equal(readStoredVideoResolution(storage), '4k')
  // 非法值读取回退默认
  storage.map.set(VIDEO_RESOLUTION_STORAGE_KEY, '8k')
  assert.equal(readStoredVideoResolution(storage), '480p')
})

test('storage 抛异常时不崩溃并回退默认', () => {
  const throwing = {
    getItem() {
      throw new Error('SecurityError')
    },
    setItem() {
      throw new Error('QuotaExceededError')
    },
  }
  assert.equal(readStoredVideoResolution(throwing), '480p')
  assert.equal(persistVideoResolution(throwing, '2k'), '2k')
  assert.equal(readStoredVideoResolution(undefined), '480p')
  assert.equal(persistVideoResolution(null, '1080p'), '1080p')
})

test('label 文案明确标识高档', () => {
  assert.match(videoResolutionLabel('2k'), /2K/i)
  assert.match(videoResolutionLabel('4k'), /4K/i)
  assert.match(videoResolutionLabel('2k'), /2560/)
})
