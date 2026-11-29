import { parseModelList } from './modelSelection.js'

function pickDefaultModel(defaultModel) {
  if (typeof defaultModel !== 'string') return ''
  const trimmed = defaultModel.trim()
  return trimmed || ''
}

function normalizeModelList(model) {
  if (Array.isArray(model)) {
    return parseModelList(model.filter((item) => typeof item === 'string'))
  }
  if (typeof model !== 'string') return []
  const text = model.trim()
  if (!text) return []
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) {
        return parseModelList(parsed.filter((item) => typeof item === 'string'))
      }
    } catch (_) {
      /* not valid JSON: fall through to plain text splitting */
    }
  }
  return parseModelList(text)
}

/**
 * Model sent when testing a connection: prefer a trimmed non-empty
 * default_model string, otherwise the first valid model from `model`
 * (array, legacy JSON array string, or plain/comma/newline separated string).
 * Returns undefined when no valid model exists.
 */
export function resolveTestModel(config) {
  const preferred = pickDefaultModel(config?.default_model)
  if (preferred) return preferred
  const [first] = normalizeModelList(config?.model)
  return first
}

/**
 * Builds the payload for aiAPI.testConnection without touching or
 * transforming any of the config row's field values.
 */
export function buildConnectionTestPayload(config) {
  const row = config || {}
  return {
    base_url: row.base_url,
    api_key: row.api_key,
    model: resolveTestModel(row),
    provider: row.provider,
    endpoint: row.endpoint,
    service_type: row.service_type,
    settings: row.settings,
  }
}
