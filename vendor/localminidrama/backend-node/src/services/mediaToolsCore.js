'use strict';

/**
 * Media-tools core: validation, capability resolution and the two multimodal
 * operations (understand / generate). All provider config resolution is strict:
 * only the exact server-side config + model resolved from the DB is ever used,
 * never a browser-supplied base_url/api_key/config and never a silent default.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const dns = require('dns');
const net = require('net');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const { getFfprobePath } = require('../utils/ffmpegPath');
const catalog = require('./mediaToolsCatalog');
const modelVerification = require('./mediaToolsModelVerification');
const { createMediaToolsAssets, resolveAssetsRoot } = require('./mediaToolsAssets');

const ARK_CHAT_URL = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
const MAX_UNDERSTAND_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_GENERATED_IMAGE_BYTES = 20 * 1024 * 1024;
const UNDERSTAND_TIMEOUT_MS = 180000;
const TEXT_TIMEOUT_MS = 180000;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 20000;
const MAX_REDIRECTS = 3;

const MAX_IMAGE_PIXELS = 40000000;
const MAX_IMAGE_DIM = 16384;
const MAX_VIDEO_PIXELS = 40000000;
const MAX_VIDEO_DIM = 16384;
const MAX_VIDEO_SECONDS = 120;
const MAX_AUDIO_SECONDS = 600;

const MAX_HISTORY_MESSAGES = 12;
const MAX_HISTORY_CHARS_PER_MESSAGE = 12000;
const MAX_HISTORY_CHARS_TOTAL = 64000;
const MAX_PROMPT_CHARS = 12000;
const MAX_TEXT_FIELD_CHARS = 12000;
const ALLOWED_SIZES = new Set([
  '2048x2048',
  '2560x1440',
  '1440x2560',
  '3840x2160',
]);

const SYSTEM_PROMPT_UNDERSTAND =
  '你是 AIstory 的客观多模态分析助手。请只依据用户提供的文本、图片、视频或音频作答，' +
  '无法确认时明确说明，不要编造。回答使用与用户提问一致的语言。';

const SYSTEM_PROMPT_GENERATE =
  '你是 AIstory 的文本生成助手。请严格依据用户提示完成任务，直接输出结果，不要编造未提供的事实。';

class MediaToolsError extends Error {
  constructor(message, code = 'BAD_REQUEST', status = 400) {
    super(message);
    this.name = 'MediaToolsError';
    this.code = code;
    this.status = status;
  }
}

function bad(message, code = 'BAD_REQUEST', status = 400) {
  throw new MediaToolsError(message, code, status);
}

function normalizeMime(value) {
  return String(value || '').split(';')[0].trim().toLowerCase();
}

function mimeAliases(mime) {
  switch (mime) {
    case 'image/jpeg':
      return ['image/jpeg', 'image/jpg'];
    case 'video/mp4':
      return ['video/mp4', 'application/mp4'];
    case 'audio/wav':
      return ['audio/wav', 'audio/x-wav', 'audio/wave'];
    case 'audio/mpeg':
      return ['audio/mpeg', 'audio/mp3'];
    default:
      return [mime];
  }
}

function assertDeclaredMime(declaredMime, actualMime) {
  const declared = normalizeMime(declaredMime);
  if (!declared || declared === 'application/octet-stream') return;
  const accepted = mimeAliases(actualMime);
  if (!accepted.includes(declared)) {
    bad('文件类型与真实内容不符', 'MIME_MISMATCH', 415);
  }
}

function optionalText(value, field, maxChars = MAX_TEXT_FIELD_CHARS) {
  if (value == null) return '';
  if (typeof value !== 'string') bad(`${field} 必须是字符串`, 'INVALID_FIELD', 400);
  const text = value.trim();
  if (text.length > maxChars) bad(`${field} 过长`, 'FIELD_TOO_LONG', 400);
  return text;
}

function validateHistory(history) {
  if (history == null) return [];
  if (!Array.isArray(history)) bad('history 必须是数组', 'INVALID_HISTORY', 400);
  if (history.length > MAX_HISTORY_MESSAGES) {
    bad(`history 最多 ${MAX_HISTORY_MESSAGES} 条`, 'HISTORY_TOO_LONG', 400);
  }
  let total = 0;
  const out = [];
  for (const item of history) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      bad('history 项格式错误', 'INVALID_HISTORY', 400);
    }
    if (item.role !== 'user' && item.role !== 'assistant') {
      bad('history 仅允许 user / assistant 角色', 'INVALID_HISTORY_ROLE', 400);
    }
    if (typeof item.content !== 'string') {
      bad('history.content 必须是字符串', 'INVALID_HISTORY', 400);
    }
    if (item.content.length > MAX_HISTORY_CHARS_PER_MESSAGE) {
      bad('history 单条内容过长', 'HISTORY_ITEM_TOO_LONG', 400);
    }
    total += item.content.length;
    if (total > MAX_HISTORY_CHARS_TOTAL) {
      bad('history 总长度过长', 'HISTORY_TOO_LONG', 400);
    }
    out.push({ role: item.role, content: item.content });
  }
  return out;
}

/** Real sharp decode (stats forces a full decode) + pixel/format checks. */
async function validateImageBuffer(buffer) {
  const sharp = require('sharp');
  let metadata;
  try {
    metadata = await sharp(buffer, { failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
    // Force a real decode so a forged header cannot pass.
    await sharp(buffer, { failOn: 'error', limitInputPixels: MAX_IMAGE_PIXELS }).stats();
  } catch (_) {
    bad('图片无法解码或已损坏', 'INVALID_IMAGE', 422);
  }
  const format = String(metadata.format || '').toLowerCase();
  const mimeByFormat = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
  const mime = mimeByFormat[format];
  if (!mime) bad('图片仅支持 JPEG / PNG / WebP', 'UNSUPPORTED_IMAGE_TYPE', 415);
  const width = Number(metadata.width) || 0;
  const height = Number(metadata.height) || 0;
  if (!width || !height) bad('图片缺少有效尺寸', 'INVALID_IMAGE', 422);
  if (width > MAX_IMAGE_DIM || height > MAX_IMAGE_DIM || width * height > MAX_IMAGE_PIXELS) {
    bad('图片像素超出限制', 'IMAGE_TOO_LARGE', 413);
  }
  return { mime, width, height };
}

function runFfprobe(filePath, tmpDir) {
  const bin = getFfprobePath();
  const outFile = path.join(tmpDir, `ffprobe-${crypto.randomUUID()}.json`);
  const args = ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-print_format', 'json', '-show_format', '-show_streams', filePath];
  let fd;
  let res;
  try {
    // Redirect stdout to a file instead of a pipe: the local sandbox forbids
    // named-pipe stdio capture, and this also avoids buffering a large JSON blob.
    fd = fs.openSync(outFile, 'w');
    res = spawnSync(bin, args, {
      timeout: 20000,
      windowsHide: true,
      stdio: ['ignore', fd, 'ignore'],
    });
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  if (res && res.error) {
    try { fs.unlinkSync(outFile); } catch (_) {}
    if (res.error.code === 'ENOENT') {
      bad('服务端缺少 ffprobe，暂时无法校验音视频', 'FFPROBE_UNAVAILABLE', 503);
    }
    bad('音视频校验失败', 'MEDIA_PROBE_FAILED', 503);
  }
  if (!res) {
    try { fs.unlinkSync(outFile); } catch (_) {}
    bad('音视频校验失败', 'MEDIA_PROBE_FAILED', 503);
  }
  if (res.status !== 0) {
    try { fs.unlinkSync(outFile); } catch (_) {}
    bad('音视频无法解析或已损坏', 'INVALID_MEDIA', 422);
  }
  let stdout;
  try {
    stdout = fs.readFileSync(outFile, 'utf8');
  } catch (_) {
    bad('音视频元数据读取失败', 'MEDIA_PROBE_FAILED', 503);
  } finally {
    try { fs.unlinkSync(outFile); } catch (_) {}
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout || '{}');
  } catch (_) {
    bad('音视频元数据解析失败', 'INVALID_MEDIA', 422);
  }
  return parsed;
}

async function validateAvBuffer(buffer, kind, assets) {
  const tmpDir = assets && typeof assets.scratchDir === 'function' ? assets.scratchDir() : os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const tmpFile = path.join(tmpDir, `probe-${crypto.randomUUID()}.bin`);
  fs.writeFileSync(tmpFile, buffer, { mode: 0o600 });
  let probed;
  try {
    probed = runFfprobe(tmpFile, tmpDir);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  }

  const format = probed.format || {};
  const streams = Array.isArray(probed.streams) ? probed.streams : [];
  const formatName = String(format.format_name || '').toLowerCase();
  const duration = (() => {
    const fromFormat = Number(format.duration);
    if (Number.isFinite(fromFormat) && fromFormat > 0) return fromFormat;
    for (const stream of streams) {
      const value = Number(stream.duration);
      if (Number.isFinite(value) && value > 0) return value;
    }
    return 0;
  })();

  if (kind === 'video') {
    if (!formatName.split(',').includes('mp4')) {
      bad('视频仅支持 MP4', 'UNSUPPORTED_VIDEO_TYPE', 415);
    }
    const videoStream = streams.find((s) => s && s.codec_type === 'video');
    if (!videoStream) bad('MP4 中未找到视频轨道', 'INVALID_MEDIA', 422);
    const width = Number(videoStream.width) || 0;
    const height = Number(videoStream.height) || 0;
    if (!width || !height) bad('视频缺少有效尺寸', 'INVALID_MEDIA', 422);
    if (width > MAX_VIDEO_DIM || height > MAX_VIDEO_DIM || width * height > MAX_VIDEO_PIXELS) {
      bad('视频分辨率超出限制', 'VIDEO_TOO_LARGE', 413);
    }
    if (!duration) bad('无法确认视频时长', 'INVALID_MEDIA', 422);
    if (duration > MAX_VIDEO_SECONDS) {
      bad(`视频时长不能超过 ${MAX_VIDEO_SECONDS} 秒`, 'VIDEO_TOO_LONG', 413);
    }
    return { mime: 'video/mp4', width, height, duration };
  }

  // audio: only wav / mp3
  let mime;
  if (formatName === 'wav') mime = 'audio/wav';
  else if (formatName === 'mp3' || formatName.split(',').includes('mp3')) mime = 'audio/mpeg';
  else bad('音频仅支持 WAV / MP3', 'UNSUPPORTED_AUDIO_TYPE', 415);

  const audioStream = streams.find((s) => s && s.codec_type === 'audio');
  if (!audioStream) bad('音频中未找到音频轨道', 'INVALID_MEDIA', 422);
  if (!duration) bad('无法确认音频时长', 'INVALID_MEDIA', 422);
  if (duration > MAX_AUDIO_SECONDS) {
    bad(`音频时长不能超过 ${MAX_AUDIO_SECONDS} 秒`, 'AUDIO_TOO_LONG', 413);
  }
  const sampleRate = Number(audioStream.sample_rate);
  const channels = Number(audioStream.channels);
  const out = { mime, duration };
  if (Number.isFinite(sampleRate) && sampleRate > 0) out.sampleRate = sampleRate;
  if (Number.isFinite(channels) && channels > 0) out.channels = channels;
  return out;
}

function validateSize(size) {
  if (size == null || size === '') return undefined;
  if (typeof size !== 'string' || !ALLOWED_SIZES.has(size.trim())) {
    bad(`size 仅支持 ${[...ALLOWED_SIZES].join(' / ')}`, 'INVALID_SIZE', 400);
  }
  return size.trim();
}

function buildChatUrl(config) {
  const base = String((config && config.base_url) || '').trim().replace(/\/+$/, '');
  if (!base) bad('所选配置缺少服务地址', 'SELECTION_UNAVAILABLE', 503);
  let endpoint = String((config && config.endpoint) || '/chat/completions').trim();
  if (!endpoint) endpoint = '/chat/completions';
  if (!endpoint.startsWith('/')) endpoint = `/${endpoint}`;
  return base + endpoint;
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

function privateIp(ip) {
  if (!net.isIP(ip)) return true;
  if (net.isIP(ip) === 4) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('::ffff:')) return privateIp(lower.slice('::ffff:'.length));
  return false;
}

async function assertPublicHttpsUrl(rawUrl, lookup = dns.promises.lookup) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (_) {
    bad('图片下载地址无效', 'INVALID_IMAGE_URL', 400);
  }
  if (url.protocol !== 'https:') {
    bad('图片仅允许从 HTTPS 地址下载', 'INVALID_IMAGE_URL', 400);
  }
  const host = url.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    bad('拒绝下载本机或内网图片地址', 'INVALID_IMAGE_URL', 400);
  }
  if (net.isIP(host)) {
    if (privateIp(host)) bad('拒绝下载本机或内网图片地址', 'INVALID_IMAGE_URL', 400);
    return url;
  }
  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch (_) {
    bad('图片下载地址无法解析', 'INVALID_IMAGE_URL', 400);
  }
  const list = Array.isArray(records) ? records : [];
  if (list.length === 0 || list.some((r) => privateIp(r && r.address))) {
    bad('拒绝下载本机或内网图片地址', 'INVALID_IMAGE_URL', 400);
  }
  return url;
}

function parseByteRange(header, size) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return { invalid: true };
  if (size <= 0) return { invalid: true };
  let start;
  let end;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? size - 1 : Number(rawEnd);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { invalid: true };
    if (start >= size || end < start) return { invalid: true };
    if (end > size - 1) end = size - 1;
  }
  return { start, end };
}

function createMediaToolsCore({
  db,
  log,
  cfg,
  generation,
  assets,
  transport,
  fetchImpl,
  lookup,
  downloadMedia,
} = {}) {
  const logger = log || { info() {}, warn() {}, error() {} };
  const assetsApi = assets || createMediaToolsAssets({ cfg, log: logger });
  const fetchFn = fetchImpl || ((...args) => globalThis.fetch(...args));
  const lookupFn = lookup || dns.promises.lookup;

  function generationModule() {
    if (generation === false) return null;
    if (generation && typeof generation.generate === 'function') return generation;
    try {
      const mod = require('./mediaToolsGeneration');
      return mod && typeof mod.generate === 'function' ? mod : null;
    } catch (_) {
      return null;
    }
  }

  function generationAvailable() {
    const mod = generationModule();
    return !!(mod && typeof mod.generate === 'function');
  }

  function recordVerifiedOperation(selection, operation, resultId) {
    if (!selection || !resultId || !assetsApi.root) return;
    try {
      const saved = modelVerification.recordOperation(assetsApi.root, {
        configId: selection.configId, model: selection.model, operation,
        credentialScope: modelVerification.credentialScope(selection.config), resultId,
      });
      if (!saved) logger.warn('[media-tools] model proof not saved', {code:'MODEL_PROOF_NOT_SAVED'});
    } catch {
      // The provider has already succeeded. A proof-write failure cannot turn
      // that result into a failed request which invites another paid POST.
      logger.warn('[media-tools] model proof not saved', {code:'MODEL_PROOF_NOT_SAVED'});
    }
  }

  async function defaultTransport({ url, headers, body, timeoutMs }) {
    const aiClient = require('./aiClient');
    const out = await aiClient.postJSONWithTimeout(url, headers, body, timeoutMs);
    return { status: out && out.statusCode, raw: out && out.raw };
  }

  async function sendChat({ url, apiKey, body, timeoutMs }) {
    if (!apiKey) bad('所选配置缺少密钥', 'SELECTION_UNAVAILABLE', 503);
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    };
    let result;
    try {
      result = await (transport || defaultTransport)({ url, headers, body, timeoutMs });
    } catch (_) {
      logger.warn('[media-tools] upstream transport failed');
      throw new MediaToolsError('上游模型请求失败', 'UPSTREAM_UNREACHABLE', 502);
    }
    const status = Number(result && (result.status != null ? result.status : result.statusCode));
    const raw = result && (result.raw != null ? result.raw : result.body);
    if (!Number.isFinite(status) || status < 200 || status >= 300) {
      logger.warn('[media-tools] upstream non-2xx', { status: Number.isFinite(status) ? status : 'unknown' });
      let upstreamCode; try { const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw; upstreamCode = parsed && parsed.error && parsed.error.code; } catch (_) {}
      if (upstreamCode === 'ModelNotOpen') throw new MediaToolsError('当前账户尚未开通所选模型，请在方舟控制台开通或换模型', 'MODEL_NOT_OPEN', 502);
      if (status === 401) throw new MediaToolsError('所选服务密钥未获授权，请检查服务配置', 'PROVIDER_UNAUTHORIZED', 502);
      if (status === 429) throw new MediaToolsError('所选服务请求受限，请检查额度或稍后重试', 'PROVIDER_RATE_LIMITED', 502);
      throw new MediaToolsError(
        Number.isFinite(status) ? `上游模型返回状态 ${status}` : '上游模型请求失败',
        'UPSTREAM_ERROR',
        502
      );
    }
    let data;
    try {
      data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (_) {
      throw new MediaToolsError('上游模型返回格式异常', 'UPSTREAM_BAD_RESPONSE', 502);
    }
    const text = extractMessageText(data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);
    if (!text || !String(text).trim()) {
      throw new MediaToolsError('上游模型返回内容为空', 'UPSTREAM_EMPTY', 502);
    }
    return String(text).trim();
  }

  function mediaContentPart(kind, media, body) {
    const mime = media.asset.mime;
    const base64 = media.buffer.toString('base64');
    if (kind === 'image') {
      return {
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${base64}`, detail: 'high' },
      };
    }
    if (kind === 'video') {
      let fps = 1;
      if (body.fps != null) {
        fps = Number(body.fps);
        if (!Number.isFinite(fps) || fps < 0.2 || fps > 5) {
          bad('fps 必须在 0.2 到 5 之间', 'INVALID_FPS', 400);
        }
      }
      return {
        type: 'video_url',
        video_url: { url: `data:${mime};base64,${base64}`, fps },
      };
    }
    const format = mime === 'audio/wav' ? 'wav' : mime === 'audio/mpeg' ? 'mp3' : null;
    if (!format) bad('音频仅支持 WAV / MP3', 'UNSUPPORTED_AUDIO_TYPE', 415);
    return {
      type: 'input_audio',
      input_audio: { data: base64, format },
    };
  }

  async function understand(owner, body = {}) {
    const kind = String(body.kind || '').toLowerCase();
    if (!['text', 'image', 'video', 'audio'].includes(kind)) {
      bad('kind 必须为 text/image/video/audio', 'INVALID_KIND', 400);
    }
    const operation = `understand-${kind}`;
    let selection;
    try {
      selection = catalog.requireOperation(catalog.resolveSelection(db, body.selectionId), operation);
    } catch (err) {
      throw new MediaToolsError(err.message || '所选模型不可用', err.code || 'SELECTION_UNKNOWN', err.status || 400);
    }

    const history = validateHistory(body.history);
    const question = optionalText(body.question, 'question');
    const text = optionalText(body.text, 'text');
    let prompt = text && question ? `输入内容：\n${text}\n\n问题：${question}` : question || text;
    let media = null;

    if (kind === 'text') {
      if (!prompt) bad('请提供 question 或 text', 'MISSING_QUESTION', 400);
    } else {
      if (!body.assetId || typeof body.assetId !== 'string') {
        bad('该操作需要 assetId', 'MISSING_ASSET', 400);
      }
      media = assetsApi.readBytes(owner, body.assetId);
      if (!media) bad('资产不存在', 'ASSET_NOT_FOUND', 404);
      if (media.asset.kind !== kind) {
        bad('资产类型与 kind 不匹配', 'ASSET_KIND_MISMATCH', 400);
      }
      if (!prompt) prompt = question || text || '请客观描述所提供媒体的内容。';
    }

    const messages = [{ role: 'system', content: SYSTEM_PROMPT_UNDERSTAND }];
    for (const item of history) messages.push({ role: item.role, content: item.content });
    if (media) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          mediaContentPart(kind, media, body),
        ],
      });
    } else {
      messages.push({ role: 'user', content: prompt });
    }

    const requestBody = { model: selection.model, messages, stream: false };
    const requestBytes = Buffer.byteLength(JSON.stringify(requestBody));
    if (requestBytes > MAX_UNDERSTAND_REQUEST_BYTES) {
      bad('请求体超过 64MB 限制', 'REQUEST_TOO_LARGE', 413);
    }
    const url = selection.officialArk ? ARK_CHAT_URL : buildChatUrl(selection.config);
    const resultText = await sendChat({
      url,
      apiKey: selection.config.api_key,
      body: requestBody,
      timeoutMs: UNDERSTAND_TIMEOUT_MS,
    });
    recordVerifiedOperation(selection, operation, crypto.randomUUID());
    return { text: resultText, model: selection.model };
  }

  async function generateText(owner, body, selection) {
    const prompt = optionalText(body.prompt, 'prompt', MAX_PROMPT_CHARS);
    if (!prompt) bad('请提供 prompt', 'MISSING_PROMPT', 400);
    const requestBody = {
      model: selection.model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT_GENERATE },
        { role: 'user', content: prompt },
      ],
      stream: false,
    };
    const requestBytes = Buffer.byteLength(JSON.stringify(requestBody));
    if (requestBytes > MAX_UNDERSTAND_REQUEST_BYTES) {
      bad('请求体超过 64MB 限制', 'REQUEST_TOO_LARGE', 413);
    }
    const url = selection.officialArk ? ARK_CHAT_URL : buildChatUrl(selection.config);
    const text = await sendChat({
      url,
      apiKey: selection.config.api_key,
      body: requestBody,
      timeoutMs: TEXT_TIMEOUT_MS,
    });
    return { text, model: selection.model };
  }

  async function downloadImageBytes(ref) {
    if (typeof ref !== 'string' || !ref) bad('图片生成未返回图片', 'UPSTREAM_EMPTY', 502);
    const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(ref);
    if (dataMatch) {
      const buffer = Buffer.from(dataMatch[2].replace(/\s/g, ''), 'base64');
      if (!buffer.length) bad('图片生成返回空内容', 'UPSTREAM_EMPTY', 502);
      if (buffer.length > MAX_GENERATED_IMAGE_BYTES) {
        bad('生成图片超过 20MB 限制', 'IMAGE_TOO_LARGE', 413);
      }
      return { buffer, declaredMime: dataMatch[1].toLowerCase() };
    }
    if (!/^https:\/\//i.test(ref)) {
      bad('图片生成返回了不支持的地址', 'INVALID_IMAGE_URL', 502);
    }
    // Use the same public-address validation + connection pin as video. The
    // ordinary DNS resolver may be a local Fake-IP proxy; only the exact Ark
    // CDN hostname has the bounded trusted-resolver fallback.
    try {
      const download = downloadMedia || require('./mediaToolsDownload').downloadProviderMedia;
      const buffer = await download({ url: ref, maxBytes: MAX_GENERATED_IMAGE_BYTES, timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS }, { lookup: hostname => lookupFn(hostname, {all:true,verbatim:true}) });
      if (!Buffer.isBuffer(buffer) || !buffer.length) bad('下载生成图片为空', 'UPSTREAM_EMPTY', 502);
      if (buffer.length > MAX_GENERATED_IMAGE_BYTES) bad('生成图片超过 20MB 限制', 'IMAGE_TOO_LARGE', 413);
      return { buffer, declaredMime: '' }; // actual content is decoded by sharp below
    } catch (err) {
      if (err instanceof MediaToolsError) throw err;
      if (err && err.code === 'media_response_too_large') bad('生成图片超过 20MB 限制', 'IMAGE_TOO_LARGE', 413);
      bad('图片已生成，但下载失败；请保留此提示并联系管理员，避免重复生成。', 'IMAGE_DOWNLOAD_FAILED', 502);
    }
  }

  async function generateImage(owner, body, selection) {
    const prompt = optionalText(body.prompt, 'prompt', MAX_PROMPT_CHARS);
    if (!prompt) bad('请提供 prompt', 'MISSING_PROMPT', 400);
    const size = validateSize(body.size);
    const supportedSizes = catalog.selectionLimits(selection.model, 'generate-image')?.sizes;
    if (!Array.isArray(supportedSizes) || !size || !supportedSizes.includes(size)) {
      bad('当前模型未声明支持所选图片尺寸', 'UNSUPPORTED_MODEL_SIZE', 400);
    }
    let references;
    if (body.assetId) {
      const reference = assetsApi.readBytes(owner, body.assetId);
      if (!reference || reference.asset.kind !== 'image') bad('参考图不存在或不属于当前工作区', 'ASSET_NOT_FOUND', 404);
      references = [`data:${reference.asset.mime};base64,${reference.buffer.toString('base64')}`];
    }
    const imageClient = require('./imageClient');
    let result;
    try {
      result = await imageClient.callImageApi(db, {info() {}, warn() {}, error() {}}, {
        prompt,
        model: selection.model,
        size,
        selectedConfig: selection.config,
        ...(references ? { reference_image_urls: references } : {}),
      });
    } catch (err) {
      logger.warn('[media-tools] image generation failed', { code: err && err.code });
      throw new MediaToolsError('图片生成失败', 'UPSTREAM_ERROR', 502);
    }
    if (!result || result.error || !result.image_url) {
      logger.warn('[media-tools] image generation returned no image');
      throw new MediaToolsError('图片生成失败', 'UPSTREAM_ERROR', 502);
    }
    const { buffer, declaredMime } = await downloadImageBytes(result.image_url);
    const validated = await validateImageBuffer(buffer);
    if (declaredMime && declaredMime.startsWith('image/')) {
      assertDeclaredMime(declaredMime, validated.mime);
    }
    const ext = validated.mime === 'image/png' ? 'png' : validated.mime === 'image/webp' ? 'webp' : 'jpg';
    const asset = assetsApi.saveBuffer(owner, {
      kind: 'image',
      name: `generated-${Date.now()}.${ext}`,
      buffer,
      mime: validated.mime,
      width: validated.width,
      height: validated.height,
    });
    return { asset, model: selection.model };
  }

  async function generate(owner, body = {}) {
    const kind = String(body.kind || '').toLowerCase();
    if (kind === 'video' || kind === 'speech' || kind === 'sound') {
      return delegateGeneration(owner, { ...body, kind });
    }
    if (kind !== 'text' && kind !== 'image') {
      bad('kind 必须为 text 或 image', 'INVALID_KIND', 400);
    }
    let selection;
    try {
      selection = catalog.requireOperation(
        catalog.resolveSelection(db, body.selectionId),
        `generate-${kind}`
      );
    } catch (err) {
      throw new MediaToolsError(err.message || '所选模型不可用', err.code || 'SELECTION_UNKNOWN', err.status || 400);
    }
    const result = kind === 'text'
      ? await generateText(owner, body, selection)
      : await generateImage(owner, body, selection);
    recordVerifiedOperation(selection, `generate-${kind}`, kind === 'image' ? result.asset?.id : crypto.randomUUID());
    const recorder = generationModule();
    if (recorder && typeof recorder.recordSucceededResult === 'function') {
      try {
        await recorder.recordSucceededResult({cfg, owner, kind, model: result.model,
          ...(kind === 'text' ? {text: result.text} : {asset: result.asset})});
      } catch (err) {
        // The provider has already succeeded. Never turn a history write error
        // into a failed generation that invites a second paid POST.
        logger.warn('[media-tools] result history write failed', {code: 'HISTORY_WRITE_FAILED'});
        return {...result, historySaved: false};
      }
    }
    return result;
  }

  async function delegateGeneration(owner, body = {}) {
    const mod = generationModule();
    if (!mod) {
      throw new MediaToolsError('该生成能力暂不可用', 'UNAVAILABLE', 503);
    }
    // Never forward browser-supplied provider overrides to the worker.
    const safeBody = { ...body };
    for (const key of ['api_key', 'base_url', 'config', 'selectedConfig', 'endpoint', 'headers', 'settings']) {
      delete safeBody[key];
    }
    const result = await mod.generate({
      db,
      log: logger,
      cfg,
      owner,
      body: safeBody,
      catalog,
      assets: assetsApi,
    });
    if (!result || typeof result !== 'object') {
      throw new MediaToolsError('生成服务未返回结果', 'UPSTREAM_ERROR', 502);
    }
    if (['speech','sound'].includes(body.kind) && result.asset &&
        result.processing && result.processing.status === 'native' &&
        typeof mod.recordSucceededResult === 'function') {
      try {
        await mod.recordSucceededResult({cfg, owner, kind:body.kind, model:result.model,
          asset:result.asset, nativeAudio:true});
      } catch {
        logger.warn('[media-tools] result history write failed', {code:'HISTORY_WRITE_FAILED'});
        return {...result, historySaved:false};
      }
    }
    return result;
  }

  async function uploadAsset(owner, { kind, buffer, name, declaredMime } = {}) {
    const normalizedKind = String(kind || '').toLowerCase();
    if (!['image', 'video', 'audio'].includes(normalizedKind)) {
      bad('kind 必须为 image/video/audio', 'INVALID_KIND', 400);
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      bad('缺少上传文件', 'EMPTY_FILE', 400);
    }
    const limit = catalog.LIMITS[`${normalizedKind}Bytes`];
    if (buffer.length > limit) {
      bad(`文件超过 ${limit} 字节限制`, 'ASSET_TOO_LARGE', 413);
    }
    let validated;
    if (normalizedKind === 'image') validated = await validateImageBuffer(buffer);
    else validated = await validateAvBuffer(buffer, normalizedKind, assetsApi);
    assertDeclaredMime(declaredMime, validated.mime);
    return assetsApi.saveBuffer(owner, {
      kind: normalizedKind,
      name,
      buffer,
      ...validated,
    });
  }

  function getCapabilities() {
    const result = catalog.buildCapabilities(db, { generationAvailable: generationAvailable(), verificationRoot: assetsApi.root });
    const { readUnderstandingDefaults } = require('./mediaToolsDefaults');
    return { ...result, defaults: readUnderstandingDefaults(assetsApi.root, result.selections) };
  }

  function getFile(owner, id) {
    return assetsApi.readBytes(owner, id);
  }

  function deleteFile(owner, id) {
    return assetsApi.deleteAsset(owner, id);
  }

  return {
    assets: assetsApi,
    assetsRoot: resolveAssetsRoot(cfg),
    getCapabilities,
    uploadAsset,
    understand,
    generate,
    delegateGeneration,
    getFile,
    deleteFile,
    generationAvailable,
    // exported for tests / worker reuse
    validateImageBuffer,
    validateAvBuffer,
    validateHistory,
    validateSize,
    parseByteRange,
  };
}

module.exports = {
  MediaToolsError,
  ARK_CHAT_URL,
  MAX_UNDERSTAND_REQUEST_BYTES,
  MAX_GENERATED_IMAGE_BYTES,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_CHARS_PER_MESSAGE,
  MAX_HISTORY_CHARS_TOTAL,
  ALLOWED_SIZES,
  MAX_VIDEO_SECONDS,
  MAX_AUDIO_SECONDS,
  validateHistory,
  validateImageBuffer,
  validateAvBuffer,
  validateSize,
  parseByteRange,
  assertPublicHttpsUrl,
  buildChatUrl,
  createMediaToolsCore,
};
