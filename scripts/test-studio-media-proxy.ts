import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { MEDIA_COOKIE, mediaRouteAllowed, proxyStudioMedia } from "../lib/studio-media/proxy";

const originalFetch = globalThis.fetch;
const previousMode = process.env.AISTORY_STUDIO_PROJECTS_MODE;
const previousBackend = process.env.LOCAL_MINIDRAMA_BACKEND_URL;
delete process.env.AISTORY_STUDIO_PROJECTS_MODE;
process.env.LOCAL_MINIDRAMA_BACKEND_URL = "http://127.0.0.1:5689";
let calls = 0;
let seenHeaders = new Headers();
globalThis.fetch = (async (_input, init) => {
  calls++;
  seenHeaders = new Headers(init?.headers);
  return Response.json({ ok: true, data: { text: "已处理" } });
}) as typeof fetch;
const owner = "a".repeat(64);
function request(path: string, method = "GET", extra: Record<string, string> = {}, body?: string) {
  return new NextRequest(`https://localhost:4312/api/studio-media/${path}`, {
    method, headers: { host: "localhost:4312", ...(method === "POST" ? { origin: "https://localhost:4312", "content-type": "application/json" } : {}), ...extra }, body,
  });
}
try {
  for (const [method, path] of [["GET", ["capabilities"]], ["GET", ["jobs"]], ["GET", ["active-jobs"]], ["POST", ["understand"]], ["POST", ["audio-conversions"]], ["GET", ["audio-conversions", "b".repeat(32)]], ["POST", ["video-conversions"]], ["GET", ["video-conversions", "b".repeat(32)]], ["HEAD", ["files", "b".repeat(32)]]]) {
    assert.equal(mediaRouteAllowed(method as string, path as string[]), true);
  }
  for (const [method, path] of [["POST", ["capabilities"]], ["GET", ["generate"]], ["POST", ["audio-conversions", "b".repeat(32)]], ["GET", ["audio-conversions", "../secret"]], ["POST", ["video-conversions", "b".repeat(32)]], ["GET", ["video-conversions", "../secret"]], ["GET", ["files", "../secret"]], ["GET", ["ai-configs"]]]) {
    assert.equal(mediaRouteAllowed(method as string, path as string[]), false);
  }
  const caps = await proxyStudioMedia(request("capabilities"), ["capabilities"]);
  assert.equal(caps.status, 200);
  assert.match(caps.headers.get("set-cookie")!, /HttpOnly/i);
  assert.match(caps.headers.get("set-cookie")!, /Path=\/api\/studio-media/i);
  assert.match(seenHeaders.get("x-aistory-media-owner")!, /^[a-f0-9]{64}$/);
  await caps.text();
  const before = calls;
  assert.equal((await proxyStudioMedia(request("understand", "POST", {}, "{}"), ["understand"])).status, 401);
  assert.equal((await proxyStudioMedia(request("understand", "POST", { origin: "https://evil.example", cookie: `${MEDIA_COOKIE}=${owner}` }, "{}"), ["understand"])).status, 403);
  assert.equal((await proxyStudioMedia(request("capabilities", "GET", { host: "example.org" }), ["capabilities"])).status, 403);
  assert.equal((await proxyStudioMedia(request("capabilities?url=https://evil.example"), ["capabilities"])).status, 404);
  assert.equal(calls, before, "rejected input must not reach backend");
  const result = await proxyStudioMedia(request("understand", "POST", {
    cookie: `${MEDIA_COOKIE}=${owner}; private_login=secret`, authorization: "Bearer secret",
    "x-aistory-media-owner": "b".repeat(64),
  }, "{}"), ["understand"]);
  assert.equal(result.status, 200);
  assert.equal(seenHeaders.get("x-aistory-media-owner"), owner);
  assert.equal(seenHeaders.get("cookie"), null);
  assert.equal(seenHeaders.get("authorization"), null);
  assert.equal(seenHeaders.get("origin"), null);
  await result.text();
  const tooLarge = await proxyStudioMedia(request("generate", "POST", { cookie: `${MEDIA_COOKIE}=${owner}`, "content-length": "9999999" }, "{}"), ["generate"]);
  assert.equal(tooLarge.status, 413);
  process.env.LOCAL_MINIDRAMA_BACKEND_URL = "https://evil.example";
  assert.equal((await proxyStudioMedia(request("capabilities"), ["capabilities"])).status, 503);
  console.log("PASS studio media proxy: allowlist, cookie isolation, CSRF, size and loopback checks");
} finally {
  globalThis.fetch = originalFetch;
  if (previousMode === undefined) delete process.env.AISTORY_STUDIO_PROJECTS_MODE; else process.env.AISTORY_STUDIO_PROJECTS_MODE = previousMode;
  if (previousBackend === undefined) delete process.env.LOCAL_MINIDRAMA_BACKEND_URL; else process.env.LOCAL_MINIDRAMA_BACKEND_URL = previousBackend;
}
