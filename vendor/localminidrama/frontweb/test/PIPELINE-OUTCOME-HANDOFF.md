# Pipeline outcome handoff

## Scope
One-click pipeline only (`runOneClickPipeline`, shared helpers it needs) in `frontweb/src/views/FilmCreate.vue`.
No backend, runtime DB, config, credentials or other repos touched. No provider/GPU calls, no server restart.

## Files changed
- `frontweb/src/views/FilmCreate.vue`
  - `runConcurrently` now returns `{ paused, failures }`; ordinary item errors are counted, cancellation (`pipelineAborted`) is rethrown immediately instead of being swallowed by `Promise.allSettled`.
  - `pollUntilResourceHasImage` now returns `true` only when the image appears and `false` on exhaustion; it also aborts immediately.
  - `pipelineWithRetry` returns `{ ok: true }` / `{ paused: true }` / `{ ok: false, error, nonRetryable, attempts }`; it no longer accepts `false`/`{ ok:false }` as success, never retries cancellation, and does not retry permanent `ModelNotOpen`-style errors 3×.
  - `waitForResume` also resolves on cancellation so a paused run cannot hang forever.
  - Added pipeline-only guards: `throwPipelineStop`, `failPipelineStep`, `settlePausedPipelineStage`, `finishPipelineStage`.
  - Extraction/text stages 1–4, prop extraction and universal-segment polish failures now stop the run truthfully; zero storyboards cannot continue as video success.
  - Image stages 5–8 verify that a generated image actually exists and stop before more expensive downstream stages on any item failure.
  - Video stage 9 classifies each storyboard with `assessShotVideoReadiness`: existing playable videos are legitimate skips; missing required image/reference is **blocked**, not silently skipped. Blocked/failed shots stop before merge.
  - Merge step 10 records submitted/timeout/completed; final success is decided by `buildPipelineOutcome`.
  - Removed the unconditional `一键生成视频流程已执行完成` success toast and unconditional complete analytics.
  - Analytics now send `one_click_generate_failed` with failure/blocked counts; `one_click_generate_complete` only for a completed merge with a playable URL; text-only uses `one_click_text_complete`.
- `frontweb/src/utils/pipelineOutcome.js` (new, pure)
  - Safe error mapping (`ModelNotOpen` → 图片/视频/文本模型未开通 message, timeout/auth/rate/network/unknown), non-retryable classification, playable merged URL check, shot readiness split, stage verdict, truthful final outcome builder.
- `frontweb/test/pipelineOutcome.test.js` (new)
  - Node `node:test` style, SFC parse + `compileScript`, real extracted `pipelineWithRetry` / `pollUntilResourceHasImage` / `runConcurrently` / `finishPipelineStage` executed in a VM with stubs; all APIs mocked, no network.

## Behaviour guarantees added
- Any stage failure, exhausted timeout, cancellation, pause-abandoned run, blocked required shot, missing/failed merge, timeout merge, or missing playable merged URL ⇒ **no video success toast and no complete analytics**.
- Existing correct assets remain legitimate skips.
- Cancellation propagates without retries and without a success/finalize path.
- A paused interrupted stage does not advance to a dependent stage; after resume the run reports the stage as unfinished and asks the user to restart that step rather than silently skipping.
- Success requires all required steps + completed merge + refreshed `currentEpisodeVideoUrl`. A submitted-but-not-ready merge is reported as “已提交，尚未就绪（未计为完成）”.
- Text-only success requires successful text prerequisites/boards and never claims a video was produced.
- User-visible messages never include provider payloads, accountID/requestID, secrets or endpoints.

## Tests / results
Executed from `frontweb/` (direct file execution because the sandbox blocks the node test runner's child-process spawn with `EPERM`):
- `node test/pipelineOutcome.test.js` → **17 pass / 0 fail**
- All existing frontend test files rerun individually → **55 pass / 0 fail** total (`agentStream`, `episodeAppendPayload`, `modelSelection`, `pipelineOutcome`, `storySavePayload`, `styleOptions`, `videoOmniSupport`, `viteProxyOrigin`).
- SFC manual check: `parse` + `compileScript` + `compileTemplate` succeeded.

Previous episode save/append data-safety changes were left exactly as-is: diff hunks remain only in `saveScriptToBackend` / `onAddEpisode` (pre-existing) and the pipeline/helper regions above.

## Remaining limits
- `runRepairPipeline` is outside this requested scope and still uses the old final success text; shared helpers changed but its final outcome was not redesigned.
- No browser/build/runtime verification was performed here; parent should run independent build/browser checks.
- No real provider or merge task was called. Merge success is verified only by task status + refreshed playable episode URL, not by downloading/playing the file.
- Pause behavior intentionally stops an interrupted stage after resume (per requirement) rather than resuming the remaining items automatically.
- Repair-pipeline callers ignore the new `pipelineWithRetry` failure object, matching their previous ignore-false behaviour.

## Continuation (2026-11-20): image testConnection + interceptor safe mapping + full-pipeline integration

### Root-cause fixes
- `backend-node/src/services/aiConfigService.js` — OpenAI-compatible **image** branch of `testConnection` only.
  - Every non-2xx now throws; it is no longer treated as "Connected" (previously Ark 404 `ModelNotOpen` / 429 / 5xx became success unless an English auth string matched).
  - Status classification with safe text only: 401/403 → API Key 无效/无权访问; 429 → 频繁/额度; 5xx → 服务暂时不可用; body `ModelNotOpen`/未开通 → 模型未开通, change AI config; other 400/404/4xx → 模型或 AI 配置有误.
  - Raw provider message/accountID/requestID/endpoint never included. 200/201 still success. Non-image (video/text/DashScope/TTS/Gemini/NanoBanana) branches byte-identical.
- `frontweb/src/utils/request.js` — response interceptor now maps safe text **only** for allowlisted POST generation/AI-test endpoints: `/ai-configs/test`, `/characters/:id/generate-image`, `/characters/batch-generate-images`, `/scenes/generate-image`, `/scenes/:id/generate-four-view-image`, `/props/:id/generate`, `/images`, `/videos`.
  - Both the immediate `ElMessage.error` and the rejected `Error.message` are safe; HTTP status/code remain on the error for classification.
  - `success=false` envelope on those endpoints rejects with a safe `Error.message` (no new toast).
  - Ordinary CRUD/save/validation (e.g. PUT `/props/:id`) and GET listing errors keep the existing backend message.
- `frontweb/src/utils/pipelineOutcome.js` — added `safeStageFailureMessage`; `evaluateStageOutcome` maps unknown raw stage errors (from `runConcurrently` catch) before rendering, while keeping already-safe model hints.
- `frontweb/src/views/FilmCreate.vue` — `pollUntilResourceHasImage` abort checks now require `pipelineAbortScopeActive`; the scope is set only by `startOneClickPipeline` / `startRepairPipeline` and cleared in `finally`. A canceled one-click run no longer makes later manual `useCharacters/useProps/useScenes` polls abort; an active pipeline still aborts.

### Coordination / constraints
- Did NOT touch `imageClient.js`, the new `localGpuImageClient.js`, config creation validation, runtime config/credentials, DB, or other service test branches (separate worker owns localGPU connection).
- No provider/network/GPU/server calls; all network mocked.

### Tests (exact commands, run under sandbox where `node --test` spawn is EPERM, so files run directly)
- `cd backend-node && node test/aiConfigTestConnectionImage.test.js` → **8 pass / 0 fail** (200/201 success, 400/401/403/404 ModelNotOpen/429/500/generic 4xx reject with no raw markers; video/text legacy branches unchanged).
- `cd frontweb && node test/requestInterceptor.test.js` → **5 pass / 0 fail** (VM-loaded interceptor: generate POST 404 safe toast+rejection, all allowlisted paths, success=false safe, PUT validation unchanged, GET listing unsanitized).
- `cd frontweb && node test/pipelineOutcome.test.js` → **22 pass / 0 fail** (helper regressions + stage raw redaction + manual-poll-after-cancel + full `runOneClickPipeline` VM integration on real extracted code: image ModelNotOpen → 0 video/0 finalize/0 success; healthy existing assets + completed merge + playable URL → exactly 1 success; merge completed but no playable URL → 0 success).
- All frontend test files run directly: **65 pass / 0 fail** total (`agentStream` 2, `episodeAppendPayload` 8, `modelSelection` 2, `pipelineOutcome` 22, `requestInterceptor` 5, `storySavePayload` 6, `styleOptions` 8, `videoOmniSupport` 8, `viteProxyOrigin` 4).
- `node --check` passed for `request.js`, `pipelineOutcome.js`, `aiConfigService.js`.
- SFC parse/compileScript/compileTemplate still covered by the pipeline test (passes).

### Remaining limits
- Both image model candidates were already proven 404 by the parent; this task only makes the test surface truthful. It does **not** claim image/video generation is currently available or fix provider-side model access.
- localGPU connection testing (separate worker) is out of scope here; this fix only governs the existing image `testConnection` branch.
