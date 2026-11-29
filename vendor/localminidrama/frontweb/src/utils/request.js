import axios from 'axios'
import { ElMessage } from 'element-plus'
import { mapPipelineError } from './pipelineOutcome'

// Only generation submissions and AI-config connectivity tests get the safe mapper.
// Ordinary CRUD/save/validation errors must keep their useful backend message.
function generationKind(config) {
  if (!config || !config.url) return null
  const method = String(config.method || 'get').toLowerCase()
  if (method !== 'post') return null
  const url = String(config.url).split('?')[0].replace(/\/+$/, '')
  if (/^\/ai-configs\/test$/.test(url)) return 'generic'
  if (/^\/characters\/[^/]+\/generate-image$/.test(url)) return 'image'
  if (/^\/characters\/batch-generate-images$/.test(url)) return 'image'
  if (/^\/scenes\/generate-image$/.test(url)) return 'image'
  if (/^\/scenes\/[^/]+\/generate-four-view-image$/.test(url)) return 'image'
  if (/^\/props\/[^/]+\/generate$/.test(url)) return 'image'
  if (/^\/images$/.test(url)) return 'image'
  if (/^\/videos$/.test(url)) return 'video'
  return null
}

function safeGenerationMessage(raw, kind) {
  return mapPipelineError(raw, { kind: kind || 'generic' })
}

const request = axios.create({
  baseURL: '/api/v1',
  timeout: 600000,
  headers: { 'Content-Type': 'application/json' }
})

request.interceptors.response.use(
  (response) => {
    // blob 类型直接返回原始数据，不做 JSON 解包
    if (response.config?.responseType === 'blob') {
      return response.data
    }
    const res = response.data
    if (res.success !== false) {
      return res.data !== undefined ? res.data : res
    }
    const raw = res.error?.message || '请求失败'
    const kind = generationKind(response.config)
    const msg = kind ? safeGenerationMessage(raw, kind) : raw
    const err = new Error(msg)
    if (kind) {
      // Keep classification hints for callers; never keep the raw payload in the message.
      err.safeMessage = msg
      err.code = res.error?.code || res.code
      err.status = response.status
    }
    return Promise.reject(err)
  },
  (error) => {
    // 提取后端实际错误信息（优先 API 返回的 message，而非 axios 通用 "status code 500"）
    const backendMsg = error.response?.data?.error?.message
    const kind = generationKind(error.config)
    const msg = kind
      ? safeGenerationMessage(backendMsg || error.message, kind)
      : (backendMsg || error.message || '网络错误')
    ElMessage.error(msg)
    // 将真实错误信息写回 message，使组件 catch 块可直接用 e.message 获取可读内容
    if (kind || backendMsg) error.message = msg
    if (kind) {
      // HTTP status/code remain available for program logic; the displayed text stays safe.
      error.safeMessage = msg
      error.status = error.response?.status ?? error.status
      error.code = error.response?.data?.error?.code || error.response?.data?.code || error.code
    }
    return Promise.reject(error)
  }
)

export default request
