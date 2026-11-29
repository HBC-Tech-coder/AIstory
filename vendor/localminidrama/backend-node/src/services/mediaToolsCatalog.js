'use strict';

/**
 * Media-tools catalog: strictly read-only view over ai_service_configs.
 *
 * IMPORTANT: never call aiConfigService.listConfigs() from this module — that
 * helper runs ensureSingleDefaultPerType(), i.e. it WRITES to the DB. The
 * capabilities endpoint must stay side-effect free, so we issue a plain SELECT
 * and filter active/undeleted rows again in JS (defence in depth for tests and
 * odd DB shims).
 */

const { flattenModelIds, remapArkModelList } = require('./modelId');
const { VOICES, DEFAULT_VOICE } = require('./mediaToolsVoices');
const modelVerification = require('./mediaToolsModelVerification');

const OPERATIONS = Object.freeze([
  'understand-text',
  'understand-image',
  'understand-video',
  'understand-audio',
  'generate-text',
  'generate-image',
  'generate-video',
  'generate-speech',
  'generate-sound',
]);

const UNDERSTAND_OPERATIONS = Object.freeze([
  'understand-text',
  'understand-image',
  'understand-video',
  'understand-audio',
]);

const LIMITS = Object.freeze({
  imageBytes: 10 * 1024 * 1024,
  videoBytes: 45 * 1024 * 1024,
  audioBytes: 25 * 1024 * 1024,
});

const OFFICIAL_ARK_ORIGIN = 'https://ark.cn-beijing.volces.com';
const OFFICIAL_ARK_PROVIDERS = new Set(['volces', 'volcengine', 'volc']);
const OFFICIAL_ARK_TEXT_HOST = 'ark.cn-beijing.volces.com';

/** Names alone do not prove an account's multimodal access. */
const FIXED_ARK_TEXT_MODELS = Object.freeze([
  'doubao-seed-2-0-lite-260428',
  'doubao-seed-2-1-lite-260915',
]);
const FIXED_ARK_VIDEO_MODELS = Object.freeze([
  'doubao-seedance-2-0-260128', 'doubao-seedance-2-0-fast-260128',
  'doubao-seedance-2-5-260628', 'doubao-seedance-2-5-flash-261115',
]);

function selectionLimits(model, operation, verifiedResolutions) {
  if (operation === 'generate-video') {
    const fast = /fast|flash/.test(model);
    const supported = fast ? ['480p','720p'] : ['480p','720p','1080p','4k'];
    const resolutions = Array.isArray(verifiedResolutions) ? supported.filter(value => verifiedResolutions.includes(value)) : supported;
    return { resolutions,
      native4k: resolutions.includes('4k'), nativeResolutions: resolutions,
      ratios: ['16:9','9:16','1:1','4:3','3:4','21:9','adaptive'],
      minDuration: 4, maxDuration: model.includes('2-5') ? 30 : 15, supportsFirstFrame: true, fps: [30] };
  }
  if (operation === 'generate-speech') return {
    // These describe the provider's original output. Delivery formats and
    // bit depths belong to the separate, explicit audio-conversion step.
    channels: ['mono'], formats: ['mp3'], sampleRates: [32000], speed: {min:0.5,max:2}, threeDimensionalAudio: false,
    voices: VOICES.map((voice) => ({ id: voice.id, label: voice.label })),
    defaultVoice: DEFAULT_VOICE,
  };
  if (operation === 'generate-sound') return { minDuration:1, maxDuration:30, threeDimensionalAudio:false };
  if (operation === 'generate-image' && model.startsWith('doubao-seedream-')) return { sizes:['2048x2048','2560x1440','1440x2560','3840x2160'] };
  return undefined;
}

const TEXT_OPERATIONS = Object.freeze(['understand-text', 'generate-text']);
const IMAGE_OPERATIONS = Object.freeze(['generate-image']);
// Video / speech / sound generation is supplied by a separate worker module; we
// never advertise sound as implemented here.
const DELEGATED_OPERATIONS = Object.freeze(['generate-video', 'generate-speech']);

class CatalogError extends Error {
  constructor(message, code = 'SELECTION_UNKNOWN', status = 400) {
    super(message);
    this.name = 'CatalogError';
    this.code = code;
    this.status = status;
  }
}

function isOfficialArkConfig(row) {
  if (!row) return false;
  const provider = String(row.provider || '').trim().toLowerCase();
  if (!OFFICIAL_ARK_PROVIDERS.has(provider)) return false;
  let url;
  try {
    url = new URL(String(row.base_url || '').trim());
  } catch (_) {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.hostname === OFFICIAL_ARK_TEXT_HOST &&
    (url.port === '' || url.port === '443') &&
    url.origin === OFFICIAL_ARK_ORIGIN
  );
}

function extraOperations(row, model) {
  const type = String(row.service_type || '').toLowerCase();
  const provider = String(row.provider || '').toLowerCase();
  if (type === 'video' && isOfficialArkConfig(row) && ['doubao-seedance-2-0-260128','doubao-seedance-2-0-fast-260128','doubao-seedance-2-5-260628','doubao-seedance-2-5-flash-261115'].includes(model)) return ['generate-video'];
  if (type === 'tts' && provider === 'minimax' && ['speech-02-turbo','speech-02-hd'].includes(model)) return ['generate-speech'];
  if (type === 'sound' && provider === 'volcengine-audio' && model === 'seed-audio-1.0') {
    try { if (new URL(row.base_url).origin === 'https://openspeech.bytedance.com') return ['generate-sound']; } catch (_) {}
  }
  return [];
}

function configModels(row) {
  return remapArkModelList(row && row.base_url, flattenModelIds(row && row.model));
}

function isActiveRow(row) {
  if (!row) return false;
  if (row.deleted_at != null && String(row.deleted_at) !== '') return false;
  return row.is_active == null ? true : !!row.is_active;
}

function rowLabel(row) {
  const name = String(row.name || '').trim();
  const provider = String(row.provider || '').trim();
  return name || provider || `配置 ${row.id}`;
}

function rowToInternalConfig(row) {
  return {
    id: row.id,
    service_type: row.service_type,
    provider: row.provider || '',
    api_protocol: row.api_protocol || '',
    name: row.name || '',
    base_url: row.base_url || '',
    api_key: row.api_key || '',
    model: configModels(row),
    default_model: row.default_model || null,
    endpoint: row.endpoint || '',
    query_endpoint: row.query_endpoint || '',
    settings: row.settings || null,
  };
}

/**
 * Build the public selection list. Each selection is tied to exactly one
 * config id + model; the DTO never contains base_url/api_key/settings/path.
 */
function buildSelections(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new CatalogError('数据库不可用', 'DB_UNAVAILABLE', 503);
  }
  const rows = db
    .prepare(
      "SELECT id, service_type, provider, api_protocol, name, base_url, api_key, model, default_model, endpoint, settings, is_active, deleted_at " +
        "FROM ai_service_configs WHERE deleted_at IS NULL AND service_type IN ('text', 'image', 'video', 'tts', 'sound') ORDER BY is_default DESC, priority DESC, id DESC"
    )
    .all();

  const selections = [];
  const seen = new Set();
  for (const row of rows) {
    if (!isActiveRow(row)) continue;
    const serviceType = String(row.service_type || '').toLowerCase();
    if (!['text','image','video','tts','sound'].includes(serviceType)) continue;
    const models = configModels(row);
    for (const model of models) {
      const key = `${row.id}:${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let operations;
      let activationUnknown = false;
      operations = serviceType === 'text'
        ? [...TEXT_OPERATIONS, ...(isOfficialArkConfig(row) && FIXED_ARK_TEXT_MODELS.includes(model)
          ? UNDERSTAND_OPERATIONS.filter(operation => operation !== 'understand-text') : [])]
        : serviceType === 'image' ? [...IMAGE_OPERATIONS] : extraOperations(row, model);
      if (!operations.length) continue;
      // A configured model is selectable, but configuration alone is never
      // evidence that the current credential can perform this operation.
      if (serviceType !== 'video') activationUnknown = true;
      if (options.verificationRoot && operations.includes('generate-video') && !modelVerification.find(options.verificationRoot, row.id, model, undefined, modelVerification.credentialScope(rowToInternalConfig(row)))) continue;
      selections.push({
        id: `c${row.id}:${model}`,
        label: `${rowLabel(row)} / ${model}`,
        model,
        operations,
        ...(activationUnknown ? { activationUnknown: true } : {}),
      });
    }
  }

  for (const row of rows) {
    if (!isActiveRow(row) || row.service_type !== 'video' || !isOfficialArkConfig(row)) continue;
    for (const model of FIXED_ARK_VIDEO_MODELS) {
      const key = `${row.id}:${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const scope = modelVerification.credentialScope(rowToInternalConfig(row));
      if (!options.verificationRoot || modelVerification.find(options.verificationRoot, row.id, model, undefined, scope)) {
        selections.push({id:`c${row.id}:${model}`,label:`${rowLabel(row)} / ${model}`,model,operations:['generate-video'],...(!options.verificationRoot?{activationUnknown:true}:{})});
      }
    }
  }
  return selections.map(item => {
    const match = /^c([1-9]\d*):/.exec(item.id);
    const row = match ? rows.find(candidate => Number(candidate.id) === Number(match[1])) : null;
    const scope = row ? modelVerification.credentialScope(rowToInternalConfig(row)) : null;
    const verifiedResolutions = options.verificationRoot && match
      ? modelVerification.resolutions(options.verificationRoot, Number(match[1]), item.model, scope)
      : undefined;
    const verifiedOperations = options.verificationRoot && match
      ? item.operations.filter(operation => !!modelVerification.findOperation(
        options.verificationRoot, Number(match[1]), item.model, operation, scope)) : [];
    return {...item, verifiedOperations,
      limits: selectionLimits(item.model, item.operations[0], verifiedResolutions)};
  });
}

function parseSelectionId(selectionId) {
  if (typeof selectionId !== 'string') {
    throw new CatalogError('selectionId 缺失或格式错误', 'SELECTION_INVALID', 400);
  }
  const match = /^c([1-9]\d{0,15}):([^\s:]{1,200})$/.exec(selectionId.trim());
  if (!match) {
    throw new CatalogError('selectionId 缺失或格式错误', 'SELECTION_INVALID', 400);
  }
  return { configId: Number(match[1]), model: match[2] };
}

/**
 * Strictly resolve a selection against the current DB. Active + undeleted only,
 * model must be in the config allowlist. No inferred fixed-model entitlement,
 * default, or fallback model is permitted.
 */
function resolveSelection(db, selectionId) {
  const { configId, model } = parseSelectionId(selectionId);
  const row = db
    .prepare(
      'SELECT * FROM ai_service_configs WHERE id = ? AND deleted_at IS NULL'
    )
    .get(configId);
  if (!isActiveRow(row)) {
    throw new CatalogError('所选模型配置不存在或已停用', 'SELECTION_UNKNOWN', 400);
  }
  const serviceType = String(row.service_type || '').toLowerCase();
  const officialArk = isOfficialArkConfig(row);
  const configured = configModels(row);

  let operations;
  let activationUnknown = false;
  if (serviceType === 'text') {
    if (configured.includes(model)) {
      operations = [...TEXT_OPERATIONS, ...(officialArk && FIXED_ARK_TEXT_MODELS.includes(model)
        ? UNDERSTAND_OPERATIONS.filter(operation => operation !== 'understand-text') : [])];
      activationUnknown = true;
    } else {
      throw new CatalogError('模型不在该配置的允许列表中', 'SELECTION_MODEL_NOT_ALLOWED', 400);
    }
  } else if (serviceType === 'image') {
    if (!configured.includes(model)) {
      throw new CatalogError('模型不在该配置的允许列表中', 'SELECTION_MODEL_NOT_ALLOWED', 400);
    }
    operations = [...IMAGE_OPERATIONS];
  } else if (serviceType === 'video' && officialArk && FIXED_ARK_VIDEO_MODELS.includes(model)) {
    operations = ['generate-video'];
    activationUnknown = !configured.includes(model);
  } else if (configured.includes(model) && extraOperations(row, model).length) {
    operations = extraOperations(row, model);
  } else {
    throw new CatalogError('所选配置不支持媒体工具', 'SELECTION_UNKNOWN', 400);
  }

  return {
    id: `c${row.id}:${model}`,
    configId: row.id,
    model,
    serviceType,
    operations,
    activationUnknown,
    officialArk,
    config: rowToInternalConfig(row),
  };
}

function requireOperation(selection, operation) {
  if (!selection || !Array.isArray(selection.operations) || !selection.operations.includes(operation)) {
    throw new CatalogError(
      `所选模型不支持操作 ${operation}`,
      'SELECTION_OPERATION_UNSUPPORTED',
      400
    );
  }
  return selection;
}

function buildCapabilities(db, options = {}) {
  const generationAvailable = !!options.generationAvailable;
  const selections = buildSelections(db, options);
  const unavailable = [];
  for (const operation of ['generate-video','generate-speech','generate-sound']) {
    if (!generationAvailable || !selections.some(item => item.operations.includes(operation))) unavailable.push({operation, code:'UNAVAILABLE', ...(operation === 'generate-sound' ? {message:'请在本机工具页面配置独立豆包语音密钥'} : {})});
  }
  return {
    selections,
    limits: { ...LIMITS },
    unavailable,
  };
}

module.exports = {
  OPERATIONS,
  UNDERSTAND_OPERATIONS,
  LIMITS,
  OFFICIAL_ARK_ORIGIN,
  FIXED_ARK_TEXT_MODELS,
  TEXT_OPERATIONS,
  IMAGE_OPERATIONS,
  DELEGATED_OPERATIONS,
  CatalogError,
  isOfficialArkConfig,
  buildSelections,
  selectionLimits,
  resolveSelection,
  requireOperation,
  buildCapabilities,
  parseSelectionId,
};
