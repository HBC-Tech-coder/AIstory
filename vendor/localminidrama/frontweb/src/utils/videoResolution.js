/**
 * 视频分辨率选项（前端纯逻辑，可独立测试）。
 *
 * - 允许值：480p / 720p / 1080p / 2k / 4k，默认 480p。
 * - 2K 持久化为 2k，由后端按 4K 原片缩小派生（横屏 2560x1440，其他画幅按比例）。
 * - 4K 为原生 4K。
 */
export const VIDEO_RESOLUTION_STORAGE_KEY = 'localminidrama.videoResolution'
export const DEFAULT_VIDEO_RESOLUTION = '480p'

export const VIDEO_RESOLUTION_OPTIONS = [
  { value: '480p', label: '480p' },
  { value: '720p', label: '720p' },
  { value: '1080p', label: '1080p' },
  { value: '2k', label: '2K（2560×1440，横屏；其他画幅按比例）' },
  { value: '4k', label: '4K（原生，横屏 3840×2160）' },
]

export const ALLOWED_VIDEO_RESOLUTIONS = VIDEO_RESOLUTION_OPTIONS.map((o) => o.value)

export const VIDEO_RESOLUTION_NOTICE =
  '选择2K或4K时，本次使用Seedance 2.0标准版。2K由4K缩小；已有视频需重新生成。4K采用HEVC，部分浏览器需下载后播放。'

const ALLOWED = new Set(ALLOWED_VIDEO_RESOLUTIONS)

export function normalizeVideoResolution(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase()
  return ALLOWED.has(v) ? v : DEFAULT_VIDEO_RESOLUTION
}

/** 安全读取 localStorage；任何异常（隐私模式/配额/被禁用）都回退默认值 */
export function readStoredVideoResolution(storage) {
  try {
    if (!storage || typeof storage.getItem !== 'function') return DEFAULT_VIDEO_RESOLUTION
    const raw = storage.getItem(VIDEO_RESOLUTION_STORAGE_KEY)
    if (raw == null || raw === '') return DEFAULT_VIDEO_RESOLUTION
    return normalizeVideoResolution(raw)
  } catch (_) {
    return DEFAULT_VIDEO_RESOLUTION
  }
}

/** 安全持久化；任何异常都吞掉，保证 UI 不崩溃 */
export function persistVideoResolution(storage, value) {
  const normalized = normalizeVideoResolution(value)
  try {
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(VIDEO_RESOLUTION_STORAGE_KEY, normalized)
    }
  } catch (_) {}
  return normalized
}

export function videoResolutionLabel(value) {
  const v = normalizeVideoResolution(value)
  const found = VIDEO_RESOLUTION_OPTIONS.find((o) => o.value === v)
  return found ? found.label : v
}
