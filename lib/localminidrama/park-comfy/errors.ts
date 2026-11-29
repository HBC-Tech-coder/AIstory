import type { ParkComfyBlocker } from "./types";

export type LocalMiniDramaParkComfyErrorCode =
  | "invalid_request"
  | "unknown_field"
  | "provider_unavailable"
  | "project_authority_not_configured"
  | "project_not_found"
  | "project_unavailable"
  | "shot_not_authorized"
  | "run_identity_conflict"
  | "shot_identity_conflict"
  | "run_not_found"
  | "cancel_not_allowed"
  | "cancel_not_supported"
  | "composition_not_configured"
  | "composition_blocked"
  | "composition_failed"
  | "state_store_missing"
  | "state_store_path_unsafe"
  | "state_store_unavailable"
  | "state_store_corrupt"
  | "state_store_unsupported_version"
  | "internal_error";

const DEFAULT_MESSAGES: Record<LocalMiniDramaParkComfyErrorCode, string> = {
  invalid_request: "park-comfy 本地制作请求无效。",
  unknown_field: "park-comfy 本地制作请求包含未授权字段。",
  provider_unavailable: "park-comfy 本地视频制作能力尚未就绪。",
  project_authority_not_configured: "缺少服务端受信任项目/镜头映射配置。",
  project_not_found: "未找到授权的 AIstory 项目。",
  project_unavailable: "AIstory 项目上下文暂不可用。",
  shot_not_authorized: "所选镜头未被服务端授权。",
  run_identity_conflict: "同一幂等键已绑定到不同的项目或修订快照。",
  shot_identity_conflict: "稳定请求 ID 已绑定到不同的镜头快照。",
  run_not_found: "未找到制作运行记录。",
  cancel_not_allowed:
    "当前镜头状态不允许取消；原请求身份不会被替换。",
  cancel_not_supported:
    "local-drama-r1 不支持取消（cancelSupported=false），未发送任何取消请求。",
  composition_not_configured: "本机最终合成尚未配置。",
  composition_blocked: "并非所有镜头都已批准且完成视频。",
  composition_failed: "最终合成未成功，不能报告为完成。",
  state_store_missing: "制作运行状态存储路径缺失。",
  state_store_path_unsafe: "制作运行状态存储路径不是受保护的服务端路径。",
  state_store_unavailable: "制作运行状态存储不可用。",
  state_store_corrupt: "制作运行状态存储内容无效。",
  state_store_unsupported_version: "制作运行状态存储版本不受支持。",
  internal_error: "park-comfy 本地制作边界 fail-closed。",
};

export class LocalMiniDramaParkComfyError extends Error {
  readonly code: LocalMiniDramaParkComfyErrorCode;
  readonly blockers: readonly ParkComfyBlocker[];

  constructor(
    code: LocalMiniDramaParkComfyErrorCode,
    options: {
      message?: string;
      blockers?: readonly ParkComfyBlocker[];
    } = {},
  ) {
    super(options.message ?? DEFAULT_MESSAGES[code]);
    this.name = "LocalMiniDramaParkComfyError";
    this.code = code;
    this.blockers = options.blockers ? [...options.blockers] : [];
  }
}

export function isLocalMiniDramaParkComfyError(
  value: unknown,
): value is LocalMiniDramaParkComfyError {
  return value instanceof LocalMiniDramaParkComfyError;
}
