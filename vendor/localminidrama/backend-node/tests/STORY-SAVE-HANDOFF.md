# Story save data-loss fix — handoff

## Changed files
- `backend-node/src/services/dramaService.js`
  - `saveEpisodes`: whole-batch validation first, then one transaction.
  - No omission deletion. Only explicit `deleted_episode_ids` / `delete_episode_ids` soft-delete.
  - Inside the transaction, every explicit delete id must exist **and** belong to the current drama before any write; missing/cross-project ids throw and roll back the whole batch. Repeating an already-deleted same-project id is idempotent.
  - Existing episodes are matched by `id` (targeted) or live `episode_number`; only submitted properties are updated, so omitted bodies/descriptions/durations/links/deleted state are preserved. Soft-deleted rows are never revived.
  - After additions/explicit deletes, `dramas.total_episodes` is recomputed from live episodes and `updated_at` is refreshed.
- `backend-node/src/services/storyGenerationService.js`
  - `generateStory`: an empty/whitespace fallback body now throws instead of producing a successful empty episode.
  - `commitStoryGeneration`: validates every generated body (trimmed non-empty) before the transaction, so mixed valid/invalid output appends nothing. The IMMEDIATE transaction re-checks task id/type/resource/deleted/terminal state, appends after `MAX(episode_number)`, writes only allowed outline fields (title still ignored), recomputes `dramas.total_episodes` + `updated_at` even without an outline, and completes the task with `episode_count/appended_count/episode_ids/episode_numbers/first_episode_id`.
  - Added guarded `touchActiveStoryTask` / `failActiveStoryTask`: progress, entry claim, error handling and the outer `setImmediate` catch only update rows whose type/resource/deleted match and whose status is `pending`/`processing`. Completed/failed/canceled tasks can never be revived or overwritten.
  - `processStoryGeneration` atomically claims the task (no unconditional `processing` write after generation), uses guarded progress, and safely fails a task when the project is missing instead of leaving it `processing` forever. Late errors from duplicate invocations do not invalidate an earlier committed result.
- `frontweb/src/api/drama.js`
  - `saveEpisodes(id, episodes, options)`: keeps legacy two-argument body unchanged; optional third argument adds `deleted_episode_ids`.
- `frontweb/src/views/DramaDetail.vue`
  - Explicit delete calls `saveEpisodes(dramaId, [], { deleted_episode_ids: [ep.id] })`; no `remaining` full-array rewrite.
  - Add-episode sends only the new row; explicit batch import sends only imported rows (no stale existing rows).
- `frontweb/src/views/FilmCreate.vue`
  - `saveScriptToBackend`: a safe current-episode branch runs **before** chapter parsing and patches only `{ id, script_content, optional title }`. Existing-episode edits can no longer trigger whole-project chapter splitting. Explicit new-project/multi-episode import paths remain.
  - `onAddEpisode` sends only the new row (no `list.map` full rewrite).
- `frontweb/src/composables/useCanvasScript.js`
  - `buildEpisodesPayload` emits only the current episode id/title/script, not the full episode list; empty title is omitted.
- `frontweb/src/composables/useCanvasCrud.js`
  - `createEpisode` sends only the new row.
- `backend-node/tests/storySave.test.js` (focused, in-memory DBs)
  - Config module is stubbed **before** importing the service; `aiClient.generateText` is a deterministic deferred stub (no real config/secrets/provider calls).
  - Covers cancel-while-awaiting → resolve appends nothing + canceled remains; two simultaneous invocations resolve sequentially → one append + completed result intact; later rejecting duplicate → completed/result intact; missing project → active task safely failed; whitespace-only model output → no empty episode; empty-body batch rejection; `total_episodes` after append/add/delete; cross-project/missing explicit delete rollback; idempotent repeated delete.
- `frontweb/test/storySavePayload.test.js` (focused)
  - Executes the real `dramaAPI` source with a stubbed `request` and asserts legacy body, explicit-delete body, and that only the current episode is sent. Executes the real extracted `buildEpisodesPayload` in a VM. Source-minimal assertions verify delete/add call sites and that the FilmCreate current-episode branch precedes chapter parsing.
- `backend-node/tests/STORY-SAVE-HANDOFF.md` (this file).

## Exact test commands / results
From `backend-node`:

```bash
node tests/storySave.test.js
```

Result: **26 tests, 26 pass, 0 fail**.

From `frontweb`:

```bash
node test/storySavePayload.test.js
```

Result: **6 tests, 6 pass, 0 fail**.

Syntax/compile checks:
- `node --check` on all changed backend/frontend JS files: pass.
- `@vue/compiler-sfc` parse + `compileScript` for `DramaDetail.vue` and `FilmCreate.vue`: pass.

Note: `node --test test/*.test.js` cannot spawn its child runner under the current sandbox (`spawn EPERM`), so test files were run directly. On a normal machine both forms should work.

## Remaining boundaries
- Concurrency guarantees are process-local + SQLite transaction based. There is no distributed/distributed-worker locking; restart recovery relies on existing `failOrphanedAsyncTasksOnStartup`.
- In-flight provider calls cannot be interrupted; cancellation prevents commit, not the HTTP request itself.
- `total_episodes` is kept live on story-generation commit and `saveEpisodes` additions/deletes; other mutation paths were intentionally not broadened.
- `saveScriptToBackend` with an existing current episode is now always a single-episode save. Intentional multi-episode import remains through batch-import / novel-import paths; it is no longer triggered by chapter-like headings inside an ordinary existing-episode save.
- Explicit-delete validation is enforced in `saveEpisodes`; route-level response semantics are unchanged.

## Constraints observed
- No real DB/data/cache/credentials, no runtime DB bootstrap, no network/provider/server/GPU calls, no user scripts.
- Public exports preserved; only additive behavior (`saveEpisodes` optional third argument, additive tests).

## Continuation: explicit episode append intent (stale-number data-loss fix)

### Bug fixed
A stale page that still believed the next number was `N` sent a new row with `episode_number: N` through the legacy `saveEpisodes` path. Because that path upserts by `episode_number`, it could silently overwrite a real episode `N` created by another actor (e.g. story generation). Append is now an explicit intent that ignores browser-provided numbers/ids and only inserts new rows.

### Changed files (this continuation only)
- `backend-node/src/services/dramaService.js`
  - `saveEpisodes` boolean signature/targeted-upsert/delete behavior left unchanged.
  - Added `appendEpisodes(db, log, dramaId, req)` (exported). Validates the whole batch first (objects only; any non-null `id` rejected), then runs a single `db.transaction(...).immediate()` (BEGIN IMMEDIATE).
  - Inside the transaction it recomputes `MAX(episode_number)` for the project **including soft-deleted rows**, ignores every browser-provided `episode_number`, inserts only new rows in request order, never updates/revives existing rows, recomputes `dramas.total_episodes` and refreshes `updated_at`, and returns the actual inserted `[{ id, episode_number }]`.
  - Empty `episodes` is allowed (manual placeholder); missing project returns `null`; any insertion failure rolls back the whole batch.
- `backend-node/src/routes/drama.js` (existing `PUT /dramas/:id/episodes` handler only)
  - `body.mode === 'append'` calls `appendEpisodes` and returns `response.success({ message: '添加成功', episodes: <actual ids/numbers> })`; missing project → 404, invalid input/insert failure → 400.
  - Mode absent/empty keeps the legacy `{ message: '保存成功' }` response and `saveEpisodes` path (explicit deletion fields unchanged).
  - Any other mode is rejected with 400 `不支持的分集保存模式`. No new HTTP/service framework.
- `frontweb/src/api/drama.js`
  - Added `appendEpisodes(id, episodes)` sending `{ mode: 'append', episodes }`; legacy `saveEpisodes` body unchanged.
- `frontweb/src/views/DramaDetail.vue`
  - `onAddEpisode` uses `appendEpisodes` with one payload row (no `episode_number`/`id`), then labels/renames by the server-returned `id`/`episode_number`.
  - `onBatchImportEpisodes` uses `appendEpisodes` with only the imported new rows (relative order preserved by the backend).
  - `onDeleteEpisode` explicit `deleted_episode_ids` path unchanged.
- `frontweb/src/views/FilmCreate.vue`
  - `onAddEpisode` uses `appendEpisodes`, then sets `selectedEpisodeId`/`savedCurrentEpisodeNumber` from the server-returned row and renames with the actual number.
- `frontweb/src/composables/useCanvasCrud.js`
  - `createEpisode` uses `appendEpisodes`, no stale `nextNum` in the payload, finds/selects by the server-returned `id`, and only renames when the user did not provide a title.
- `backend-node/tests/episodeAppend.test.js` (new, in-memory DBs)
  - Seed 9 + another actor appends real #10; stale browser append with `episode_number: 10` becomes #11 while row #10 bytes/id/`updated_at`/storyboard link stay unchanged.
  - No soft-deleted revival/number reuse; two appends allocate unique increasing numbers; batch order/actual ids returned.
  - Whole-batch rollback on a trigger-forced insert failure; id-bearing append rejected before writes; empty append allowed and only derived fields refreshed; `total_episodes` kept live; missing project returns null.
  - Route handler invoked directly with fake `req`/`res` (no server): append DTO/dispatch, legacy message unchanged, unknown mode 400, missing project 404, invalid append 400.
- `frontweb/test/episodeAppendPayload.test.js` (new)
  - Executes the real `dramaAPI` source in a VM: `appendEpisodes` sends `mode: 'append'` and only new rows, non-array normalizes to `[]`, legacy `saveEpisodes` body has no `mode`.
  - Executes the real extracted `FilmCreate.onAddEpisode`, `DramaDetail.onAddEpisode` and `useCanvasCrud.createEpisode` in VMs; asserts they append without stale numbers/ids and select/label/rename using the server-returned id/number, never the stale `nextNum` (stale 9-row page, server returns 12/14).
  - `onBatchImportEpisodes` extraction asserts it calls `appendEpisodes`.
- `backend-node/tests/STORY-SAVE-HANDOFF.md` (this section).

### Exact commands / results (this continuation)
From `backend-node`:

```bash
node tests/episodeAppend.test.js   # 12 tests, 12 pass, 0 fail
node tests/storySave.test.js       # 26 tests, 26 pass, 0 fail (preserved)
node --check src/services/dramaService.js
node --check src/routes/drama.js
```

From `frontweb`:

```bash
node test/episodeAppendPayload.test.js   # 8 tests, 8 pass, 0 fail
node test/storySavePayload.test.js       # 6 tests, 6 pass, 0 fail (preserved)
node --check src/api/drama.js
node --check src/composables/useCanvasCrud.js
```

`@vue/compiler-sfc` parse + `compileScript` passed for `DramaDetail.vue` and `FilmCreate.vue`.

### Boundaries
- UI full end-to-end is not claimed here (parent owns it); the tests exercise real extracted functions in VMs plus real service/route code against temporary in-memory SQLite.
- Multiple manual adds issue one append request followed by one targeted `saveEpisodes` rename of the inserted id (only when the UI auto-labels); the append itself is the data-loss-safe write.
- Older explicit replace/import paths outside these manual add/import call sites are unchanged; no generic request-replay infrastructure was added.
