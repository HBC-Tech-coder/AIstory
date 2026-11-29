'use strict';

/**
 * /api/v1/media-tools router (factory).
 *
 * Mount suggestion (parent already owns this, do NOT edit routes/index.js here):
 *
 *   const { createMediaToolsRouter } = require('./mediaTools');
 *   ...
 *   r.use('/media-tools', createMediaToolsRouter({ db, log, cfg, generation }));
 *
 * Every route (including HEAD) runs the same local-only guard:
 *   - request socket must be loopback (127.0.0.1 / ::1 / ::ffff:127.0.0.1)
 *   - reject any non-empty Origin header
 *   - require X-Aistory-Media-Owner: 32..64 lowercase hex
 * This is a local Next.js proxy constraint, NOT public-network auth.
 */

const express = require('express');
const multer = require('multer');

const catalog = require('../services/mediaToolsCatalog');
const { MediaToolsError, createMediaToolsCore } = require('../services/mediaToolsCore');
const { OWNER_RE, createMediaToolsAssets, repairDisplayName } = require('../services/mediaToolsAssets');

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const MAX_MULTIPART_BYTES = 45 * 1024 * 1024;

function isLoopbackAddress(address) {
  return LOOPBACK_ADDRESSES.has(String(address || ''));
}

function ok(res, data, status = 200) {
  res.status(status).json({ ok: true, data });
}

function fail(res, status, code, error) {
  if (res.headersSent) return;
  res.status(status).json({ ok: false, error: String(error || code), code: String(code) });
}

function mediaToolsGuard(req, res, next) {
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
    return fail(res, 403, 'LOOPBACK_REQUIRED', '仅允许本机代理访问');
  }
  const origin = req.headers && req.headers.origin;
  const originText = Array.isArray(origin) ? origin.join(',') : origin;
  if (typeof originText === 'string' && originText.trim() !== '') {
    return fail(res, 403, 'ORIGIN_FORBIDDEN', '不接受带 Origin 的请求');
  }
  const owner = req.headers && req.headers['x-aistory-media-owner'];
  if (typeof owner !== 'string' || owner === '') {
    return fail(res, 401, 'OWNER_REQUIRED', '缺少 X-Aistory-Media-Owner');
  }
  if (!OWNER_RE.test(owner)) {
    return fail(res, 403, 'OWNER_INVALID', 'X-Aistory-Media-Owner 必须为 32-64 位小写十六进制');
  }
  req.aistoryOwner = owner;
  return next();
}

function failFromError(res, log, err) {
  const known = err instanceof MediaToolsError || (err && (err.name === 'MediaToolsError' || err.name === 'CatalogError' || (err.name === 'MediaToolError' && err.expose === true)));
  let status = Number(err && err.status);
  if (!Number.isInteger(status) || status < 400 || status > 599) status = 500;
  const code = known && typeof err.code === 'string' && err.code ? err.code : status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST';
  let message = known && err.message ? String(err.message) : status >= 500 ? '服务器内部错误' : '请求处理失败';
  if (status >= 500 && !known) message = '服务器内部错误';
  if (log && typeof log.error === 'function' && status >= 500) {
    log.error('[media-tools] route error', { status, code });
  }
  fail(res, status, code, message);
}

function createMediaToolsRouter({ db, log, cfg, generation, assets, transport, fetchImpl, lookup } = {}) {
  const router = express.Router();
  const logger = log || { info() {}, warn() {}, error() {} };
  const assetsApi = assets || createMediaToolsAssets({ cfg, log: logger });
  cfg = { ...cfg, mediaToolsRoot: assetsApi.root };
  const core = createMediaToolsCore({
    db,
    log: logger,
    cfg,
    generation,
    assets: assetsApi,
    transport,
    fetchImpl,
    lookup,
  });

  router.use(mediaToolsGuard);

  const uploadSingle = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_MULTIPART_BYTES, files: 1, fields: 16, parts: 24 },
  }).single('file');

  function parseMultipart(req, res, next) {
    uploadSingle(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') {
        return fail(res, 413, 'FILE_TOO_LARGE', '文件超过 45MB 上传上限');
      }
      return fail(res, 400, 'INVALID_MULTIPART', '上传请求格式错误');
    });
  }

  const wrap = (handler) => async (req, res) => {
    try {
      const data = await handler(req, res);
      if (!res.headersSent) ok(res, data);
    } catch (err) {
      failFromError(res, logger, err);
    }
  };

  router.get(
    '/capabilities',
    wrap(async () => core.getCapabilities())
  );

  router.post(
    '/uploads',
    parseMultipart,
    wrap(async (req) => {
      const file = req.file;
      if (!file || !Buffer.isBuffer(file.buffer)) {
        throw new MediaToolsError('缺少上传文件', 'MISSING_FILE', 400);
      }
      const kind = req.body && req.body.kind;
      const asset = await core.uploadAsset(req.aistoryOwner, {
        kind,
        buffer: file.buffer,
        name: repairDisplayName(file.originalname),
        declaredMime: file.mimetype,
      });
      return { asset };
    })
  );

  function serveFile(req, res) {
    const got = core.getFile(req.aistoryOwner, req.params.uuid);
    if (!got) return fail(res, 404, 'ASSET_NOT_FOUND', '资产不存在');
    const { asset, buffer } = got;
    const total = buffer.length;
    const range = core.parseByteRange(req.headers.range, total);
    res.setHeader('Content-Type', asset.mime);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      `inline; filename*=UTF-8''${encodeURIComponent(asset.name)}`
    );
    if (range && range.invalid) {
      res.setHeader('Content-Range', `bytes */${total}`);
      res.setHeader('Content-Length', '0');
      return res.status(416).end();
    }
    if (range) {
      const length = range.end - range.start + 1;
      res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${total}`);
      res.setHeader('Content-Length', String(length));
      res.status(206);
      if (req.method === 'HEAD') return res.end();
      return res.end(buffer.subarray(range.start, range.end + 1));
    }
    res.setHeader('Content-Length', String(total));
    res.status(200);
    if (req.method === 'HEAD') return res.end();
    return res.end(buffer);
  }

  router.get('/files/:uuid', (req, res) => {
    try {
      serveFile(req, res);
    } catch (err) {
      failFromError(res, logger, err);
    }
  });
  router.head('/files/:uuid', (req, res) => {
    try {
      serveFile(req, res);
    } catch (err) {
      failFromError(res, logger, err);
    }
  });

  router.delete(
    '/files/:uuid',
    wrap(async (req) => {
      const deleted = core.deleteFile(req.aistoryOwner, req.params.uuid);
      if (!deleted) throw new MediaToolsError('资产不存在', 'ASSET_NOT_FOUND', 404);
      return { deleted: true };
    })
  );

  router.post(
    '/understand',
    wrap(async (req) => core.understand(req.aistoryOwner, req.body || {}))
  );

  router.post(
    '/generate',
    wrap(async (req) => core.generate(req.aistoryOwner, req.body || {}))
  );

  router.get('/jobs', wrap(async req => {
    const mod = generation || require('../services/mediaToolsGeneration');
    return mod.listJobs({ db,cfg,log:logger,owner:req.aistoryOwner,assets:assetsApi,catalog });
  }));

  router.get('/active-jobs', wrap(async req => {
    const mod = generation || require('../services/mediaToolsGeneration');
    return mod.listActiveJobs({ db,cfg,log:logger,owner:req.aistoryOwner });
  }));

  router.post('/audio-conversions', wrap(async req => {
    const mod=generation||require('../services/mediaToolsGeneration');
    return mod.convertAudio({db,cfg,log:logger,owner:req.aistoryOwner,assets:assetsApi,body:req.body||{}});
  }));
  router.get('/audio-conversions/:sourceAssetId', wrap(async req => {
    const mod=generation||require('../services/mediaToolsGeneration');
    return mod.listAudioConversions({db,cfg,log:logger,owner:req.aistoryOwner,
      assets:assetsApi,sourceAssetId:req.params.sourceAssetId});
  }));

  router.post('/video-conversions', wrap(async req => {
    const mod = generation || require('../services/mediaToolsGeneration');
    return mod.convertVideo({ db, cfg, log: logger, owner: req.aistoryOwner, assets: assetsApi, body: req.body || {} });
  }));
  router.get('/video-conversions/:sourceAssetId', wrap(async req => {
    const mod = generation || require('../services/mediaToolsGeneration');
    return mod.listVideoConversions({ db, cfg, log: logger, owner: req.aistoryOwner,
      assets: assetsApi, sourceAssetId: req.params.sourceAssetId });
  }));

  router.get('/jobs/:id', wrap(async req => {
    const mod = generation || require('../services/mediaToolsGeneration');
    // Retry delivery is an explicit opt-in: only the exact query value "1"
    // reaches getJob. Any other value (or no query) keeps the default read.
    return mod.getJob({
      db,cfg,log:logger,owner:req.aistoryOwner,id:req.params.id,assets:assetsApi,catalog,
      retryDelivery: req.query.retryDelivery === '1',
    });
  }));

  router.post('/sound-config', wrap(async req => {
    const {saveSoundConfig} = require('../services/mediaToolsSoundConfig');
    return saveSoundConfig({db, cfg, log:logger, body:req.body || {}});
  }));

  // Delegated video / speech / sound generation. The module is loaded lazily by
  // the core (`../services/mediaToolsGeneration`) or injected via `generation`.
  for (const kind of ['video', 'speech', 'sound']) {
    router.post(
      `/generate/${kind}`,
      wrap(async (req) => core.generate(req.aistoryOwner, { ...(req.body || {}), kind }))
    );
  }

  return router;
}

module.exports = {
  createMediaToolsRouter,
  mediaToolsGuard,
  isLoopbackAddress,
  MAX_MULTIPART_BYTES,
  decodeMultipartFilename: repairDisplayName,
  catalog,
};
