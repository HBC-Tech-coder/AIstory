import "server-only";

/**
 * Closed error set for the LocalMiniDrama owner boundary.
 *
 * A wrong owner and an unknown/unbound project are represented by the exact
 * same `not_found` error so the two states stay indistinguishable. Internal
 * paths, owner keys, request fingerprints and donor response bodies never
 * appear in a public message.
 */
export type LocalMiniDramaOwnerErrorCode =
  | "unauthorized"
  | "not_found"
  | "invalid_request"
  | "owner_registry_unavailable"
  | "owner_registry_corrupt"
  | "owner_binding_conflict"
  | "owner_binding_unknown"
  | "owner_binding_failed";

const DEFAULT_MESSAGES: Record<LocalMiniDramaOwnerErrorCode, string> = {
  unauthorized: "需要已验证的 AIstory 登录身份。",
  not_found: "本地项目不存在或不属于当前账号。",
  invalid_request: "本地项目 ID 无效。",
  owner_registry_unavailable: "本地项目所有权校验暂不可用。",
  owner_registry_corrupt: "本地项目所有权状态不可用。",
  owner_binding_conflict: "该项目已绑定其他创建者或请求冲突；未改变任何绑定。",
  owner_binding_unknown:
    "创建结果未知：未再次调用本地创建接口，也不会自动认领任何项目。",
  owner_binding_failed: "项目已创建但未能绑定创建者；该项目不会被自动认领。",
};

const DEFAULT_STATUS: Record<LocalMiniDramaOwnerErrorCode, number> = {
  unauthorized: 401,
  not_found: 404,
  invalid_request: 400,
  owner_registry_unavailable: 503,
  owner_registry_corrupt: 503,
  owner_binding_conflict: 409,
  owner_binding_unknown: 502,
  owner_binding_failed: 502,
};

export class LocalMiniDramaOwnerError extends Error {
  readonly code: LocalMiniDramaOwnerErrorCode;
  readonly status: number;
  readonly publicMessage: string;

  constructor(
    code: LocalMiniDramaOwnerErrorCode,
    options: { readonly message?: string } = {},
  ) {
    super(options.message ?? DEFAULT_MESSAGES[code]);
    this.name = "LocalMiniDramaOwnerError";
    this.code = code;
    this.status = DEFAULT_STATUS[code];
    this.publicMessage = options.message ?? DEFAULT_MESSAGES[code];
  }
}

export function isLocalMiniDramaOwnerError(
  value: unknown,
): value is LocalMiniDramaOwnerError {
  return value instanceof LocalMiniDramaOwnerError;
}

export type LocalMiniDramaOwnerFailure = {
  readonly status: number;
  readonly code: LocalMiniDramaOwnerErrorCode;
  readonly message: string;
};

/**
 * Map any boundary failure to the exact public JSON triple a route may return.
 * Unknown failures collapse to an honest `503`, never to a success or a
 * different owner's data.
 */
export function localMiniDramaOwnerFailure(
  error: unknown,
): LocalMiniDramaOwnerFailure {
  if (isLocalMiniDramaOwnerError(error)) {
    return {
      status: error.status,
      code: error.code,
      message: error.publicMessage,
    };
  }
  return {
    status: 503,
    code: "owner_registry_unavailable",
    message: DEFAULT_MESSAGES.owner_registry_unavailable,
  };
}
