// Focused tests for the one-click pipeline outcome.
// Executes the REAL extracted pipeline helpers (retry / poll / concurrency / stage guard)
// from FilmCreate.vue in a VM with stubs, plus the shared pure helper wired into the pipeline.
// No network, no timers beyond zero-delay stubs, no real credentials.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, compileScript } from '@vue/compiler-sfc'

import {
  mapPipelineError,
  isNonRetryablePipelineError,
  hasPlayableEpisodeVideoUrl,
  assessShotVideoReadiness,
  evaluateStageOutcome,
  buildPipelineOutcome,
  safeStageFailureMessage,
} from '../src/utils/pipelineOutcome.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const sfcPath = path.resolve(here, '..', 'src', 'views', 'FilmCreate.vue')
const source = fs.readFileSync(sfcPath, 'utf8')

function extractFunction(src, marker) {
  const start = src.indexOf(marker)
  assert.ok(start >= 0, `${marker} not found`)
  // Find the function body brace AFTER the parameter list, so defaults like `options = {}` work.
  let parenDepth = 0
  let bodyBrace = -1
  for (let i = src.indexOf('(', start); i < src.length; i += 1) {
    const ch = src[i]
    if (ch === '(') parenDepth += 1
    else if (ch === ')') {
      parenDepth -= 1
      if (parenDepth === 0) {
        bodyBrace = src.indexOf('{', i)
        break
      }
    }
  }
  assert.ok(bodyBrace > start, `function body not found: ${marker}`)
  let depth = 0
  for (let i = bodyBrace; i < src.length; i += 1) {
    const ch = src[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced function: ${marker}`)
}

function loadPipelineHelpers() {
  const abortRef = { value: false }
  const errors = []
  let loadDramaCalls = 0
  const context = vm.createContext({
    console,
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout,
    pipelineAbortRequested: abortRef,
    pipelineAbortScopeActive: false,
    pipelineActiveTasks: new Set(),
    pipelineRest: async () => {},
    addPipelineError: (step, message) => errors.push({ step, message }),
    loadDrama: async () => { loadDramaCalls += 1 },
    mapPipelineError,
    isNonRetryablePipelineError,
    evaluateStageOutcome,
    waitForResume: async () => {},
    throwIfPipelineCancelled: () => {
      if (abortRef.value) throw Object.assign(new Error('全流程已取消'), { pipelineAborted: true })
    },
  })
  const retrySrc = extractFunction(source, 'async function pipelineWithRetry(')
  const pollSrc = extractFunction(source, 'async function pollUntilResourceHasImage(')
  const concurrentSrc = extractFunction(source, 'async function runConcurrently(')
  const throwStopSrc = extractFunction(source, 'function throwPipelineStop(')
  const settlePausedSrc = extractFunction(source, 'async function settlePausedPipelineStage(')
  const finishSrc = extractFunction(source, 'async function finishPipelineStage(')
  vm.runInContext(
    [
      retrySrc,
      pollSrc,
      concurrentSrc,
      throwStopSrc,
      settlePausedSrc,
      finishSrc,
      'globalThis.__retry = pipelineWithRetry',
      'globalThis.__poll = pollUntilResourceHasImage',
      'globalThis.__runConcurrently = runConcurrently',
      'globalThis.__finishStage = finishPipelineStage',
    ].join('\n'),
    context,
  )
  return { ctx: context, abortRef, errors, getLoadDramaCalls: () => loadDramaCalls }
}

describe('FilmCreate one-click pipeline source wiring', () => {
  it('parses and compiles the SFC and imports the outcome helper', () => {
    const { descriptor, errors } = parse(source, { filename: 'FilmCreate.vue' })
    assert.deepEqual(errors, [])
    const compiled = compileScript(descriptor, { id: 'film-create-test' })
    assert.ok(compiled.content.includes("from '@/utils/pipelineOutcome'"))
    assert.ok(compiled.content.includes('buildPipelineOutcome('))
    assert.ok(compiled.content.includes('assessShotVideoReadiness('))
    assert.ok(!source.includes('一键生成视频流程已执行完成'), 'old unconditional success text must be gone')
  })
})

describe('safe pipeline error mapping', () => {
  it('maps ModelNotOpen to a safe actionable message without account/request/endpoint details', () => {
    const fakeAccount = 'acct_FAKE_9f3c'
    const fakeRequest = 'req_FAKE_7a1b'
    const raw = `Ark ModelNotOpen404 accountID=${fakeAccount} requestId=${fakeRequest} endpoint=https://ark.example.invalid/v3`
    const imageMsg = mapPipelineError(raw, { kind: 'image' })
    assert.equal(imageMsg, '图片模型未开通，请在 AI 配置中更换模型后重试')
    assert.equal(mapPipelineError(raw, { kind: 'video' }), '视频模型未开通，请在 AI 配置中更换模型后重试')
    assert.equal(isNonRetryablePipelineError(raw), true, 'permanent model config error must not be retried')
    for (const value of [imageMsg, mapPipelineError(raw, { kind: 'video' })]) {
      assert.ok(!value.includes(fakeAccount))
      assert.ok(!value.includes(fakeRequest))
      assert.ok(!value.includes('ark.example'))
      assert.ok(!value.includes('ModelNotOpen404'))
    }
  })

  it('maps timeout/auth/rate/network/unknown to concise safe messages', () => {
    assert.match(mapPipelineError('task timed out after 15m', { kind: 'image' }), /超时.*刷新/)
    assert.match(mapPipelineError('401 Unauthorized token sk-FAKE', { kind: 'video' }), /授权失败/)
    assert.match(mapPipelineError('429 rate limit quota exhausted', { kind: 'image' }), /频繁|额度/)
    assert.match(mapPipelineError('fetch failed: ENOTFOUND api.example', { kind: 'image' }), /网络连接异常/)
    const unknown = mapPipelineError('provider body: {"code":"X","account_id":"acct_FAKE"}', { kind: 'image' })
    assert.equal(unknown, '生成未完成，请稍后重试；如持续失败请检查 AI 配置')
    assert.ok(!unknown.includes('acct_FAKE'))
  })

  it('recognises only real merged-video addresses as playable', () => {
    assert.equal(hasPlayableEpisodeVideoUrl('https://cdn.example/v.mp4'), true)
    assert.equal(hasPlayableEpisodeVideoUrl('http://host/v.mp4'), true)
    assert.equal(hasPlayableEpisodeVideoUrl('/static/episodes/1.mp4'), true)
    assert.equal(hasPlayableEpisodeVideoUrl(''), false)
    assert.equal(hasPlayableEpisodeVideoUrl('   '), false)
    assert.equal(hasPlayableEpisodeVideoUrl('episode-1.mp4'), false)
  })
})

describe('required-asset and stage outcome rules', () => {
  it('treats existing playable videos as legitimate skips and missing refs as blocked', () => {
    const shots = [{ id: 1 }, { id: 2 }, { id: 3 }]
    const result = assessShotVideoReadiness({
      shots,
      hasPlayableVideo: (s) => s.id === 1,
      hasRequiredReference: (s) => s.id === 2,
      describe: (s) => `#${s.id}`,
    })
    assert.deepEqual(result.existing.map((s) => s.id), [1])
    assert.deepEqual(result.ready.map((s) => s.id), [2])
    assert.deepEqual(result.blocked.map((b) => b.label), ['#3'])
  })

  it('never treats failures or pause as a stage that may advance downstream', () => {
    const stop = evaluateStageOutcome({ failures: [{ error: '图片模型未开通' }] }, '角色图')
    assert.equal(stop.action, 'stop')
    assert.match(stop.message, /角色图.*未完成.*停止后续/)

    const paused = evaluateStageOutcome({ paused: true }, '分镜视频')
    assert.equal(paused.action, 'paused')
    assert.match(paused.message, /暂停.*重新执行.*未计为成功/)

    const ok = evaluateStageOutcome({ failures: [] }, '角色图')
    assert.equal(ok.action, 'continue')
  })

  it('redacts unknown raw stage errors but keeps already-safe model hints', () => {
    const fakeAccount = 'acct_FAKE_stage_raw'
    const fakeRequest = 'req_FAKE_stage_raw'
    const raw = `boom accountID=${fakeAccount} requestId=${fakeRequest} endpoint=https://ark.example.invalid/v3`
    const mapped = safeStageFailureMessage(raw)
    assert.equal(mapped, '生成未完成，请稍后重试；如持续失败请检查 AI 配置')
    assert.ok(!mapped.includes(fakeAccount))
    assert.ok(!mapped.includes(fakeRequest))

    const redactedStage = evaluateStageOutcome({ failures: [{ error: raw }] }, '角色图')
    assert.ok(!redactedStage.message.includes(fakeAccount))
    assert.ok(!redactedStage.message.includes(fakeRequest))
    assert.ok(!redactedStage.message.includes('ark.example.invalid'))
    assert.ok(!redactedStage.failures[0].message.includes(fakeAccount))

    const modelRaw = `Ark ModelNotOpen404 accountID=${fakeAccount} requestId=${fakeRequest}`
    const modelStage = evaluateStageOutcome({ failures: [{ error: modelRaw }] }, '角色图')
    assert.match(modelStage.message, /角色图.*图片模型未开通/)
    assert.ok(!modelStage.message.includes(fakeAccount))
  })
})

describe('truthful final pipeline outcome helper', () => {
  it('is successful only for a completed merge with a playable URL and zero failures', () => {
    const healthy = buildPipelineOutcome({
      merge: { submitted: true, status: 'completed', videoUrl: '/static/episode-1.mp4' },
    })
    assert.equal(healthy.success, true)
    assert.equal(healthy.status, 'completed')
    assert.match(healthy.message, /成片已就绪/)
  })

  it('returns no success for failures, blocked required shots, empty video, timeout or unsubmitted merge', () => {
    const healthyMerge = { submitted: true, status: 'completed', videoUrl: '/static/episode-1.mp4' }
    const cases = [
      buildPipelineOutcome({ failureCount: 1, merge: healthyMerge }),
      buildPipelineOutcome({ blockedCount: 1, merge: healthyMerge }),
      buildPipelineOutcome({ errorCount: 1, merge: healthyMerge }),
      buildPipelineOutcome({ merge: { submitted: true, status: 'completed', videoUrl: '' } }),
      buildPipelineOutcome({ merge: { submitted: true, status: 'timeout', videoUrl: '' } }),
      buildPipelineOutcome({ merge: { submitted: false, status: 'not_submitted', videoUrl: '' } }),
    ]
    for (const outcome of cases) {
      assert.equal(outcome.success, false)
      assert.notEqual(outcome.status, 'completed')
    }
    assert.equal(cases[4].status, 'submitted')
    assert.match(cases[4].message, /已提交.*尚未就绪/)
    assert.equal(cases[5].status, 'merge_not_submitted')
  })

  it('text-only succeeds only when text prerequisites are complete and never claims video', () => {
    const ok = buildPipelineOutcome({ textOnly: true, textReady: true })
    assert.equal(ok.success, true)
    assert.equal(ok.status, 'text_ready')
    assert.ok(!ok.message.includes('视频流程已完成'))
    assert.match(ok.message, /未生成图片与视频/)

    assert.equal(buildPipelineOutcome({ textOnly: true, textReady: true, failureCount: 1 }).success, false)
    assert.equal(buildPipelineOutcome({ textOnly: true, textReady: true, errorCount: 1 }).success, false)
    assert.equal(buildPipelineOutcome({ textOnly: true, textReady: false }).success, false)
  })

  it('cancellation and pause-abandoned runs never complete', () => {
    const healthyMerge = { submitted: true, status: 'completed', videoUrl: '/static/episode-1.mp4' }
    assert.equal(buildPipelineOutcome({ canceled: true, merge: healthyMerge }).success, false)
    assert.equal(buildPipelineOutcome({ pausedIncomplete: true, merge: healthyMerge }).success, false)
  })
})

describe('real extracted pipelineWithRetry / poll / runConcurrently / stage guard', () => {
  it('stops immediately on ModelNotOpen (no 3x retry) and records only a safe message', async () => {
    const { ctx, errors } = loadPipelineHelpers()
    let calls = 0
    const fakeAccount = 'acct_FAKE_stage'
    const result = await ctx.__retry('角色图 #1', async () => {
      calls += 1
      throw new Error(`Ark ModelNotOpen404 accountID=${fakeAccount}`)
    }, 3, { kind: 'image' })

    assert.equal(calls, 1, 'permanent config failure must not be retried')
    assert.equal(result.ok, false)
    assert.equal(result.nonRetryable, true)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].message, '图片模型未开通，请在 AI 配置中更换模型后重试')
    assert.ok(!errors[0].message.includes(fakeAccount))
  })

  it('retries transient errors and returns failure after exhaustion; paused/abort are not retried', async () => {
    const { ctx } = loadPipelineHelpers()
    let calls = 0
    const exhausted = await ctx.__retry('分镜图 #2', async () => {
      calls += 1
      throw new Error('network reset')
    }, 3, { kind: 'image' })
    assert.equal(calls, 3)
    assert.equal(exhausted.ok, false)
    assert.equal(exhausted.attempts, 3)
    assert.equal(exhausted.nonRetryable, false)

    let pausedCalls = 0
    const paused = await ctx.__retry('分镜图 #3', async () => {
      pausedCalls += 1
      return { paused: true }
    }, 3, { kind: 'image' })
    assert.equal(pausedCalls, 1)
    assert.equal(paused.paused, true)

    let abortCalls = 0
    await assert.rejects(
      () => ctx.__retry('分镜视频 #4', async () => {
        abortCalls += 1
        throw Object.assign(new Error('全流程已取消'), { pipelineAborted: true })
      }, 3, { kind: 'video' }),
      (e) => e.pipelineAborted === true,
    )
    assert.equal(abortCalls, 1, 'cancellation must not be retried or swallowed')
  })

  it('treats false/exhausted poll result as failure instead of success', async () => {
    const { ctx } = loadPipelineHelpers()
    let calls = 0
    const result = await ctx.__retry('场景图 #1', async () => {
      calls += 1
      return false
    }, 2, { kind: 'image' })
    assert.equal(calls, 2)
    assert.equal(result.ok, false)
  })

  it('pollUntilResourceHasImage returns false when no task ever yields an image', async () => {
    const { ctx, getLoadDramaCalls } = loadPipelineHelpers()
    let checks = 0
    const result = await ctx.__poll(() => { checks += 1; return false }, 2, 0)
    assert.equal(result, false)
    assert.equal(checks, 2)
    assert.equal(getLoadDramaCalls(), 2)
  })

  it('pollUntilResourceHasImage returns true when the image appears and aborts immediately', async () => {
    const { ctx, abortRef } = loadPipelineHelpers()
    let checks = 0
    const ok = await ctx.__poll(() => { checks += 1; return checks >= 2 }, 4, 0)
    assert.equal(ok, true)
    assert.equal(checks, 2)

    abortRef.value = true
    ctx.pipelineAbortScopeActive = true
    await assert.rejects(() => ctx.__poll(() => true, 2, 0), (e) => e.pipelineAborted === true)
  })

  it('manual image poll does not inherit cancellation from a previously canceled pipeline run', async () => {
    const { ctx, abortRef } = loadPipelineHelpers()
    // A canceled one-click run leaves abort=true, but no pipeline is active now.
    abortRef.value = true
    ctx.pipelineAbortScopeActive = false
    let checks = 0
    const available = await ctx.__poll(() => { checks += 1; return true }, 3, 0)
    assert.equal(available, true, 'manual poll after canceled run must still detect an available image')
    assert.equal(checks, 1)

    // While the pipeline itself is active the same abort flag must still stop it.
    ctx.pipelineAbortScopeActive = true
    await assert.rejects(() => ctx.__poll(() => true, 2, 0), (e) => e.pipelineAborted === true)
  })

  it('runConcurrently collects item failures, propagates cancellation immediately', async () => {
    const { ctx } = loadPipelineHelpers()
    const collected = await ctx.__runConcurrently([1, 2], 2, async (item) => {
      if (item === 1) return { failed: true, error: '安全失败' }
      return { ok: true }
    })
    assert.equal(collected.failures.length, 1)
    assert.equal(collected.failures[0].error, '安全失败')

    await assert.rejects(
      () => ctx.__runConcurrently([1], 1, async () => {
        throw Object.assign(new Error('全流程已取消'), { pipelineAborted: true })
      }),
      (e) => e.pipelineAborted === true,
    )
  })

  it('real stage guard stops before downstream/finalize on a stage failure or pause', async () => {
    const { ctx, errors } = loadPipelineHelpers()
    let finalizeCalls = 0
    const failures = []
    const failedStage = { paused: false, failures: [{ index: 0, error: '图片模型未开通，请在 AI 配置中更换模型后重试' }] }
    try {
      await ctx.__finishStage('角色图', failedStage, failures)
      finalizeCalls += 1
    } catch (e) {
      assert.equal(e.pipelineOutcomeFailure, true)
    }
    assert.equal(finalizeCalls, 0, 'failed stage must not advance to finalize/downstream')
    assert.equal(failures.length, 1)
    assert.match(failures[0].message, /图片模型未开通/)

    const pausedFailures = []
    try {
      await ctx.__finishStage('分镜视频', { paused: true, failures: [] }, pausedFailures)
      finalizeCalls += 1
    } catch (e) {
      assert.equal(e.pipelineOutcomeFailure, true)
    }
    assert.equal(finalizeCalls, 0, 'paused stage must not advance to dependent stage')
    assert.match(pausedFailures[0].message, /暂停后本步骤未完成/)
    assert.ok(errors.some((entry) => /暂停未完成/.test(entry.message)), 'paused stage must be visible in the pipeline log')
  })
})

// ── Full runOneClickPipeline VM integration (real extracted pipeline functions) ──
function loadFullPipeline(scenario = {}) {
  const refs = {
    pipelineRunning: { value: true },
    pipelinePaused: { value: false },
    pipelineAbortRequested: { value: false },
    pipelineErrorLog: { value: [] },
    pipelineCurrentStep: { value: '' },
    pipelineStepIndex: { value: 0 },
    pipelineStepTotal: { value: 10 },
    pipelineCountdown: { value: 0 },
    pipelineCountdownMsg: { value: '' },
    currentEpisodeId: { value: 11 },
    dramaId: { value: 22 },
    currentEpisodeVideoUrl: { value: '' },
    storyInput: { value: '' },
    scriptLanguage: { value: 'zh' },
    projectAspectRatio: { value: '16:9' },
    videoResolution: { value: '720p' },
    storyboardUseFirstLastFrame: { value: false },
    storyboardUniversalOmni: { value: false },
    pipelineConcurrency: { value: 2 },
    pipelineVideoConcurrency: { value: 1 },
    sbVideos: { value: scenario.sbVideos || {} },
    generatingCharIds: new Set(),
    generatingSceneIds: new Set(),
    generatingPropIds: new Set(),
    generatingSbImageIds: new Set(),
    generatingSbVideoIds: new Set(),
    sbTruncatedWarning: { value: false },
    sbTruncatedDismissed: { value: false },
  }
  const store = {
    currentEpisode: { id: 11, characters: scenario.characters || [], scenes: scenario.scenes || [] },
    props: scenario.props || [],
    storyboards: scenario.boards || [],
    scriptContent: '',
    drama: { title: 'test drama' },
  }
  const calls = { videos: 0, finalize: 0, characterImage: 0 }
  const toasts = []
  const analytics = []
  const ElMessage = {
    success: (m) => toasts.push({ type: 'success', message: String(m) }),
    warning: (m) => toasts.push({ type: 'warning', message: String(m) }),
    info: (m) => toasts.push({ type: 'info', message: String(m) }),
    error: (m) => toasts.push({ type: 'error', message: String(m) }),
  }
  const context = vm.createContext({
    ...refs,
    console,
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    Number,
    Promise,
    Object,
    Array,
    String,
    Date,
    JSON,
    pipelineAbortScopeActive: true,
    pipelineActiveTasks: new Set(),
    pipelineResolveResume: null,
    store,
    ElMessage,
    trackFilmCreateAction: (name, extra) => analytics.push({ name, extra }),
    loadDrama: async () => { refs.currentEpisodeVideoUrl.value = scenario.mergeVideoUrl || '' },
    loadStoryboardMedia: async () => {},
    loadSingleStoryboardMedia: async () => {},
    refreshStoryboardsOnly: () => {},
    polishUniversalSegmentsAfterGeneration: async () => {},
    ensureProfessionalFramePrompt: async () => 'prompt',
    getSelectedStyle: () => 'default',
    getStoryboardCountForApi: () => 4,
    getVideoDurationForApi: () => 5,
    getFinalizeMergeOptions: () => ({}),
    hasAssetImage: (a) => !!(a && (a.image_url || a.local_path)),
    hasSbImage: (sb) => !!(sb && (sb.image_url || sb.local_path)),
    recordHasPlayableVideoUrl: (v) => !!(v && (v.video_url || v.url)),
    isSbUniversalMode: () => false,
    sbCanSubmitVideo: () => true,
    collectSbOmniReferenceAbsoluteUrls: () => [],
    getSbFirstFrameUrl: (sb) => (sb && sb.image_url) || '',
    getMainImageUrlForVideo: async (sb) => (sb && sb.image_url) || '',
    toAbsoluteImageUrl: (u) => u || '',
    sbVideoFirstLastUrls: () => ({ first: '', last: '' }),
    buildSbVideoPromptForApi: () => 'video prompt',
    getSbVideoDurationForApi: () => 5,
    buildSbGenMeta: () => ({}),
    GEN_RESOURCE: { SB_VIDEO: 'sb_video' },
    pollTaskWithPause: async () => scenario.mergePollResult || { status: 'completed' },
    generationAPI: { generateCharacters: async () => ({}) },
    dramaAPI: {
      extractBackgrounds: async () => ({}),
      generateStoryboard: async () => ({}),
      finalizeEpisode: async () => {
        calls.finalize += 1
        return { task_id: scenario.finalizeTaskId ?? 501 }
      },
    },
    propAPI: { extractFromScript: async () => ({}), generateImage: async () => ({}) },
    characterAPI: {
      generateImage: async () => {
        calls.characterImage += 1
        if (scenario.characterImageError) throw new Error(scenario.characterImageError)
        return {}
      },
    },
    sceneAPI: { generateImage: async () => ({}) },
    imagesAPI: { create: async () => ({}) },
    videosAPI: { create: async () => { calls.videos += 1; return {} } },
    mapPipelineError,
    isNonRetryablePipelineError,
    buildPipelineOutcome,
    evaluateStageOutcome,
    assessShotVideoReadiness,
    safeStageFailureMessage,
    __refs: refs,
  })
  const markers = [
    'async function runOneClickPipeline(',
    'async function pipelineWithRetry(',
    'async function pollUntilResourceHasImage(',
    'async function runConcurrently(',
    'function throwPipelineStop(',
    'function failPipelineStep(',
    'async function settlePausedPipelineStage(',
    'async function finishPipelineStage(',
    'function throwIfPipelineCancelled(',
    'async function checkPause(',
    'function waitForResume(',
    'async function runPipelineCountdown(',
    'function pipelineRest(',
    'function addPipelineError(',
    'function setPipelineStep(',
  ]
  const src = markers.map((marker) => extractFunction(source, marker)).join('\n')
  vm.runInContext(src + '\nglobalThis.__runOneClickPipeline = runOneClickPipeline', context)
  return { ctx: context, refs, store, calls, toasts, analytics }
}

const PLAYABLE = 'https://cdn.example/merged-11.mp4'
const READY_ASSETS = {
  characters: [{ id: 1, name: '甲', image_url: 'https://cdn.example/c1.png' }],
  scenes: [{ id: 2, location: '街', image_url: 'https://cdn.example/s1.png' }],
  props: [{ id: 3, name: '杯', image_url: 'https://cdn.example/p1.png' }],
  boards: [{ id: 4, storyboard_number: 1, image_url: 'https://cdn.example/b1.png' }],
  sbVideos: { 4: [{ status: 'completed', video_url: 'https://cdn.example/sv1.mp4' }] },
  mergeVideoUrl: PLAYABLE,
}

function assertNoRawLeak(text) {
  for (const marker of ['acct_FAKE_int', 'req_FAKE_int', 'ark.example.invalid', 'ModelNotOpen404', 'accountID']) {
    assert.ok(!String(text).includes(marker), `leaked ${marker}: ${text}`)
  }
}

describe('full runOneClickPipeline VM integration (real extracted pipeline wiring)', () => {
  it('image ModelNotOpen stops before video/merge/finalize and never reports success', async () => {
    const raw = 'Ark ModelNotOpen404 accountID=acct_FAKE_int requestId=req_FAKE_int endpoint=https://ark.example.invalid/v3'
    const { ctx, refs, calls, toasts } = loadFullPipeline({
      ...READY_ASSETS,
      characters: [{ id: 1, name: '甲' }],
      characterImageError: raw,
    })
    await ctx.__runOneClickPipeline(false)

    assert.equal(calls.characterImage, 1, 'permanent config error must not be retried')
    assert.equal(calls.videos, 0, 'no video API call after an image stage failure')
    assert.equal(calls.finalize, 0, 'no merge submit after an image stage failure')
    assert.equal(toasts.filter((t) => t.type === 'success').length, 0, 'no success toast')
    assert.ok(toasts.some((t) => t.type === 'warning'))
    assert.match(toasts.find((t) => t.type === 'warning').message, /图片模型未开通/)
    for (const t of toasts) assertNoRawLeak(t.message)
    for (const e of refs.pipelineErrorLog.value) assertNoRawLeak(e.message)
  })

  it('healthy existing assets + completed merge with playable URL yields exactly one success', async () => {
    const { ctx, calls, toasts, analytics } = loadFullPipeline(READY_ASSETS)
    await ctx.__runOneClickPipeline(false)

    assert.equal(calls.finalize, 1, 'merge submitted exactly once')
    assert.equal(calls.videos, 0, 'existing playable videos are legitimate skips')
    const successes = toasts.filter((t) => t.type === 'success')
    assert.equal(successes.length, 1)
    assert.match(successes[0].message, /成片已就绪/)
    assert.equal(analytics.some((a) => a.name === 'one_click_generate_complete'), true)
  })

  it('merge completed but no playable URL never reports success', async () => {
    const { ctx, calls, toasts, analytics } = loadFullPipeline({ ...READY_ASSETS, mergeVideoUrl: '' })
    await ctx.__runOneClickPipeline(false)

    assert.equal(calls.finalize, 1)
    assert.equal(toasts.filter((t) => t.type === 'success').length, 0)
    assert.ok(toasts.some((t) => t.type === 'warning' && /尚未就绪|暂未获取到可播放/.test(t.message)))
    assert.equal(analytics.some((a) => a.name === 'one_click_generate_complete'), false)
    assert.equal(analytics.some((a) => a.name === 'one_click_generate_failed'), true)
  })
})
