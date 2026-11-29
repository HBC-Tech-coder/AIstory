// 根据故事梗概 + 风格/类型/集数，调用文本模型生成扩展后的故事/剧本（JSON 数组格式）
const aiClient = require('./aiClient');
const promptI18n = require('./promptI18n');
const taskService = require('./taskService');
const dramaService = require('./dramaService');
const { safeParseAIJSON } = require('../utils/safeJson');
const loadConfig = require('../config').loadConfig;

async function generateStory(db, log, body) {
  const premise = (body.premise || body.prompt || body.text || '').trim();
  if (!premise) {
    throw new Error('请提供故事梗概');
  }
  const cfg = loadConfig();
  const style = body.style || body.genre || null;
  const type = body.type || null;
  const episodeCount = Math.max(1, Math.floor(Number(body.episode_count) || 1));

  const systemPrompt = promptI18n.getStoryExpansionSystemPrompt(cfg, episodeCount);
  const userPrompt = promptI18n.buildStoryExpansionUserPrompt(cfg, premise, style, type, episodeCount);

  // 每集约 800 字（中文）≈ 1600 token，多留余量作为最低需求；
  // 不使用 max_tokens 硬上限，而是用 min_max_tokens 确保即使用户 AI 配置了小上限也能保证基本输出量。
  const minTokensNeeded = Math.max(2000, episodeCount * 2200);

  // 注意：不使用 json_mode=true，因为 response_format:json_object 要求返回 JSON 对象而非数组，
  // 会导致模型将数组包成 {"episodes":[...]} 对象，破坏解析逻辑。依靠 prompt 本身约束格式即可。
  const rawText = await aiClient.generateText(db, log, 'text', userPrompt, systemPrompt, {
    scene_key: 'story_generation',
    model: body.model || undefined,
    temperature: 0.8,
    min_max_tokens: minTokensNeeded,
  });

  log && log.info && log.info('Story raw response', {
    text_length: (rawText || '').length,
    episode_count: episodeCount,
    text_preview: (rawText || '').slice(0, 200),
  });

  // 解析 JSON，支持多种 AI 返回格式
  let parsed = null;
  try {
    parsed = safeParseAIJSON(rawText, log);
  } catch (e) {
    log && log.warn && log.warn('Story JSON parse failed', { error: e.message });
  }

  // 规范化为集数数组，兼容以下常见 AI 输出格式：
  // 1. 直接数组 [{episode,title,content}, ...]
  // 2. 包装对象 { episodes: [...] } 或 { data: [...] }
  // 3. 单个对象 {episode:1, title, content}（只生成1集时）
  let episodeList = null;
  if (Array.isArray(parsed)) {
    episodeList = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const keys = Object.keys(parsed);
    // 找第一个 value 是数组的字段（如 episodes / data / items）
    const arrKey = keys.find(k => Array.isArray(parsed[k]));
    if (arrKey) {
      episodeList = parsed[arrKey];
    } else if (parsed.content || parsed.episode) {
      // 单集对象
      episodeList = [parsed];
    }
  }

  if (episodeList && episodeList.length > 0) {
    const result = episodeList.map((ep, i) => ({
      episode: Number(ep.episode ?? i + 1),
      title: (ep.title || `第${Number(ep.episode ?? i + 1)}集`).trim(),
      content: (ep.content || ep.script || ep.text || ep.body || '').trim(),
    })).filter(ep => ep.content.length > 0);

    if (result.length > 0) {
      log && log.info && log.info('Story episodes parsed', { count: result.length });
      return { episodes: result };
    }
  }

  // 兜底：JSON 解析失败或返回纯文本，把整段文本当作第 1 集正文；
  // 空/纯空白正文不能变成“成功”的空分集。
  log && log.warn && log.warn('Story JSON parse gave no valid episodes, treating as plain text', {
    text_length: (rawText || '').length,
  });
  const fallbackContent = (rawText || '').trim();
  if (!fallbackContent) {
    throw new Error('AI 未能生成有效剧本内容');
  }
  return {
    episodes: [{
      episode: 1,
      title: '第1集',
      content: fallbackContent,
    }],
  };
}

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'canceled', 'cancelled']);

function isTerminalTaskStatus(status) {
  return TERMINAL_TASK_STATUSES.has(String(status || ''));
}

/**
 * 条件更新进行中的任务：只有 task 仍属于本项目、类型匹配、未删除且状态为 pending/processing
 * 时才允许改写。任何 completed/failed/canceled 的终态都不会被迟到的流程复活。
 */
function touchActiveStoryTask(db, taskId, dramaId, { progress, message, error, failed } = {}) {
  const now = new Date().toISOString();
  if (failed) {
    return db.prepare(
      `UPDATE async_tasks
       SET status = 'failed', error = ?, progress = 0, completed_at = ?, updated_at = ?
       WHERE id = ? AND type = 'story_generation' AND resource_id = ?
         AND deleted_at IS NULL AND status IN ('pending', 'processing')`
    ).run(error || '', now, now, taskId, String(dramaId)).changes;
  }
  return db.prepare(
    `UPDATE async_tasks
     SET status = 'processing', progress = ?, message = ?, updated_at = ?
     WHERE id = ? AND type = 'story_generation' AND resource_id = ?
       AND deleted_at IS NULL AND status IN ('pending', 'processing')`
  ).run(progress ?? 0, message || '', now, taskId, String(dramaId)).changes;
}

function failActiveStoryTask(db, taskId, dramaId, errMsg) {
  return touchActiveStoryTask(db, taskId, dramaId, { failed: true, error: errMsg });
}

/**
 * 生成结果的唯一提交入口：在一个 IMMEDIATE 事务中重新读取项目/任务/最大集号，
 * 只追加新分集，保留已有分集的 id/正文/关联/删除状态，并完成任务结果。
 * 任务重放（已完成/已失败/已删除/类型或项目不匹配）不会重复追加。
 */
function commitStoryGeneration(db, log, { taskId, dramaId, episodes, outline } = {}) {
  const did = Number(dramaId);
  if (!Number.isInteger(did) || did <= 0) throw new Error('drama_id 无效');
  if (!Array.isArray(episodes) || episodes.length === 0) throw new Error('没有可保存的生成分集');

  // 整批校验在事务之前完成：任何空/纯空白正文都拒绝整批，绝不部分追加。
  for (let i = 0; i < episodes.length; i += 1) {
    const ep = episodes[i];
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) {
      throw new Error(`生成分集第${i + 1}集格式无效`);
    }
    const content = String(ep?.script_content ?? ep?.content ?? '').trim();
    if (!content) throw new Error(`生成分集第${i + 1}集正文为空，拒绝保存`);
  }

  const commit = db.transaction(() => {
    const task = db.prepare(
      'SELECT * FROM async_tasks WHERE id = ? AND deleted_at IS NULL'
    ).get(taskId);
    if (!task) return { committed: false, reason: 'task_not_found' };
    if (task.type !== 'story_generation') return { committed: false, reason: 'task_type_mismatch' };
    if (String(task.resource_id ?? '') !== String(did)) {
      return { committed: false, reason: 'task_resource_mismatch' };
    }
    // 生成期间被取消/失败，或任务已经提交过：禁止迟到追加
    if (isTerminalTaskStatus(task.status)) {
      return { committed: false, reason: 'task_terminal', task_status: task.status };
    }

    const drama = db.prepare('SELECT id FROM dramas WHERE id = ? AND deleted_at IS NULL').get(did);
    if (!drama) return { committed: false, reason: 'drama_not_found' };

    // 事务内重新计算最大集号（含软删除行，避免复用编号）；空项目自然从 1 开始
    const maxRow = db.prepare(
      'SELECT MAX(episode_number) AS max_number FROM episodes WHERE drama_id = ?'
    ).get(did);
    let nextNumber = Number(maxRow?.max_number || 0) + 1;

    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO episodes (drama_id, episode_number, title, script_content, description, duration, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?)`
    );
    const appended = [];
    for (const ep of episodes) {
      const title = (ep?.title || `第${nextNumber}集`).toString().trim() || `第${nextNumber}集`;
      const content = String(ep?.script_content ?? ep?.content ?? '').trim();
      const description = ep?.description ?? null;
      const duration = Number(ep?.duration) || 0;
      const info = insert.run(did, nextNumber, title, content, description, duration, now, now);
      appended.push({ id: Number(info.lastInsertRowid), episode_number: nextNumber });
      nextNumber += 1;
    }

    // 只保存允许的梗概字段，绝不用任务请求里的 title 改名已有项目
    if (outline && typeof outline === 'object') {
      const allowed = {};
      for (const key of ['summary', 'genre', 'style', 'metadata', 'tags', 'thumbnail']) {
        if (key in outline) allowed[key] = outline[key];
      }
      if (Object.keys(allowed).length > 0) {
        dramaService.saveOutline(db, log, did, allowed);
      }
    }

    // 分集数是项目上的派生字段：无论是否有 outline，都按当前未删除分集回写并刷新 updated_at。
    const liveCount = db.prepare(
      'SELECT COUNT(*) AS c FROM episodes WHERE drama_id = ? AND deleted_at IS NULL'
    ).get(did).c;
    db.prepare('UPDATE dramas SET total_episodes = ?, updated_at = ? WHERE id = ?')
      .run(liveCount, now, did);

    const result = {
      drama_id: did,
      episode_count: appended.length,
      appended_count: appended.length,
      episode_ids: appended.map((e) => e.id),
      episode_numbers: appended.map((e) => e.episode_number),
      first_episode_id: appended[0].id,
    };
    taskService.updateTaskResult(db, taskId, result);

    return { committed: true, ...result, appended };
  });

  // IMMEDIATE：并发提交同一任务时由 SQLite 写锁 + 事务内状态复查保证只提交一次
  return commit.immediate();
}

async function processStoryGeneration(db, log, taskId, req) {
  // 入口先做幂等/合法性检查，绝不把已完成或已失败的任务重新标成 processing
  const task = taskService.getTask(db, taskId);
  if (!task) {
    log.warn('Story generation task not found', { task_id: taskId });
    return;
  }
  if (task.type !== 'story_generation') {
    log.warn('Story generation task type mismatch', { task_id: taskId, type: task.type });
    return;
  }
  if (String(task.resource_id ?? '') !== String(Number(req.drama_id))) {
    log.warn('Story generation task resource mismatch', { task_id: taskId, resource_id: task.resource_id });
    return;
  }
  if (isTerminalTaskStatus(task.status)) {
    log.info('Story generation task already terminal, skip', { task_id: taskId, status: task.status });
    return;
  }

  const dramaId = Number(req.drama_id);
  // 原子认领：只在任务仍为非终态时进入 processing；并发取消/已完成不会被覆盖。
  const claimed = touchActiveStoryTask(db, taskId, dramaId, { progress: 10, message: '正在生成剧本...' });
  if (claimed === 0) {
    log.info('Story generation task no longer claimable, skip', { task_id: taskId });
    return;
  }

  try {
    const result = await generateStory(db, log, req);
    const episodes = result?.episodes || [];
    if (episodes.length === 0) {
      failActiveStoryTask(db, taskId, dramaId, 'AI 未能生成剧本');
      return;
    }

    // 生成期间可能被取消；guarded 更新不会复活终态，后续 commit 也会再次复查。
    touchActiveStoryTask(db, taskId, dramaId, { progress: 75, message: '正在保存剧本...' });

    const outline = {};
    if (req.summary) outline.summary = req.summary;
    if (req.genre) outline.genre = req.genre;
    if (req.drama_style) outline.style = req.drama_style;
    if (req.metadata) outline.metadata = req.metadata;
    // req.title 只用于新建项目，生成提交永不改名

    const committed = commitStoryGeneration(db, log, {
      taskId,
      dramaId,
      episodes,
      outline,
    });
    if (!committed.committed) {
      // 终态/任务不存在不覆盖；项目缺失或任务信息不一致则安全失败，避免永远 processing。
      if (committed.reason !== 'task_terminal' && committed.reason !== 'task_not_found') {
        const msg = committed.reason === 'drama_not_found'
          ? '项目不存在，无法保存剧本'
          : '任务状态异常，无法保存剧本';
        failActiveStoryTask(db, taskId, dramaId, msg);
      }
      log.info('Story generation commit skipped', {
        task_id: taskId,
        drama_id: dramaId,
        reason: committed.reason,
      });
      return;
    }
    log.info('Story generation completed and saved', {
      task_id: taskId,
      drama_id: dramaId,
      episode_count: committed.appended.length,
      episode_numbers: committed.episode_numbers,
    });
  } catch (err) {
    log.error('processStoryGeneration failed', { task_id: taskId, error: err.message });
    // 只失败仍处于 pending/processing 的任务；并发调用中较早成功提交的任务结果不会被覆盖。
    failActiveStoryTask(db, taskId, dramaId, err.message || '故事生成失败');
  }
}

function startStoryGeneration(db, log, req) {
  const dramaId = String(req.drama_id || '');
  if (!dramaId) throw new Error('drama_id 必填');
  if (!dramaService.getDramaById(db, Number(dramaId))) {
    throw new Error('项目不存在');
  }

  const existing = db.prepare(
    `SELECT id FROM async_tasks
     WHERE resource_id = ? AND type = 'story_generation'
       AND status IN ('pending', 'processing') AND deleted_at IS NULL
     ORDER BY created_at DESC LIMIT 1`
  ).get(dramaId);
  if (existing) {
    log.info('Story generation already running', { task_id: existing.id, drama_id: dramaId });
    return existing.id;
  }

  const task = taskService.createTask(db, log, 'story_generation', dramaId);
  setImmediate(() => {
    processStoryGeneration(db, log, task.id, req).catch((err) => {
      log.error('processStoryGeneration fatal', { error: err.message, task_id: task.id });
      // 外层兜底也只失败非终态任务，绝不覆盖已完成结果。
      failActiveStoryTask(db, task.id, task.resource_id, err.message || '故事生成失败');
    });
  });
  return task.id;
}

module.exports = {
  generateStory,
  startStoryGeneration,
  processStoryGeneration,
  commitStoryGeneration,
};
