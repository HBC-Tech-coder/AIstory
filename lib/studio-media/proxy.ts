import "server-only";

import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getLocalMiniDramaConfig } from "@/lib/localminidrama/server";
import { isLoopbackServiceUrl } from "@/lib/creator-studio/capabilities";
import { isLoopbackReadRequest, isTrustedLoopbackMutationRequest } from "@/lib/security/localMutation";
import { STUDIO_MEDIA_JSON_BODY_MAX_BYTES } from "./contracts";

// A local-workstation capability, deliberately separate from product login.
// The LAN gateway authenticates its users before forwarding this exact route.
export const MEDIA_COOKIE = "aistory_media_workspace";
const OWNER = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9_-]{16,100}$/;
const NO_STORE = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export function mediaRouteAllowed(method: string, parts: string[]): boolean {
  if (parts.length === 1) {
    if (parts[0] === "capabilities") return method === "GET";
    if (parts[0] === "jobs") return method === "GET";
    if (parts[0] === "active-jobs") return method === "GET";
    if (parts[0] === "audio-conversions") return method === "POST";
    if (parts[0] === "video-conversions") return method === "POST";
    if (parts[0] === "sound-config") return method === "POST";
    return ["uploads", "understand", "generate"].includes(parts[0]!) && method === "POST";
  }
  if (parts.length !== 2 || !ID.test(parts[1]!)) return false;
  if (parts[0] === "jobs") return method === "GET";
  if (parts[0] === "audio-conversions") return method === "GET";
  if (parts[0] === "video-conversions") return method === "GET";
  return parts[0] === "files" && ["GET", "HEAD", "DELETE"].includes(method);
}

/**
 * The only accepted querystring on the whole media surface is the explicit
 * delivery retry on a job read. The raw request query must be exactly
 * `?retryDelivery=1`: a duplicate parameter, an extra name, an encoded or
 * non-"1" value, and a query on any other operation all fail closed.
 */
function allowsDeliveryRetry(method: string, parts: string[], search: string): boolean {
  return method === "GET" && parts[0] === "jobs" && parts.length === 2 && search === "?retryDelivery=1";
}

function failure(status: number, code: string, error: string) {
  return NextResponse.json({ ok: false, code, error }, { status, headers: NO_STORE });
}

async function boundedBody(request: Request, limit: number): Promise<Buffer> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new RangeError("body_limit");
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      length += item.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new RangeError("body_limit");
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

export async function proxyStudioMedia(request: NextRequest, parts: string[]) {
  const mutation = ["POST", "DELETE"].includes(request.method);
  if (process.env.AISTORY_STUDIO_PROJECTS_MODE === "supabase-v1" ||
      !isLoopbackReadRequest(request) ||
      (mutation && !isTrustedLoopbackMutationRequest(request)) ||
      request.headers.get("sec-fetch-site") === "cross-site") {
    return failure(403, "local_workspace_required", "请从本机工作台或已验证的局域网入口访问。");
  }
  const search = new URL(request.url).search;
  if (!mediaRouteAllowed(request.method, parts)) {
    return failure(404, "not_found", "没有此操作。");
  }
  if (search && !allowsDeliveryRetry(request.method, parts, search)) {
    return failure(404, "not_found", "没有此操作。");
  }
  const forwardDeliveryRetry = search === "?retryDelivery=1";
  let owner = request.cookies.get(MEDIA_COOKIE)?.value;
  let newOwner = false;
  if (!owner || !OWNER.test(owner)) {
    if (parts[0] !== "capabilities") return failure(401, "workspace_required", "请刷新工作台后重试。");
    owner = randomBytes(32).toString("hex");
    newOwner = true;
  }
  const { backendUrl } = getLocalMiniDramaConfig();
  if (!isLoopbackServiceUrl(backendUrl)) return failure(503, "engine_unavailable", "本地制作引擎地址不可用。");
  const base = new URL(backendUrl);
  if (base.username || base.password || base.search || base.hash || !["", "/"].includes(base.pathname)) {
    return failure(503, "engine_unavailable", "本地制作引擎地址不可用。");
  }
  const headers = new Headers({ "X-Aistory-Media-Owner": owner });
  let body: Buffer | undefined;
  if (request.method === "POST") {
    const contentType = request.headers.get("content-type") || "";
    const upload = parts[0] === "uploads";
    if (upload ? !/^multipart\/form-data;\s*boundary=/i.test(contentType) : !/^application\/json(?:;|$)/i.test(contentType)) {
      return failure(415, "invalid_content_type", upload ? "请上传文件。" : "请求必须为 JSON。");
    }
    headers.set("Content-Type", contentType);
    try {
      body = await boundedBody(request, upload ? 46 * 1024 * 1024 : STUDIO_MEDIA_JSON_BODY_MAX_BYTES);
    } catch (error) {
      return failure(error instanceof RangeError ? 413 : 400, "invalid_body", "文件或请求过大，或上传被中断。");
    }
  }
  const range = request.headers.get("range");
  if (parts[0] === "files" && range) headers.set("Range", range);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000);
  const abort = () => controller.abort();
  let streaming = false;
  const cleanup = () => {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", abort);
  };
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    const upstream = await fetch(`${base.origin}/api/v1/media-tools/${parts.join("/")}${forwardDeliveryRetry ? "?retryDelivery=1" : ""}`, {
      method: request.method,
      headers,
      ...(body ? { body: new Uint8Array(body) } : {}),
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    });
    const outgoing = new Headers(NO_STORE);
    for (const name of ["content-type", "content-length", "content-range", "accept-ranges", "content-disposition"]) {
      const value = upstream.headers.get(name);
      if (value) outgoing.set(name, value);
    }
    let responseBody: ReadableStream<Uint8Array> | null = null;
    if (request.method !== "HEAD" && upstream.body) {
      const reader = upstream.body.getReader();
      streaming = true;
      responseBody = new ReadableStream<Uint8Array>({
        async pull(output) {
          try {
            const item = await reader.read();
            if (item.done) { cleanup(); output.close(); } else output.enqueue(item.value);
          } catch (error) { cleanup(); output.error(error); }
        },
        async cancel(reason) { cleanup(); controller.abort(); await reader.cancel(reason); },
      });
    }
    const response = new NextResponse(responseBody, {
      status: upstream.status, headers: outgoing,
    });
    if (newOwner && upstream.ok) response.cookies.set(MEDIA_COOKIE, owner, {
      httpOnly: true, secure: request.nextUrl.protocol === "https:", sameSite: "strict",
      path: "/api/studio-media", maxAge: 30 * 24 * 60 * 60,
    });
    return response;
  } catch {
    return failure(503, "engine_unavailable", "本地制作引擎未连接或请求超时。生成请求不会自动重试；请先查看任务结果。");
  } finally {
    if (!streaming) cleanup();
  }
}
