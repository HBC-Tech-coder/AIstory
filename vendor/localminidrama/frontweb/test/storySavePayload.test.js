// Focused frontend payload tests: execute the real API source/extracted pure helper in a VM
// (no bundling, no network) and assert ordinary saves/deletes no longer resend full arrays.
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

describe('dramaAPI.saveEpisodes payload', () => {
  it('keeps the legacy two-argument request body unchanged', async () => {
    const { api, calls } = loadDramaApi()
    await api.saveEpisodes(3, [{ id: 1, title: 'a' }])
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
      url: '/dramas/3/episodes',
      body: { episodes: [{ id: 1, title: 'a' }] },
    })
  })

  it('sends explicit deletion only through deleted_episode_ids', async () => {
    const { api, calls } = loadDramaApi()
    await api.saveEpisodes(3, [], { deleted_episode_ids: [7] })
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), {
      url: '/dramas/3/episodes',
      body: { episodes: [], deleted_episode_ids: [7] },
    })
  })
})

describe('useCanvasScript.buildEpisodesPayload extracted from real source', () => {
  it('emits only the current episode id/title/script, never the full list', () => {
    const source = read('composables/useCanvasScript.js')
    const start = source.indexOf('function buildEpisodesPayload')
    assert.ok(start >= 0)
    const end = source.indexOf('\n}', start)
    assert.ok(end > start)
    const fnSource = source.slice(start, end + 2)
    const context = vm.createContext({})
    vm.runInContext(`${fnSource}\nglobalThis.__build = buildEpisodesPayload`, context)

    const drama = {
      episodes: [
        { id: 1, episode_number: 1, title: '旧一', script_content: '旧正文一' },
        { id: 2, episode_number: 2, title: '旧二', script_content: '旧正文二' },
      ],
    }
    const payload = JSON.parse(JSON.stringify(
      context.__build(drama, 2, { script_content: '新正文', title: '新标题' })
    ))
    assert.deepEqual(payload, [{ id: 2, script_content: '新正文', title: '新标题' }])

    const noTitle = JSON.parse(JSON.stringify(
      context.__build(drama, 2, { script_content: '只改正文', title: '' })
    ))
    assert.deepEqual(noTitle, [{ id: 2, script_content: '只改正文' }])
  })
})

describe('frontend call sites use targeted/explicit payloads', () => {
  it('DramaDetail delete sends only the explicit id and additions send only the new row', () => {
    const source = read('views/DramaDetail.vue')
    assert.match(source, /saveEpisodes\(dramaId, \[\], \{ deleted_episode_ids: \[ep\.id\] \}\)/)
    assert.doesNotMatch(source, /filter\(\(e\) => e\.id !== ep\.id\)/)
    assert.doesNotMatch(source, /const updated = list\.map/)
    assert.match(source, /saveEpisodes\(dramaId, \[/)
  })

  it('canvas createEpisode no longer maps the stale full list', () => {
    const source = read('composables/useCanvasCrud.js')
    assert.doesNotMatch(source, /const updated = list\.map/)
    assert.match(source, /saveEpisodes\(dramaId, \[\{/)
  })

  it('FilmCreate saves an existing current episode before chapter parsing and addition adds one row', () => {
    const source = read('views/FilmCreate.vue')
    assert.doesNotMatch(source, /const updated = episodes\.map/)
    assert.doesNotMatch(source, /updated\.push\(\{/)
    const fnStart = source.indexOf('async function saveScriptToBackend')
    assert.ok(fnStart >= 0)
    const branch = source.indexOf('if (existingDramaId && currentEpisode?.id)', fnStart)
    const parser = source.indexOf('const parsed = parseScriptIntoEpisodes(trimmed)', fnStart)
    assert.ok(branch >= 0 && parser > branch, 'current-episode branch must run before chapter parsing')
  })
})
