'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const Database = require('better-sqlite3');
const imageClient = require('../src/services/imageClient');
const uploadService = require('../src/services/uploadService');
const { ARK_CDN_HOST } = require('../src/services/mediaToolsDownload');

test('only the latest asset generation may update the visible character or scene', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE image_generations (id INTEGER PRIMARY KEY, character_id INTEGER, scene_id INTEGER)');
    db.prepare('INSERT INTO image_generations (id, character_id, scene_id) VALUES (?, ?, ?)').run(115, 21, null);
    db.prepare('INSERT INTO image_generations (id, character_id, scene_id) VALUES (?, ?, ?)').run(119, 21, null);
    db.prepare('INSERT INTO image_generations (id, character_id, scene_id) VALUES (?, ?, ?)').run(120, null, 6);
    const latest = imageClient._internals.isLatestAssetGeneration;
    assert.equal(latest(db, 'character_id', 21, 115), false);
    assert.equal(latest(db, 'character_id', 21, 119), true);
    assert.equal(latest(db, 'scene_id', 6, 120), true);
  } finally {
    db.close();
  }
});

test('signed Ark image GET pins only the exact HTTPS CDN origin', async () => {
  const pin = uploadService._internals.shouldPinArkImage;
  assert.equal(pin(new URL(`https://${ARK_CDN_HOST}/image.png`)), true);
  assert.equal(pin(new URL(`https://${ARK_CDN_HOST}:443/image.png`)), true);
  assert.equal(pin(new URL(`http://${ARK_CDN_HOST}/image.png`)), false);
  assert.equal(pin(new URL(`https://${ARK_CDN_HOST}:8443/image.png`)), false);
  assert.equal(pin(new URL(`https://${ARK_CDN_HOST}.example.org/image.png`)), false);

  const originalRequest = https.request;
  const requests = [];
  https.request = (options) => {
    requests.push(options);
    const req = new EventEmitter();
    req.end = () => queueMicrotask(() => req.emit('error', new Error('fixture_closed')));
    req.destroy = () => {};
    return req;
  };
  try {
    await assert.rejects(uploadService._internals.downloadBufferViaNodeHttp(`https://${ARK_CDN_HOST}/image.png`), /fixture_closed/);
    await assert.rejects(uploadService._internals.downloadBufferViaNodeHttp(`https://${ARK_CDN_HOST}.example.org/image.png`), /fixture_closed/);
    assert.equal(requests[0].hostname, ARK_CDN_HOST);
    assert.equal(typeof requests[0].lookup, 'function');
    assert.notEqual(requests[0].rejectUnauthorized, false);
    assert.equal(requests[1].lookup, undefined);
  } finally {
    https.request = originalRequest;
  }
});
