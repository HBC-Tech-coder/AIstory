// Focused regression tests for story-generation persistence and ordinary episode saves.
// Uses temporary in-memory better-sqlite3 databases only (no runtime DB, no network, no AI calls).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

// Stub config BEFORE importing services: generateStory calls loadConfig() but tests never
// need (or read) real config/secrets. No provider request is ever made.
const configPath = require.resolve('../src/config');
require.cache[configPath] = {
  id: configPath,
  filename: configPath,
  loaded: true,
  exports: { loadConfig: () => ({}) },
};

const dramaService = require('../src/services/dramaService');
const storyGenerationService = require('../src/services/storyGenerationService');
const aiClient = require('../src/services/aiClient');

const log = {
  info() {},
  warn() {},
  error() {},
  errorw() {},
};

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE dramas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      description TEXT,
      genre TEXT,
      style TEXT DEFAULT 'realistic',
      tags TEXT,
      thumbnail TEXT,
      total_episodes INTEGER DEFAULT 1,
      total_duration INTEGER DEFAULT 0,
      status TEXT DEFAULT 'draft',
      metadata TEXT,
      created_at TEXT,
      updated_at TEXT,
      deleted_at TEXT
    );
    CREATE TABLE episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      drama_id INTEGER NOT NULL,
      episode_number INTEGER DEFAULT 0,
      title TEXT DEFAULT '',
      script_content TEXT,
      description TEXT,
      duration INTEGER DEFAULT 0,
      video_url TEXT,
      thumbnail TEXT,
      status TEXT DEFAULT 'draft',
      created_at TEXT,
      updated_at TEXT,
      deleted_at TEXT
    );
    CREATE TABLE async_tasks (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      progress INTEGER DEFAULT 0,
      message TEXT,
      resource_id TEXT,
      created_at TEXT,
      updated_at TEXT,
      completed_at TEXT,
      error TEXT,
      result TEXT,
      deleted_at TEXT
    );
    CREATE TABLE storyboards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      episode_id INTEGER,
      title TEXT,
      deleted_at TEXT
    );
  `);
  return db;
}

function seedDrama(db, { title = '原项目名', description = '旧简介' } = {}) {
  const now = new Date().toISOString();
  const info = db.prepare(
    'INSERT INTO dramas (title, description, style, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(title, description, 'realistic', JSON.stringify({ keep: true }), now, now);
  return Number(info.lastInsertRowid);
}

function seedEpisode(db, dramaId, number, content, extra = {}) {
  const now = new Date().toISOString();
  const info = db.prepare(
    `INSERT INTO episodes (drama_id, episode_number, title, script_content, description, duration, status, created_at, updated_at, deleted_at)
     VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`
  ).run(
    dramaId,
    number,
    extra.title ?? `第${number}集`,
    content,
    extra.description ?? null,
    extra.duration ?? 10,
    now,
    now,
    extra.deleted_at ?? null
  );
  return Number(info.lastInsertRowid);
}

function seedTask(db, dramaId, { id = 'task-1', status = 'processing', type = 'story_generation' } = {}) {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO async_tasks (id, type, status, progress, resource_id, created_at, updated_at)
     VALUES (?, ?, ?, 0, ?, ?, ?)`
  ).run(id, type, status, String(dramaId), now, now);
  return id;
}

function liveEpisodes(db, dramaId) {
  return db.prepare(
    'SELECT * FROM episodes WHERE drama_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC, id ASC'
  ).all(dramaId);
}

function allEpisodes(db, dramaId) {
  return db.prepare(
    'SELECT * FROM episodes WHERE drama_id = ? ORDER BY episode_number ASC, id ASC'
  ).all(dramaId);
}

function taskRow(db, id) {
  return db.prepare('SELECT * FROM async_tasks WHERE id = ?').get(id);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushUntil(predicate, maxTicks = 50) {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('condition not reached');
}

function storyJson(content = '生成正文1') {
  return JSON.stringify([{ episode: 1, title: 'AI第1集', content }]);
}

describe('story generation append commit', () => {
  it('appends generated #1 as #9, preserves 8 existing rows/related data and project title', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const ids = [];
    for (let i = 1; i <= 8; i += 1) ids.push(seedEpisode(db, dramaId, i, `手写正文${i}`));
    const related = db.prepare('INSERT INTO storyboards (episode_id, title) VALUES (?, ?)').run(ids[0], '关联分镜');
    const taskId = seedTask(db, dramaId);

    const result = storyGenerationService.commitStoryGeneration(db, log, {
      taskId,
      dramaId,
      episodes: [
        { episode: 1, title: 'AI第1集', content: '新正文1' },
        { episode: 2, title: 'AI第2集', content: '新正文2' },
      ],
      // title must never be accepted here
      outline: { title: '篡改后的项目名', summary: '新简介' },
    });

    assert.equal(result.committed, true);
    assert.deepEqual(result.episode_numbers, [9, 10]);
    assert.equal(result.episode_count, 2);
    assert.equal(result.episode_ids.length, 2);

    const live = liveEpisodes(db, dramaId);
    assert.equal(live.length, 10);
    for (let i = 0; i < 8; i += 1) {
      assert.equal(live[i].id, ids[i]);
      assert.equal(live[i].episode_number, i + 1);
      assert.equal(live[i].script_content, `手写正文${i + 1}`);
    }
    assert.equal(live[8].episode_number, 9);
    assert.equal(live[8].script_content, '新正文1');
    assert.equal(live[9].episode_number, 10);

    const drama = db.prepare('SELECT * FROM dramas WHERE id = ?').get(dramaId);
    assert.equal(drama.title, '原项目名');
    assert.equal(drama.description, '新简介');

    const relatedAfter = db.prepare('SELECT * FROM storyboards WHERE id = ?').get(related.lastInsertRowid);
    assert.equal(relatedAfter.episode_id, ids[0]);
    assert.equal(relatedAfter.deleted_at, null);

    const task = taskRow(db, taskId);
    assert.equal(task.status, 'completed');
    const taskResult = JSON.parse(task.result);
    assert.deepEqual(taskResult.episode_numbers, [9, 10]);
    assert.deepEqual(taskResult.episode_ids, result.episode_ids);
    assert.equal(taskResult.first_episode_id, result.episode_ids[0]);
    assert.equal(taskResult.episode_count, 2);
  });

  it('starts at #1 for an empty project', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskId = seedTask(db, dramaId);

    const result = storyGenerationService.commitStoryGeneration(db, log, {
      taskId,
      dramaId,
      episodes: [{ title: '第1集', content: '正文' }],
    });

    assert.equal(result.committed, true);
    assert.deepEqual(result.episode_numbers, [1]);
    assert.equal(liveEpisodes(db, dramaId).length, 1);
  });

  it('rejects the whole batch when any generated body is empty/whitespace (no partial append)', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const existingId = seedEpisode(db, dramaId, 1, '不可覆盖的手写正文');
    const taskId = seedTask(db, dramaId);

    assert.throws(
      () => storyGenerationService.commitStoryGeneration(db, log, {
        taskId,
        dramaId,
        episodes: [
          { title: '空占位', content: '   ' },
          { title: '有效占位', content: '生成正文' },
        ],
      }),
      /正文为空/
    );

    const live = liveEpisodes(db, dramaId);
    assert.equal(live.length, 1);
    assert.equal(live[0].id, existingId);
    assert.equal(live[0].script_content, '不可覆盖的手写正文');
    assert.equal(taskRow(db, taskId).status, 'processing');
    assert.equal(taskRow(db, taskId).result, null);
  });

  it('updates dramas.total_episodes to the live count when appending without outline', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    for (let i = 1; i <= 9; i += 1) seedEpisode(db, dramaId, i, `第${i}集正文`);
    db.prepare('UPDATE dramas SET total_episodes = 9 WHERE id = ?').run(dramaId);
    const taskId = seedTask(db, dramaId);

    const result = storyGenerationService.commitStoryGeneration(db, log, {
      taskId,
      dramaId,
      episodes: [{ title: '第10集', content: '第10集正文' }],
    });

    assert.equal(result.committed, true);
    assert.deepEqual(result.episode_numbers, [10]);
    const drama = db.prepare('SELECT * FROM dramas WHERE id = ?').get(dramaId);
    assert.equal(drama.total_episodes, 10);
    assert.equal(drama.title, '原项目名');
    assert.equal(drama.description, '旧简介');
    assert.ok(drama.updated_at);
  });

  it('sequential commits by two tasks allocate disjoint numbers', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskA = seedTask(db, dramaId, { id: 'task-a' });
    const taskB = seedTask(db, dramaId, { id: 'task-b' });

    const a = storyGenerationService.commitStoryGeneration(db, log, {
      taskId: taskA,
      dramaId,
      episodes: [{ title: 'A1', content: 'a1' }, { title: 'A2', content: 'a2' }],
    });
    const b = storyGenerationService.commitStoryGeneration(db, log, {
      taskId: taskB,
      dramaId,
      episodes: [{ title: 'B1', content: 'b1' }, { title: 'B2', content: 'b2' }],
    });

    assert.deepEqual(a.episode_numbers, [1, 2]);
    assert.deepEqual(b.episode_numbers, [3, 4]);
    assert.equal(liveEpisodes(db, dramaId).length, 4);
    assert.equal(taskRow(db, taskA).status, 'completed');
    assert.equal(taskRow(db, taskB).status, 'completed');
  });

  it('replaying the same task id does not append twice', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskId = seedTask(db, dramaId);

    const params = {
      taskId,
      dramaId,
      episodes: [{ title: 'AI1', content: 'one' }],
    };
    const first = storyGenerationService.commitStoryGeneration(db, log, params);
    const second = storyGenerationService.commitStoryGeneration(db, log, params);

    assert.equal(first.committed, true);
    assert.equal(second.committed, false);
    assert.equal(second.reason, 'task_terminal');
    assert.equal(liveEpisodes(db, dramaId).length, 1);
    assert.deepEqual(JSON.parse(taskRow(db, taskId).result).episode_numbers, [1]);
  });

  it('a task canceled during generation appends nothing', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskId = seedTask(db, dramaId, { status: 'failed' });
    db.prepare('UPDATE async_tasks SET error = ? WHERE id = ?').run('用户取消', taskId);

    const result = storyGenerationService.commitStoryGeneration(db, log, {
      taskId,
      dramaId,
      episodes: [{ title: 'late', content: 'late' }],
    });

    assert.equal(result.committed, false);
    assert.equal(result.reason, 'task_terminal');
    assert.equal(liveEpisodes(db, dramaId).length, 0);
    const task = taskRow(db, taskId);
    assert.equal(task.status, 'failed');
    assert.equal(task.result, null);
    assert.equal(task.error, '用户取消');
  });

  it('rejects tasks of another type or project', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const otherDramaId = seedDrama(db, { title: '另一个项目' });
    const wrongType = seedTask(db, dramaId, { id: 'wrong-type', type: 'image_generation' });
    const wrongResource = seedTask(db, dramaId, { id: 'wrong-resource' });

    const typed = storyGenerationService.commitStoryGeneration(db, log, {
      taskId: wrongType,
      dramaId,
      episodes: [{ content: 'x' }],
    });
    const resource = storyGenerationService.commitStoryGeneration(db, log, {
      taskId: wrongResource,
      dramaId: otherDramaId,
      episodes: [{ content: 'x' }],
    });

    assert.equal(typed.committed, false);
    assert.equal(resource.committed, false);
    assert.equal(allEpisodes(db, dramaId).length, 0);
    assert.equal(allEpisodes(db, otherDramaId).length, 0);
  });

  it('processStoryGeneration turns generated #1 into #9 without renaming the project', async () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    for (let i = 1; i <= 8; i += 1) seedEpisode(db, dramaId, i, `手写正文${i}`);
    const taskId = seedTask(db, dramaId, { status: 'pending' });
    const original = aiClient.generateText;
    aiClient.generateText = async () => JSON.stringify([
      { episode: 1, title: 'AI第1集', content: '生成正文1' },
      { episode: 2, title: 'AI第2集', content: '生成正文2' },
    ]);
    try {
      await storyGenerationService.processStoryGeneration(db, log, taskId, {
        drama_id: dramaId,
        premise: '测试梗概',
        title: '不应改写的标题',
        summary: '新简介',
      });
    } finally {
      aiClient.generateText = original;
    }

    const live = liveEpisodes(db, dramaId);
    assert.equal(live.length, 10);
    assert.deepEqual(live.slice(8).map((e) => e.episode_number), [9, 10]);
    assert.equal(live[8].script_content, '生成正文1');
    assert.equal(db.prepare('SELECT title FROM dramas WHERE id = ?').get(dramaId).title, '原项目名');

    const task = taskRow(db, taskId);
    assert.equal(task.status, 'completed');
    const taskResult = JSON.parse(task.result);
    assert.deepEqual(taskResult.episode_numbers, [9, 10]);
    assert.equal(taskResult.episode_count, 2);
    assert.equal(taskResult.first_episode_id, live[8].id);
  });

  it('processStoryGeneration leaves an already completed task untouched (no regeneration)', async () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskId = seedTask(db, dramaId, { status: 'completed' });
    db.prepare("UPDATE async_tasks SET progress = 100, result = ? WHERE id = ?")
      .run(JSON.stringify({ episode_count: 1 }), taskId);

    await storyGenerationService.processStoryGeneration(db, log, taskId, {
      drama_id: dramaId,
      premise: '不应再生成',
    });

    const task = taskRow(db, taskId);
    assert.equal(task.status, 'completed');
    assert.equal(task.progress, 100);
    assert.deepEqual(JSON.parse(task.result), { episode_count: 1 });
    assert.equal(allEpisodes(db, dramaId).length, 0);
  });

  it('processStoryGeneration never writes for a canceled/failed task', async () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskId = seedTask(db, dramaId, { status: 'failed' });
    db.prepare('UPDATE async_tasks SET error = ? WHERE id = ?').run('用户取消', taskId);

    await storyGenerationService.processStoryGeneration(db, log, taskId, {
      drama_id: dramaId,
      premise: '迟到的生成',
    });

    const task = taskRow(db, taskId);
    assert.equal(task.status, 'failed');
    assert.equal(task.error, '用户取消');
    assert.equal(allEpisodes(db, dramaId).length, 0);
  });

  it('does not insert a fallback empty episode when the model returns only whitespace', async () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskId = seedTask(db, dramaId, { status: 'pending' });
    const original = aiClient.generateText;
    aiClient.generateText = async () => '   \n  ';
    try {
      await storyGenerationService.processStoryGeneration(db, log, taskId, {
        drama_id: dramaId,
        premise: '空输出',
      });
    } finally {
      aiClient.generateText = original;
    }

    assert.equal(liveEpisodes(db, dramaId).length, 0);
    const task = taskRow(db, taskId);
    assert.equal(task.status, 'failed');
    assert.match(task.error, /未能生成有效剧本/);
  });

  it('cancel while awaiting the model -> resolving appends nothing and canceled state remains', async () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskId = seedTask(db, dramaId, { status: 'pending' });
    const gate = deferred();
    let calls = 0;
    const original = aiClient.generateText;
    aiClient.generateText = () => { calls += 1; return gate.promise; };
    try {
      const running = storyGenerationService.processStoryGeneration(db, log, taskId, {
        drama_id: dramaId,
        premise: '取消测试',
      });
      await flushUntil(() => calls === 1);
      db.prepare("UPDATE async_tasks SET status = 'failed', error = ? WHERE id = ?")
        .run('用户取消', taskId);
      gate.resolve(storyJson('迟到的正文'));
      await running;
    } finally {
      aiClient.generateText = original;
    }

    assert.equal(liveEpisodes(db, dramaId).length, 0);
    const task = taskRow(db, taskId);
    assert.equal(task.status, 'failed');
    assert.equal(task.error, '用户取消');
    assert.equal(task.result, null);
  });

  it('two simultaneous invocations resolve sequentially -> one append, completed result intact', async () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    seedEpisode(db, dramaId, 1, '已有正文');
    const taskId = seedTask(db, dramaId, { status: 'pending' });
    const gates = [];
    const original = aiClient.generateText;
    aiClient.generateText = () => {
      const gate = deferred();
      gates.push(gate);
      return gate.promise;
    };
    try {
      const first = storyGenerationService.processStoryGeneration(db, log, taskId, {
        drama_id: dramaId,
        premise: '并发1',
      });
      const second = storyGenerationService.processStoryGeneration(db, log, taskId, {
        drama_id: dramaId,
        premise: '并发2',
      });
      await flushUntil(() => gates.length === 2);

      gates[0].resolve(storyJson('第一次提交'));
      await flushUntil(() => taskRow(db, taskId).status === 'completed');
      const committedResult = taskRow(db, taskId).result;

      gates[1].resolve(storyJson('第二次提交'));
      await Promise.all([first, second]);

      const live = liveEpisodes(db, dramaId);
      assert.equal(live.length, 2);
      assert.deepEqual(live.map((e) => e.episode_number), [1, 2]);
      assert.equal(live[1].script_content, '第一次提交');
      const task = taskRow(db, taskId);
      assert.equal(task.status, 'completed');
      assert.equal(task.result, committedResult);
      assert.deepEqual(JSON.parse(task.result).episode_numbers, [2]);
    } finally {
      aiClient.generateText = original;
    }
  });

  it('a later rejecting duplicate invocation does not invalidate the earlier completed result', async () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskId = seedTask(db, dramaId, { status: 'pending' });
    const gates = [];
    const original = aiClient.generateText;
    aiClient.generateText = () => {
      const gate = deferred();
      gates.push(gate);
      return gate.promise;
    };
    try {
      const first = storyGenerationService.processStoryGeneration(db, log, taskId, {
        drama_id: dramaId,
        premise: '成功分支',
      });
      const second = storyGenerationService.processStoryGeneration(db, log, taskId, {
        drama_id: dramaId,
        premise: '失败分支',
      });
      await flushUntil(() => gates.length === 2);

      gates[0].resolve(storyJson('成功的正文'));
      await flushUntil(() => taskRow(db, taskId).status === 'completed');
      const completedResult = taskRow(db, taskId).result;

      gates[1].reject(new Error('模型第二次调用失败'));
      await Promise.all([first, second]);

      const live = liveEpisodes(db, dramaId);
      assert.equal(live.length, 1);
      assert.equal(live[0].script_content, '成功的正文');
      const task = taskRow(db, taskId);
      assert.equal(task.status, 'completed');
      assert.equal(task.result, completedResult);
      assert.equal(task.error, null);
    } finally {
      aiClient.generateText = original;
    }
  });

  it('a missing project fails the active task instead of leaving it processing forever', async () => {
    const db = createDb();
    const missingDramaId = 999;
    const taskId = seedTask(db, missingDramaId, { status: 'pending' });
    const original = aiClient.generateText;
    aiClient.generateText = async () => storyJson('正文');
    try {
      await storyGenerationService.processStoryGeneration(db, log, taskId, {
        drama_id: missingDramaId,
        premise: '项目已删除',
      });
    } finally {
      aiClient.generateText = original;
    }

    const task = taskRow(db, taskId);
    assert.equal(task.status, 'failed');
    assert.match(task.error, /项目不存在/);
    assert.equal(task.result, null);
  });

  it('rolls back appended episodes when completing the task fails', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const taskId = seedTask(db, dramaId);
    db.exec(`
      CREATE TRIGGER fail_task_completion
      BEFORE UPDATE ON async_tasks
      WHEN NEW.status = 'completed'
      BEGIN
        SELECT RAISE(ABORT, 'simulated task completion failure');
      END;
    `);

    assert.throws(
      () => storyGenerationService.commitStoryGeneration(db, log, {
        taskId,
        dramaId,
        episodes: [{ title: 'AI1', content: 'one' }, { title: 'AI2', content: 'two' }],
      }),
      /simulated task completion failure/
    );

    assert.equal(allEpisodes(db, dramaId).length, 0);
    const task = taskRow(db, taskId);
    assert.equal(task.status, 'processing');
    assert.equal(task.progress, 0);
    assert.equal(task.result, null);
  });

  it('never revives a soft-deleted episode or reuses its number', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    seedEpisode(db, dramaId, 1, 'live');
    const deletedId = seedEpisode(db, dramaId, 2, '已删除正文', {
      deleted_at: new Date().toISOString(),
    });
    const taskId = seedTask(db, dramaId);

    const result = storyGenerationService.commitStoryGeneration(db, log, {
      taskId,
      dramaId,
      episodes: [{ title: 'new', content: 'new' }],
    });
    assert.deepEqual(result.episode_numbers, [3]);

    const deletedRow = db.prepare('SELECT * FROM episodes WHERE id = ?').get(deletedId);
    assert.notEqual(deletedRow.deleted_at, null);
    assert.equal(deletedRow.script_content, '已删除正文');

    // ordinary targeted save by deleted id is ignored, not resurrected
    const ok = dramaService.saveEpisodes(db, log, dramaId, {
      episodes: [{ id: deletedId, title: '复活尝试' }],
    });
    assert.equal(ok, true);
    const stillDeleted = db.prepare('SELECT * FROM episodes WHERE id = ?').get(deletedId);
    assert.notEqual(stillDeleted.deleted_at, null);
    assert.equal(stillDeleted.title, '第2集');
  });
});

describe('ordinary saveEpisodes partial update', () => {
  it('keeps omitted episodes alive when saving a single episode', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const ids = [1, 2, 3].map((n) => seedEpisode(db, dramaId, n, `正文${n}`));

    const ok = dramaService.saveEpisodes(db, log, dramaId, {
      episodes: [{ episode_number: 2, title: '只改标题' }],
    });

    assert.equal(ok, true);
    const live = liveEpisodes(db, dramaId);
    assert.equal(live.length, 3);
    assert.deepEqual(live.map((e) => e.id), ids);
    assert.equal(live[1].title, '只改标题');
    assert.equal(live[1].script_content, '正文2');
    assert.equal(live[0].script_content, '正文1');
    assert.equal(live[2].script_content, '正文3');
  });

  it('supports targeted id updates and preserves omitted properties', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const id = seedEpisode(db, dramaId, 1, '原正文', {
      title: '原标题',
      description: '原描述',
      duration: 30,
    });

    dramaService.saveEpisodes(db, log, dramaId, {
      episodes: [{ id, title: '新标题' }],
    });

    const row = db.prepare('SELECT * FROM episodes WHERE id = ?').get(id);
    assert.equal(row.title, '新标题');
    assert.equal(row.script_content, '原正文');
    assert.equal(row.description, '原描述');
    assert.equal(row.duration, 30);
  });

  it('only deletes episodes explicitly listed in deleted_episode_ids', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const ids = [1, 2, 3].map((n) => seedEpisode(db, dramaId, n, `正文${n}`));

    dramaService.saveEpisodes(db, log, dramaId, {
      episodes: [],
      deleted_episode_ids: [ids[1]],
    });

    const live = liveEpisodes(db, dramaId);
    assert.deepEqual(live.map((e) => e.id), [ids[0], ids[2]]);
  });

  it('updates dramas.total_episodes after additions and explicit deletes', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const ids = [1, 2].map((n) => seedEpisode(db, dramaId, n, `正文${n}`));

    dramaService.saveEpisodes(db, log, dramaId, {
      episodes: [{ episode_number: 3, title: '新增', script_content: '新增正文' }],
    });
    assert.equal(db.prepare('SELECT total_episodes FROM dramas WHERE id = ?').get(dramaId).total_episodes, 3);

    dramaService.saveEpisodes(db, log, dramaId, {
      episodes: [],
      deleted_episode_ids: [ids[0]],
    });
    assert.equal(db.prepare('SELECT total_episodes FROM dramas WHERE id = ?').get(dramaId).total_episodes, 2);
  });

  it('rejects cross-project/missing explicit delete ids and rolls back valid updates in the same batch', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const otherDramaId = seedDrama(db, { title: '另一个项目' });
    const ownId = seedEpisode(db, dramaId, 1, '本项目正文');
    const otherId = seedEpisode(db, otherDramaId, 1, '别人的正文');

    assert.throws(
      () => dramaService.saveEpisodes(db, log, dramaId, {
        episodes: [{ id: ownId, title: '不应写入的新标题' }],
        deleted_episode_ids: [otherId],
      }),
      /不属于当前项目/
    );
    assert.throws(
      () => dramaService.saveEpisodes(db, log, dramaId, {
        episodes: [{ id: ownId, title: '不应写入的新标题2' }],
        deleted_episode_ids: [987654],
      }),
      /不存在/
    );

    assert.equal(db.prepare('SELECT title FROM episodes WHERE id = ?').get(ownId).title, '第1集');
    assert.equal(db.prepare('SELECT title FROM episodes WHERE id = ?').get(otherId).title, '第1集');
    assert.equal(liveEpisodes(db, dramaId).length, 1);
    assert.equal(liveEpisodes(db, otherDramaId).length, 1);
  });

  it('repeated explicit delete of an already deleted same-project id is idempotent', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const keptId = seedEpisode(db, dramaId, 1, '保留正文');
    const deletedId = seedEpisode(db, dramaId, 2, '删除正文');

    dramaService.saveEpisodes(db, log, dramaId, { episodes: [], deleted_episode_ids: [deletedId] });
    dramaService.saveEpisodes(db, log, dramaId, { episodes: [], deleted_episode_ids: [deletedId] });

    assert.deepEqual(liveEpisodes(db, dramaId).map((e) => e.id), [keptId]);
    assert.ok(db.prepare('SELECT deleted_at FROM episodes WHERE id = ?').get(deletedId).deleted_at);
  });

  it('validates the whole batch before writing anything', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    seedEpisode(db, dramaId, 1, '正文1');

    assert.throws(
      () => dramaService.saveEpisodes(db, log, dramaId, {
        episodes: [
          { episode_number: 1, title: '合法但不应写入' },
          { episode_number: 'not-a-number' },
        ],
      }),
      /episode_number/
    );

    const live = liveEpisodes(db, dramaId);
    assert.equal(live.length, 1);
    assert.equal(live[0].title, '第1集');
  });

  it('returns false for a missing project and writes nothing', () => {
    const db = createDb();
    assert.equal(
      dramaService.saveEpisodes(db, log, 999, { episodes: [{ episode_number: 1 }] }),
      false
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM episodes').get().c, 0);
  });
});
