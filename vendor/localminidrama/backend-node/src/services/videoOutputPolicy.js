/**
 * 视频输出分辨率策略（纯函数，无 I/O）
 *
 * 支持 480p / 720p / 1080p / 2k / 4k：
 * - 2k/4k 属于"高档"，仅允许官方方舟（volcengine/volces/volc）+ 精确 origin
 *   https://ark.cn-beijing.volces.com，且所选配置的模型列表必须明确包含标准模型
 *   doubao-seedance-2-0-260128；服务器在该配置内选定标准模型，不改变配置默认值。
 * - API 只有 4k 能力：2k 持久化为 2k，但发给上游的 resolution 是 4k；4k 发 4k。
 * - Fast 模型 doubao-seedance-2-0-fast-260128 仅允许 480p/720p。
 */

const ALLOWED_RESOLUTIONS = ['480p', '720p', '1080p', '2k', '4k'];
const HIGH_TIER_RESOLUTIONS = new Set(['2k', '4k']);
const STANDARD_MODEL = 'doubao-seedance-2-0-260128';
const FAST_MODEL = 'doubao-seedance-2-0-fast-260128';
const OFFICIAL_ARK_PROVIDERS = new Set(['volcengine', 'volces', 'volc']);
const OFFICIAL_ARK_ORIGIN = 'https://ark.cn-beijing.volces.com';

/** 标准 4K 各画幅精确尺寸（偶数像素） */
const FOUR_K_SIZES = {
  '16:9': { w: 3840, h: 2160 },
  '9:16': { w: 2160, h: 3840 },
  '1:1': { w: 2880, h: 2880 },
  '4:3': { w: 3326, h: 2494 },
  '3:4': { w: 2494, h: 3326 },
  '21:9': { w: 4398, h: 1886 },
};

function normalizeVideoResolution(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  const aliases = {
    '480': '480p',
    '720': '720p',
    '1080': '1080p',
    '2k': '2k',
    '4k': '4k',
    '2160p': '4k',
    '1440p': '2k',
  };
  if (aliases[s]) return aliases[s];
  return ALLOWED_RESOLUTIONS.includes(s) ? s : null;
}

function isHighTierResolution(raw) {
  const r = normalizeVideoResolution(raw);
  return HIGH_TIER_RESOLUTIONS.has(r);
}

/** 输出画幅归一化（比 videoClient 版本多支持 21:9，用于高档渲染） */
function normalizeOutputAspectRatio(raw) {
  if (raw == null) return null;
  let s = String(raw)
    .trim()
    .replace(/\uFF1A/g, ':')
    .replace(/[×xX＊*]/g, ':')
    .replace(/\s+/g, '');
  if (!s) return null;
  const lower = s.toLowerCase();
  const aliases = {
    portrait: '9:16',
    vertical: '9:16',
    landscape: '16:9',
    horizontal: '16:9',
    square: '1:1',
  };
  if (aliases[lower]) s = aliases[lower];
  const m = s.match(/^(\d+):(\d+)$/);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (!(a > 0) || !(b > 0)) return null;
  return `${a}:${b}`;
}

function expected4kDimensions(aspectRatio) {
  const r = normalizeOutputAspectRatio(aspectRatio) || '16:9';
  const dim = FOUR_K_SIZES[r];
  return dim ? { w: dim.w, h: dim.h } : null;
}

/** 2/3 缩放并向下取偶数（>=2） */
function scaleTwoThirdsEven(n) {
  const v = Math.round((Number(n) * 2) / 3);
  const even = v - (v % 2);
  return Math.max(2, even);
}

/**
 * 2K 目标尺寸：16:9 / 9:16 固定为 2560x1440 / 1440x2560；
 * 其他画幅按原始（4K 期望）尺寸的 2/3 后偶数取整。
 */
function expected2kDimensions(aspectRatio, sourceWidth, sourceHeight) {
  const r = normalizeOutputAspectRatio(aspectRatio) || '16:9';
  if (r === '16:9') return { w: 2560, h: 1440 };
  if (r === '9:16') return { w: 1440, h: 2560 };
  const base = expected4kDimensions(r);
  const w = base ? base.w : Number(sourceWidth);
  const h = base ? base.h : Number(sourceHeight);
  if (!(w > 0) || !(h > 0)) return null;
  return { w: scaleTwoThirdsEven(w), h: scaleTwoThirdsEven(h) };
}

/** 2k 持久化，但 API 仅支持 4k；其余原样发送 */
function apiResolutionForRequest(raw) {
  const r = normalizeVideoResolution(raw);
  if (!r) return raw == null ? null : raw;
  if (r === '2k') return '4k';
  return r;
}

const MODEL_ALIASES = {
  'doubao-seedance-1-0-pro-fast': 'doubao-seedance-1-0-pro-250528',
  'doubao-seedance-1-0-pro': 'doubao-seedance-1-0-pro-250528',
  'doubao-seedance-1-0-lite': 'doubao-seedance-1-0-lite-250428',
  'doubao-seedance-1-5-pro': 'doubao-seedance-1-5-pro-251215',
  'doubao-seedance-2-0-pro': STANDARD_MODEL,
  'doubao-seedance-2-0-fast': FAST_MODEL,
};

function canonicalModelId(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

function configModels(config) {
  const raw = config && config.model;
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (raw != null) {
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        list = Array.isArray(parsed) ? parsed : [raw];
      } catch (_) {
        list = [raw];
      }
    } else list = [raw];
  }
  return list.map(canonicalModelId).filter(Boolean);
}

function isOfficialArkConfig(config) {
  const provider = String(config?.provider || '').trim().toLowerCase();
  if (!OFFICIAL_ARK_PROVIDERS.has(provider)) return false;
  const base = String(config?.base_url || '').trim();
  if (!base) return false;
  try {
    const u = new URL(base);
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && u.origin === OFFICIAL_ARK_ORIGIN;
  } catch (_) {
    return false;
  }
}

function activeConfigs(configs) {
  return (Array.isArray(configs) ? configs : []).filter((c) => c && (c.is_active == null || !!c.is_active));
}

function pickDefaultConfig(list) {
  if (!list.length) return null;
  const def = list.find((c) => !!c.is_default);
  return def || list[0];
}

function err(error, code) {
  return { ok: false, error, code: code || 'invalid_resolution' };
}

/**
 * 解析一次视频创建请求的分辨率 / 配置 / 模型。
 * @param {object} input
 * @param {string} [input.resolution]
 * @param {string} [input.requestedModel]
 * @param {string} [input.aspectRatio]
 * @param {Array} input.configs 已激活/未激活的视频配置（含 model 列表）
 * @returns {{ok:true, highTier:boolean, persistedResolution:string|null, apiResolution:string|null,
 *   sourceResolution:string|null, model:string, provider:string, aiConfigId:number|null,
 *   outputWidth:number|null, outputHeight:number|null} | {ok:false,error:string,code:string}}
 */
function resolveVideoCreatePolicy(input = {}) {
  const rawResolution = input.resolution;
  const hasResolution = rawResolution != null && String(rawResolution).trim() !== '';
  const resolution = hasResolution ? normalizeVideoResolution(rawResolution) : null;
  if (hasResolution && !resolution) {
    return err(`不支持的分辨率：${String(rawResolution)}（可选 480p/720p/1080p/2k/4k）`, 'invalid_resolution');
  }
  const highTier = HIGH_TIER_RESOLUTIONS.has(resolution);
  const parsedAspect = normalizeOutputAspectRatio(input.aspectRatio);
  if (highTier && input.aspectRatio != null && String(input.aspectRatio).trim() && !parsedAspect) return err('不支持的画幅比例', 'unsupported_aspect_ratio');
  const aspect = parsedAspect || '16:9';
  const requested = canonicalModelId(input.requestedModel);
  const configs = activeConfigs(input.configs);

  // Fast 模型只支持 480p/720p；新提交的 Fast 1080p/2k/4k 一律拒绝
  if (requested === FAST_MODEL) {
    if (resolution === '1080p') {
      return err('Fast 模型仅支持 480p/720p，1080p/2k/4k 请使用标准模型', 'fast_resolution_not_supported');
    }
  }

  if (highTier) {
    const expected4k = expected4kDimensions(aspect);
    if (!expected4k) {
      return err(`高档分辨率不支持的画幅比例：${aspect}`, 'unsupported_aspect_ratio');
    }
    let candidate;
    if (requested) {
      const matches = configs.filter((c) => configModels(c).includes(requested));
      if (!matches.length) {
        return err(`请求的模型未在已配置的视频服务中启用：${String(input.requestedModel)}`, 'unknown_model');
      }
      candidate = pickDefaultConfig(matches);
    } else {
      // 未指定模型时只用默认配置本身，绝不跨配置/跨 key 寻找标准模型
      candidate = pickDefaultConfig(configs);
    }
    if (!candidate) {
      return err('未配置视频服务，无法生成高档视频', 'no_video_config');
    }
    if (!isOfficialArkConfig(candidate)) {
      return err('高档分辨率仅支持官方方舟（volcengine/volces/volc）https://ark.cn-beijing.volces.com', 'invalid_provider_origin');
    }
    if (!configModels(candidate).includes(STANDARD_MODEL)) {
      return err('所选视频配置未包含标准模型 doubao-seedance-2-0-260128，无法生成高档视频', 'missing_standard_model');
    }
    const dims2k = resolution === '2k' ? expected2kDimensions(aspect) : null;
    return {
      ok: true,
      highTier: true,
      persistedResolution: resolution,
      apiResolution: '4k',
      sourceResolution: '4k',
      model: STANDARD_MODEL,
      provider: String(candidate.provider || '').trim().toLowerCase(),
      aiConfigId: Number(candidate.id) || null,
      outputWidth: dims2k ? dims2k.w : expected4k.w,
      outputHeight: dims2k ? dims2k.h : expected4k.h,
    };
  }

  // 低档延续既有默认配置与模型回退规则，不重写其他供应商模型标识。
  const candidate = (requested ? configs.find(c => configModels(c).includes(requested)) : null) || pickDefaultConfig(configs);
  const models = configModels(candidate);
  const fallback = canonicalModelId(candidate?.default_model);
  const effective = requested && models.includes(requested) ? requested : (models.includes(fallback) ? fallback : models[0] || '');
  if (effective === FAST_MODEL && resolution === '1080p') return err('Fast 模型仅支持 480p/720p，1080p 请使用标准模型', 'fast_resolution_not_supported');
  return {ok:true, highTier:false, persistedResolution:resolution, apiResolution:apiResolutionForRequest(resolution), sourceResolution:null, model:input.requestedModel ?? null, provider:null, aiConfigId:null, outputWidth:null, outputHeight:null};

}

module.exports = {
  ALLOWED_RESOLUTIONS,
  HIGH_TIER_RESOLUTIONS,
  STANDARD_MODEL,
  FAST_MODEL,
  OFFICIAL_ARK_PROVIDERS,
  OFFICIAL_ARK_ORIGIN,
  FOUR_K_SIZES,
  normalizeVideoResolution,
  isHighTierResolution,
  normalizeOutputAspectRatio,
  expected4kDimensions,
  expected2kDimensions,
  scaleTwoThirdsEven,
  apiResolutionForRequest,
  canonicalModelId,
  configModels,
  isOfficialArkConfig,
  resolveVideoCreatePolicy,
};
