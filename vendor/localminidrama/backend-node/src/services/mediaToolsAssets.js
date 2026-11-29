'use strict';

/**
 * Private media-tools asset store.
 *
 * Assets live in a dedicated, NON-static directory so they are never exposed by
 * the existing /static mount:
 *   - cfg.database.path sibling: <dirname(database.path)>/media-tools-private
 *   - otherwise:                <cwd>/data/media-tools-private
 *
 * Layout:
 *   <root>/files/<uuid>.<ext>   opaque bytes, trusted path only
 *   <root>/meta/<uuid>.json     metadata (owner persisted), atomically written
 *   <root>/tmp/                 scratch space for validation
 *
 * Reusable by future audio/video worker modules through saveBuffer/getAsset/
 * readBytes/deleteAsset. No path from user input is ever joined directly.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWNER_RE = /^[0-9a-f]{32,64}$/;
const EXT_BY_MIME = Object.freeze({
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
  'audio/wav': '.wav',
  'audio/mpeg': '.mp3',
});
const MIME_BY_EXT = Object.freeze({
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
});
const ALLOWED_KINDS = new Set(['image', 'video', 'audio']);

function resolveAssetsRoot(cfg) {
  const dbPath = cfg && cfg.database && cfg.database.path;
  if (dbPath && typeof dbPath === 'string' && dbPath.trim()) {
    return path.join(path.dirname(path.resolve(dbPath)), 'media-tools-private');
  }
  return path.join(process.cwd(), 'data', 'media-tools-private');
}

function safeDisplayName(input) {
  let name = String(input == null ? '' : input).trim();
  // strip any path components and control characters; name is display only.
  name = name.replace(/[\u0000-\u001f\u007f]/g, '');
  name = name.replace(/\\/g, '/');
  name = name.split('/').filter(Boolean).pop() || '';
  name = name.replace(/^\.+/, '');
  if (name.length > 200) name = name.slice(0, 200);
  return name || 'file';
}

function repairDisplayName(value) {
  const name = String(value || '');
  if (!/[\u0080-\u00ff]/.test(name)) return name;
  const bytes = Buffer.from(name, 'latin1');
  const decoded = bytes.toString('utf8');
  if (decoded.includes('\ufffd') || !Buffer.from(decoded, 'utf8').equals(bytes)) return name;
  return /[^\u0000-\u00ff]/.test(decoded) ? decoded : name;
}

function assertOwner(owner) {
  if (typeof owner !== 'string' || !OWNER_RE.test(owner)) {
    const err = new Error('owner 无效');
    err.code = 'OWNER_INVALID';
    err.status = 403;
    throw err;
  }
  return owner;
}

function publicAsset(asset) {
  const out = {
    id: asset.id,
    kind: asset.kind,
    name: repairDisplayName(asset.name),
    url: `/api/studio-media/files/${asset.id}`,
    mime: asset.mime,
    bytes: asset.bytes,
  };
  if (asset.width != null) out.width = asset.width;
  if (asset.height != null) out.height = asset.height;
  if (asset.duration != null) out.duration = asset.duration;
  if (asset.sampleRate != null) out.sampleRate = asset.sampleRate;
  if (asset.channels != null) out.channels = asset.channels;
  if (asset.bitDepth != null) out.bitDepth = asset.bitDepth;
  return out;
}

function createMediaToolsAssets({ cfg, log, root } = {}) {
  const assetsRoot = root ? path.resolve(root) : resolveAssetsRoot(cfg);
  const filesDir = path.join(assetsRoot, 'files');
  const metaDir = path.join(assetsRoot, 'meta');
  const tmpDir = path.join(assetsRoot, 'tmp');

  for (const dir of [assetsRoot, filesDir, metaDir, tmpDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  function metaPath(id) {
    if (!UUID_RE.test(id)) return null;
    return path.join(metaDir, `${id}.json`);
  }

  function trustedFilePath(meta) {
    if (!meta || !UUID_RE.test(String(meta.id || ''))) return null;
    const ext = String(meta.ext || '').toLowerCase();
    if (!MIME_BY_EXT[ext]) return null;
    const filePath = path.resolve(filesDir, `${meta.id}${ext}`);
    const prefix = path.resolve(filesDir) + path.sep;
    if (!filePath.startsWith(prefix)) return null;
    return filePath;
  }

  function atomicWrite(target, data) {
    const tmp = path.join(tmpDir, `${path.basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    try {
      fs.renameSync(tmp, target);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw err;
    }
  }

  function readMeta(id) {
    const mp = metaPath(id);
    if (!mp) return null;
    let raw;
    try {
      raw = fs.readFileSync(mp, 'utf8');
    } catch (_) {
      return null;
    }
    try {
      const meta = JSON.parse(raw);
      if (!meta || typeof meta !== 'object') return null;
      if (String(meta.id) !== id) return null;
      return meta;
    } catch (_) {
      return null;
    }
  }

  /**
   * Persist validated bytes. `input`:
   * { buffer, kind, name, mime, width?, height?, duration?, sampleRate?, channels? }
   */
  function saveBuffer(owner, input = {}) {
    assertOwner(owner);
    const buffer = input.buffer;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      const err = new Error('资产内容为空');
      err.code = 'INVALID_MEDIA';
      err.status = 422;
      throw err;
    }
    const kind = String(input.kind || '').toLowerCase();
    if (!ALLOWED_KINDS.has(kind)) {
      const err = new Error('资产类型无效');
      err.code = 'INVALID_KIND';
      err.status = 400;
      throw err;
    }
    const mime = String(input.mime || '').toLowerCase();
    const ext = EXT_BY_MIME[mime];
    if (!ext) {
      const err = new Error('资产 MIME 不受支持');
      err.code = 'UNSUPPORTED_MEDIA_TYPE';
      err.status = 415;
      throw err;
    }
    if (!ext || (kind === 'image' && !mime.startsWith('image/')) ||
        (kind === 'video' && !mime.startsWith('video/')) ||
        (kind === 'audio' && !mime.startsWith('audio/'))) {
      const err = new Error('资产类型与 MIME 不匹配');
      err.code = 'UNSUPPORTED_MEDIA_TYPE';
      err.status = 415;
      throw err;
    }

    const id = crypto.randomUUID();
    const filePath = path.join(filesDir, `${id}${ext}`);
    const meta = {
      id,
      owner,
      kind,
      name: safeDisplayName(repairDisplayName(input.name)),
      mime,
      ext,
      bytes: buffer.length,
      width: Number.isFinite(Number(input.width)) ? Number(input.width) : undefined,
      height: Number.isFinite(Number(input.height)) ? Number(input.height) : undefined,
      duration: Number.isFinite(Number(input.duration)) ? Number(input.duration) : undefined,
      sampleRate: Number.isFinite(Number(input.sampleRate)) ? Number(input.sampleRate) : undefined,
      channels: Number.isFinite(Number(input.channels)) ? Number(input.channels) : undefined,
      bitDepth: Number.isFinite(Number(input.bitDepth)) ? Number(input.bitDepth) : undefined,
      createdAt: new Date().toISOString(),
    };
    for (const key of ['width', 'height', 'duration', 'sampleRate', 'channels', 'bitDepth']) {
      if (meta[key] === undefined) delete meta[key];
    }

    atomicWrite(filePath, buffer);
    try {
      atomicWrite(metaPath(id), JSON.stringify(meta));
    } catch (err) {
      try { fs.unlinkSync(filePath); } catch (_) {}
      throw err;
    }
    if (log && typeof log.info === 'function') {
      log.info('[media-tools] asset saved', { id, kind, bytes: buffer.length });
    }
    return publicAsset(meta);
  }

  function getAsset(owner, id) {
    try {
      assertOwner(owner);
    } catch (_) {
      return null;
    }
    if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
    const meta = readMeta(id);
    if (!meta) return null;
    if (String(meta.owner || '') !== owner) return null;
    if (!trustedFilePath(meta)) return null;
    return publicAsset(meta);
  }

  function getInternalMeta(owner, id) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) return null;
    const meta = readMeta(id);
    if (!meta || String(meta.owner || '') !== owner) return null;
    return meta;
  }

  function readBytes(owner, id) {
    const meta = getInternalMeta(owner, id);
    if (!meta) return null;
    const filePath = trustedFilePath(meta);
    if (!filePath) return null;
    try {
      const buffer = fs.readFileSync(filePath);
      return { asset: publicAsset(meta), meta, buffer };
    } catch (_) {
      return null;
    }
  }

  function deleteAsset(owner, id) {
    const meta = getInternalMeta(owner, id);
    if (!meta) return false;
    const filePath = trustedFilePath(meta);
    try {
      if (filePath) fs.unlinkSync(filePath);
    } catch (_) {}
    try {
      const mp = metaPath(id);
      if (mp) fs.unlinkSync(mp);
    } catch (_) {}
    return true;
  }

  function scratchDir() {
    return tmpDir;
  }

  return {
    root: assetsRoot,
    filesDir,
    metaDir,
    tmpDir,
    saveBuffer,
    storeBuffer: ({owner, ...input}) => saveBuffer(owner, input),
    readAsset: (owner, id) => { const meta = getInternalMeta(owner, id); const filePath = meta && trustedFilePath(meta); return filePath && getAsset(owner,id) ? {asset: publicAsset(meta), path:filePath} : null; },
    getAsset,
    getInternalMeta,
    readBytes,
    deleteAsset,
    scratchDir,
  };
}

module.exports = {
  UUID_RE,
  OWNER_RE,
  EXT_BY_MIME,
  MIME_BY_EXT,
  resolveAssetsRoot,
  safeDisplayName,
  repairDisplayName,
  publicAsset,
  createMediaToolsAssets,
};
