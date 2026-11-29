// Focused regression tests for the explicit episode "append" intent.
// Temporary in-memory better-sqlite3 databases only (no runtime DB, network, provider or GPU calls).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const dramaService = require('../src/services/dramaService');
const dramaRoutes = require('../src/routes/drama');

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
    CREATE TABLE storyboards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      episode_id INTEGER,
      title TEXT,
      deleted_at TEXT
    );
  `);
  return db;
}

function seedDrama(db, { title = '追加测试项目' } = {}) {
  const now = new Date().toISOString();
  const info = db.prepare(
    'INSERT INTO dramas (title, style, metadata, total_episodes, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)'
  ).run(title, 'realistic', JSON.stringify({ keep: true }), now, now);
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

function liveEpisodes(db, dramaId) {
  return db.prepare(
    'SELECT * FROM episodes WHERE drama_id = ? AND deleted_at IS NULL ORDER BY episode_number ASC, id ASC'
  ).all(dramaId);
}

function allEpisodeCount(db, dramaId) {
  return db.prepare('SELECT COUNT(*) AS c FROM episodes WHERE drama_id = ?').get(dramaId).c;
}

function invokeRoute(db, { id = '1', body = {} } = {}) {
  const handler = dramaRoutes(db, {}, log).saveEpisodes;
  const captured = { status: null, json: null };
  const res = {
    status(code) { captured.status = code; return this; },
    json(payload) { captured.json = payload; return this; },
  };
  handler({ params: { id: String(id) }, body }, res);
  return captured;
}

describe('appendEpisodes explicit append intent', () => {
  it('gives a stale browser number a fresh number and leaves the real row 10 untouched', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    for (let i = 1; i <= 9; i += 1) seedEpisode(db, dramaId, i, `手写正文${i}`);

    // 另一个写者（例如故事生成）先追加了真正的第 10 集，并带有关联分镜。
    const generated = dramaService.appendEpisodes(db, log, dramaId, {
      episodes: [{ episode_number: 10, title: '真实第10集', script_content: '真实正文10' }],
    });
    assert.equal(generated.length, 1);
    assert.equal(generated[0].episode_number, 10);
    const real10 = db.prepare('SELECT * FROM episodes WHERE id = ?').get(generated[0].id);
    assert.equal(real10.script_content, '真实正文10');
    const storyboard = db.prepare('INSERT INTO storyboards (episode_id, title) VALUES (?, ?)')
      .run(real10.id, '关联分镜');
    const storyboardId = Number(storyboard.lastInsertRowid);

    // 过期页面仍以为下一集是 10，携带空正文追加：必须变成 11，绝不覆盖真实第 10 集。
    const stale = dramaService.appendEpisodes(db, log, dramaId, {
      episodes: [{ episode_number: 10, title: '过期页面新增', script_content: '' }],
    });
    assert.equal(stale.length, 1);
    assert.equal(stale[0].episode_number, 11);

    const after10 = db.prepare('SELECT * FROM episodes WHERE id = ?').get(real10.id);
    assert.equal(after10.episode_number, 10);
    assert.equal(after10.title, '真实第10集');
    assert.equal(after10.script_content, '真实正文10');
    assert.equal(after10.updated_at, real10.updated_at);
    const link = db.prepare('SELECT episode_id, title FROM storyboards WHERE id = ?').get(storyboardId);
    assert.equal(Number(link.episode_id), real10.id);
    assert.equal(link.title, '关联分镜');
    assert.equal(liveEpisodes(db, dramaId).length, 11);
  });

  it('never revives a soft-deleted row or reuses its number', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const deletedId = seedEpisode(db, dramaId, 8, '已删除正文', {
      title: '已删除第8集',
      deleted_at: new Date().toISOString(),
    });
    seedEpisode(db, dramaId, 1, '正文1');
    seedEpisode(db, dramaId, 2, '正文2');

    const inserted = dramaService.appendEpisodes(db, log, dramaId, {
      episodes: [{ episode_number: 8, title: '追加' }],
    });
    assert.equal(inserted[0].episode_number, 9);

    const deletedRow = db.prepare('SELECT * FROM episodes WHERE id = ?').get(deletedId);
    assert.ok(deletedRow.deleted_at);
    assert.equal(deletedRow.title, '已删除第8集');
    assert.equal(deletedRow.script_content, '已删除正文');
  });

  it('allocates unique, increasing numbers for two consecutive appends', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    for (let i = 1; i <= 9; i += 1) seedEpisode(db, dramaId, i, `正文${i}`);

    const first = dramaService.appendEpisodes(db, log, dramaId, {
      episodes: [{ episode_number: 1, title: 'A' }],
    });
    const second = dramaService.appendEpisodes(db, log, dramaId, {
      episodes: [{ episode_number: 1, title: 'B' }],
    });

    assert.equal(first[0].episode_number, 10);
    assert.equal(second[0].episode_number, 11);
    assert.notEqual(first[0].id, second[0].id);
    assert.deepEqual(
      liveEpisodes(db, dramaId).map((e) => e.episode_number),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
    );
  });

  it('inserts a batch in request order and returns the actual ids/numbers', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    seedEpisode(db, dramaId, 3, '正文3');

    const inserted = dramaService.appendEpisodes(db, log, dramaId, {
      episodes: [
        { episode_number: 1, title: '顺序一' },
        { title: '顺序二', script_content: '正文二' },
        { episode_number: 2, title: '顺序三' },
      ],
    });

    assert.deepEqual(inserted.map((e) => e.episode_number), [4, 5, 6]);
    assert.equal(new Set(inserted.map((e) => e.id)).size, 3);
    assert.deepEqual(
      liveEpisodes(db, dramaId).slice(-3).map((e) => e.title),
      ['顺序一', '顺序二', '顺序三']
    );
    assert.equal(liveEpisodes(db, dramaId).slice(-3)[1].script_content, '正文二');
  });

  it('rolls the whole batch back when any single insert fails', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    seedEpisode(db, dramaId, 1, '正文1');
    const before = allEpisodeCount(db, dramaId);
    const totalBefore = db.prepare('SELECT total_episodes FROM dramas WHERE id = ?').get(dramaId).total_episodes;
    db.exec(`
      CREATE TRIGGER fail_boom BEFORE INSERT ON episodes
      WHEN NEW.title = 'boom'
      BEGIN SELECT RAISE(ABORT, 'boom'); END;
    `);

    assert.throws(
      () => dramaService.appendEpisodes(db, log, dramaId, {
        episodes: [{ title: '合法新增' }, { title: 'boom' }],
      }),
      /boom/
    );

    assert.equal(allEpisodeCount(db, dramaId), before);
    assert.equal(liveEpisodes(db, dramaId).length, 1);
    assert.equal(
      db.prepare('SELECT total_episodes FROM dramas WHERE id = ?').get(dramaId).total_episodes,
      totalBefore
    );
  });

  it('rejects any browser-provided id before writing anything', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    seedEpisode(db, dramaId, 1, '正文1');

    assert.throws(
      () => dramaService.appendEpisodes(db, log, dramaId, {
        episodes: [{ title: '合法但不应写入' }, { id: 1, title: '试图更新已有分集' }],
      }),
      /不允许携带 id/
    );
    assert.equal(allEpisodeCount(db, dramaId), 1);
  });

  it('allows an empty append for a manual placeholder and only refreshes derived fields', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    seedEpisode(db, dramaId, 1, '正文1');
    db.prepare('UPDATE dramas SET updated_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', dramaId);
    const before = db.prepare('SELECT updated_at FROM dramas WHERE id = ?').get(dramaId).updated_at;

    const inserted = dramaService.appendEpisodes(db, log, dramaId, { episodes: [] });

    assert.deepEqual(inserted, []);
    assert.equal(allEpisodeCount(db, dramaId), 1);
    const drama = db.prepare('SELECT total_episodes, updated_at FROM dramas WHERE id = ?').get(dramaId);
    assert.equal(drama.total_episodes, 1);
    assert.notEqual(drama.updated_at, before);
  });

  it('keeps total_episodes live and returns safe null for a missing project', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    const deletedId = seedEpisode(db, dramaId, 1, '正文1');
    db.prepare('UPDATE episodes SET deleted_at = ? WHERE id = ?').run(new Date().toISOString(), deletedId);

    const inserted = dramaService.appendEpisodes(db, log, dramaId, {
      episodes: [{ title: '新增' }],
    });
    assert.equal(inserted[0].episode_number, 2);
    assert.equal(
      db.prepare('SELECT total_episodes FROM dramas WHERE id = ?').get(dramaId).total_episodes,
      1
    );

    assert.equal(dramaService.appendEpisodes(db, log, 999999, { episodes: [] }), null);
  });
});

describe('PUT /dramas/:id/episodes mode dispatch', () => {
  it('routes explicit append mode and returns the actual inserted ids/numbers', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    for (let i = 1; i <= 9; i += 1) seedEpisode(db, dramaId, i, `正文${i}`);

    const captured = invokeRoute(db, {
      id: dramaId,
      body: { mode: 'append', episodes: [{ episode_number: 10, title: '前端以为的10' }] },
    });

    assert.equal(captured.status, 200);
    assert.equal(captured.json.success, true);
    assert.equal(captured.json.data.message, '添加成功');
    assert.equal(captured.json.data.episodes.length, 1);
    assert.equal(captured.json.data.episodes[0].episode_number, 10);
    assert.ok(captured.json.data.episodes[0].id > 0);

    // 第二个过期追加仍然只新增，返回实际 11。
    const second = invokeRoute(db, {
      id: dramaId,
      body: { mode: 'append', episodes: [{ episode_number: 10, title: '过期再次追加' }] },
    });
    assert.equal(second.json.data.episodes[0].episode_number, 11);
    assert.equal(liveEpisodes(db, dramaId).length, 11);
  });

  it('keeps the legacy mode-absent response unchanged', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    seedEpisode(db, dramaId, 1, '正文1');

    const captured = invokeRoute(db, {
      id: dramaId,
      body: { episodes: [{ episode_number: 1, title: '定向改标题' }] },
    });

    assert.equal(captured.status, 200);
    assert.deepEqual(
      { success: captured.json.success, message: captured.json.data.message },
      { success: true, message: '保存成功' }
    );
    assert.equal('episodes' in captured.json.data, false);
    assert.equal(liveEpisodes(db, dramaId)[0].title, '定向改标题');
    assert.equal(liveEpisodes(db, dramaId)[0].script_content, '正文1');
  });

  it('rejects unknown modes without writing', () => {
    const db = createDb();
    const dramaId = seedDrama(db);
    seedEpisode(db, dramaId, 1, '正文1');

    const captured = invokeRoute(db, {
      id: dramaId,
      body: { mode: 'replace', episodes: [{ title: '不应写入' }] },
    });

    assert.equal(captured.status, 400);
    assert.equal(captured.json.success, false);
    assert.match(captured.json.error.message, /不支持的分集保存模式/);
    assert.equal(allEpisodeCount(db, dramaId), 1);
  });

  it('returns safe not-found for a missing project and bad request for invalid append input', () => {
    const db = createDb();

    const missing = invokeRoute(db, { id: 987654, body: { mode: 'append', episodes: [] } });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.success, false);

    const dramaId = seedDrama(db);
    const invalid = invokeRoute(db, {
      id: dramaId,
      body: { mode: 'append', episodes: [{ id: 5, title: '带 id' }] },
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.json.error.message, /不允许携带 id/);
    assert.equal(allEpisodeCount(db, dramaId), 0);
  });
});
