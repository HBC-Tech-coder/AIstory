'use strict';

/**
 * mediaToolsGeneration
 *
 * Paid media generation orchestration for video (Volcengine Ark Seedance),
 * speech (MiniMax T2A) and sound effects (ElevenLabs optional). Node >= 20,
 * CommonJS, builtins only.
 *
 * Public API:
 *   generate({ db, cfg, log, owner, body, assets, catalog })
 *     -> { asset, model, processing? } | { job: { id, status, ...safe } }
 *   getJob({ db, cfg, log, owner, id, assets, catalog }) -> { job }
 *
 * All network access is injectable through createMediaToolsGeneration(deps) for
 * tests; the default implementation performs real bounded HTTPS requests.
 */

const crypto = require('node:crypto');
const dns = require('node:dns');
const fsp = require('node:fs/promises');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

const delivery = require('./mediaToolsDelivery');
const voices = require('./mediaToolsVoices');
const modelVerification = require('./mediaToolsModelVerification');

const ARK_ORIGIN = 'https://ark.cn-beijing.volces.com';
const ARK_TASKS_PATH = '/api/v3/contents/generations/tasks';
const ARK_TASKS_URL = ARK_ORIGIN + ARK_TASKS_PATH;

const MINIMAX_ORIGINS = Object.freeze(['https://api.minimaxi.com', 'https://api-bj.minimaxi.com', 'https://api.minimax.cn', 'https://api.minimax.chat']);
const MINIMAX_SPEECH_PATH = '/v1/t2a_v2';
const MINIMAX_SPEECH_MODELS = Object.freeze(['speech-02-turbo', 'speech-02-hd']);

const ELEVEN_ORIGIN = 'https://api.elevenlabs.io';
const ELEVEN_SOUND_URL = ELEVEN_ORIGIN + '/v1/sound-generation?output_format=mp3_44100_128';
const ELEVEN_SOUND_MODEL = 'eleven_text_to_sound_v3';
const VOLC_SOUND_ORIGIN = 'https://openspeech.bytedance.com';
const VOLC_SOUND_MODEL = 'seed-audio-1.0';

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const MAX_SOUND_BYTES = 64 * 1024 * 1024;
const MAX_PROMPT_CHARS = 8000;
const MAX_SPEECH_CHARS = 9999;

const VIDEO_MODELS = Object.freeze({
  'doubao-seedance-2-5-260628': Object.freeze({ family: '2.5', resolutions: Object.freeze(['480p', '720p', '1080p', '4k']), minDuration: 4, maxDuration: 30 }),
  'doubao-seedance-2-5-flash-261115': Object.freeze({ family: '2.5', resolutions: Object.freeze(['480p', '720p']), minDuration: 4, maxDuration: 30 }),
  'doubao-seedance-2-0-260128': Object.freeze({ family: '2.0', resolutions: Object.freeze(['480p', '720p', '1080p', '4k']), minDuration: 4, maxDuration: 15 }),
  'doubao-seedance-2-0-fast-260128': Object.freeze({ family: '2.0', resolutions: Object.freeze(['480p', '720p']), minDuration: 4, maxDuration: 15 }),
});

const RATIOS = Object.freeze(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive']);

const TERMINAL_STATUSES = Object.freeze(new Set([
  'succeeded',
  'failed',
  'cancelled',
  'expired',
  'delivery_failed',
  'submission_uncertain',
]));
// A submission can be terminal for UI polling yet still occupy the paid
// provider slot until an authoritative task-list reconciliation resolves it.
const ADMISSION_RELEASED_STATUSES = Object.freeze(new Set([
  'succeeded', 'failed', 'cancelled', 'expired', 'delivery_failed',
]));

const REMOTE_STATUSES = Object.freeze(new Set(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired']));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REMOTE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Download failures that happened AFTER the paid generation succeeded. They are
// safe to retry with retrieval-only GET requests; a new paid POST must never be
// issued from these states.
const RETRIEVABLE_DOWNLOAD_ERRORS = Object.freeze(new Set(['unsafe_download_url', 'download_failed']));
const DOWNLOAD_BLOCKED_MESSAGE = '生成已完成，但媒体下载被安全策略阻止；请在任务详情中重试获取，无需重新生成或重新付费。';
const DOWNLOAD_FAILED_MESSAGE = '生成已完成，但媒体下载失败；请在任务详情中重试获取，无需重新生成或重新付费。';
const EXPIRED_OUTPUT_MESSAGE = '生成已完成，但服务商原视频链接已过期，且本地没有保存成片；此任务无法继续收件。';

const IMAGE_TYPES = Object.freeze({
  png: Object.freeze({ mime: 'image/png', ext: 'png' }),
  jpeg: Object.freeze({ mime: 'image/jpeg', ext: 'jpg' }),
  webp: Object.freeze({ mime: 'image/webp', ext: 'webp' }),
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function mediaError(code, message, status) {
  const err = new Error(message);
  err.name = 'MediaToolError';
  err.code = code;
  err.status = typeof status === 'number' ? status : 400;
  err.expose = true;
  return err;
}

function invalidRequest(code, message) {
  return mediaError(code, message, 400);
}

function notFoundError() {
  return mediaError('job_not_found', 'job not found', 404);
}

function storageError() {
  return mediaError('job_storage_error', 'job storage is unavailable', 500);
}

function upstreamError(status) {
  return mediaError('upstream_rejected', 'upstream request was rejected', typeof status === 'number' ? status : 502);
}

function redactError() {
  return mediaError('media_tools_error', 'media request failed', 502);
}

// ---------------------------------------------------------------------------
// Primitive validation helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function finiteNumber(value) {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof num === 'number' && Number.isFinite(num) ? num : null;
}

function charLength(value) {
  return Array.from(value).length;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeOrigin(value) {
  if (!isNonEmptyString(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    if (url.search || url.hash) return null;
    const allowedPaths = url.origin === ARK_ORIGIN ? ['/', '/api/v3', '/api/v3/']
      : MINIMAX_ORIGINS.includes(url.origin) ? ['/', '/v1', '/v1/'] : ['/'];
    if (!allowedPaths.includes(url.pathname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function assertOwner(owner) {
  if (!isNonEmptyString(owner) || owner.length > 512 || /[\u0000-\u001f\u007f]/.test(owner)) {
    throw invalidRequest('invalid_owner', 'invalid owner');
  }
  return owner;
}

function assertCfg(cfg) {
  if (!isPlainObject(cfg) || !isNonEmptyString(cfg.mediaToolsRoot) || !path.isAbsolute(cfg.mediaToolsRoot)) {
    throw mediaError('invalid_config', 'media tools configuration is invalid', 500);
  }
  const root = path.resolve(cfg.mediaToolsRoot);
  const segments = root.split(path.sep).map((part) => part.toLowerCase());
  if (segments.includes('public') || segments.includes('public_html')) {
    throw mediaError('invalid_config', 'media tools configuration is invalid', 500);
  }
  for (const key of ['ffmpegPath', 'ffprobePath']) {
    if (cfg[key] !== undefined && !isNonEmptyString(cfg[key])) {
      throw mediaError('invalid_config', 'media tools configuration is invalid', 500);
    }
  }
  return root;
}

function withRuntimeCfg(args) {
  const cfg = isPlainObject(args.cfg) ? args.cfg : {};
  const configured = cfg.mediaToolsRoot;
  const assetRoot = args.assets && args.assets.root;
  const dbPath = cfg.database && cfg.database.path;
  const root = configured || (isNonEmptyString(assetRoot) && path.isAbsolute(assetRoot) ? assetRoot : null)
    || (isNonEmptyString(dbPath) ? path.join(path.dirname(path.resolve(dbPath)), 'media-tools-private') : null);
  return { ...args, cfg: { ...cfg, mediaToolsRoot: root } };
}

function assertAssets(assets) {
  if (!assets || typeof assets.storeBuffer !== 'function' || typeof assets.readAsset !== 'function') {
    throw mediaError('invalid_config', 'asset service is unavailable', 500);
  }
  return assets;
}

function assertCatalog(catalog) {
  if (!catalog || typeof catalog.resolveSelection !== 'function') {
    throw mediaError('invalid_config', 'catalog service is unavailable', 500);
  }
  return catalog;
}

function assertSelectionId(value) {
  if (!isNonEmptyString(value) || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw invalidRequest('invalid_selection', 'invalid selection');
  }
  return value;
}

function assertPrompt(value, maxChars) {
  if (typeof value !== 'string') throw invalidRequest('invalid_prompt', 'invalid prompt');
  const length = charLength(value);
  if (length < 1 || length > maxChars) throw invalidRequest('invalid_prompt', 'invalid prompt');
  return value;
}

function assertImageAssetId(value) {
  if (value === undefined || value === null) return null;
  if (!isNonEmptyString(value) || value.length > 256) throw invalidRequest('invalid_asset', 'invalid asset');
  return value;
}

function assertVideoModel(resolved) {
  if (!isPlainObject(resolved) || typeof resolved.model !== 'string' || !Object.prototype.hasOwnProperty.call(VIDEO_MODELS, resolved.model)) {
    throw invalidRequest('unsupported_model', 'unsupported model');
  }
  return resolved.model;
}

function assertArkConfig(resolved) {
  const config = isPlainObject(resolved) && isPlainObject(resolved.config) ? resolved.config : null;
  if (!config || !isNonEmptyString(config.api_key) || normalizeOrigin(config.base_url) !== ARK_ORIGIN) {
    throw mediaError('invalid_provider_config', 'provider configuration is invalid', 500);
  }
  return config;
}

function assertMinimaxConfig(resolved) {
  const config = isPlainObject(resolved) ? resolved.config : null;
  if (!isPlainObject(config) || !isNonEmptyString(config.api_key)) {
    throw mediaError('invalid_provider_config', 'provider configuration is invalid', 500);
  }
  const origin = normalizeOrigin(config.base_url);
  if (!origin || !MINIMAX_ORIGINS.includes(origin)) {
    throw mediaError('invalid_provider_config', 'provider configuration is invalid', 500);
  }
  if (config.provider !== undefined && config.provider !== 'minimax') {
    throw mediaError('invalid_provider_config', 'provider configuration is invalid', 500);
  }
  return config;
}

// ---------------------------------------------------------------------------
// Job persistence (atomic files under cfg.mediaToolsRoot/jobs/<ownerhash>/)
// ---------------------------------------------------------------------------

function ownerHash(owner) {
  return sha256Hex(owner).slice(0, 32);
}

function jobsRoot(root) {
  return path.join(root, 'jobs');
}

function ownerJobsDir(root, hash) {
  return path.join(jobsRoot(root), hash);
}

function jobFilePath(root, hash, id) {
  return path.join(ownerJobsDir(root, hash), id + '.json');
}

async function saveJob(root, job) {
  const dir = ownerJobsDir(root, job.ownerHash);
  const file = jobFilePath(root, job.ownerHash, job.id);
  const temp = path.join(dir, job.id + '.' + crypto.randomBytes(6).toString('hex') + '.tmp');
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    try { await fsp.chmod(dir, 0o700); } catch { /* best effort */ }
    const data = Buffer.from(JSON.stringify(job), 'utf8');
    const handle = await fsp.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(temp, file);
  } catch (err) {
    try { await fsp.rm(temp, { force: true }); } catch { /* ignore */ }
    if (err && (err.code === 'ENOSPC' || err.code === 'EACCES' || err.code === 'EPERM')) throw storageError();
    throw storageError();
  }
}

async function loadJob(root, hash, id) {
  const file = jobFilePath(root, hash, id);
  let raw;
  try {
    raw = await fsp.readFile(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') throw notFoundError();
    throw storageError();
  }
  if (raw.length > 256 * 1024) throw storageError();
  let job;
  try {
    job = JSON.parse(raw.toString('utf8'));
  } catch {
    throw storageError();
  }
  if (!isPlainObject(job) || job.id !== id || job.ownerHash !== hash) throw notFoundError();
  return job;
}

function publicAsset(asset) {
  if (!isPlainObject(asset) || !isNonEmptyString(asset.id)) return null;
  const out = { id: asset.id, url: isNonEmptyString(asset.url) ? asset.url : null };
  for (const key of ['kind', 'name', 'mime']) if (typeof asset[key] === 'string') out[key] = asset[key];
  for (const key of ['bytes', 'width', 'height', 'duration', 'sampleRate', 'channels', 'bitDepth']) if (Number.isFinite(asset[key]) && asset[key] >= 0) out[key] = asset[key];
  return out;
}

function toPublicJob(job) {
  const out = {
    id: job.id,
    kind: job.kind,
    status: job.status,
    model: job.model,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
  if (isPlainObject(job.request)) {
    out.request = {
      resolution: job.request.resolution ?? null,
      ratio: job.request.ratio ?? null,
      duration: job.request.duration ?? null,
    };
  }
  if (isPlainObject(job.error)) { out.error = job.error.message; out.errorCode = job.error.code; }
  if (Number.isInteger(job.retryAfterSeconds) && job.retryAfterSeconds >= 0 && job.retryAfterSeconds <= 3600) out.retryAfterSeconds = job.retryAfterSeconds;
  if (job.retrievable === true) out.retrievable = true;
  if (Array.isArray(job.notes) && job.notes.length > 0) out.notes = job.notes.slice();
  const asset = publicAsset(job.asset);
  if (asset) out.asset = asset;
  const original = publicAsset(job.originalAsset);
  if (original) out.originalAsset = original;
  if (isPlainObject(job.processing)) out.processing = job.processing;
  if (job.kind === 'video-conversion' && isPlainObject(job.delivery)) out.delivery = job.delivery;
  if (typeof job.sourceAssetId === 'string' && UUID_RE.test(job.sourceAssetId)) out.sourceAssetId = job.sourceAssetId;
  return out;
}

async function storeAsset(assets, params) {
  let stored;
  try {
    stored = await assets.storeBuffer(params);
  } catch {
    throw mediaError('asset_store_failed', 'asset storage failed', 502);
  }
  const asset = publicAsset(stored);
  if (!asset) throw mediaError('asset_store_failed', 'asset storage failed', 502);
  return asset;
}

function measuredAssetFields(metadata) {
  const out = {};
  for (const key of ['width', 'height', 'duration', 'sampleRate', 'channels', 'bitDepth']) if (metadata && Number.isFinite(metadata[key]) && metadata[key] >= 0) out[key] = metadata[key];
  return out;
}

// ---------------------------------------------------------------------------
// Network safety: public address validation, DNS pinning, bounded requests
// ---------------------------------------------------------------------------

function ipv4ToParts(address) {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts;
}

function isPublicIPv4(address) {
  const parts = ipv4ToParts(address);
  if (!parts) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved
  return true;
}

function expandIPv6(address) {
  let input = String(address).toLowerCase();
  const zone = input.indexOf('%');
  if (zone !== -1) input = input.slice(0, zone);
  // Support the mixed notation with a trailing dotted-quad IPv4 part, e.g.
  // "::ffff:8.8.8.8" or "::8.8.8.8". Convert the IPv4 tail to two hex groups.
  if (input.includes('.')) {
    const lastColon = input.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = ipv4ToParts(input.slice(lastColon + 1));
    if (!v4) return null;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    input = input.slice(0, lastColon + 1) + high + ':' + low;
  }
  if (input === '::') return new Array(8).fill(0);
  const halves = input.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':'));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...head, ...new Array(missing).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  const out = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out.push(parseInt(group, 16));
  }
  return out;
}

function embeddedIPv4(groups) {
  return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
}

function isPublicIPv6(address) {
  const groups = expandIPv6(address);
  if (!groups) return false;
  // IPv4-mapped ::ffff:0:0/96: public only when the embedded IPv4 address is
  // itself public. Other ::/96 forms (IPv4-compatible, translated) are outside
  // global unicast and are always rejected.
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0) {
    if (groups[5] === 0xffff) return isPublicIPv4(embeddedIPv4(groups));
    return false; // ::, ::1, ::a.b.c.d (IPv4-compatible), etc.
  }
  // Public IPv6 must be global unicast 2000::/3.
  if ((groups[0] & 0xe000) !== 0x2000) return false;
  if (groups[0] === 0x2001 && groups[1] <= 0x01ff) return false; // 2001::/23 IETF assignments (Teredo, benchmarking, ORCHID, ...)
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false; // documentation 2001:db8::/32
  if (groups[0] === 0x2002) return false; // 6to4 2002::/16 (deprecated)
  if (groups[0] === 0x3ffe) return false; // 6bone 3ffe::/16 (deprecated)
  if (groups[0] === 0x3fff && (groups[1] & 0xf000) === 0) return false; // documentation 3fff::/20
  return true;
}

function isPublicAddress(address) {
  if (typeof address !== 'string' || address.length === 0) return false;
  const version = net.isIP(address);
  if (version === 4) return isPublicIPv4(address);
  if (version === 6) return isPublicIPv6(address);
  return false;
}

function isLocalHostname(hostname) {
  const name = hostname.toLowerCase().replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  if (name.endsWith('.local') || name.endsWith('.internal') || name.endsWith('.home.arpa')) return true;
  return false;
}

function stripBrackets(hostname) {
  const value = String(hostname || '');
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

function parseSafeUrl(raw, options) {
  const opts = options || {};
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw invalidRequest('unsafe_url', 'media URL is not allowed');
  }
  if (url.protocol !== 'https:') throw invalidRequest('unsafe_url', 'media URL is not allowed');
  if (url.username || url.password) throw invalidRequest('unsafe_url', 'media URL is not allowed');
  if (!url.hostname) throw invalidRequest('unsafe_url', 'media URL is not allowed');
  if (url.port && url.port !== '443') throw invalidRequest('unsafe_url', 'media URL is not allowed');
  const hostname = stripBrackets(url.hostname);
  if (isLocalHostname(hostname)) throw invalidRequest('unsafe_url', 'media URL is not allowed');
  if (net.isIP(hostname) && !isPublicAddress(hostname)) {
    throw invalidRequest('unsafe_url', 'media URL is not allowed');
  }
  if (opts.requirePublicIp !== false && net.isIP(hostname) && !isPublicAddress(hostname)) {
    throw invalidRequest('unsafe_url', 'media URL is not allowed');
  }
  return url;
}

function isExpiredTosSignedUrl(url, now = Date.now()) {
  if (!url.hostname.endsWith('.tos-cn-beijing.volces.com')) return false;
  const stamped = url.searchParams.get('X-Tos-Date');
  const lifetime = Number(url.searchParams.get('X-Tos-Expires'));
  if (!/^\d{8}T\d{6}Z$/.test(stamped || '') || !Number.isInteger(lifetime) || lifetime <= 0) return false;
  const signedAt = Date.UTC(Number(stamped.slice(0, 4)), Number(stamped.slice(4, 6)) - 1,
    Number(stamped.slice(6, 8)), Number(stamped.slice(9, 11)), Number(stamped.slice(11, 13)), Number(stamped.slice(13, 15)));
  if (!Number.isFinite(signedAt)) return false;
  const canonical = new Date(signedAt).toISOString().replace(/[-:]/g, '').replace('.000', '');
  if (canonical !== stamped) return false;
  return signedAt + lifetime * 1000 <= now;
}

function defaultLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

/**
 * Build a DNS lookup callback that always returns the already-validated and
 * pinned address, regardless of how Node invokes it. Node >= 20 https requests
 * may call the lookup with `{ all: true }` (array reply) or with a family and
 * the legacy positional reply; both shapes must work.
 */
function createPinnedLookup(address, family) {
  const pinnedAddress = String(address);
  const pinnedFamily = Number(family) === 6 || net.isIP(pinnedAddress) === 6 ? 6 : 4;
  return function pinnedLookup(hostname, options, callback) {
    let lookupOptions = options;
    let done = callback;
    if (typeof lookupOptions === 'function') {
      done = lookupOptions;
      lookupOptions = {};
    }
    if (typeof done !== 'function') return;
    if (lookupOptions && lookupOptions.all) {
      done(null, [{ address: pinnedAddress, family: pinnedFamily }]);
      return;
    }
    done(null, pinnedAddress, pinnedFamily);
  };
}

/**
 * Resolve a download URL to a validated public address. Every address returned
 * by DNS must be public; the first is pinned for the actual connection so a
 * second lookup cannot rebind the request.
 */
async function resolveSafeTarget(raw, deps) {
  const url = parseSafeUrl(raw);
  const hostname = stripBrackets(url.hostname);
  if (net.isIP(hostname)) {
    return { url, hostname, address: hostname, family: net.isIP(hostname) };
  }
  const lookup = typeof deps.lookup === 'function' ? deps.lookup : defaultLookup;
  let addresses;
  try {
    addresses = await lookup(hostname);
  } catch {
    throw invalidRequest('unsafe_url', 'media URL is not allowed');
  }
  const list = Array.isArray(addresses) ? addresses : [addresses];
  if (list.length === 0) throw invalidRequest('unsafe_url', 'media URL is not allowed');
  for (const entry of list) {
    const address = typeof entry === 'string' ? entry : entry && entry.address;
    if (!isPublicAddress(address)) throw invalidRequest('unsafe_url', 'media URL is not allowed');
  }
  const first = typeof list[0] === 'string' ? list[0] : list[0].address;
  const family = net.isIP(first);
  return { url, hostname, address: first, family };
}

function lowLevelRequest(options) {
  const opts = options || {};
  let url;
  try {
    url = new URL(String(opts.url));
  } catch {
    return Promise.reject(redactError());
  }
  if (url.protocol !== 'https:') return Promise.reject(invalidRequest('unsafe_url', 'media URL is not allowed'));
  if (url.username || url.password) return Promise.reject(invalidRequest('unsafe_url', 'media URL is not allowed'));

  const method = isNonEmptyString(opts.method) ? opts.method.toUpperCase() : 'GET';
  const headers = isPlainObject(opts.headers) ? { ...opts.headers } : {};
  const body = opts.body === undefined ? null : opts.body;
  const timeoutMs = Math.max(1000, finiteNumber(opts.timeoutMs) ?? 60 * 1000);
  const maxBytes = Math.max(1024, Math.min(finiteNumber(opts.maxBytes) ?? MAX_JSON_BYTES, MAX_VIDEO_BYTES));
  const maxRequestBytes = Math.max(maxBytes, Math.min(finiteNumber(opts.maxRequestBytes) ?? maxBytes, MAX_VIDEO_BYTES));

  let payload = null;
  if (body !== null && body !== undefined) {
    payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    if (payload.length > maxRequestBytes) return Promise.reject(redactError());
    if (headers['content-length'] === undefined && headers['Content-Length'] === undefined) {
      headers['content-length'] = String(payload.length);
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    let request;
    let timer;
    try {
      const requestOptions = {
        protocol: 'https:',
        hostname: stripBrackets(url.hostname),
        port: url.port ? Number(url.port) : 443,
        path: url.pathname + url.search,
        method,
        headers,
        servername: stripBrackets(url.hostname),
        rejectUnauthorized: true,
      };
      if (opts.address) {
        requestOptions.lookup = createPinnedLookup(opts.address, opts.family);
      }
      request = https.request(requestOptions, (response) => {
        const status = typeof response.statusCode === 'number' ? response.statusCode : 0;
        const declaredBytes = Number(response.headers && response.headers['content-length']);
        if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
          response.destroy();
          request.destroy();
          finish(reject, mediaError('media_response_too_large', 'upstream response was too large', 502));
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.from(chunk);
          size += buf.length;
          if (size > maxBytes) {
            try { response.destroy(); } catch { /* ignore */ }
            try { request.destroy(); } catch { /* ignore */ }
            finish(reject, mediaError('media_response_too_large', 'upstream response was too large', 502));
            return;
          }
          chunks.push(buf);
        });
        response.on('error', () => finish(reject, redactError()));
        response.on('end', () => {
          finish(resolve, {
            status,
            headers: response.headers && typeof response.headers === 'object' ? response.headers : {},
            body: Buffer.concat(chunks),
          });
        });
      });
    } catch {
      finish(reject, redactError());
      return;
    }

    timer = setTimeout(() => {
      try { request.destroy(); } catch { /* ignore */ }
      finish(reject, mediaError('media_request_timeout', 'upstream request timed out', 504));
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();

    request.on('error', () => finish(reject, redactError()));
    if (payload) request.write(payload);
    request.end();
  });
}

async function defaultRequest(options, deps) {
  const transport = deps && typeof deps.lowLevelRequest === 'function' ? deps.lowLevelRequest : lowLevelRequest;
  let parsed;
  try { parsed = new URL(String(options && options.url)); } catch { return transport(options); }
  if (parsed.origin !== ARK_ORIGIN && !MINIMAX_ORIGINS.includes(parsed.origin)) return transport(options);
  const target = await resolveSafeTarget(parsed.href, { lookup: deps && deps.lookup });
  return transport({ ...options, address: target.address, family: target.family });
}

async function safeDownload(options, deps) {
  const opts = options || {};
  const maxBytes = Math.max(1, Math.min(finiteNumber(opts.maxBytes) ?? MAX_VIDEO_BYTES, MAX_VIDEO_BYTES));
  const timeoutMs = Math.max(1000, finiteNumber(opts.timeoutMs) ?? 5 * 60 * 1000);
  const lowLevel = typeof (deps && deps.lowLevelRequest) === 'function' ? deps.lowLevelRequest : lowLevelRequest;
  let current = String(opts.url || '');

  for (let redirects = 0; redirects <= 3; redirects += 1) {
    const target = await resolveSafeTarget(current, deps || {});
    const response = await lowLevel({
      url: target.url.toString(),
      method: 'GET',
      headers: { accept: '*/*', 'user-agent': 'media-tools/1.0' },
      maxBytes,
      timeoutMs,
      address: target.address,
      family: target.family,
    });

    if (response.status >= 300 && response.status < 400 && typeof response.headers.location === 'string') {
      if (redirects === 3) throw mediaError('download_failed', 'media download failed', 502);
      try {
        current = new URL(response.headers.location, target.url).toString();
      } catch {
        throw mediaError('download_failed', 'media download failed', 502);
      }
      continue;
    }
    if (response.status !== 200) throw mediaError('download_failed', 'media download failed', 502);
    if (!Buffer.isBuffer(response.body) || response.body.length === 0) {
      throw mediaError('download_failed', 'media download failed', 502);
    }
    if (response.body.length > maxBytes) throw mediaError('media_response_too_large', 'upstream response was too large', 502);
    return response.body;
  }
  throw mediaError('download_failed', 'media download failed', 502);
}

// ---------------------------------------------------------------------------
// First-frame image inspection
// ---------------------------------------------------------------------------

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function pngDimensions(buffer) {
  if (buffer.length < 24) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function jpegDimensions(buffer) {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue; }
    const marker = buffer[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    if (offset + 4 > buffer.length) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 9 > buffer.length) return null;
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

function webpDimensions(buffer) {
  if (buffer.length < 30) return null;
  const chunk = buffer.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') {
    return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L') {
    const bits = buffer.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') {
    return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
  }
  return null;
}

function imageDimensionsFromHeader(type, buffer) {
  if (type === 'png') return pngDimensions(buffer);
  if (type === 'jpeg') return jpegDimensions(buffer);
  if (type === 'webp') return webpDimensions(buffer);
  return null;
}

function assertImageDimensions(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 300 || height < 300 || width > 6000 || height > 6000) {
    throw invalidRequest('invalid_image', 'first frame image is not supported');
  }
  const ratio = width / height;
  if (!Number.isFinite(ratio) || ratio < 0.4 || ratio > 2.5) {
    throw invalidRequest('invalid_image', 'first frame image is not supported');
  }
  return { width, height };
}

async function resolveSelectionSafe(catalog, db, selectionId, operation) {
  try {
    const selection = await catalog.resolveSelection(db, selectionId, operation);
    if (typeof catalog.requireOperation === 'function') catalog.requireOperation(selection, 'generate-' + operation);
    return selection;
  } catch {
    throw mediaError('catalog_unavailable', 'catalog lookup failed', 502);
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

function createMediaToolsGeneration(injected) {
  const deps = isPlainObject(injected) ? injected : {};
  const serial = new Map();
  const activeSubmissions = new Set();
  const activeAdmissions = new Set();
  const enforceModelVerification = typeof deps.request !== 'function';

  const arkLookup = require('./mediaToolsDownload').createProviderLookup({
    lookup: deps.lookup,
    resolvePublic: deps.resolvePublic,
    isPublicAddress,
  });
  const request = typeof deps.request === 'function' ? deps.request : options => defaultRequest(options, { lookup: arkLookup });
  const download = typeof deps.download === 'function'
    ? deps.download
    : (params) => require('./mediaToolsDownload').downloadProviderMedia(params, { lookup: deps.lookup, lowLevelRequest: deps.lowLevelRequest, resolvePublic: deps.resolvePublic });
  const probeMedia = typeof deps.probeMedia === 'function' ? deps.probeMedia : delivery.probeMedia;
  const prepareVideo = typeof deps.prepareVideo === 'function' ? deps.prepareVideo : delivery.prepareVideo;
  const prepareAudio = typeof deps.prepareAudio === 'function' ? deps.prepareAudio : delivery.prepareAudio;

  function submitTimeout(cfg) {
    return Math.max(1000, finiteNumber(cfg.mediaToolsSubmitTimeoutMs) ?? finiteNumber(cfg.mediaToolsTimeoutMs) ?? 60 * 1000);
  }

  function pollTimeout(cfg) {
    return Math.max(1000, finiteNumber(cfg.mediaToolsPollTimeoutMs) ?? finiteNumber(cfg.mediaToolsTimeoutMs) ?? 30 * 1000);
  }

  function downloadTimeout(cfg) {
    return Math.max(1000, finiteNumber(cfg.mediaToolsDownloadTimeoutMs) ?? 5 * 60 * 1000);
  }

  async function inspectSourceAudio(cfg, buffer, extension, expectedCodec) {
    let input;
    try {
      input = await createTempInput(cfg, buffer, extension);
      const measured = await probeMedia(input.file, {cfg});
      if (!measured || measured.hasAudio !== true ||
          (expectedCodec === 'pcm' ? !/^pcm_/.test(measured.audioCodec || '') : measured.audioCodec !== expectedCodec) ||
          !Number.isInteger(measured.sampleRate) || measured.sampleRate <= 0) {
        throw mediaError('upstream_protocol_error','upstream audio is invalid',502);
      }
      return measured;
    } catch {
      throw mediaError('upstream_protocol_error','upstream audio is invalid',502);
    } finally {
      if (input) await cleanupTempInput(input);
    }
  }

  async function serialise(key, task) {
    const previous = serial.get(key) || Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tracked = next.finally(() => {
      if (serial.get(key) === tracked) serial.delete(key);
    });
    serial.set(key, tracked);
    return tracked;
  }

  function recordNativeOperation(cfg, proof, operation, asset, log) {
    if (!asset?.id || !proof) return;
    try {
      const saved = modelVerification.recordOperation(cfg.mediaToolsRoot, {
        configId: proof.configId, model: proof.model, operation,
        credentialScope: proof.scope, resultId: asset.id,
      });
      if (!saved) log?.warn?.('[media-tools] model proof not saved', {code:'MODEL_PROOF_NOT_SAVED'});
    } catch {
      // A successful provider result must not become a failed paid request just
      // because the local evidence registry is temporarily unavailable.
      log?.warn?.('[media-tools] model proof not saved', {code:'MODEL_PROOF_NOT_SAVED'});
    }
  }

  async function readFirstFrame(assets, owner, assetId, cfg) {
    let read;
    try {
      read = await assets.readAsset(owner, assetId);
    } catch {
      throw invalidRequest('asset_not_found', 'asset not found');
    }
    if (!isPlainObject(read) || !isPlainObject(read.asset) || !isNonEmptyString(read.path) || !path.isAbsolute(read.path)) {
      throw invalidRequest('asset_not_found', 'asset not found');
    }
    if (read.asset.owner !== undefined && read.asset.owner !== owner) {
      throw invalidRequest('asset_not_found', 'asset not found');
    }
    let stat;
    try {
      stat = await fsp.stat(read.path);
    } catch {
      throw invalidRequest('asset_not_found', 'asset not found');
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size >= MAX_IMAGE_BYTES) {
      throw invalidRequest('invalid_image', 'first frame image is not supported');
    }
    let buffer;
    try {
      buffer = await fsp.readFile(read.path);
    } catch {
      throw invalidRequest('asset_not_found', 'asset not found');
    }
    const type = detectImageType(buffer);
    if (!type) throw invalidRequest('invalid_image', 'first frame image is not supported');

    let dimensions = null;
    try {
      const metadata = await probeMedia(read.path, { cfg });
      if (isPlainObject(metadata) && Number.isInteger(metadata.width) && Number.isInteger(metadata.height)) {
        dimensions = { width: metadata.width, height: metadata.height };
      }
    } catch {
      dimensions = null;
    }
    if (!dimensions) dimensions = imageDimensionsFromHeader(type, buffer);
    if (!dimensions) throw invalidRequest('invalid_image', 'first frame image is not supported');
    const measured = assertImageDimensions(dimensions.width, dimensions.height);

    return {
      type,
      mime: IMAGE_TYPES[type].mime,
      dataUri: `data:${IMAGE_TYPES[type].mime};base64,${buffer.toString('base64')}`,
      width: measured.width,
      height: measured.height,
      bytes: buffer.length,
    };
  }

  async function generateVideo(args) {
    const { db, cfg, owner, body, assets, catalog } = args;
    const selectionId = assertSelectionId(body.selectionId);
    const prompt = assertPrompt(body.prompt, MAX_PROMPT_CHARS);

    const resolved = await resolveSelectionSafe(catalog, db, selectionId, 'video');
    const model = assertVideoModel(resolved);
    const config = assertArkConfig(resolved);
    const capabilities = VIDEO_MODELS[model];
    const credentialScope = modelVerification.credentialScope(config);
    if (enforceModelVerification && !modelVerification.find(cfg && cfg.mediaToolsRoot, resolved.configId, model, undefined, credentialScope)) {
      throw invalidRequest('model_verification_required', 'model has not passed a current-account generation verification');
    }

    const resolution = body.resolution;
    if (typeof resolution !== 'string' || !capabilities.resolutions.includes(resolution)) {
      throw invalidRequest('unsupported_resolution', 'unsupported resolution for this model');
    }
    if (enforceModelVerification && !modelVerification.find(cfg && cfg.mediaToolsRoot, resolved.configId, model, resolution, credentialScope)) {
      throw invalidRequest('model_resolution_unverified', 'resolution has not passed generation verification for this account');
    }

    let ratio = body.ratio === undefined ? 'adaptive' : body.ratio;
    if (typeof ratio !== 'string' || !RATIOS.includes(ratio)) {
      throw invalidRequest('unsupported_ratio', 'unsupported aspect ratio');
    }

    const duration = body.duration === undefined ? 10 : body.duration;
    if (!Number.isInteger(duration) || duration < capabilities.minDuration || duration > capabilities.maxDuration) {
      throw invalidRequest('invalid_duration', 'invalid duration for this model');
    }

    if (body.fps !== undefined && body.fps !== 30) {
      throw invalidRequest('unsupported_fps', 'only 30 fps is supported');
    }
    if (body.deliveryMode !== undefined && body.deliveryMode !== 'native') {
      throw invalidRequest('invalid_delivery_mode', 'unsupported video delivery mode');
    }
    if (body.matchInputSize !== undefined && typeof body.matchInputSize !== 'boolean') {
      throw invalidRequest('invalid_match_input_size', 'invalid matchInputSize option');
    }

    const assetId = assertImageAssetId(body.assetId);
    const matchInputSize = body.matchInputSize === true;
    if (matchInputSize && !assetId) {
      throw invalidRequest('invalid_match_input_size', 'matchInputSize requires a first frame image');
    }

    let image = null;
    if (assetId) image = await readFirstFrame(assets, owner, assetId, cfg);

    const notes = [];
    if (matchInputSize && image && ratio !== 'adaptive') {
      const [rw, rh] = ratio.split(':').map(Number);
      if (Math.abs(image.width / image.height - rw / rh) > 0.002) {
        throw invalidRequest('aspect_ratio_conflict', 'The requested ratio conflicts with the first frame dimensions; choose adaptive or disable matching input size');
      }
    }
    if (image && capabilities.family === '2.5' && ratio !== 'adaptive') {
      ratio = 'adaptive';
      notes.push('ratio_normalized_adaptive');
    }

    let targetWidth = null;
    let targetHeight = null;
    if (matchInputSize && image) {
      if (image.width % 2 !== 0 || image.height % 2 !== 0) {
        notes.push('h264_yuv444p_browser_compatibility');
      }
      targetWidth = image.width;
      targetHeight = image.height;
    }

    const content = [{ type: 'text', text: prompt }];
    if (image) {
      content.push({ type: 'image_url', image_url: { url: image.dataUri }, role: 'first_frame' });
    }
    const payload = {
      model,
      content,
      resolution,
      ratio,
      duration,
      generate_audio: true,
      watermark: true,
    };

    const root = assertCfg(cfg);
    const hash = ownerHash(owner);
    const admissionKey = `${credentialScope}:${model}:${resolution === '4k' ? '4k' : 'standard'}`;
    await serialise('admission:' + admissionKey, async () => {
      if (activeAdmissions.has(admissionKey)) throw mediaError('provider_model_busy', 'model is busy; check the existing task before submitting another', 429);
      // The local backend is the sole writer. Persisted nonterminal jobs hold
      // the model slot across process restarts until a GET observes completion.
      let owners;
      try { owners = await fsp.readdir(jobsRoot(root), { withFileTypes: true }); }
      catch (err) { if (err.code !== 'ENOENT') throw storageError(); owners = []; }
      for (const ownerDir of owners) {
        if (!ownerDir.isDirectory() || !/^[a-f0-9]{32}$/.test(ownerDir.name)) continue;
        const files = await fsp.readdir(path.join(jobsRoot(root), ownerDir.name));
        for (const file of files) {
          if (!UUID_RE.test(file.slice(0, -5)) || !file.endsWith('.json')) continue;
          const prior = await loadJob(root, ownerDir.name, file.slice(0, -5));
          if ((prior.credentialScope === credentialScope || (!prior.credentialScope && prior.model === model)) && prior.model === model
            && (prior.request?.resolution === '4k' ? '4k' : 'standard') === (resolution === '4k' ? '4k' : 'standard')) {
            if (!ADMISSION_RELEASED_STATUSES.has(prior.status)) throw mediaError('provider_model_busy', 'model is busy; check the existing task before submitting another', 429);
            if (prior.error?.code === 'provider_rate_limited' && Number.isInteger(prior.retryAfterSeconds)
              && Date.parse(prior.updatedAt) + prior.retryAfterSeconds * 1000 > Date.now()) {
              throw mediaError('provider_rate_limited', 'provider rate limit reached', 429);
            }
          }
        }
      }
      activeAdmissions.add(admissionKey);
    });
    const now = new Date().toISOString();
    const job = {
      version: 1,
      id: crypto.randomUUID(),
      ownerHash: hash,
      kind: 'video',
      operation: 'video',
      status: 'submitting',
      selectionId,
      configId: resolved.configId,
      model,
      credentialScope,
      createdAt: now,
      updatedAt: now,
      submitStartedAt: now,
      promptHash: sha256Hex(prompt),
      hasFirstFrame: !!image,
      postprocess: { fps: 30, matchInputSize, targetWidth, targetHeight,
        ...(body.deliveryMode === 'native' ? { deliveryMode: 'native' } : {}) },
      request: { resolution, ratio, duration },
      notes,
    };
    if (!UUID_RE.test(job.id)) throw storageError();

    try { await saveJob(root, job); }
    finally { activeAdmissions.delete(admissionKey); }
    const key = hash + ':' + job.id;
    activeSubmissions.add(key);

    let response;
    try {
      response = await request({
        method: 'POST',
        url: ARK_TASKS_URL,
        headers: {
          authorization: `Bearer ${config.api_key}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(payload),
        timeoutMs: submitTimeout(cfg),
        maxBytes: MAX_JSON_BYTES,
        maxRequestBytes: 64 * 1024 * 1024,
      });
    } catch {
      job.status = 'submission_uncertain';
      job.error = { code: 'submission_uncertain', message: 'submission state is uncertain' };
      job.updatedAt = new Date().toISOString();
      await saveJob(root, job).catch(() => undefined);
      return { job: toPublicJob(job) };
    } finally {
      activeSubmissions.delete(key);
    }

    const status = isPlainObject(response) ? Number(response.status) : 0;
    if (status >= 200 && status < 300) {
      const doc = tryParseJson(response.body);
      const remoteId = doc && (isNonEmptyString(doc.id) ? doc.id : (isNonEmptyString(doc.task_id) ? doc.task_id : null));
      if (!remoteId || !REMOTE_ID_RE.test(remoteId)) {
        job.status = 'submission_uncertain';
        job.error = { code: 'submission_uncertain', message: 'submission state is uncertain' };
      } else {
        job.remoteId = remoteId;
        job.status = 'queued';
        job.submittedAt = new Date().toISOString();
        delete job.error;
      }
    } else if (status >= 400 && status < 500) {
      job.status = 'failed';
      const codes = { 400: 'provider_invalid_request', 401: 'provider_unauthorized', 403: 'provider_unauthorized', 404: 'provider_model_unavailable', 429: 'provider_rate_limited' };
      job.error = { code: codes[status] || 'upstream_rejected', message: status === 429 ? 'provider rate limit reached' : 'upstream request was rejected' };
      if (status === 429) {
        const raw = response.headers && response.headers['retry-after'];
        job.retryAfterSeconds = /^\d{1,4}$/.test(String(raw || '')) && Number(raw) <= 3600 ? Number(raw) : 5;
      }
    } else {
      job.status = 'submission_uncertain';
      job.error = { code: 'submission_uncertain', message: 'submission state is uncertain' };
    }
    job.updatedAt = new Date().toISOString();
    delete job.submitStartedAt;
    await saveJob(root, job);
    return { job: toPublicJob(job) };
  }

  async function generateSpeech(args) {
    const { db, cfg, owner, body, assets, catalog } = args;
    assertCfg(cfg);
    const selectionId = assertSelectionId(body.selectionId);
    const prompt = assertPrompt(body.prompt, MAX_SPEECH_CHARS);

    if (body.speed !== undefined) {
      const speed = finiteNumber(body.speed);
      if (speed === null || speed < 0.5 || speed > 2) throw invalidRequest('invalid_speed', 'invalid speech speed');
    }
    // Resolve the actual voice ID before any paid POST. Missing/blank values use
    // the official default; listed IDs and safe custom IDs are preserved exactly
    // (only outer whitespace is trimmed).
    const voice = voices.resolveVoice(body.voice);
    for (const key of ['channel','format','codec','sampleRate','bitDepth','duration']) {
      if (body[key] !== undefined) throw invalidRequest('conversion_requires_explicit_step','audio delivery settings belong to the conversion step');
    }
    rejectSpatial(body);

    const resolved = await resolveSelectionSafe(catalog, db, selectionId, 'speech');
    const model = isPlainObject(resolved) && typeof resolved.model === 'string' && MINIMAX_SPEECH_MODELS.includes(resolved.model)
      ? resolved.model
      : null;
    if (!model) throw invalidRequest('unsupported_model', 'unsupported model');
    const config = assertMinimaxConfig(resolved);
    const proof = {configId:resolved.configId,model,scope:modelVerification.credentialScope(config)};

    const upstreamBody = {
      model,
      text: prompt,
      stream: false,
      voice_setting: {
        voice_id: voice,
        speed: body.speed === undefined ? 1 : finiteNumber(body.speed),
        vol: 1,
        pitch: 0,
      },
      audio_setting: {
        sample_rate: 32000,
        bitrate: 128000,
        format: 'mp3',
        channel: 1,
      },
    };

    let response;
    try {
      response = await request({
        method: 'POST',
        url: normalizeOrigin(config.base_url) + MINIMAX_SPEECH_PATH,
        headers: {
          authorization: `Bearer ${config.api_key}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(upstreamBody),
        timeoutMs: submitTimeout(cfg),
        maxBytes: MAX_JSON_BYTES,
      });
    } catch {
      throw redactError();
    }

    if (!isPlainObject(response)) throw redactError();
    const speechStatus = Number(response.status);
    if (speechStatus !== 200) {
      const codes = {400:'provider_invalid_request',401:'provider_unauthorized',403:'provider_unauthorized',404:'provider_model_unavailable',429:'provider_rate_limited'};
      throw mediaError(codes[speechStatus] || 'provider_unavailable',
        speechStatus === 429 ? 'provider rate limit reached' : 'speech provider rejected the request',
        speechStatus === 429 ? 429 : 502);
    }
    const doc = tryParseJson(response.body);
    if (!doc || !isPlainObject(doc.base_resp)) throw mediaError('upstream_protocol_error','upstream protocol error',502);
    if (doc.base_resp.status_code !== 0) {
      if (args.log && typeof args.log.warn === 'function') {
        args.log.warn('[media-tools] MiniMax business rejection', {
          statusCode:Number.isInteger(doc.base_resp.status_code) ? doc.base_resp.status_code : 'invalid',
        });
      }
      throw mediaError('provider_rejected','speech provider rejected the request',502);
    }
    const audioHex = doc.data && typeof doc.data.audio === 'string' ? doc.data.audio : null;
    if (!audioHex || audioHex.length === 0 || audioHex.length % 2 !== 0 || audioHex.length > MAX_JSON_BYTES || !/^[0-9a-fA-F]+$/.test(audioHex)) {
      throw mediaError('upstream_protocol_error', 'upstream protocol error', 502);
    }
    const audioBuffer = Buffer.from(audioHex, 'hex');
    if (audioBuffer.length === 0 || audioBuffer.length > MAX_JSON_BYTES / 2) {
      throw mediaError('upstream_protocol_error', 'upstream protocol error', 502);
    }

    const sourceMetadata = await inspectSourceAudio(cfg,audioBuffer,'.mp3','mp3');
    const originalAsset = await storeAsset(assets, {
      owner,
      buffer: audioBuffer,
      kind: 'audio',
      name: 'speech-source.mp3',
      mime: 'audio/mpeg',
      ...measuredAssetFields(sourceMetadata),
    });
    recordNativeOperation(cfg, proof, 'generate-speech', originalAsset, args.log);
    return {
      asset: originalAsset,
      model,
      processing: {operation:'speech',status:'native',voice,
        applied:{format:'mp3',codec:sourceMetadata.audioCodec,sampleRate:sourceMetadata.sampleRate,
          channels:sourceMetadata.channels,bitDepth:sourceMetadata.bitDepth,duration:sourceMetadata.duration},
        notes:['native_provider_audio','conversion_not_started']},
    };
  }

  async function generateSound(args) {
    const { db, cfg, owner, body, assets, catalog } = args;
    assertCfg(cfg);
    const selectionId = assertSelectionId(body.selectionId);
    const prompt = assertSfxPrompt(assertPrompt(body.prompt, 2000));

    const duration = body.duration === undefined ? 10 : finiteNumber(body.duration);
    if (duration === null || duration < 0.5 || duration > 30) {
      throw invalidRequest('invalid_duration', 'invalid sound duration');
    }
    for (const key of ['channel','format','codec','sampleRate','bitDepth']) {
      if (body[key] !== undefined) throw invalidRequest('conversion_requires_explicit_step','audio delivery settings belong to the conversion step');
    }
    if (body.loop !== undefined && body.loop !== false) throw invalidRequest('unsupported_option', 'unsupported sound option');
    rejectSpatial(body);

    let resolved;
    try {
      resolved = await resolveSelectionSafe(catalog, db, selectionId, 'sound');
    } catch {
      throw mediaError('provider_not_configured', 'sound provider is not configured', 400);
    }
    if (!isPlainObject(resolved) || !isPlainObject(resolved.config) || !isNonEmptyString(resolved.config.api_key)) {
      throw mediaError('provider_not_configured', 'sound provider is not configured', 400);
    }
    const config = resolved.config;
    const volc = resolved.model === VOLC_SOUND_MODEL && config.provider === 'volcengine-audio';
    const model = volc ? VOLC_SOUND_MODEL : ELEVEN_SOUND_MODEL;
    if (resolved.model !== model) throw invalidRequest('unsupported_model', 'unsupported model');
    if (normalizeOrigin(config.base_url) !== (volc ? VOLC_SOUND_ORIGIN : ELEVEN_ORIGIN)) {
      throw mediaError('provider_not_configured', 'sound provider is not configured', 400);
    }
    if (config.provider !== undefined && config.provider !== (volc ? 'volcengine-audio' : 'elevenlabs')) {
      throw mediaError('provider_not_configured', 'sound provider is not configured', 400);
    }
    const proof = {configId:resolved.configId,model,scope:modelVerification.credentialScope(config)};

    let response;
    try {
      response = await request({
        method: 'POST',
        url: volc ? VOLC_SOUND_ORIGIN + '/api/v3/tts/create' : ELEVEN_SOUND_URL,
        headers: volc ? {
          'X-Api-Key': config.api_key,
          'X-Api-Request-Id': crypto.randomUUID(),
          'content-type': 'application/json',
          accept: 'application/json',
        } : {
          'xi-api-key': config.api_key,
          'content-type': 'application/json',
          accept: 'audio/mpeg',
        },
        body: JSON.stringify(volc ? {
          model: VOLC_SOUND_MODEL,
          text_prompt: prompt + `\n音效目标总时长约 ${duration} 秒；只生成描述的环境音效。`,
          audio_config: { format: 'wav', sample_rate: 48000 },
        } : {
          text: prompt,
          model_id: ELEVEN_SOUND_MODEL,
          duration_seconds: duration,
          loop: false,
          prompt_influence: 0.3,
        }),
        timeoutMs: volc ? Math.min(300000, Math.max(submitTimeout(cfg), 180000)) : submitTimeout(cfg),
        maxBytes: volc ? 90 * 1024 * 1024 : MAX_SOUND_BYTES,
      });
    } catch {
      throw redactError();
    }

    if (!isPlainObject(response) || Number(response.status) !== 200 || !Buffer.isBuffer(response.body) || response.body.length === 0) {
      throw upstreamError(502);
    }
    let audioBytes = response.body;
    if (volc) {
      const doc = tryParseJson(response.body);
      if (!doc || (doc.code !== undefined && doc.code !== 0) || typeof doc.audio !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(doc.audio) || doc.audio.length % 4 !== 0) throw upstreamError(502);
      audioBytes = Buffer.from(doc.audio, 'base64');
      if (audioBytes.toString('base64') !== doc.audio || audioBytes.length < 12 || audioBytes.toString('ascii', 0, 4) !== 'RIFF' || audioBytes.toString('ascii', 8, 12) !== 'WAVE') throw upstreamError(502);
    }
    if (audioBytes.length > MAX_SOUND_BYTES) throw mediaError('upstream_response_too_large', 'upstream response was too large', 502);

    const sourceMetadata = await inspectSourceAudio(cfg,audioBytes,volc?'.wav':'.mp3',volc?'pcm':'mp3');
    const originalAsset = await storeAsset(assets, {
      owner,
      buffer: audioBytes,
      kind: 'audio',
      name: volc ? 'sound-source.wav' : 'sound-source.mp3',
      mime: volc ? 'audio/wav' : 'audio/mpeg',
      ...measuredAssetFields(sourceMetadata),
    });
    recordNativeOperation(cfg, proof, 'generate-sound', originalAsset, args.log);
    return {
      asset:originalAsset,
      model,
      processing:{operation:'sound',status:'native',
        applied:{format:volc?'wav':'mp3',codec:sourceMetadata.audioCodec,
          sampleRate:sourceMetadata.sampleRate,channels:sourceMetadata.channels,
          bitDepth:sourceMetadata.bitDepth,duration:sourceMetadata.duration},
        notes:['native_provider_audio','conversion_not_started','timing_requires_review']},
    };
  }

  async function getJob(args) {
    args = withRuntimeCfg(args);
    const { db, cfg, owner, id, assets, catalog } = args;
    assertOwner(owner);
    const root = assertCfg(cfg);
    if (typeof id !== 'string' || !UUID_RE.test(id)) throw notFoundError();
    if (!assets || typeof assets.storeBuffer !== 'function' || typeof assets.readAsset !== 'function') {
      throw mediaError('invalid_config', 'asset service is unavailable', 500);
    }
    assertCatalog(catalog);
    const hash = ownerHash(owner);
    const key = hash + ':' + id;

    return serialise(key, async () => {
      const job = await loadJob(root, hash, id);
      // A paid generation that already succeeded but whose media download was
      // blocked/failed stays status "failed" (for compatibility) yet is
      // retrievable: an explicit getJob retries only the existing remote GET and
      // download, never a new paid POST.
      const retrievable = args.retryDelivery === true && ['failed', 'delivery_failed'].includes(job.status)
        && isPlainObject(job.error)
        && RETRIEVABLE_DOWNLOAD_ERRORS.has(job.error.code)
        && typeof job.remoteId === 'string'
        && REMOTE_ID_RE.test(job.remoteId);
      if (TERMINAL_STATUSES.has(job.status) && !retrievable) return { job: toPublicJob(job) };

      if (job.status === 'submitting' || job.status === 'pending') {
        if (!activeSubmissions.has(key)) {
          job.status = 'submission_uncertain';
          job.error = { code: 'submission_uncertain', message: 'submission state is uncertain' };
          job.updatedAt = new Date().toISOString();
          await saveJob(root, job);
        }
        return { job: toPublicJob(job) };
      }

      if (!job.remoteId || typeof job.remoteId !== 'string' || !REMOTE_ID_RE.test(job.remoteId)) {
        job.status = 'submission_uncertain';
        job.error = { code: 'submission_uncertain', message: 'submission state is uncertain' };
        job.updatedAt = new Date().toISOString();
        await saveJob(root, job);
        return { job: toPublicJob(job) };
      }

      if (typeof job.nextPollAt === 'string' && Date.parse(job.nextPollAt) > Date.now()) {
        return { job: toPublicJob(job) };
      }

      const failTerminal = async (code, message, options) => {
        const opts = options || {};
        job.status = opts.retrievable || opts.deliveryFailure ? 'delivery_failed' : 'failed';
        job.error = { code, message };
        if (opts.retrievable) job.retrievable = true;
        else delete job.retrievable;
        job.updatedAt = new Date().toISOString();
        await saveJob(root, job);
        return { job: toPublicJob(job) };
      };

      let resolved;
      try {
        resolved = await resolveSelectionSafe(catalog, db, job.selectionId, job.operation || 'video');
      } catch {
        return failTerminal('selection_changed', 'selection changed since job creation');
      }
      if (!isPlainObject(resolved) || resolved.model !== job.model) {
        return failTerminal('selection_changed', 'selection changed since job creation');
      }
      const config = assertArkConfig(resolved);

      let response;
      try {
        response = await request({
          method: 'GET',
          url: ARK_TASKS_URL + '/' + encodeURIComponent(job.remoteId),
          headers: { authorization: `Bearer ${config.api_key}`, accept: 'application/json' },
          timeoutMs: pollTimeout(cfg),
          maxBytes: MAX_JSON_BYTES,
        });
      } catch (err) {
        if (err && err.code === 'media_request_timeout') {
          job.updatedAt = new Date().toISOString();
          return { job: toPublicJob(job) };
        }
        throw redactError();
      }

      const statusCode = isPlainObject(response) ? Number(response.status) : 0;
      if (statusCode === 429) {
        const raw = response.headers && response.headers['retry-after'];
        const seconds = /^\d{1,4}$/.test(String(raw || '')) && Number(raw) <= 3600 ? Number(raw) : 5;
        job.retryAfterSeconds = seconds;
        job.nextPollAt = new Date(Date.now() + seconds * 1000).toISOString();
        job.updatedAt = new Date().toISOString();
        await saveJob(root, job);
        return { job: toPublicJob(job) };
      }
      if (statusCode >= 500 && statusCode < 600) {
        job.updatedAt = new Date().toISOString();
        return { job: toPublicJob(job) };
      }
      if (statusCode !== 200) {
        const codes = {400:'provider_invalid_request',401:'provider_unauthorized',403:'provider_unauthorized',404:'provider_model_unavailable'};
        return failTerminal(codes[statusCode] || 'upstream_rejected', 'upstream request was rejected');
      }
      delete job.retryAfterSeconds;
      delete job.nextPollAt;

      const doc = tryParseJson(response.body);
      const remoteStatus = doc && typeof doc.status === 'string' ? doc.status : null;
      if (!remoteStatus || !REMOTE_STATUSES.has(remoteStatus)) {
        return failTerminal('upstream_protocol_error', 'upstream protocol error');
      }

      if (remoteStatus === 'queued' || remoteStatus === 'running') {
        job.status = remoteStatus;
        delete job.retrievable;
        delete job.error;
        job.updatedAt = new Date().toISOString();
        await saveJob(root, job);
        return { job: toPublicJob(job) };
      }

      if (remoteStatus === 'failed' || remoteStatus === 'cancelled' || remoteStatus === 'expired') {
        job.status = remoteStatus;
        job.error = { code: 'remote_' + remoteStatus, message: 'generation did not succeed' };
        delete job.retrievable;
        job.updatedAt = new Date().toISOString();
        await saveJob(root, job);
        return { job: toPublicJob(job) };
      }

      // remoteStatus === 'succeeded'
      // A poll may use a rotated key to read an older task. Its success only
      // verifies the exact configuration that submitted the paid request.
      if (Number.isInteger(job.configId) && job.configId === resolved.configId
        && typeof job.credentialScope === 'string' && /^[a-f0-9]{64}$/.test(job.credentialScope)) {
        modelVerification.record(root, {
          configId: job.configId,
          credentialScope: job.credentialScope,
          model: job.model,
          remoteId: job.remoteId,
          resolution: job.request && job.request.resolution,
          ratio: job.request && job.request.ratio,
          duration: job.request && job.request.duration,
        });
      }
      const videoUrl = doc.content && typeof doc.content.video_url === 'string' ? doc.content.video_url : null;
      if (!videoUrl) {
        return failTerminal('upstream_protocol_error', 'upstream protocol error');
      }

      delete job.retrievable;
      delete job.error;
      let buffer;
      try {
        const parsedVideoUrl = parseSafeUrl(videoUrl);
        if (isExpiredTosSignedUrl(parsedVideoUrl)) {
          return failTerminal('provider_output_expired', EXPIRED_OUTPUT_MESSAGE, { deliveryFailure: true });
        }
        buffer = await download({ url: videoUrl, maxBytes: MAX_VIDEO_BYTES, timeoutMs: downloadTimeout(cfg) });
      } catch (err) {
        if (err && err.code === 'unsafe_url') {
          return failTerminal('unsafe_download_url', DOWNLOAD_BLOCKED_MESSAGE, { retrievable: true });
        }
        return failTerminal('download_failed', DOWNLOAD_FAILED_MESSAGE, { retrievable: true });
      }
      if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_VIDEO_BYTES) {
        return failTerminal('download_failed', DOWNLOAD_FAILED_MESSAGE, { retrievable: true });
      }

      let originalAsset;
      try {
        originalAsset = await storeAsset(assets, {
          owner,
          buffer,
          kind: 'video',
          name: 'video-source.mp4',
          mime: 'video/mp4',
        });
      } catch {
        return failTerminal('asset_store_failed', 'asset storage failed');
      }

      const postprocess = isPlainObject(job.postprocess) ? job.postprocess : {};
      if (postprocess.deliveryMode === 'native') {
        let input;
        try {
          input = await createTempInput(cfg, buffer, '.mp4');
          const measured = await probeMedia(input.file, { cfg });
          if (!measured || !measured.hasVideo || !Number.isInteger(measured.width) ||
              !Number.isInteger(measured.height) || !Number.isFinite(measured.duration)) {
            throw mediaError('invalid_provider_video', 'provider video failed validation', 502);
          }
          originalAsset = { ...originalAsset, ...measuredAssetFields(measured) };
          job.status = 'succeeded';
          job.asset = originalAsset;
          job.originalAsset = originalAsset;
          job.processing = { operation: 'video', status: 'native',
            source: { width: measured.width, height: measured.height,
              fps: measured.fps, duration: measured.duration,
              videoCodec: measured.videoCodec, hasAudio: measured.hasAudio },
            notes: Array.isArray(job.notes) ? job.notes : [] };
          job.updatedAt = new Date().toISOString();
          await saveJob(root, job);
          return { job: toPublicJob(job) };
        } catch {
          job.status = 'delivery_failed';
          job.asset = originalAsset;
          job.originalAsset = originalAsset;
          job.processing = { operation: 'video', status: 'failed', notes: ['invalid_provider_video'] };
          job.updatedAt = new Date().toISOString();
          await saveJob(root, job);
          return { job: toPublicJob(job) };
        } finally { if (input) await cleanupTempInput(input); }
      }
      let input = null;
      let delivered = null;
      try {
        input = await createTempInput(cfg, buffer, '.mp4');
        delivered = await prepareVideo({
          inputPath: input.file,
          cfg,
          options: {
            fps: 30,
            duration: job.request.duration,
            matchInputSize: postprocess.matchInputSize === true,
            targetWidth: postprocess.matchInputSize === true ? postprocess.targetWidth : undefined,
            targetHeight: postprocess.matchInputSize === true ? postprocess.targetHeight : undefined,
          },
        });
      } catch {
        delivered = null;
      } finally {
        if (input) await cleanupTempInput(input);
      }

      if (!delivered) {
        job.status = 'delivery_failed';
        delete job.retrievable;
        job.asset = originalAsset;
        job.originalAsset = originalAsset;
        job.processing = { operation: 'video', status: 'failed', notes: ['processing_failed'] };
        job.updatedAt = new Date().toISOString();
        await saveJob(root, job);
        return { job: toPublicJob(job) };
      }

      let asset;
      try {
        asset = await storeAsset(assets, {
          owner,
          ...measuredAssetFields(delivered.metadata),
          buffer: delivered.buffer,
          kind: 'video',
          name: delivered.name,
          mime: delivered.mime,
        });
      } catch {
        job.status = 'delivery_failed';
        delete job.retrievable;
        job.asset = originalAsset;
        job.originalAsset = originalAsset;
        job.processing = { operation: 'video', status: 'failed', notes: ['processing_failed'] };
        job.updatedAt = new Date().toISOString();
        await saveJob(root, job);
        return { job: toPublicJob(job) };
      }

      job.status = 'succeeded';
      delete job.retrievable;
      job.asset = asset;
      job.originalAsset = originalAsset;
      job.processing = {
        ...delivered.processing,
        originalAsset,
        notes: [
          ...(delivered.processing && Array.isArray(delivered.processing.notes) ? delivered.processing.notes : []),
          ...(Array.isArray(job.notes) ? job.notes : []),
        ],
      };
      job.updatedAt = new Date().toISOString();
      await saveJob(root, job);
      return { job: toPublicJob(job) };
    });
  }

  async function listJobs(args) {
    args = withRuntimeCfg(args);
    const { cfg, owner, assets } = args;
    assertOwner(owner);
    const root = assertCfg(cfg);
    const hash = ownerHash(owner);
    let names;
    try { names = await fsp.readdir(ownerJobsDir(root, hash)); }
    catch (error) {
      if (error && error.code === 'ENOENT') return { jobs: [] };
      throw storageError();
    }
    // This is a read-only projection; no job polling, provider request or
    // delivery retry is allowed while opening history.
    if (names.length > 10000) throw storageError();
    const jobs = [];
    for (const name of names) {
      if (!UUID_RE.test(name.slice(0, -5)) || !name.endsWith('.json')) continue;
      let job;
      try { job = await loadJob(root, hash, name.slice(0, -5)); }
      catch { continue; }
      if (job.status !== 'succeeded' || !Number.isFinite(Date.parse(job.createdAt)) ||
          !['text', 'image', 'video', 'speech', 'sound'].includes(job.kind)) continue;
      const item = {
        id: job.id,
        kind: job.kind,
        status: job.status,
        model: typeof job.model === 'string' ? job.model : '',
        createdAt: job.createdAt,
        updatedAt: typeof job.updatedAt === 'string' ? job.updatedAt : job.createdAt,
      };
      if (['speech','sound'].includes(job.kind) && job.nativeAudio === true) item.nativeAudio = true;
      if (job.kind === 'video' && job.processing && job.processing.status === 'native') item.nativeVideo = true;
      if (job.asset && UUID_RE.test(job.asset.id || '') &&
          job.asset.url === `/api/studio-media/files/${job.asset.id}` &&
          assets && typeof assets.readAsset === 'function') {
        try {
          const found = await assets.readAsset(owner, job.asset.id);
          if (found && found.asset && found.asset.id === job.asset.id) item.asset = publicAsset(job.asset);
        } catch { /* Missing/corrupt asset never becomes a clickable history link. */ }
      }
      if (job.kind === 'text' && typeof job.text === 'string' && job.text.length > 0) {
        item.text = job.text;
      }
      if (job.kind === 'video' && job.originalAsset && UUID_RE.test(job.originalAsset.id || '') &&
          job.originalAsset.url === `/api/studio-media/files/${job.originalAsset.id}` &&
          assets && typeof assets.readAsset === 'function') {
        try {
          const original = await assets.readAsset(owner, job.originalAsset.id);
          if (original && original.asset && original.asset.id === job.originalAsset.id)
            item.originalAsset = publicAsset(job.originalAsset);
        } catch { /* original source missing: do not expose a dead link */ }
      }
      if (item.asset || item.text) jobs.push(item);
    }
    jobs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
    return { jobs: jobs.slice(0, 5) };
  }

  async function listActiveJobs(args) {
    args = withRuntimeCfg(args);
    const { cfg, owner } = args;
    assertOwner(owner);
    const root = assertCfg(cfg);
    const hash = ownerHash(owner);
    let names;
    try { names = await fsp.readdir(ownerJobsDir(root, hash)); }
    catch (error) {
      if (error && error.code === 'ENOENT') return { jobs: [] };
      throw storageError();
    }
    if (names.length > 10000) throw storageError();
    const jobs = [];
    for (const name of names) {
      if (!name.endsWith('.json') || !UUID_RE.test(name.slice(0, -5))) continue;
      let job;
      try { job = await loadJob(root, hash, name.slice(0, -5)); }
      catch { continue; }
      if (job.kind !== 'video' || !['submitting', 'pending', 'queued', 'running', 'submission_uncertain'].includes(job.status) ||
          !Number.isFinite(Date.parse(job.createdAt))) continue;
      jobs.push({ id: job.id, status: job.status, model: typeof job.model === 'string' ? job.model : '',
        createdAt: job.createdAt, updatedAt: typeof job.updatedAt === 'string' ? job.updatedAt : job.createdAt,
        resolution: typeof job.request?.resolution === 'string' ? job.request.resolution : null,
        duration: Number.isInteger(job.request?.duration) ? job.request.duration : null,
        hasProviderTask: typeof job.remoteId === 'string' && REMOTE_ID_RE.test(job.remoteId) });
    }
    jobs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
    return { jobs: jobs.slice(0, 20) };
  }

  async function listAudioConversions(args) {
    args=withRuntimeCfg(args);
    const {cfg,owner,assets,sourceAssetId}=args;
    assertOwner(owner);
    if (!UUID_RE.test(sourceAssetId || '')) throw invalidRequest('invalid_asset','invalid source asset');
    const root=assertCfg(cfg), hash=ownerHash(owner);
    let names;
    try {names=await fsp.readdir(ownerJobsDir(root,hash));}
    catch(error){if(error&&error.code==='ENOENT')return{conversions:[]};throw storageError();}
    if(names.length>10000)throw storageError();
    const conversions=[];
    for(const name of names){
      if(!name.endsWith('.json')||!UUID_RE.test(name.slice(0,-5)))continue;
      let job;try{job=await loadJob(root,hash,name.slice(0,-5));}catch{continue;}
      if(job.kind!=='audio-conversion'||job.status!=='succeeded'||job.sourceAssetId!==sourceAssetId||
          !job.asset||!UUID_RE.test(job.asset.id||'')||
          job.asset.url!==`/api/studio-media/files/${job.asset.id}`)continue;
      try{const found=await assets.readAsset(owner,job.asset.id);if(found&&found.asset&&found.asset.id===job.asset.id)conversions.push(toPublicJob(job));}catch{}
    }
    conversions.sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)||b.id.localeCompare(a.id));
    return{conversions:conversions.slice(0,5)};
  }

  async function convertAudio(args) {
    args=withRuntimeCfg(args);
    const {cfg,owner,assets,body}=args;
    assertOwner(owner);
    const root=assertCfg(cfg);
    if(!isPlainObject(body)||!UUID_RE.test(body.assetId||''))throw invalidRequest('invalid_asset','invalid source asset');
    if(!assets||typeof assets.readBytes!=='function'||typeof assets.storeBuffer!=='function')throw storageError();
    const allowed=new Set(['assetId','format','codec','sampleRate','bitDepth','channels','duration']);
    if(Object.keys(body).some(key=>!allowed.has(key)))throw invalidRequest('invalid_option','unsupported conversion option');
    const format=body.format===undefined?'wav':body.format;
    const codec=body.codec===undefined?(format==='wav'?'pcm':'mp3'):body.codec;
    const sampleRate=body.sampleRate===undefined?48000:body.sampleRate;
    const channels=body.channels===undefined?2:body.channels;
    const bitDepth=body.bitDepth===undefined?(codec==='pcm'?24:undefined):body.bitDepth;
    const duration=body.duration;
    if(!((format==='wav'&&(codec==='pcm'||codec==='mp2'))||(format==='mp3'&&codec==='mp3'))||
        !Number.isInteger(sampleRate)||sampleRate<8000||sampleRate>96000||
        (codec==='mp2'&&![32000,44100,48000].includes(sampleRate))||
        ![1,2].includes(channels)||
        (codec==='pcm'?![16,24].includes(bitDepth):bitDepth!==undefined)||
        (duration!==undefined&&(!Number.isFinite(duration)||duration<1||duration>120))) {
      throw invalidRequest('invalid_conversion','invalid audio delivery settings');
    }
    const canonical={assetId:body.assetId,format,codec,sampleRate,channels,
      ...(bitDepth===undefined?{}:{bitDepth}),...(duration===undefined?{}:{duration})};
    const digest=sha256Hex(ownerHash(owner)+JSON.stringify(canonical));
    const id=`${digest.slice(0,8)}-${digest.slice(8,12)}-${digest.slice(12,16)}-${digest.slice(16,20)}-${digest.slice(20,32)}`;
    return serialise(`convert:${ownerHash(owner)}:${id}`,async()=>{
      let previous;try{previous=await loadJob(root,ownerHash(owner),id);}catch(error){if(error.code!=='job_not_found')throw error;}
      if(previous){
        const found=previous.kind==='audio-conversion'&&previous.status==='succeeded'&&previous.asset&&
          UUID_RE.test(previous.asset.id||'') ? await assets.readAsset(owner,previous.asset.id) : null;
        if(found&&found.asset&&found.asset.id===previous.asset.id)return{conversion:toPublicJob(previous)};
        throw storageError();
      }
      const source=assets.readBytes(owner,body.assetId);
      const sourceIsAudio=source&&source.asset&&source.asset.kind==='audio'&&
        ['audio/mpeg','audio/wav'].includes(source.asset.mime);
      const sourceIsVideo=source&&source.asset&&source.asset.kind==='video'&&source.asset.mime==='video/mp4';
      if(!sourceIsAudio&&!sourceIsVideo)throw notFoundError();
      let input,delivered;
      try{
        input=await createTempInput(cfg,source.buffer,sourceIsVideo?'.mp4':source.asset.mime==='audio/wav'?'.wav':'.mp3');
        delivered=await prepareAudio({inputPath:input.file,cfg,options:{format,codec,sampleRate,channels,
          ...(bitDepth===undefined?{}:{bitDepth}),...(duration===undefined?{}:{duration})}});
      }finally{if(input)await cleanupTempInput(input);}
      const asset=await storeAsset(assets,{owner,buffer:delivered.buffer,kind:'audio',
        name:delivered.name,mime:delivered.mime,...measuredAssetFields(delivered.metadata)});
      const now=new Date().toISOString();
      const job={id,ownerHash:ownerHash(owner),kind:'audio-conversion',status:'succeeded',
        sourceAssetId:body.assetId,createdAt:now,updatedAt:now,asset,
        processing:{...delivered.processing,...(sourceIsVideo?{sourceKind:'video'}:{})}};
      await saveJob(root,job);
      return{conversion:toPublicJob(job)};
    });
  }

  async function listVideoConversions(args) {
    args = withRuntimeCfg(args);
    const { cfg, owner, assets, sourceAssetId } = args;
    assertOwner(owner);
    if (!UUID_RE.test(sourceAssetId || '')) throw invalidRequest('invalid_asset', 'invalid source asset');
    const root = assertCfg(cfg), hash = ownerHash(owner);
    let names;
    try { names = await fsp.readdir(ownerJobsDir(root, hash)); }
    catch (error) { if (error && error.code === 'ENOENT') return { conversions: [] }; throw storageError(); }
    if (names.length > 10000) throw storageError();
    const conversions = [];
    for (const name of names) {
      if (!name.endsWith('.json') || !UUID_RE.test(name.slice(0, -5))) continue;
      let job; try { job = await loadJob(root, hash, name.slice(0, -5)); } catch { continue; }
      if (job.kind !== 'video-conversion' || job.status !== 'succeeded' ||
          job.sourceAssetId !== sourceAssetId || !job.asset || !UUID_RE.test(job.asset.id || '')) continue;
      try {
        const found = await assets.readAsset(owner, job.asset.id);
        if (found && found.asset && found.asset.id === job.asset.id) conversions.push(toPublicJob(job));
      } catch { /* inaccessible output */ }
    }
    conversions.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
    return { conversions: conversions.slice(0, 5) };
  }

  async function convertVideo(args) {
    args = withRuntimeCfg(args);
    const { cfg, owner, assets, body } = args;
    assertOwner(owner);
    const root = assertCfg(cfg);
    if (!isPlainObject(body) || !UUID_RE.test(body.assetId || '')) throw invalidRequest('invalid_asset', 'invalid source asset');
    if (!assets || typeof assets.readBytes !== 'function' || typeof assets.storeBuffer !== 'function') throw storageError();
    const allowed = new Set(['assetId', 'preset', 'ratio', 'fit']);
    if (Object.keys(body).some(key => !allowed.has(key))) throw invalidRequest('invalid_option', 'unsupported conversion option');
    const preset = body.preset, ratio = body.ratio, fit = body.fit === undefined ? 'contain' : body.fit;
    const edges = { hd720: 720, fhd1080: 1080, qhd1440: 1440, uhd4k: 2160 };
    const ratios = { '16:9': [16, 9], '3:2': [3, 2], '4:3': [4, 3], '1:1': [1, 1],
      '3:4': [3, 4], '2:3': [2, 3], '9:16': [9, 16] };
    if (!['contain', 'crop'].includes(fit) ||
        !((Object.prototype.hasOwnProperty.call(edges, preset) && Object.prototype.hasOwnProperty.call(ratios, ratio)) ||
          (['dci2k', 'dci4k'].includes(preset) && ratio === 'dci'))) {
      throw invalidRequest('invalid_conversion', 'invalid video delivery settings');
    }
    let width, height;
    if (preset === 'dci2k') { width = 2048; height = 1080; }
    else if (preset === 'dci4k') { width = 4096; height = 2160; }
    else {
      const [rw, rh] = ratios[ratio];
      const edge = edges[preset];
      if (rw >= rh) { height = edge; width = Math.round(edge * rw / rh / 2) * 2; }
      else { width = edge; height = Math.round(edge * rh / rw / 2) * 2; }
    }
    const canonical = { assetId: body.assetId, preset, ratio, fit };
    const digest = sha256Hex(ownerHash(owner) + JSON.stringify(canonical));
    const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
    return serialise('video-conversion:' + id, async () => {
      let previous;
      try { previous = await loadJob(root, ownerHash(owner), id); }
      catch (error) { if (error.code !== 'job_not_found') throw error; }
      if (previous) {
        const found = previous.kind === 'video-conversion' && previous.status === 'succeeded' &&
          previous.asset && UUID_RE.test(previous.asset.id || '')
          ? await assets.readAsset(owner, previous.asset.id) : null;
        if (found && found.asset && found.asset.id === previous.asset.id) return { conversion: toPublicJob(previous) };
        throw storageError();
      }
      const source = assets.readBytes(owner, body.assetId);
      if (!source || !source.asset || source.asset.kind !== 'video' || source.asset.mime !== 'video/mp4') throw notFoundError();
      let input, delivered;
      try {
        input = await createTempInput(cfg, source.buffer, '.mp4');
        delivered = await prepareVideo({ inputPath: input.file, cfg,
          options: { targetWidth: width, targetHeight: height, fit, fps: 30 } });
      } finally { if (input) await cleanupTempInput(input); }
      if (!delivered || delivered.metadata.width !== width || delivered.metadata.height !== height) throw storageError();
      const asset = await storeAsset(assets, { owner, buffer: delivered.buffer, kind: 'video',
        name: `video-${preset}-${ratio.replace(':', 'x')}.mp4`, mime: delivered.mime,
        ...measuredAssetFields(delivered.metadata) });
      const now = new Date().toISOString();
      const job = { id, ownerHash: ownerHash(owner), kind: 'video-conversion', status: 'succeeded',
        sourceAssetId: body.assetId, createdAt: now, updatedAt: now, asset,
        delivery: { preset, ratio, fit, width, height }, processing: delivered.processing };
      await saveJob(root, job);
      return { conversion: toPublicJob(job) };
    });
  }

  async function generate(args) {
    const params = withRuntimeCfg(isPlainObject(args) ? args : {});
    assertOwner(params.owner);
    assertCfg(params.cfg);
    assertAssets(params.assets);
    assertCatalog(params.catalog);
    if (!isPlainObject(params.body)) throw invalidRequest('invalid_body', 'invalid request body');
    const body = params.body;
    switch (body.kind) {
      case 'video':
        return generateVideo(params);
      case 'speech':
        return generateSpeech(params);
      case 'sound':
        return generateSound(params);
      default:
        throw invalidRequest('unsupported_kind', 'unsupported media kind');
    }
  }

  return { generate, getJob, listJobs, listActiveJobs, convertAudio, listAudioConversions, convertVideo, listVideoConversions };
}

async function recordSucceededResult({cfg, owner, kind, model, text, asset, nativeAudio} = {}) {
  assertOwner(owner);
  const root = assertCfg(withRuntimeCfg({cfg}).cfg);
  if (!['text', 'image', 'speech', 'sound'].includes(kind)) throw invalidRequest('invalid_kind', 'invalid history kind');
  if (['speech','sound'].includes(kind) && nativeAudio !== true) throw invalidRequest('invalid_result','native audio provenance required');
  const safeText = kind === 'text' && typeof text === 'string' && text.length > 0 &&
    Buffer.byteLength(text, 'utf8') <= 128 * 1024 ? text : undefined;
  const safeAsset = kind !== 'text' && isPlainObject(asset) && UUID_RE.test(asset.id || '') &&
    asset.url === `/api/studio-media/files/${asset.id}` ? publicAsset(asset) : undefined;
  if (!safeText && !safeAsset) throw invalidRequest('invalid_result', 'missing history result');
  const now = new Date().toISOString();
  const job = {
    id: crypto.randomUUID(), ownerHash: ownerHash(owner), kind, status: 'succeeded',
    model: typeof model === 'string' ? model : '', createdAt: now, updatedAt: now,
    ...(safeText ? {text: safeText} : {}), ...(safeAsset ? {asset: safeAsset} : {}),
    ...(nativeAudio === true ? {nativeAudio:true} : {}),
  };
  await saveJob(root, job);
  return {id: job.id};
}

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function tryParseJson(body) {
  if (!Buffer.isBuffer(body) && typeof body !== 'string') return null;
  try {
    const doc = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : body);
    return isPlainObject(doc) ? doc : null;
  } catch {
    return null;
  }
}

function rejectSpatial(body) {
  const forbidden = ['spatial', 'spatialAudio', 'spatial_audio', 'threeD', 'is3D', 'audio3d', 'panoramic', '3d'];
  for (const key of forbidden) {
    const value = body[key];
    if (value !== undefined && value !== null && value !== false) {
      throw invalidRequest('spatial_audio_unsupported', 'spatial audio is not supported');
    }
  }
  if (typeof body.mode === 'string' && /^(3d|spatial)$/i.test(body.mode)) {
    throw invalidRequest('spatial_audio_unsupported', 'spatial audio is not supported');
  }
}

function assertSfxPrompt(prompt) {
  if (/\b(background music|music track|soundtrack|melody|singing|narrat(e|ion)|voice ?over|text[- ]to[- ]speech|tts|read (this|the following))\b/i.test(prompt)) {
    throw invalidRequest('sound_content_invalid', 'sound requests must describe an environmental sound effect');
  }
  return prompt;
}

async function createTempInput(cfg, buffer, extension) {
  const root = path.isAbsolute(String(cfg && cfg.mediaToolsRoot)) ? path.join(cfg.mediaToolsRoot, 'tmp') : undefined;
  if (!root) throw mediaError('invalid_config', 'media tools configuration is invalid', 500);
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await fsp.mkdtemp(path.join(root, 'generation-'));
  try { await fsp.chmod(dir, 0o700); } catch { /* best effort */ }
  const file = path.join(dir, 'input' + extension);
  await fsp.writeFile(file, buffer, { mode: 0o600 });
  return { file, dir };
}

async function cleanupTempInput(input) {
  if (!input || !input.dir) return;
  try { await fsp.rm(input.dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

const defaultGeneration = createMediaToolsGeneration();

module.exports = {
  generate: (args) => defaultGeneration.generate(args),
  getJob: (args) => defaultGeneration.getJob(args),
  listJobs: (args) => defaultGeneration.listJobs(args),
  listActiveJobs: (args) => defaultGeneration.listActiveJobs(args),
  convertAudio: (args) => defaultGeneration.convertAudio(args),
  listAudioConversions: (args) => defaultGeneration.listAudioConversions(args),
  convertVideo: (args) => defaultGeneration.convertVideo(args),
  listVideoConversions: (args) => defaultGeneration.listVideoConversions(args),
  recordSucceededResult,
  createMediaToolsGeneration,
  VOICES: voices.VOICES,
  VOICE_CONTRACT: voices.VOICE_CONTRACT,
  DEFAULT_VOICE: voices.DEFAULT_VOICE,
  _internals: {
    ARK_ORIGIN,
    ARK_TASKS_URL,
    MINIMAX_ORIGINS,
    MINIMAX_SPEECH_MODELS,
    ELEVEN_ORIGIN,
    ELEVEN_SOUND_URL,
    VIDEO_MODELS,
    RATIOS,
    MAX_JSON_BYTES,
    MAX_VIDEO_BYTES,
    MAX_IMAGE_BYTES,
    VOICES: voices.VOICES,
    VOICE_CONTRACT: voices.VOICE_CONTRACT,
    DEFAULT_VOICE: voices.DEFAULT_VOICE,
    resolveVoice: voices.resolveVoice,
    RETRIEVABLE_DOWNLOAD_ERRORS,
    DOWNLOAD_BLOCKED_MESSAGE,
    DOWNLOAD_FAILED_MESSAGE,
    isPublicAddress,
    isPublicIPv4,
    isPublicIPv6,
    expandIPv6,
    parseSafeUrl,
    resolveSafeTarget,
    createPinnedLookup,
    safeDownload,
    lowLevelRequest,
    defaultRequest,
    detectImageType,
    imageDimensionsFromHeader,
    normalizeOrigin,
    toPublicJob,
  },
};
