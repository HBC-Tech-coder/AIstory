// Focused VM tests for the axios response interceptor in frontweb/src/utils/request.js.
// axios/ElMessage are stubbed; no network, no DOM, no browser.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { mapPipelineError } from '../src/utils/pipelineOutcome.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const sourcePath = path.resolve(here, '..', 'src', 'utils', 'request.js')
const source = fs.readFileSync(sourcePath, 'utf8')

function loadInterceptor() {
  const toasts = []
  const ElMessage = { error: (msg) => toasts.push(msg) }
  const instance = { interceptors: { response: { use: (ok, err) => { handlers.ok = ok; handlers.err = err } } } }
  const handlers = {}
  const axios = { create: () => instance }
  const transformed = source
    .replace("import axios from 'axios'", 'const axios = __axios')
    .replace("import { ElMessage } from 'element-plus'", 'const { ElMessage } = __elementPlus')
    .replace("import { mapPipelineError } from './pipelineOutcome'", 'const { mapPipelineError } = __outcome')
    .replace('export default request', 'globalThis.__request = request')
  const context = vm.createContext({
    console,
    __axios: axios,
    __elementPlus: { ElMessage },
    __outcome: { mapPipelineError },
  })
  vm.runInContext(transformed, context)
  return { handlers, toasts }
}

const FAKE_ACCOUNT = 'acct_FAKE_req'
const FAKE_REQUEST = 'req_FAKE_req'
const FAKE_ENDPOINT = 'https://ark.example.invalid/v3'
const RAW_404 = `Ark ModelNotOpen404 accountID=${FAKE_ACCOUNT} requestId=${FAKE_REQUEST} endpoint=${FAKE_ENDPOINT}`

function assertSafe(text) {
  for (const marker of [FAKE_ACCOUNT, FAKE_REQUEST, 'ark.example.invalid', 'ModelNotOpen404', 'accountID']) {
    assert.ok(!String(text).includes(marker), `leaked ${marker}: ${text}`)
  }
}

describe('request interceptor safe mapping scope', () => {
  it('generate POST 404: immediate toast and rejected Error.message are both safe', async () => {
    const { handlers, toasts } = loadInterceptor()
    const error = {
      message: 'Request failed with status code 404',
      response: { status: 404, data: { error: { message: RAW_404 } } },
      config: { method: 'post', url: '/characters/12/generate-image' },
    }
    await assert.rejects(
      () => handlers.err(error),
      (e) => {
        assert.match(e.message, /图片模型未开通/)
        assertSafe(e.message)
        assert.equal(e.status, 404, 'HTTP status must stay available for classification')
        return true
      },
    )
    assert.equal(toasts.length, 1)
    assert.match(toasts[0], /图片模型未开通/)
    assertSafe(toasts[0])
  })

  it('covers every allowlisted generation submission path', async () => {
    const cases = [
      ['post', '/characters/7/generate-image', 'image'],
      ['post', '/characters/batch-generate-images', 'image'],
      ['post', '/scenes/generate-image', 'image'],
      ['post', '/scenes/3/generate-four-view-image', 'image'],
      ['post', '/props/9/generate', 'image'],
      ['post', '/images', 'image'],
      ['post', '/videos', 'video'],
      ['post', '/ai-configs/test', 'generic'],
    ]
    for (const [method, url, kind] of cases) {
      const { handlers, toasts } = loadInterceptor()
      const error = {
        message: 'Request failed with status code 404',
        response: { status: 404, data: { error: { message: RAW_404 } } },
        config: { method, url },
      }
      await assert.rejects(() => handlers.err(error), (e) => {
        assert.ok(!e.message.includes(FAKE_ACCOUNT))
        if (kind === 'video') assert.match(e.message, /视频模型未开通/)
        return true
      })
      assert.equal(toasts.length, 1)
      assert.ok(!toasts[0].includes(FAKE_ACCOUNT))
    }
  })

  it('success=false envelope on a generation endpoint rejects with a safe message', async () => {
    const { handlers, toasts } = loadInterceptor()
    const rejected = handlers.ok({
      config: { method: 'post', url: '/videos' },
      data: { success: false, error: { message: RAW_404 } },
    })
    await assert.rejects(() => rejected, (e) => {
      assert.match(e.message, /视频模型未开通/)
      assertSafe(e.message)
      return true
    })
    assert.equal(toasts.length, 0, 'success=false envelope keeps its no-toast behaviour')
  })

  it('non-generation PUT validation keeps the useful existing backend message', async () => {
    const { handlers, toasts } = loadInterceptor()
    const error = {
      message: 'Request failed with status code 400',
      response: { status: 400, data: { error: { message: '标题不能为空' } } },
      config: { method: 'put', url: '/props/1' },
    }
    await assert.rejects(() => handlers.err(error), (e) => e.message === '标题不能为空')
    assert.deepEqual(toasts, ['标题不能为空'])

    const sceneUpdate = {
      message: 'Request failed with status code 400',
      response: { status: 400, data: { error: { message: '场景名称重复' } } },
      config: { method: 'put', url: '/scenes/2' },
    }
    await assert.rejects(() => handlers.err(sceneUpdate), (e) => e.message === '场景名称重复')
  })

  it('GET listing is not broadly sanitized', async () => {
    const { handlers, toasts } = loadInterceptor()
    const error = {
      message: 'Request failed with status code 500',
      response: { status: 500, data: { error: { message: '列表查询失败：db busy' } } },
      config: { method: 'get', url: '/images' },
    }
    await assert.rejects(() => handlers.err(error), (e) => e.message === '列表查询失败：db busy')
    assert.deepEqual(toasts, ['列表查询失败：db busy'])
  })
})
