// Pure helpers for the one-click pipeline outcome.
// Kept dependency-free so the real pipeline (FilmCreate.vue) and node:test can both use it.
// All user-facing text is deliberately neutral/safe: never echo provider payloads,
// account ids, request ids, endpoints or secrets.

const IMAGE_MODEL_NOT_OPEN = '图片模型未开通，请在 AI 配置中更换模型后重试'
const VIDEO_MODEL_NOT_OPEN = '视频模型未开通，请在 AI 配置中更换模型后重试'
const TEXT_MODEL_NOT_OPEN = '文本模型未开通，请在 AI 配置中更换模型后重试'

const MESSAGES = {
  unknown: '生成未完成，请稍后重试；如持续失败请检查 AI 配置',
  timeout: '任务查询超时，请稍后刷新状态后重试',
  retryTimeout: '任务查询超时，请刷新状态后重试',
  auth: '模型授权失败，请检查 AI 配置中的密钥与权限后重试',
  rate: '请求过于频繁或额度不足，请稍后重试',
  network: '网络连接异常，请检查网络后重试',
  canceled: '全流程已取消',
  missingMedia: '缺少生成所需的图片或参考图，请补全后重试',
  pausedIncomplete: '流程因暂停未完成，请重新执行该步骤后重试',
  noStoryboard: '未能生成分镜脚本，流程未完成，请重试',
}

function toText(raw) {
  if (raw == null) return ''
  if (raw instanceof Error) return String(raw.message || '')
  if (typeof raw === 'object') {
    try {
      return String(raw.message || raw.error || raw.msg || '')
    } catch (_) {
      return ''
    }
  }
  return String(raw)
}

/** Permanent/config failures must not be retried blindly (e.g. Ark ModelNotOpen404). */
export function isNonRetryablePipelineError(raw) {
  const t = toText(raw).toLowerCase()
  if (!t) return false
  return /model[\s_-]*not[\s_-]*open|modelnotopen|模型未开通|未开通.{0,6}模型|模型.{0,6}未开通/.test(t)
    || /unauthori[sz]ed|forbidden|permission denied|\b401\b|\b403\b/.test(t)
    || /invalid.{0,20}(api[\s_-]*key|token|secret)|(api[\s_-]*key|token|secret).{0,20}invalid/.test(t)
}

/**
 * Map any raw failure to a short, safe, actionable user message.
 * kind: 'image' | 'video' | 'text' | 'generic'
 */
export function mapPipelineError(raw, options = {}) {
  const kind = options.kind || 'generic'
  const t = toText(raw).trim()
  if (!t) return MESSAGES.unknown
  const lower = t.toLowerCase()

  if (/取消|canceled|cancelled|aborted|pipelineaborted/.test(lower)) return MESSAGES.canceled
  if (/model[\s_-]*not[\s_-]*open|modelnotopen|模型未开通|未开通.{0,6}模型|模型.{0,6}未开通/.test(lower)) {
    if (kind === 'video') return VIDEO_MODEL_NOT_OPEN
    if (kind === 'text') return TEXT_MODEL_NOT_OPEN
    return IMAGE_MODEL_NOT_OPEN
  }
  if (/timeout|timed[\s_-]*out|etimedout|超时|未检测到/.test(lower)) {
    return kind === 'generic' ? MESSAGES.timeout : MESSAGES.retryTimeout
  }
  if (/unauthori[sz]ed|forbidden|permission denied|\b401\b|\b403\b|invalid.{0,20}(api[\s_-]*key|token|secret)/.test(lower)) {
    return MESSAGES.auth
  }
  if (/rate[\s_-]*limit|too many requests|\b429\b|quota|额度|限流/.test(lower)) {
    return MESSAGES.rate
  }
  if (/network|enotfound|econn(reset|refused|aborted)|fetch failed|socket|网络/.test(lower)) {
    return MESSAGES.network
  }
  if (/缺少.{0,10}(图片|参考图)|missing.{0,20}(image|reference|ref)|没有可用.{0,10}(图片|参考图)/.test(lower)) {
    return MESSAGES.missingMedia
  }
  if (/没有可合成的视频片段|no.{0,20}(video|clip).{0,20}(merge|mergeable)/.test(lower)) {
    return '本集没有可合成的视频片段，请先生成分镜视频后重试'
  }
  return MESSAGES.unknown
}

/** A merged episode video is only playable with an http(s) or /static/ address. */
export function hasPlayableEpisodeVideoUrl(url) {
  if (!url || typeof url !== 'string') return false
  const t = url.trim()
  if (!t) return false
  return t.startsWith('http://') || t.startsWith('https://') || t.startsWith('/static/')
}

/**
 * Split storyboards into already-ready / can-generate / blocked-by-prerequisite.
 * Existing playable assets are legitimate skips; missing required refs are blocked.
 */
export function assessShotVideoReadiness(input = {}) {
  const shots = Array.isArray(input.shots) ? input.shots : []
  const hasPlayableVideo = typeof input.hasPlayableVideo === 'function' ? input.hasPlayableVideo : () => false
  const hasRequiredReference = typeof input.hasRequiredReference === 'function' ? input.hasRequiredReference : () => false
  const describe = typeof input.describe === 'function' ? input.describe : () => ''
  const existing = []
  const ready = []
  const blocked = []
  for (const shot of shots) {
    if (hasPlayableVideo(shot)) {
      existing.push(shot)
      continue
    }
    if (hasRequiredReference(shot)) ready.push(shot)
    else blocked.push({ shot, label: describe(shot) })
  }
  return { existing, ready, blocked }
}

/**
 * Stage results may carry a raw provider/API failure (runConcurrently catches
 * `e.message` verbatim). Map unknowns before they reach a user-facing warning,
 * while keeping already-safe short hints (e.g. the model-not-open message).
 */
export function safeStageFailureMessage(raw) {
  const t = toText(raw).trim()
  if (!t) return '步骤未完成'
  const mapped = mapPipelineError(t)
  if (mapped !== MESSAGES.unknown) return mapped
  // Unknown raw text: pass through only a short Chinese-only hint without
  // identifiers, URLs, credentials or provider payload markers.
  const looksSafe = /^[\u4e00-\u9fa5，。！？、；：（）()#0-9 \/]+$/.test(t)
    && !/account|requestid|request_id|endpoint|https?:\/\/|token|secret|api[_-]?key/i.test(t)
  return looksSafe ? t : MESSAGES.unknown
}

/**
 * Decide what to do after one pipeline stage.
 * Pure so the real pipeline and tests share exactly one rule set.
 */
export function evaluateStageOutcome(stageResult, stageName = '步骤') {
  const result = stageResult || {}
  if (result.paused) {
    return {
      action: 'paused',
      message: `${stageName}因暂停未完成，请重新执行该步骤后重试（本次未计为成功）`,
      failures: [{ stage: stageName, message: '暂停后本步骤未完成' }],
    }
  }
  const failures = Array.isArray(result.failures) ? result.failures : []
  if (failures.length > 0) {
    const first = safeStageFailureMessage(failures[0] && failures[0].error)
    const reason = `：${first}`
    return {
      action: 'stop',
      message: `${stageName}有 ${failures.length} 项未完成，已停止后续生成${reason}`,
      failures: failures.map((f) => ({ stage: stageName, message: safeStageFailureMessage(f.error) })),
    }
  }
  return { action: 'continue', message: '', failures: [] }
}

/**
 * Final, truthful pipeline outcome. Success requires every required step,
 * an actually completed merge and a playable merged URL; no failures/blocked.
 */
export function buildPipelineOutcome(input = {}) {
  const failureCount = Math.max(0, Number(input.failureCount) || 0)
  const blockedCount = Math.max(0, Number(input.blockedCount) || 0)
  const errorCount = Math.max(0, Number(input.errorCount) || 0)
  const canceled = !!input.canceled
  const pausedIncomplete = !!input.pausedIncomplete
  const textOnly = !!input.textOnly
  const merge = input.merge || {}

  const base = {
    success: false,
    status: 'failed',
    message: MESSAGES.unknown,
    failureCount,
    blockedCount,
  }

  if (canceled) return { ...base, status: 'canceled', message: MESSAGES.canceled }
  if (pausedIncomplete) return { ...base, status: 'paused_incomplete', message: MESSAGES.pausedIncomplete }

  if (textOnly) {
    if (failureCount > 0 || blockedCount > 0 || errorCount > 0 || input.textReady !== true) {
      return {
        ...base,
        status: 'text_incomplete',
        message: '文本框架未完成：存在生成失败项，请重试后再次执行',
      }
    }
    return {
      ...base,
      success: true,
      status: 'text_ready',
      message: '文本框架已就绪（未生成图片与视频）',
    }
  }

  if (failureCount > 0 || blockedCount > 0 || errorCount > 0) {
    return {
      ...base,
      status: 'incomplete',
      message: `流程未完成：${failureCount + blockedCount} 项必需内容未就绪，本次未生成成片，请重试`,
    }
  }

  if (!merge.submitted) {
    return {
      ...base,
      status: 'merge_not_submitted',
      message: '合成任务未提交：本集没有可合成的视频片段，流程未完成',
    }
  }
  if (merge.status !== 'completed') {
    return {
      ...base,
      status: 'submitted',
      message: '合成任务已提交，成片尚未就绪，请稍后刷新查看（未计为完成）',
    }
  }
  if (!hasPlayableEpisodeVideoUrl(merge.videoUrl)) {
    return {
      ...base,
      status: 'submitted',
      message: '合成完成但暂未获取到可播放的成片地址，请稍后刷新查看（未计为完成）',
    }
  }

  return {
    ...base,
    success: true,
    status: 'completed',
    message: '一键生成视频流程已完成，成片已就绪',
  }
}
