import { lookup as systemLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { request as httpsRequest, type RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { isIP } from "node:net";

const ARK_HOST = "ark.cn-beijing.volces.com";
const DOH_URL = `https://dns.alidns.com/resolve?name=${ARK_HOST}&type=A`;
const DOH_TIMEOUT_MS = 5_000;
const STALE_IF_ERROR_MS = 10 * 60_000;
const REFRESH_BACKOFF_MS = 30_000;
type RequestFunction = (options: RequestOptions, listener: (response: IncomingMessage) => void) => ClientRequest;
type Dependencies = {
  lookup?: (hostname: string) => Promise<LookupAddress[]>;
  fetch?: typeof fetch;
  request?: RequestFunction;
  now?: () => number;
};

export function isFakeTunAddress(address: string): boolean {
  return isIP(address) === 4 && /^198\.(?:18|19)\./.test(address);
}

export function isPublicDnsAddress(address: unknown): address is string {
  if (typeof address !== "string" || isIP(address) !== 4) return false;
  const [a = 0, b = 0, c = 0] = address.split(".").map(Number);
  return a !== 0 && a !== 10 && a !== 127 && a < 224
    && !(a === 100 && b >= 64 && b <= 127)
    && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    && !(a === 203 && b === 0 && c === 113);
}

class ArkDnsRecoveryError extends Error {
  readonly code: string;
  constructor(code: string) {
    super("Ark DNS recovery unavailable");
    this.name = "ArkDnsRecoveryError";
    this.code = code;
  }
}

function abortError(): Error { return new DOMException("Request aborted", "AbortError"); }
function checkAbort(signal?: AbortSignal | null) { if (signal?.aborted) throw abortError(); }

/** Exact Ark host only. Resolve before sending; never replay a dispatched POST. */
export function createArkDnsRecoveryFetch(deps: Dependencies = {}): typeof fetch {
  let cached: { address: string; expires: number; staleUntil: number } | undefined;
  let refreshInFlight: Promise<typeof cached> | undefined;
  let refreshRetryAfter = 0;

  const refresh = (normalFetch: typeof fetch, callerSignal?: AbortSignal | null) => {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      const timeout = AbortSignal.timeout(DOH_TIMEOUT_MS);
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
      let resolved: Response;
      try {
        resolved = await normalFetch(DOH_URL, { method: "GET", redirect: "error", cache: "no-store", signal });
      } catch (error) {
        if (callerSignal?.aborted) throw abortError();
        const name = error instanceof Error ? error.name : "";
        throw new ArkDnsRecoveryError(name === "TimeoutError" ? "AISTORY_ARK_DOH_TIMEOUT" : "AISTORY_ARK_DOH_UNAVAILABLE");
      }
      if (!resolved.ok) throw new ArkDnsRecoveryError("AISTORY_ARK_DOH_HTTP_ERROR");
      const length = Number(resolved.headers.get("content-length") ?? 0);
      if (length > 64 * 1024) { await resolved.body?.cancel(); throw new ArkDnsRecoveryError("AISTORY_ARK_DOH_INVALID_RESPONSE"); }
      if (!resolved.body) throw new ArkDnsRecoveryError("AISTORY_ARK_DOH_INVALID_RESPONSE");
      const reader = resolved.body.getReader();
      let text = "", bytes = 0;
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const part = await reader.read(); if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > 64 * 1024) throw new ArkDnsRecoveryError("AISTORY_ARK_DOH_INVALID_RESPONSE");
          text += decoder.decode(part.value, { stream: true });
        }
      } finally { await reader.cancel(); }
      let answer: { Status?: number; Answer?: Array<{ name?: string; type?: number; data?: unknown; TTL?: number }> };
      try {
        answer = JSON.parse(text) as typeof answer;
      } catch {
        throw new ArkDnsRecoveryError("AISTORY_ARK_DOH_INVALID_RESPONSE");
      }
      const record = answer.Status === 0 && Array.isArray(answer.Answer)
        ? answer.Answer.find((entry) => entry.type === 1 && entry.name?.toLowerCase().replace(/\.$/, "") === ARK_HOST && isPublicDnsAddress(entry.data)) : undefined;
      if (!record || !isPublicDnsAddress(record.data)) throw new ArkDnsRecoveryError("AISTORY_ARK_DOH_NO_PUBLIC_IPV4");
      const now = deps.now ?? Date.now;
      const ttl = typeof record.TTL === "number" && Number.isFinite(record.TTL) ? Math.max(0, Math.min(300, record.TTL)) : 0;
      cached = { address: record.data, expires: now() + ttl * 1000, staleUntil: now() + ttl * 1000 + STALE_IF_ERROR_MS };
      refreshRetryAfter = 0;
      return cached;
    })().finally(() => { refreshInFlight = undefined; });
    return refreshInFlight;
  };

  return async (input, init) => {
    const normalFetch = deps.fetch ?? globalThis.fetch;
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== ARK_HOST || url.protocol !== "https:" || (url.port && url.port !== "443") || url.username || url.password) {
      return normalFetch(input, init);
    }
    // The adapter submits explicit JSON bodies; do not consume or replay arbitrary Request streams.
    if (input instanceof Request) return normalFetch(input, init);
    checkAbort(init?.signal);
    const addresses = await (deps.lookup ?? ((hostname) => systemLookup(hostname, { all: true })))(ARK_HOST);
    checkAbort(init?.signal);
    if (!addresses.length || !addresses.every((entry) => isFakeTunAddress(entry.address))) return normalFetch(input, init);
    const now = deps.now ?? Date.now;
    if (!cached || cached.expires <= now()) {
      try {
        if (!cached || cached.staleUntil <= now() || refreshRetryAfter <= now()) await refresh(normalFetch, init?.signal);
      } catch (error) {
        if (!cached || cached.staleUntil <= now() || init?.signal?.aborted) throw error;
        refreshRetryAfter = now() + REFRESH_BACKOFF_MS;
      }
    }
    checkAbort(init?.signal);
    if (!cached) throw new ArkDnsRecoveryError("AISTORY_ARK_DOH_UNAVAILABLE");
    const address = cached.address;
    const body = init?.body;
    if (body != null && typeof body !== "string" && !(body instanceof Uint8Array)) throw new Error("Unsupported Ark request body");
    return new Promise<Response>((resolve, reject) => {
      const headers = new Headers(init?.headers);
      headers.set("host", ARK_HOST);
      headers.set("accept-encoding", "identity");
      const signal = init?.signal;
      const request = (deps.request ?? httpsRequest)({
        protocol: "https:", hostname: ARK_HOST, port: 443, servername: ARK_HOST,
        rejectUnauthorized: true, agent: false,
        method: init?.method ?? "GET", path: `${url.pathname}${url.search}`,
        headers: Object.fromEntries(headers),
        lookup: (_hostname, options, callback) => {
          if (options.all) callback(null, [{ address, family: 4 }]);
          else callback(null, address, 4);
        },
      }, (incoming) => {
        try {
        if ((incoming.statusCode ?? 0) >= 300 && (incoming.statusCode ?? 0) < 400) {
          incoming.destroy(); reject(new Error("Ark redirects are forbidden")); return;
        }
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value !== undefined) for (const entry of Array.isArray(value) ? value : [value]) responseHeaders.append(name, entry);
        }
        const status = incoming.statusCode ?? 502;
        // Native https does not transparently decompress like fetch; don't advertise compression.
        const stream = [101, 204, 205, 304].includes(status) || init?.method === "HEAD" ? null : Readable.toWeb(incoming);
        resolve(new Response(stream as ReadableStream<Uint8Array> | null, { status, headers: responseHeaders }));
        } catch (error) { incoming.destroy(); reject(error); }
      });
      const abort = () => request.destroy(abortError());
      signal?.addEventListener("abort", abort, { once: true });
      request.once("close", () => signal?.removeEventListener("abort", abort));
      request.once("error", reject);
      if (signal?.aborted) abort();
      else request.end(body ?? undefined);
    });
  };
}

export const arkDnsRecoveryFetch = createArkDnsRecoveryFetch();
