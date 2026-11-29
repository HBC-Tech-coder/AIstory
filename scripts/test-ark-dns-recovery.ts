import assert from "node:assert/strict";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import { once } from "node:events";
import { createArkDnsRecoveryFetch, isPublicDnsAddress, isFakeTunAddress } from "../lib/local-models/arkDnsRecovery";

const HOST = "ark.cn-beijing.volces.com";
let posts = 0, doh = 0, now = 1_000, mode = "json", dohFails = false;
let streamResponse: ServerResponse | undefined;
const server = createServer(async (request, response) => {
  posts++;
  assert.equal(request.headers.host, HOST);
  assert.equal(request.headers["accept-encoding"], "identity");
  assert.equal(request.method, "POST");
  let body = ""; for await (const chunk of request) body += chunk;
  assert.deepEqual(JSON.parse(body), { messages: [] });
  if (mode === "redirect") { response.writeHead(302, { Location: "http://127.0.0.1/private" }); response.end(); return; }
  if (mode === "reset") { request.socket.destroy(); return; }
  if (mode === "sse") {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write("data: first\n\n"); streamResponse = response; return;
  }
  response.writeHead(200, { "Content-Type": "application/json" }); response.end('{"ok":true}');
});
server.listen(0, "127.0.0.1"); await once(server, "listening");
const port = (server.address() as { port: number }).port;
const requestOptions = { method: "POST", headers: { Authorization: "Bearer fixture", "Content-Type": "application/json" }, body: '{"messages":[]}' };
const recovered = createArkDnsRecoveryFetch({
  now: () => now,
  lookup: async (hostname) => { assert.equal(hostname, HOST); return [{ address: "198.18.0.170", family: 4 }]; },
  fetch: async (url, options) => {
    doh++;
    assert.equal(String(url), `https://dns.alidns.com/resolve?name=${HOST}&type=A`);
    assert.equal(options?.method, "GET"); assert.equal(options?.redirect, "error");
    assert.equal(options?.headers, undefined, "provider credentials must never reach DoH");
    if (dohFails) throw new DOMException("fixture timeout", "TimeoutError");
    return Response.json({ Status: 0, Answer: [{ name: `${HOST}.`, type: 1, data: "180.184.47.154", TTL: 60 }] });
  },
  request: (options, listener) => {
    assert.equal(options.hostname, HOST); assert.equal(options.servername, HOST);
    assert.equal(options.rejectUnauthorized, true); assert.equal(options.agent, false);
    assert.equal(options.protocol, "https:"); assert.equal(options.port, 443);
    // Exercise the real Node HTTP stream implementation against a local fake provider.
    return httpRequest({ hostname: "127.0.0.1", port, path: options.path, method: options.method, headers: options.headers }, listener);
  },
});
try {
  assert.deepEqual(await (await recovered(`https://${HOST}/api/v3/chat/completions`, requestOptions)).json(), { ok: true });
  assert.equal(posts, 1); assert.equal(doh, 1);
  await (await recovered(`https://${HOST}/api/v3/chat/completions`, requestOptions)).json();
  assert.equal(posts, 2); assert.equal(doh, 1, "honor valid DNS TTL");
  now += 61_000;
  await (await recovered(`https://${HOST}/api/v3/chat/completions`, requestOptions)).json();
  assert.equal(doh, 2, "refresh expired DNS TTL before next request");
  now += 61_000; dohFails = true;
  await (await recovered(`https://${HOST}/api/v3/chat/completions`, requestOptions)).json();
  assert.equal(doh, 3, "attempt one bounded refresh after TTL expiry");
  await (await recovered(`https://${HOST}/api/v3/chat/completions`, requestOptions)).json();
  assert.equal(doh, 3, "use the verified stale address during refresh backoff");
  dohFails = false;
  mode = "redirect";
  await assert.rejects(recovered(`https://${HOST}/api/v3/chat/completions`, requestOptions), /redirects/);
  assert.equal(posts, 6, "never follow redirects");
  mode = "reset";
  await assert.rejects(recovered(`https://${HOST}/api/v3/chat/completions`, requestOptions));
  assert.equal(posts, 7, "never replay an uncertain POST");
  mode = "sse";
  const controller = new AbortController();
  const streaming = await recovered(`https://${HOST}/api/v3/chat/completions`, { ...requestOptions, signal: controller.signal });
  const reader = streaming.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /first/);
  controller.abort();
  await assert.rejects(reader.read());
  streamResponse?.destroy();

  let passthroughs = 0, lookups = 0;
  const regular = createArkDnsRecoveryFetch({
    lookup: async () => { lookups++; return [{ address: "180.184.47.154", family: 4 }]; },
    fetch: async () => { passthroughs++; return Response.json({ ok: true }); },
    request: () => { throw new Error("recovery must not run"); },
  });
  for (const url of [`https://${HOST}/api/v3/chat/completions`, "https://example.test/api", `http://${HOST}/api`, `https://${HOST}:444/api`]) await regular(url, requestOptions);
  assert.equal(passthroughs, 4); assert.equal(lookups, 1);
  for (const address of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "198.19.2.3", "192.168.1.1", "100.64.0.1", "224.1.1.1", "::1", "not-ip"]) assert.equal(isPublicDnsAddress(address), false, address);
  assert.equal(isFakeTunAddress("198.18.0.1"), true); assert.equal(isFakeTunAddress("198.20.0.1"), false);
  const unsafeDns = createArkDnsRecoveryFetch({
    lookup: async () => [{ address: "198.18.0.1", family: 4 }],
    fetch: async () => Response.json({ Status: 0, Answer: [{ name: HOST, type: 1, data: "127.0.0.1", TTL: 10 }] }),
    request: () => { throw new Error("private address must not dispatch"); },
  });
  await assert.rejects(unsafeDns(`https://${HOST}/api/v3/chat/completions`, requestOptions), (error: unknown) =>
    typeof error === "object" && error !== null && "code" in error && error.code === "AISTORY_ARK_DOH_NO_PUBLIC_IPV4");
  const unrelatedDns = createArkDnsRecoveryFetch({
    lookup: async () => [{ address: "198.18.0.1", family: 4 }],
    fetch: async () => Response.json({ Status: 0, Answer: [{ name: "unrelated.test", type: 1, data: "180.184.47.154", TTL: 10 }] }),
    request: () => { throw new Error("unrelated DNS answer must not dispatch"); },
  });
  await assert.rejects(unrelatedDns(`https://${HOST}/api/v3/chat/completions`, requestOptions), (error: unknown) =>
    typeof error === "object" && error !== null && "code" in error && error.code === "AISTORY_ARK_DOH_NO_PUBLIC_IPV4");

  let concurrentDoh = 0, releaseDns!: () => void;
  const dnsGate = new Promise<void>((resolve) => { releaseDns = resolve; });
  const coalesced = createArkDnsRecoveryFetch({
    lookup: async () => [{ address: "198.18.0.1", family: 4 }],
    fetch: async () => { concurrentDoh++; await dnsGate; return Response.json({ Status: 0, Answer: [{ name: HOST, type: 1, data: "180.184.47.154", TTL: 10 }] }); },
    request: (options, listener) => httpRequest({ hostname: "127.0.0.1", port, path: options.path, method: options.method, headers: options.headers }, listener),
  });
  mode = "json";
  const first = coalesced(`https://${HOST}/api/v3/chat/completions`, requestOptions);
  const second = coalesced(`https://${HOST}/api/v3/chat/completions`, requestOptions);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(concurrentDoh, 1, "coalesce concurrent cold DNS refreshes");
  releaseDns();
  await Promise.all([first, second]);
  console.log("Ark DNS recovery: real HTTP fake streaming, abort, TTL, stale-if-error, refresh singleflight, TLS identity, exact host, public address and no POST retry passed");
} finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
