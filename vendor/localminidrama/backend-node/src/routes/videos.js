const response = require('../response');
const videoService = require('../services/videoService');
const taskService = require('../services/taskService');
const videoOutputPolicy = require('../services/videoOutputPolicy');
const { normalizeAspectRatioForApi } = require('../services/videoClient');

/** 读取已配置的视频服务（含未激活，供策略判断）；只读，不触发任何写库 */
function readVideoConfigs(db) {
  let rows = [];
  try {
    rows = db
      .prepare("SELECT id, provider, base_url, model, default_model, is_active, is_default, priority FROM ai_service_configs WHERE deleted_at IS NULL AND service_type = 'video' ORDER BY is_default DESC, priority DESC, id ASC")
      .all();
  } catch (_) {
    rows = [];
  }
  return rows.map((r) => {
    let model = [];
    try {
      const parsed = typeof r.model === 'string' ? JSON.parse(r.model) : r.model;
      model = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
    } catch (_) {
      model = r.model ? [String(r.model)] : [];
    }
    return {
      id: r.id,
      provider: r.provider,
      base_url: r.base_url,
      model,
      default_model: r.default_model || null,
      is_active: r.is_active == null ? true : !!r.is_active,
      is_default: !!r.is_default,
    };
  });
}

function resolveCreateAspectRatio(db, body, dramaId) {
  const highTier = videoOutputPolicy.isHighTierResolution(body.resolution);
  const normalize = (raw) => {
    const legacy = normalizeAspectRatioForApi(raw);
    if (legacy) return legacy;
    // 高档额外支持 21:9 等宽画幅；低档保持原有兼容行为
    return highTier ? videoOutputPolicy.normalizeOutputAspectRatio(raw) : null;
  };
  let aspectRatio = null;
  if (body.aspect_ratio != null && String(body.aspect_ratio).trim() !== '') {
    aspectRatio = highTier ? (videoOutputPolicy.normalizeOutputAspectRatio(body.aspect_ratio) || String(body.aspect_ratio)) : normalize(body.aspect_ratio);
  }
  if (!aspectRatio && dramaId) {
    try {
      const dramaRow = db.prepare('SELECT metadata FROM dramas WHERE id = ? AND deleted_at IS NULL').get(dramaId);
      if (dramaRow && dramaRow.metadata) {
        const meta = typeof dramaRow.metadata === 'string' ? JSON.parse(dramaRow.metadata) : dramaRow.metadata;
        if (meta && meta.aspect_ratio) aspectRatio = highTier ? (videoOutputPolicy.normalizeOutputAspectRatio(meta.aspect_ratio) || String(meta.aspect_ratio)) : normalize(meta.aspect_ratio);
      }
    } catch (_) {}
  }
  return aspectRatio;
}

function routes(db, log) {
  return {
    list: (req, res) => {
      try {
        const query = { ...req.query };
        const { items, total, page, pageSize } = videoService.list(db, query);
        response.successWithPagination(res, items, total, page, pageSize);
      } catch (err) {
        log.error('videos list', { error: err.message });
        response.internalError(res, err.message);
      }
    },
    create: (req, res) => {
      try {
        const body = req.body || {};
        const dramaId = Number(body.drama_id) || 0;
        const storyboardId = body.storyboard_id != null ? Number(body.storyboard_id) : null;
        // 画幅：请求体归一化（全角冒号等）后写入 DB；未传则从 drama.metadata 读取并同样归一化
        const aspectRatio = resolveCreateAspectRatio(db, body, dramaId) || (videoOutputPolicy.isHighTierResolution(body.resolution) ? '16:9' : null);
        // 关键：先完成 resolution / 配置 / 模型校验，再创建任何 task 或记录
        const policyResult = videoOutputPolicy.resolveVideoCreatePolicy({
          resolution: body.resolution,
          requestedModel: body.model,
          aspectRatio,
          configs: readVideoConfigs(db),
        });
        if (!policyResult.ok) {
          return response.badRequest(res, policyResult.error);
        }

        const task = taskService.createTask(db, log, 'video_generation', String(body.drama_id || ''));
        const now = new Date().toISOString();
        const provider = policyResult.provider || body.provider || 'chatfire';
        let prompt = body.prompt || '';
        const style = (body.style || '').toString().trim();
        if (style) {
          const baseLower = String(prompt || '').toLowerCase();
          const styleLower = style.toLowerCase();
          if (!baseLower.includes(styleLower)) {
            prompt = prompt ? `${prompt}. Style: ${style}` : `Style: ${style}`;
          }
        }
        // server 选定配置与模型（高档固定为标准模型；低档为配置内模型），不信浏览器 ai_config_id
        const model = policyResult.model;
        const duration = body.duration ?? null;
        const resolution = policyResult.persistedResolution;
        const seed = body.seed != null ? Number(body.seed) : null;
        const cameraFixed = body.camera_fixed != null ? (body.camera_fixed ? 1 : 0) : null;
        const watermark = body.watermark != null ? (body.watermark ? 1 : 0) : 0;
        const imageUrl = body.image_url ?? null;
        // 首尾帧：支持 URL 或本地路径（sxy，存到 first_frame_url / last_frame_url）
        const firstFrameUrl = body.first_frame_url ?? body.first_frame_local_path ?? null;
        const lastFrameUrl = body.last_frame_url ?? body.last_frame_local_path ?? null;
        // 多图模式：sxy，存 JSON 数组到 reference_image_urls
        const refImagesJson =
          body.reference_image_urls && Array.isArray(body.reference_image_urls)
            ? JSON.stringify(body.reference_image_urls.slice(0, 10))
            : null;
        db.prepare(
          `INSERT INTO video_generations (drama_id, storyboard_id, provider, prompt, model, duration, aspect_ratio, resolution, seed, camera_fixed, watermark, image_url, first_frame_url, last_frame_url, reference_image_urls, ai_config_id, source_resolution, output_width, output_height, status, task_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'processing', ?, ?, ?)`
        ).run(
          dramaId, storyboardId, provider, prompt, model, duration, aspectRatio, resolution,
          seed, cameraFixed, watermark, imageUrl, firstFrameUrl, lastFrameUrl, refImagesJson,
          policyResult.aiConfigId, policyResult.sourceResolution,
          policyResult.outputWidth, policyResult.outputHeight,
          task.id, now, now
        );
        const videoGenId = db.prepare('SELECT last_insert_rowid() as id').get().id;
        setImmediate(() => {
          videoService.processVideoGeneration(db, log, videoGenId);
        });
        const item = videoService.getById(db, videoGenId);
        response.created(res, item || { id: videoGenId, task_id: task.id, status: 'processing' });
      } catch (err) {
        log.error('videos create', { error: err.message });
        response.internalError(res, err.message);
      }
    },
    get: (req, res) => {
      try {
        const item = videoService.getById(db, req.params.id);
        if (!item) return response.notFound(res, '记录不存在');
        response.success(res, item);
      } catch (err) {
        log.error('videos get', { error: err.message });
        response.internalError(res, err.message);
      }
    },
    delete: (req, res) => {
      try {
        const ok = videoService.deleteById(db, log, req.params.id);
        if (!ok) return response.notFound(res, '记录不存在');
        response.success(res, { message: '删除成功' });
      } catch (err) {
        log.error('videos delete', { error: err.message });
        response.internalError(res, err.message);
      }
    },
    /** 失败后复用 provider_task_id 继续轮询上游，避免浪费已提交任务 */
    resumePoll: (req, res) => {
      try {
        const result = videoService.resumeFailedVideoPoll(db, log, req.params.id);
        if (!result.ok) {
          if (result.status === 404) return response.notFound(res, result.error);
          return response.badRequest(res, result.error);
        }
        response.success(res, result.item);
      } catch (err) {
        log.error('videos resumePoll', { error: err.message });
        response.internalError(res, err.message);
      }
    },
    fromImage: (req, res) => {
      try {
        const task = taskService.createTask(db, log, 'video_generation', req.params.image_gen_id);
        response.success(res, { task_id: task.id });
      } catch (err) {
        log.error('videos fromImage', { error: err.message });
        response.internalError(res, err.message);
      }
    },
    episodeBatch: (req, res) => {
      try {
        response.success(res, []);
      } catch (err) {
        log.error('videos episode batch', { error: err.message });
        response.internalError(res, err.message);
      }
    },
  };
}

module.exports = routes;
