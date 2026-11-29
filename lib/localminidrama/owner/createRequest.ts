import "server-only";

import { randomBytes } from "node:crypto";

import { LocalMiniDramaOwnerError } from "./errors";
import { sha256LocalMiniDramaValue } from "./identity";

/**
 * Server-validated creation request identity.
 *
 * The donor create itself is not transactional or idempotent, and this header
 * does not pretend otherwise: it only lets an exact replay of the *same*
 * create request return the project that was already bound before the response
 * was lost. If no header is supplied the server generates a fresh id, which
 * makes replay protection explicit rather than implied.
 */
export const LOCAL_MINIDRAMA_CREATE_REQUEST_ID_HEADER =
  "x-aistory-lmd-request-id" as const;

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

export function localMiniDramaCreateRequestId(request: Request): string {
  const raw = request.headers.get(LOCAL_MINIDRAMA_CREATE_REQUEST_ID_HEADER);
  if (raw === null) return randomBytes(16).toString("hex");
  if (!REQUEST_ID.test(raw)) {
    throw new LocalMiniDramaOwnerError("invalid_request", {
      message: "创建请求 ID 格式无效。",
    });
  }
  return raw;
}

/**
 * Stable fingerprint of the parsed create payload. Only an exact replay of the
 * same payload may reuse a bound project; a reused request id with different
 * content is a conflict, never a silent second binding.
 */
export function localMiniDramaCreationFingerprint(draft: unknown): string {
  try {
    return sha256LocalMiniDramaValue(JSON.stringify(draft));
  } catch {
    throw new LocalMiniDramaOwnerError("invalid_request", {
      message: "创建请求内容无法序列化。",
    });
  }
}
