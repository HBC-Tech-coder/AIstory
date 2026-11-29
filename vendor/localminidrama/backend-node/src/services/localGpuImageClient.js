'use strict';

/**
 * 本地 GPU 图片生成适配器（ComfyUI API 模板）。
 *
 * 复用 imageClient.callImageApi 的返回合同：成功返回 { image_url: 'data:image/png;base64,...' }
 * 交由现有 uploadService.downloadImageToLocal 保存回填；失败 throw 可读 Error。
 * 不构造第二条 job 系统，不伪装 OpenAI 协议，不访问 8188，也不跟随任何重定向。
 *
 * 私有配置只从 server-only 来源动态读取（优先级从高到低）：
 *   1) AISTORY_LOCAL_GPU_IMAGE_CONFIG=<私有 JSON 绝对路径>
 *   2) configs/config.yaml 的 local_gpu_image.config_path（server 配置，非浏览器/config.settings）
 * JSON 合同：
 *   { baseUrl, modelId, workflowPath, workflowSha256, outputNodeId,
 *     inputs: { prompt: {nodeId,input}, negativePrompt?, width?, height?, seed? },
 *     timeoutMs, pollIntervalMs, maxImageBytes, maxQueue,
 *     maxPixels?=4194304, maxDimension?=4096 }
 * maxPixels / maxDimension 同时约束输入 size、模板绑定 width/height 与输出图片 metadata。
 *
 * 所有配置值（模型名、模板路径、节点号、checkpoint 等）均来自该私有 JSON，
 * 源码中不写任何真实模型/模板常量，也不打印 prompt / 配置 / 原 workflow。
 */

const fs = require('fs');
const crypto = require('crypto');
const http = require('http');

const CONFIG_ENV = 'AISTORY_LOCAL_GPU_IMAGE_CONFIG';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const ALLOWED_SHARP_FORMATS = new Set(['png', 'jpeg', 'webp']);
// 安全默认：约 2048x2048 像素、单边 4096，避免恶意/异常大图在本地解码时 OOM
const DEFAULT_MAX_PIXELS = 4194304;
const DEFAULT_MAX_DIMENSION = 4096;

// ── sharp 惰性加载（仅用于“可解码”校验） ──────────────────────────────
let _sharp = null;
function getSharp() {
  if (!_sharp) {
    try { _sharp = require('sharp'); } catch (_) { _sharp = null; }
  }
  return _sharp;
}

class LocalGpuError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'LocalGpuError';
    this.code = code || 'local_gpu_error';
  }
}

function fail(message, code) {
  throw new LocalGpuError(message, code);
}

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

// ── 私有配置读取与校验 ────────────────────────────────────────────────

/** 解析并校验 http loopback origin（无 userinfo/path/query/hash）。 */
function parseLoopbackOrigin(raw) {
  let u;
  try { u = new URL(String(raw)); } catch (_) { return null; }
  if (u.protocol !== 'http:') return null;
  const host = String(u.hostname || '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) return null;
  if (u.username || u.password) return null;
  if (u.pathname && u.pathname !== '/') return null;
  if (u.search || u.hash) return null;
  return u;
}

function stripTrailingSlash(s) {
  return String(s == null ? '' : s).trim().replace(/\/+$/, '');
}

function isValidBinding(b) {
  return isPlainObject(b)
    && typeof b.nodeId === 'string' && b.nodeId.trim().length > 0
    && typeof b.input === 'string' && b.input.trim().length > 0;
}

function requirePositiveInt(value, field, min, max, code) {
  if (!Number.isInteger(value) || value < min || value > max) {
    fail(`本地 GPU 图片私有配置字段非法：${field}`, code || 'config_invalid');
  }
  return value;
}

/** 解析私有配置路径：env 优先；否则仅读 server 端 configs/config.yaml 的 local_gpu_image.config_path。 */
function resolvePrivateConfigPath() {
  const envPath = process.env[CONFIG_ENV];
  if (envPath && String(envPath).trim()) return String(envPath).trim();
  let serverCfg = null;
  try {
    serverCfg = require('../config').loadConfig();
  } catch (_) {
    serverCfg = null;
  }
  const fromYaml = serverCfg && serverCfg.local_gpu_image && serverCfg.local_gpu_image.config_path;
  return typeof fromYaml === 'string' && fromYaml.trim() ? fromYaml.trim() : null;
}

/** 读取 server-only 私有配置；每次调用动态读取，便于父进程单独配置。 */
function loadPrivateConfig() {
  const filePath = resolvePrivateConfigPath();
  if (!filePath) {
    fail('本地 GPU 图片配置缺失：未设置 AISTORY_LOCAL_GPU_IMAGE_CONFIG，且 configs/config.yaml 未声明 local_gpu_image.config_path', 'config_missing');
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    fail('本地 GPU 图片私有配置文件不可读', 'config_unreadable');
  }
  let obj;
  try { obj = JSON.parse(raw); } catch (_) {
    fail('本地 GPU 图片私有配置文件不是合法 JSON', 'config_invalid');
  }
  if (!isPlainObject(obj)) fail('本地 GPU 图片私有配置必须是 JSON 对象', 'config_invalid');

  const origin = parseLoopbackOrigin(obj.baseUrl);
  if (!origin) {
    fail('本地 GPU 图片私有配置 baseUrl 必须是 http loopback origin（127.0.0.1/localhost/[::1]，无 userinfo/path/query/hash）', 'config_invalid');
  }
  if (typeof obj.modelId !== 'string' || !obj.modelId.trim()) {
    fail('本地 GPU 图片私有配置缺少 modelId', 'config_invalid');
  }
  if (typeof obj.workflowPath !== 'string' || !obj.workflowPath.trim()) {
    fail('本地 GPU 图片私有配置缺少 workflowPath', 'config_invalid');
  }
  if (typeof obj.workflowSha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(obj.workflowSha256.trim())) {
    fail('本地 GPU 图片私有配置 workflowSha256 必须是 64 位十六进制', 'config_invalid');
  }
  if (typeof obj.outputNodeId !== 'string' || !obj.outputNodeId.trim()) {
    fail('本地 GPU 图片私有配置缺少 outputNodeId', 'config_invalid');
  }
  const inputs = obj.inputs;
  if (!isPlainObject(inputs)) fail('本地 GPU 图片私有配置缺少 inputs 映射', 'config_invalid');
  if (!isValidBinding(inputs.prompt)) fail('本地 GPU 图片私有配置 inputs.prompt 绑定非法', 'config_invalid');
  for (const key of ['negativePrompt', 'width', 'height', 'seed']) {
    if (inputs[key] != null && !isValidBinding(inputs[key])) {
      fail(`本地 GPU 图片私有配置 inputs.${key} 绑定非法`, 'config_invalid');
    }
  }
  if ((inputs.width == null) !== (inputs.height == null)) {
    fail('本地 GPU 图片私有配置 width/height 必须成对声明', 'config_invalid');
  }

  return {
    baseUrl: origin.origin,
    modelId: obj.modelId.trim(),
    workflowPath: obj.workflowPath.trim(),
    workflowSha256: obj.workflowSha256.trim().toLowerCase(),
    outputNodeId: obj.outputNodeId.trim(),
    inputs: {
      prompt: { nodeId: inputs.prompt.nodeId, input: inputs.prompt.input },
      negativePrompt: inputs.negativePrompt ? { nodeId: inputs.negativePrompt.nodeId, input: inputs.negativePrompt.input } : null,
      width: inputs.width ? { nodeId: inputs.width.nodeId, input: inputs.width.input } : null,
      height: inputs.height ? { nodeId: inputs.height.nodeId, input: inputs.height.input } : null,
      seed: inputs.seed ? { nodeId: inputs.seed.nodeId, input: inputs.seed.input } : null,
    },
    timeoutMs: requirePositiveInt(obj.timeoutMs, 'timeoutMs', 100, 600000),
    pollIntervalMs: requirePositiveInt(obj.pollIntervalMs, 'pollIntervalMs', 10, 60000),
    maxImageBytes: requirePositiveInt(obj.maxImageBytes, 'maxImageBytes', 1, 200 * 1024 * 1024),
    maxQueue: requirePositiveInt(obj.maxQueue, 'maxQueue', 0, 1000),
    maxPixels: obj.maxPixels == null
      ? DEFAULT_MAX_PIXELS
      : requirePositiveInt(obj.maxPixels, 'maxPixels', 1, 16384 * 16384),
    maxDimension: obj.maxDimension == null
      ? DEFAULT_MAX_DIMENSION
      : requirePositiveInt(obj.maxDimension, 'maxDimension', 1, 16384),
  };
}

// ── Workflow API 模板：SHA 校验 + 深拷贝 + 白名单标量 input ─────────────

function assertScalarBinding(clone, binding, label, expectedType) {
  const node = clone[binding.nodeId];
  if (!isPlainObject(node)) {
    fail(`本地 GPU workflow 模板缺少节点 ${label} 绑定`, 'workflow_mapping_invalid');
  }
  if (typeof node.class_type !== 'string' || !node.class_type) {
    fail(`本地 GPU workflow 模板节点 ${label} 绑定缺少 class_type`, 'workflow_mapping_invalid');
  }
  if (!isPlainObject(node.inputs) || !Object.prototype.hasOwnProperty.call(node.inputs, binding.input)) {
    fail(`本地 GPU workflow 模板节点 ${label} 绑定缺少 input 字段`, 'workflow_mapping_invalid');
  }
  const current = node.inputs[binding.input];
  const okType = expectedType === 'string' ? typeof current === 'string' : (typeof current === 'number' && Number.isFinite(current));
  if (!okType) {
    // 数组/对象通常意味着 linked input 或拓扑连接，严格拒绝（绝不改写拓扑）
    fail(`本地 GPU workflow 模板节点 ${label} 绑定的 input 不是声明类型的标量`, 'workflow_mapping_invalid');
  }
  return node.inputs;
}

/** 校验宽高是否在私配声明的 maxDimension / maxPixels 内（输入 size 与模板绑定、输出 metadata 共用语义）。 */
function assertDimensionsWithinLimits(w, h, cfg, label) {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) {
    fail(`本地 GPU 图片${label}尺寸非法`, 'size_invalid');
  }
  if (w > cfg.maxDimension || h > cfg.maxDimension || w * h > cfg.maxPixels) {
    fail(`本地 GPU 图片${label}尺寸超出安全范围（最大边长 ${cfg.maxDimension}px，最大像素 ${cfg.maxPixels}）`, 'size_invalid');
  }
}

function parseSizeWxH(size, cfg) {
  if (size == null || String(size).trim() === '') return null;
  const m = String(size).trim().toLowerCase().replace(/\*/g, 'x').match(/^(\d+)\s*x\s*(\d+)$/);
  if (!m) fail('本地 GPU 图片生成 size 非法（应为 宽x高）', 'size_invalid');
  const w = parseInt(m[1], 10);
  const h = parseInt(m[2], 10);
  assertDimensionsWithinLimits(w, h, cfg, '生成 ');
  return { w, h };
}

function buildApiPrompt(cfg, opts) {
  let raw;
  try {
    raw = fs.readFileSync(cfg.workflowPath);
  } catch (_) {
    fail('本地 GPU workflow 模板不可读', 'workflow_unreadable');
  }
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  if (sha !== cfg.workflowSha256) {
    fail('本地 GPU workflow 模板 SHA256 校验失败，未提交任何请求', 'workflow_sha_mismatch');
  }
  let template;
  try {
    template = JSON.parse(raw.toString('utf8'));
  } catch (_) {
    fail('本地 GPU workflow 模板不是合法 JSON', 'workflow_invalid');
  }
  if (!isPlainObject(template)) fail('本地 GPU workflow 模板必须是 API 格式对象', 'workflow_invalid');
  for (const [nodeId, node] of Object.entries(template)) {
    if (!isPlainObject(node) || !isPlainObject(node.inputs)) {
      fail('本地 GPU workflow 模板不是 Comfy API 格式（节点需含 inputs）', 'workflow_invalid');
    }
    void nodeId;
  }

  // 只深拷贝后改白名单标量，绝不覆盖原文件、绝不改拓扑
  const clone = JSON.parse(JSON.stringify(template));

  // 对所有“已声明”的绑定先做严格校验（节点/字段存在、非 linked input、类型匹配），
  // 未声明的绑定才保模板；值是否存在只决定是否赋值。
  const promptInputs = assertScalarBinding(clone, cfg.inputs.prompt, 'prompt', 'string');
  let negInputs = null;
  if (cfg.inputs.negativePrompt) {
    negInputs = assertScalarBinding(clone, cfg.inputs.negativePrompt, 'negativePrompt', 'string');
  }
  let widthInputs = null;
  let heightInputs = null;
  if (cfg.inputs.width && cfg.inputs.height) {
    widthInputs = assertScalarBinding(clone, cfg.inputs.width, 'width', 'number');
    heightInputs = assertScalarBinding(clone, cfg.inputs.height, 'height', 'number');
  }
  let seedInputs = null;
  if (cfg.inputs.seed) {
    seedInputs = assertScalarBinding(clone, cfg.inputs.seed, 'seed', 'number');
  }

  promptInputs[cfg.inputs.prompt.input] = opts.prompt;

  if (negInputs && typeof opts.negativePrompt === 'string' && opts.negativePrompt.length > 0) {
    negInputs[cfg.inputs.negativePrompt.input] = opts.negativePrompt;
  }

  const size = parseSizeWxH(opts.size, cfg);
  if (widthInputs && heightInputs) {
    if (size) {
      widthInputs[cfg.inputs.width.input] = size.w;
      heightInputs[cfg.inputs.height.input] = size.h;
    } else {
      // 未传 size 时沿模板，但模板绑定的 width/height 同样必须落在安全边界内
      assertDimensionsWithinLimits(
        widthInputs[cfg.inputs.width.input],
        heightInputs[cfg.inputs.height.input],
        cfg,
        '模板 '
      );
    }
  }

  if (seedInputs) {
    let seed = opts.seed;
    if (seed == null) seed = crypto.randomInt(0, 2147483647);
    if (!Number.isSafeInteger(seed) || seed < 0) fail('本地 GPU 图片生成 seed 非法', 'seed_invalid');
    seedInputs[cfg.inputs.seed.input] = seed;
  }

  return clone;
}

// ── 有界 HTTP（不跟随重定向） ──────────────────────────────────────────

function requestOnce(baseOrigin, pathWithQuery, { method = 'GET', body = null, deadline, maxBytes = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(pathWithQuery, baseOrigin + '/'); } catch (_) {
      reject(new LocalGpuError('本地 GPU 请求地址非法', 'request_invalid'));
      return;
    }
    if (url.origin !== baseOrigin || !parseLoopbackOrigin(url.origin)) {
      reject(new LocalGpuError('本地 GPU 请求目标必须保持同一 loopback origin', 'request_invalid'));
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      reject(new LocalGpuError('本地 GPU 图片生成超时', 'timeout'));
      return;
    }
    const headers = { Accept: 'application/json, image/*' };
    if (body != null) headers['Content-Type'] = 'application/json';
    let settled = false;
    let timer = null;
    const finish = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); fn(val); } };

    const req = http.request({
      protocol: 'http:',
      hostname: String(url.hostname || '').replace(/^\[|\]$/g, ''),
      port: url.port || 80,
      path: url.pathname + url.search,
      method,
      headers,
      agent: false,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        finish(reject, new LocalGpuError(`本地 GPU 接口返回重定向（HTTP ${res.statusCode}），已拒绝跟随`, 'redirect_refused'));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          finish(reject, new LocalGpuError('本地 GPU 响应超过大小上限', 'response_too_large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => finish(resolve, { statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', (e) => finish(reject, new LocalGpuError('本地 GPU 响应读取失败: ' + (e && e.message), 'network_error')));
    });
    req.on('error', (e) => {
      finish(reject, new LocalGpuError((e && e.message === 'timeout' ? '本地 GPU 图片生成超时' : '本地 GPU 网络请求失败: ' + (e && e.message)), (e && e.message === 'timeout') ? 'timeout' : 'network_error'));
    });
    timer = setTimeout(() => {
      req.destroy(new Error('timeout'));
    }, remaining);
    if (body != null) req.write(body);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

// ── 进程内单并发串行队列 ──────────────────────────────────────────────

let activeCount = 0;
const waiting = [];

function queueDepth() {
  return { active: activeCount, waiting: waiting.length };
}

function acquireSlot(deadline, maxQueue) {
  return new Promise((resolve, reject) => {
    const waitLeft = deadline - Date.now();
    if (waitLeft <= 0) {
      reject(new LocalGpuError('本地 GPU 图片生成排队超时', 'timeout'));
      return;
    }
    if (activeCount === 0 && waiting.length === 0) {
      activeCount += 1;
      resolve();
      return;
    }
    if (waiting.length >= maxQueue) {
      reject(new LocalGpuError('本地 GPU 图片生成队列已满，请稍后重试', 'queue_full'));
      return;
    }
    const entry = { resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      const idx = waiting.indexOf(entry);
      if (idx >= 0) {
        waiting.splice(idx, 1);
        reject(new LocalGpuError('本地 GPU 图片生成排队超时', 'timeout'));
      }
    }, Math.max(0, waitLeft));
    waiting.push(entry);
  });
}

function releaseSlot() {
  const next = waiting.shift();
  if (next) {
    clearTimeout(next.timer);
    // 槽位直接转交，activeCount 保持 1
    next.resolve();
    return;
  }
  activeCount = Math.max(0, activeCount - 1);
}

// ── 图片结果校验 ──────────────────────────────────────────────────────

function detectImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function assertDecodableImage(buf, cfg) {
  const sharp = getSharp();
  if (!sharp) {
    fail('本地 GPU 图片解码校验不可用（sharp 未加载）', 'image_undecodable');
  }
  const maxPixels = cfg && Number.isInteger(cfg.maxPixels) ? cfg.maxPixels : DEFAULT_MAX_PIXELS;
  const maxDimension = cfg && Number.isInteger(cfg.maxDimension) ? cfg.maxDimension : DEFAULT_MAX_DIMENSION;

  // 1) metadata 只是探头：读取真实宽高 / 格式，不分配整幅像素
  let meta;
  try {
    meta = await sharp(buf).metadata();
  } catch (_) {
    fail('本地 GPU 返回的图片内容无法解码，已拒绝', 'image_undecodable');
  }
  if (!meta || !Number.isFinite(meta.width) || !Number.isFinite(meta.height) || meta.width < 1 || meta.height < 1) {
    fail('本地 GPU 返回的图片内容无法解码，已拒绝', 'image_undecodable');
  }
  if (meta.width > maxDimension || meta.height > maxDimension || meta.width * meta.height > maxPixels) {
    fail(`本地 GPU 返回图片尺寸超出安全上限（最大边长 ${maxDimension}px，最大像素 ${maxPixels}）`, 'image_dimensions_exceeded');
  }
  const fmt = String(meta.format || '').toLowerCase();
  if (fmt && !ALLOWED_SHARP_FORMATS.has(fmt)) {
    fail('本地 GPU 返回图片格式不是 PNG/JPEG/WebP', 'image_undecodable');
  }

  // 2) 真实解码：完整 PNG 头 + 损坏 IDAT / 截断只能靠这一步暴露；
  //    limitInputPixels 复用同一像素上限，防止解码阶段 OOM。
  try {
    await sharp(buf, { limitInputPixels: maxPixels }).raw().toBuffer();
  } catch (_) {
    fail('本地 GPU 返回的图片像素数据无法解码，已拒绝', 'image_undecodable');
  }
}

function isSafeFilename(name) {
  if (typeof name !== 'string') return false;
  const s = name.trim();
  if (!s || s.length > 255 || s === '.' || s === '..') return false;
  if (/[\\/]/.test(s) || s.includes('\0')) return false;
  return true;
}

function isSafeSubfolder(sub) {
  if (typeof sub !== 'string' || sub.length > 512 || sub.includes('\0')) return false;
  if (sub === '') return true;
  if (/^[\\/]/.test(sub) || /^[a-zA-Z]:/.test(sub)) return false;
  const parts = sub.split(/[\\/]+/);
  return parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

function pickOutputImage(entry, outputNodeId) {
  const outputs = entry && entry.outputs;
  if (!isPlainObject(outputs)) return null;
  const nodeOut = outputs[outputNodeId];
  if (!isPlainObject(nodeOut) || !Array.isArray(nodeOut.images)) return null;
  for (const img of nodeOut.images) {
    if (!isPlainObject(img)) continue;
    if (img.type !== 'output') continue;
    if (!isSafeFilename(img.filename)) continue;
    if (!isSafeSubfolder(img.subfolder == null ? '' : img.subfolder)) continue;
    return img;
  }
  return null;
}

// ── 主流程 ────────────────────────────────────────────────────────────

function safeLog(log, level, msg, meta) {
  if (log && typeof log[level] === 'function') {
    try { log[level](msg, meta); } catch (_) {}
  }
}

/**
 * 本地 GPU 图片生成。
 * @param {object} opts { config, model, prompt, negativePrompt?, size?, seed?, reference_image_urls?, image_gen_id?, log? }
 * @returns {Promise<{image_url: string}>} data URL；失败时 throw LocalGpuError（可读 message）
 */
async function generateImage(opts) {
  const o = opts || {};
  const log = o.log;

  // 参考图必须立即明确拒绝（在入队/提交前），绝不静默忽略
  if (Array.isArray(o.reference_image_urls) && o.reference_image_urls.filter(Boolean).length > 0) {
    fail('本地 GPU 图片生成暂不支持 reference_image_urls（参考图），已拒绝本次请求，未提交任何任务', 'reference_unsupported');
  }

  const cfg = loadPrivateConfig();
  const aiCfg = o.config || {};

  // 选择的 AI 配置 base_url 必须严格等于私配 baseUrl（且私配已验证为 loopback origin）
  const aiBase = stripTrailingSlash(aiCfg.base_url);
  if (!aiBase || aiBase !== cfg.baseUrl) {
    fail('本地 GPU 图片配置的 base_url 与私有配置不一致，已拒绝（不会静默回退到外部供应商）', 'base_url_mismatch');
  }
  // 选中的 model 必须等于私配 modelId
  const model = o.model == null ? '' : String(o.model).trim();
  if (model !== cfg.modelId) {
    fail('本地 GPU 图片配置选中的 model 与私有配置不一致，已拒绝（不会静默回退到外部供应商）', 'model_mismatch');
  }

  const prompt = typeof o.prompt === 'string' ? o.prompt : '';
  if (!prompt.trim()) fail('本地 GPU 图片生成缺少必填 prompt', 'prompt_required');

  // 本地校验（SHA/映射）在入队前完成，任何失败都零 POST
  const apiPrompt = buildApiPrompt(cfg, {
    prompt,
    negativePrompt: typeof o.negativePrompt === 'string' ? o.negativePrompt : '',
    size: o.size,
    seed: o.seed,
  });

  const deadline = Date.now() + cfg.timeoutMs;
  await acquireSlot(deadline, cfg.maxQueue);
  try {
    const result = await runPrompt(cfg, apiPrompt, deadline, log, o.image_gen_id);
    return result;
  } finally {
    releaseSlot();
  }
}

async function runPrompt(cfg, apiPrompt, deadline, log, imageGenId) {
  const origin = cfg.baseUrl;
  const clientId = crypto.randomUUID();

  // 一次提交，禁止自动 retry
  const submitBody = Buffer.from(JSON.stringify({ prompt: apiPrompt, client_id: clientId }), 'utf8');
  let submitRes;
  try {
    submitRes = await requestOnce(origin, '/prompt', { method: 'POST', body: submitBody, deadline, maxBytes: 2 * 1024 * 1024 });
  } catch (e) {
    safeLog(log, 'warn', '[本地GPU图生] 提交失败', { image_gen_id: imageGenId, code: e.code || 'network_error' });
    throw e;
  }
  if (submitRes.statusCode < 200 || submitRes.statusCode >= 300) {
    fail(`本地 GPU 提交生成任务失败：HTTP ${submitRes.statusCode}`, 'submit_failed');
  }
  let submitJson = null;
  try { submitJson = JSON.parse(submitRes.body.toString('utf8')); } catch (_) {
    fail('本地 GPU 提交返回格式异常', 'submit_bad_response');
  }
  if (!isPlainObject(submitJson)) fail('本地 GPU 提交返回格式异常', 'submit_bad_response');
  if (submitJson.error) fail('本地 GPU 提交被拒绝（执行/节点错误）', 'submit_execution_error');
  if (isPlainObject(submitJson.node_errors) && Object.keys(submitJson.node_errors).length > 0) {
    fail('本地 GPU 提交存在节点校验错误', 'submit_node_errors');
  }
  const promptId = submitJson.prompt_id;
  if (typeof promptId !== 'string' || !promptId.trim()) {
    fail('本地 GPU 提交未返回 prompt_id', 'submit_no_prompt_id');
  }

  safeLog(log, 'info', '[本地GPU图生] 已提交，开始有界轮询', { image_gen_id: imageGenId });

  // 仅轮询该 prompt_id 的 /history/{id}，禁止取其它 node / 其它 prompt 结果
  const historyPath = '/history/' + encodeURIComponent(promptId);
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) fail('本地 GPU 图片生成超时（等待历史结果）', 'timeout');
    await sleep(Math.min(cfg.pollIntervalMs, left));
    if (Date.now() >= deadline) fail('本地 GPU 图片生成超时（等待历史结果）', 'timeout');

    let pollRes;
    try {
      pollRes = await requestOnce(origin, historyPath, { method: 'GET', deadline, maxBytes: 4 * 1024 * 1024 });
    } catch (e) {
      if (e.code === 'timeout') throw e;
      fail('本地 GPU 历史轮询请求失败: ' + e.message, 'poll_failed');
    }
    if (pollRes.statusCode < 200 || pollRes.statusCode >= 300) {
      fail(`本地 GPU 历史轮询失败：HTTP ${pollRes.statusCode}`, 'poll_failed');
    }
    let histJson;
    try { histJson = JSON.parse(pollRes.body.toString('utf8')); } catch (_) {
      fail('本地 GPU 历史返回格式异常', 'poll_bad_response');
    }
    if (!isPlainObject(histJson)) fail('本地 GPU 历史返回格式异常', 'poll_bad_response');

    const entry = histJson[promptId];
    if (!isPlainObject(entry)) continue; // 尚未进入历史，继续有界等待

    // 仅 status.completed === true 且 status_str === 'success' 才允许取输出；
    // 缺状态 / 未知状态绝不能被当作成功（否则会提前下载未完成的图）。
    const status = entry.status;
    if (!isPlainObject(status)) continue; // 缺状态：继续有界等待，最终由 deadline 明确超时
    const statusStr = String(status.status_str || '').toLowerCase();
    if (statusStr === 'error' || statusStr === 'failed') {
      fail('本地 GPU 图片执行失败（节点执行报错）', 'execution_error');
    }
    if (status.completed !== true) continue;
    if (statusStr !== 'success') {
      fail('本地 GPU 历史返回完成状态未知，已拒绝当作成功', 'poll_bad_status');
    }

    const img = pickOutputImage(entry, cfg.outputNodeId);
    if (!img) {
      // 明确失败：不得回退到其它节点或其它 prompt 的第一张图
      fail('本地 GPU 图片执行完成，但指定输出节点没有合法的 output 图片', 'output_empty');
    }

    const viewQs = new URLSearchParams({
      filename: img.filename,
      subfolder: img.subfolder == null ? '' : img.subfolder,
      type: 'output',
    });
    const viewRes = await requestOnce(origin, '/view?' + viewQs.toString(), {
      method: 'GET', deadline, maxBytes: cfg.maxImageBytes,
    });
    if (viewRes.statusCode < 200 || viewRes.statusCode >= 300) {
      fail(`本地 GPU 图片下载失败：HTTP ${viewRes.statusCode}`, 'view_failed');
    }
    const rawContentType = String(viewRes.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_IMAGE_TYPES.has(rawContentType)) {
      fail('本地 GPU 返回内容不是 PNG/JPEG/WebP 图片', 'view_bad_mime');
    }
    const buf = viewRes.body;
    if (!buf || buf.length === 0) fail('本地 GPU 返回图片为空', 'view_empty');
    if (buf.length > cfg.maxImageBytes) fail('本地 GPU 返回图片超过大小上限', 'image_too_large');
    const detected = detectImageMime(buf);
    if (!detected) fail('本地 GPU 返回内容不是真实 PNG/JPEG/WebP 图片（魔数不符）', 'image_bad_magic');
    if (detected !== rawContentType) {
      fail('本地 GPU 返回图片的 Content-Type 与真实内容不一致', 'image_mime_mismatch');
    }
    await assertDecodableImage(buf, cfg);

    safeLog(log, 'info', '[本地GPU图生] 完成', { image_gen_id: imageGenId, bytes: buf.length });
    return { image_url: `data:${detected};base64,${buf.toString('base64')}` };
  }
}

module.exports = {
  generateImage,
  LocalGpuError,
  // 供测试/诊断使用（不含配置或 prompt）
  _queueDepth: queueDepth,
};
