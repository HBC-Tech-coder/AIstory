'use strict';

// 场景单图旧库兼容：旧 scenes 只有四宫格 polished_prompt，没有 polished_prompt_single。
// 本测试用 better-sqlite3 内存库复现旧 schema，执行真实迁移，并验证单图服务不误用/不复制旧四宫格值。

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const { runMigrationsAndEnsure } = require('../src/db/migrate');
const sceneService = require('../src/services/sceneService');
const aiClient = require('../src/services/aiClient');
const imageClient = require('../src/services/imageClient');

const LOG = { info() {}, warn() {}, error() {}, debug() {} };
const CFG = { style: { default_style_zh: '真人写实', default_style_en: 'photorealistic' } };

const LEGACY_FOUR_GRID_PROMPT = 'LEGACY_FOUR_GRID_MARKER: 2x2 grid reference prompt from old database';
const SINGLE_AI_DESCRIPTION = 'SINGLE_VIEW_MARKER: one continuous scene description from text AI';

function columnInfo(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all();
}

/** 用仓库真实 01_init.sql 建旧库，再补上旧版启动时 ensureColumns 曾加过的 polished_prompt。 */
function createLegacyDb() {
  const db = new Database(':memory:');
  const initSql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '01_init.sql'), 'utf8');
  db.exec(initSql);
  // 旧版本启动时兜底补过 polished_prompt（四宫格），但从未有 polished_prompt_single。
  db.exec('ALTER TABLE scenes ADD COLUMN polished_prompt TEXT');

  assert.equal(columnInfo(db, 'scenes').some((c) => c.name === 'polished_prompt_single'), false);

  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO dramas (id, title, style, metadata, created_at, updated_at) VALUES (1, '旧剧', 'realistic', NULL, ?, ?)"
  ).run(now, now);
  db.prepare(
    `INSERT INTO scenes (id, drama_id, location, time, prompt, polished_prompt, status, created_at, updated_at)
     VALUES (1, 1, '旧场景地点', '夜晚', '旧场景原始描述', ?, 'draft', ?, ?)`
  ).run(LEGACY_FOUR_GRID_PROMPT, now, now);
  return db;
}

function sceneRow(db, id) {
  return db.prepare('SELECT polished_prompt, polished_prompt_single FROM scenes WHERE id = ?').get(id);
}

describe('scenes 旧 schema 迁移（polished_prompt_single）', () => {
  it('真实迁移跑两遍幂等，追加 nullable TEXT，旧四宫格值未动且不回填', () => {
    assert.equal(typeof runMigrationsAndEnsure, 'function');
    assert.equal(runMigrationsAndEnsure.length, 1, 'runMigrationsAndEnsure 接收一个 database 参数');

    const db = createLegacyDb();
    try {
      runMigrationsAndEnsure(db);
      const afterFirst = columnInfo(db, 'scenes');
      const singles = afterFirst.filter((c) => c.name === 'polished_prompt_single');
      assert.equal(singles.length, 1);
      assert.equal(singles[0].type, 'TEXT');
      assert.equal(singles[0].notnull, 0);
      assert.equal(singles[0].dflt_value, null);

      const firstRow = sceneRow(db, 1);
      assert.equal(firstRow.polished_prompt, LEGACY_FOUR_GRID_PROMPT);
      assert.equal(firstRow.polished_prompt_single, null);

      // 第二遍仍不报错、不重复加列、不改旧值
      runMigrationsAndEnsure(db);
      const afterSecond = columnInfo(db, 'scenes');
      assert.deepEqual(
        afterSecond.map((c) => c.name),
        afterFirst.map((c) => c.name)
      );
      assert.equal(afterSecond.filter((c) => c.name === 'polished_prompt_single').length, 1);

      const secondRow = sceneRow(db, 1);
      assert.equal(secondRow.polished_prompt, LEGACY_FOUR_GRID_PROMPT);
      assert.equal(secondRow.polished_prompt_single, null);
    } finally {
      db.close();
    }
  });
});

describe('场景单图生成不复用旧四宫格提示词', () => {
  const originalGenerateText = aiClient.generateText;
  const originalCreateAndGenerateImage = imageClient.createAndGenerateImage;

  afterEach(() => {
    aiClient.generateText = originalGenerateText;
    imageClient.createAndGenerateImage = originalCreateAndGenerateImage;
  });

  it('首次生成保存单图提示词，再次生成复用且不调用文本模型，四宫格值不变', async () => {
    const db = createLegacyDb();
    runMigrationsAndEnsure(db);

    const textCalls = [];
    const imageCalls = [];
    aiClient.generateText = async (...args) => {
      textCalls.push(args);
      return SINGLE_AI_DESCRIPTION;
    };
    imageClient.createAndGenerateImage = (database, log, opts) => {
      imageCalls.push(opts);
      return { id: 42, image_url: '/static/scene-single.png' };
    };

    try {
      const first = await sceneService.generateSceneSingleImage(db, LOG, CFG, 1);
      assert.equal(first.ok, true);
      assert.equal(first.image_generation.id, 42);
      assert.equal(textCalls.length, 1);
      assert.equal(imageCalls.length, 1);

      const firstPrompt = imageCalls[0].prompt;
      assert.ok(firstPrompt.includes(SINGLE_AI_DESCRIPTION), '单图提示词应来自本次文本AI描述');
      assert.equal(firstPrompt.includes('LEGACY_FOUR_GRID_MARKER'), false, '不得复用旧四宫格 polished_prompt');

      const afterFirst = sceneRow(db, 1);
      assert.equal(afterFirst.polished_prompt, LEGACY_FOUR_GRID_PROMPT, '旧四宫格值不得被覆盖');
      assert.equal(afterFirst.polished_prompt_single, firstPrompt, '单图提示词应保存到新列');
      assert.notEqual(afterFirst.polished_prompt_single, LEGACY_FOUR_GRID_PROMPT);

      // 第二次：复用已保存的单图提示词，不再调用文本模型
      textCalls.length = 0;
      imageCalls.length = 0;
      const second = await sceneService.generateSceneSingleImage(db, LOG, CFG, 1);
      assert.equal(second.ok, true);
      assert.equal(textCalls.length, 0, '后续单图生成不应调用文本模型');
      assert.equal(imageCalls.length, 1);
      assert.equal(imageCalls[0].prompt, firstPrompt);

      const afterSecond = sceneRow(db, 1);
      assert.equal(afterSecond.polished_prompt, LEGACY_FOUR_GRID_PROMPT);
      assert.equal(afterSecond.polished_prompt_single, firstPrompt);
    } finally {
      aiClient.generateText = originalGenerateText;
      imageClient.createAndGenerateImage = originalCreateAndGenerateImage;
      db.close();
    }
  });
});
