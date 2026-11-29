// Focused frontend tests for the explicit episode "append" intent.
// Executes the real API source and real extracted component/composable functions in a VM
// (no bundling, no network) and asserts server-returned ids/numbers drive selection/labels.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const srcRoot = path.resolve(here, '..', 'src')

function read(rel) {
  return fs.readFileSync(path.join(srcRoot, rel), 'utf8')
}

// Extract one top-level function by brace matching from an exact marker.
function extractFunction(source, marker) {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, `${marker} not found`)
  const braceStart = source.indexOf('{', start)
  assert.ok(braceStart > start)
  let depth = 0
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced function: ${marker}`)
}

function loadDramaApi() {
  const calls = []
  const request = {
    put(url, body) {
      calls.push({ url, body })
      return Promise.resolve({ url, body })
    },
  }
  let source = read('api/drama.js')
  source = source.replace("import request from '@/utils/request'", 'const request = globalThis.__request')
  source = source.replace('export const dramaAPI =', 'const dramaAPI =')
  source += '\nglobalThis.__dramaAPI = dramaAPI'
  const context = vm.createContext({ console, __request: request })
  vm.runInContext(source, context)
  return { api: context.__dramaAPI, calls }
}

describe('dramaAPI.appendEpisodes payload', () => {
  it('sends explicit mode=append and only the requested new rows', async () => {
    const { api, calls } = loadDramaApi()
    await api.appendEpisodes(3, [{ title: '新集', script_content: '正文' }])
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
      url: '/dramas/3/episodes',
      body: {
        mode: 'append',
        episodes: [{ title: '新集', script_content: '正文' }],
      },
    })
  })

  it('normalizes a non-array payload to an empty manual placeholder append', async () => {
    const { api, calls } = loadDramaApi()
    await api.appendEpisodes(3)
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
      url: '/dramas/3/episodes',
      body: { mode: 'append', episodes: [] },
    })
  })

  it('keeps the legacy saveEpisodes body unchanged (no mode field)', async () => {
    const { api, calls } = loadDramaApi()
    await api.saveEpisodes(3, [{ id: 1, title: 'a' }])
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
      url: '/dramas/3/episodes',
      body: { episodes: [{ id: 1, title: 'a' }] },
    })
  })
})

describe('FilmCreate.onAddEpisode extracted from real source', () => {
  it('appends and selects/labels by the server-returned id and number', async () => {
    const source = read('views/FilmCreate.vue')
    const fnSource = extractFunction(source, 'async function onAddEpisode()')

    const calls = []
    const dramaAPI = {
      appendEpisodes: async (id, episodes) => {
        calls.push({ kind: 'append', id, episodes })
        return { episodes: [{ id: 501, episode_number: 14 }] }
      },
      saveEpisodes: async (id, episodes) => {
        calls.push({ kind: 'save', id, episodes })
        return true
      },
    }
    // Stale page state: 9 rows, so the old code would have guessed 10.
    const staleEpisodes = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, episode_number: i + 1 }))
    const store = { dramaId: 42, drama: { episodes: staleEpisodes } }
    const selectedEpisodeId = { value: null }
    const savedCurrentEpisodeNumber = { value: 1 }
    const messages = []
    let loadCalls = 0
    const context = vm.createContext({
      store,
      dramaAPI,
      selectedEpisodeId,
      savedCurrentEpisodeNumber,
      loadDrama: async () => { loadCalls += 1 },
      ElMessage: { success: (m) => messages.push(m), error: (m) => messages.push(`error:${m}`) },
      console,
    })
    vm.runInContext(`${fnSource}\nglobalThis.__onAdd = onAddEpisode`, context)
    await context.__onAdd()

    const append = calls.find((c) => c.kind === 'append')
    assert.ok(append, 'must use appendEpisodes')
    assert.equal(append.episodes.length, 1)
    assert.equal('episode_number' in append.episodes[0], false, 'browser must not send a stale number')
    assert.equal('id' in append.episodes[0], false, 'appends must not carry an id')
    assert.equal(selectedEpisodeId.value, 501)
    assert.equal(savedCurrentEpisodeNumber.value, 14)
    assert.deepEqual(JSON.parse(JSON.stringify(calls.find((c) => c.kind === 'save').episodes)), [{ id: 501, title: '第14集' }])
    assert.equal(loadCalls, 1)
    assert.ok(messages.includes('已添加第14集'))
    assert.ok(!messages.some((m) => m.includes('第10集')), 'must not label with stale nextNum')
  })
})

describe('DramaDetail episode handlers extracted from real source', () => {
  it('onAddEpisode appends then uses the actual returned id/number', async () => {
    const source = read('views/DramaDetail.vue')
    const fnSource = extractFunction(source, 'async function onAddEpisode()')

    const calls = []
    const dramaAPI = {
      appendEpisodes: async (id, episodes) => {
        calls.push({ kind: 'append', id, episodes })
        return { episodes: [{ id: 801, episode_number: 6 }] }
      },
      saveEpisodes: async (id, episodes) => {
        calls.push({ kind: 'save', id, episodes })
        return true
      },
    }
    const addingEpisode = { value: false }
    const messages = []
    let loadCalls = 0
    const context = vm.createContext({
      dramaId: 7,
      addingEpisode,
      dramaAPI,
      loadDrama: async () => { loadCalls += 1 },
      ElMessage: { success: (m) => messages.push(m), error: (m) => messages.push(`error:${m}`) },
      console,
    })
    vm.runInContext(`${fnSource}\nglobalThis.__onAdd = onAddEpisode`, context)
    await context.__onAdd()

    const append = calls.find((c) => c.kind === 'append')
    assert.ok(append)
    assert.equal('episode_number' in append.episodes[0], false)
    assert.deepEqual(JSON.parse(JSON.stringify(calls.find((c) => c.kind === 'save').episodes)), [{ id: 801, title: '第6集' }])
    assert.equal(loadCalls, 1)
    assert.ok(messages.includes('已添加第6集'))
    assert.equal(addingEpisode.value, false)
  })

  it('onBatchImportEpisodes uses append for imported new rows', () => {
    const source = read('views/DramaDetail.vue')
    const fnSource = extractFunction(source, 'async function onBatchImportEpisodes(importedEpisodes)')
    assert.match(fnSource, /dramaAPI\.appendEpisodes\(dramaId, importedEpisodes\)/)
    assert.doesNotMatch(fnSource, /dramaAPI\.saveEpisodes/)
  })
})

describe('useCanvasCrud.createEpisode extracted from real source', () => {
  it('appends by id and selects/labels with the server-returned row', async () => {
    const source = read('composables/useCanvasCrud.js')
    const fnSource = extractFunction(source, 'async function createEpisode(form)')

    const calls = []
    const dramaAPI = {
      appendEpisodes: async (id, episodes) => {
        calls.push({ kind: 'append', id, episodes })
        return { episodes: [{ id: 900, episode_number: 12 }] }
      },
      saveEpisodes: async (id, episodes) => {
        calls.push({ kind: 'save', id, episodes })
        return true
      },
    }
    const drama = {
      value: {
        id: 3,
        episodes: Array.from({ length: 9 }, (_, i) => ({ id: i + 1, episode_number: i + 1 })),
      },
    }
    const filterEpisodeId = { value: null }
    const pendingFlowPosition = { value: null }
    let refreshCalls = 0
    const messages = []
    const context = vm.createContext({
      drama,
      dramaAPI,
      filterEpisodeId,
      pendingFlowPosition,
      ElMessage: { success: (m) => messages.push(m), error: (m) => messages.push(`error:${m}`) },
      saveNodePosition: async () => {},
      refreshCanvas: async () => {
        refreshCalls += 1
        // Mimic a real reload: the appended row now exists with the server id/number.
        if (!drama.value.episodes.some((e) => e.id === 900)) {
          drama.value.episodes.push({ id: 900, episode_number: 12, title: '' })
        }
      },
      console,
    })
    vm.runInContext(`${fnSource}\nglobalThis.__createEpisode = createEpisode`, context)
    await context.__createEpisode({ title: '' })

    const append = calls.find((c) => c.kind === 'append')
    assert.ok(append)
    assert.equal(append.id, 3)
    assert.equal('episode_number' in append.episodes[0], false)
    assert.deepEqual(JSON.parse(JSON.stringify(calls.find((c) => c.kind === 'save').episodes)), [{ id: 900, title: '第12集' }])
    assert.equal(filterEpisodeId.value, 900)
    assert.ok(refreshCalls >= 1)
    assert.ok(messages.includes('已添加第12集'))
  })

  it('keeps an explicitly provided title and does not rename by stale number', async () => {
    const source = read('composables/useCanvasCrud.js')
    const fnSource = extractFunction(source, 'async function createEpisode(form)')
    const calls = []
    const dramaAPI = {
      appendEpisodes: async (id, episodes) => {
        calls.push({ kind: 'append', id, episodes })
        return { episodes: [{ id: 901, episode_number: 13 }] }
      },
      saveEpisodes: async (id, episodes) => {
        calls.push({ kind: 'save', id, episodes })
        return true
      },
    }
    const context = vm.createContext({
      drama: { value: { id: 3, episodes: [{ id: 1, episode_number: 1 }] } },
      dramaAPI,
      filterEpisodeId: { value: null },
      pendingFlowPosition: { value: null },
      ElMessage: { success() {}, error() {} },
      saveNodePosition: async () => {},
      refreshCanvas: async () => {},
      console,
    })
    vm.runInContext(`${fnSource}\nglobalThis.__createEpisode = createEpisode`, context)
    await context.__createEpisode({ title: '自定义标题' })

    assert.equal(calls.find((c) => c.kind === 'append').episodes[0].title, '自定义标题')
    assert.equal(calls.some((c) => c.kind === 'save'), false)
  })
})
