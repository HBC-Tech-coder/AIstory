'use strict';

const aiConfigService = require('./aiConfigService');

function reject(status, code, message) {
  const error = new Error(message);
  error.name = 'MediaToolsError';
  error.status = status;
  error.code = code;
  throw error;
}

function saveSoundConfig({ db, cfg, log, body }) {
  if (aiConfigService.getVendorLockStatus(cfg).enabled) {
    reject(403, 'configuration_locked', '当前供应商配置已锁定，请由本机配置管理员解除该限制后添加音效服务。');
  }
  if (!body || Object.keys(body).some(key => key !== 'apiKey') ||
      typeof body.apiKey !== 'string' || body.apiKey.trim().length < 12 ||
      body.apiKey.trim().length > 1024 || /\s/.test(body.apiKey.trim())) {
    reject(400, 'invalid_sound_credentials', '请填入豆包语音服务的完整 API Key。');
  }
  const model = 'seed-audio-1.0';
  const key = body.apiKey.trim();
  // Exact service identity prevents accidentally replacing an Ark/TTS key.
  const existing = db.prepare("SELECT id FROM ai_service_configs WHERE deleted_at IS NULL AND service_type = 'sound' AND provider = 'volcengine-audio' AND base_url = 'https://openspeech.bytedance.com' AND default_model = ? ORDER BY id DESC LIMIT 1").get(model);
  let id;
  if (existing) {
    aiConfigService.updateConfig(db, log, existing.id, { api_key: key, is_active: true });
    id = existing.id;
  } else {
    const result = aiConfigService.createConfig(db, log, {
      name: '火山音效 Seed Audio 1.0', service_type: 'sound', provider: 'volcengine-audio',
      base_url: 'https://openspeech.bytedance.com', api_key: key,
      model: [model], default_model: model, endpoint: '/api/v3/tts/create',
      is_active: true, is_default: false,
    });
    id = typeof result === 'object' ? result.id : result;
  }
  return { configured: true, model, id };
}

module.exports = { saveSoundConfig };
