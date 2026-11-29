import "server-only";

import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { Readable } from "node:stream";

import { headers as nextHeaders } from "next/headers";
import {
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION,
  projectLinghaoPassportV4IsolatedTestCapability,
  projectLinghaoPassportV4SelectorConflictCapability,
  resolveLinghaoPassportV4RuntimeProfile,
  linghaoPassportV4IsolatedTestOidcProxyUrl,
  type LinghaoPassportV4IsolatedTestBlocker,
} from "./linghaoPassportV4IsolatedTestContract";
import {
  loadLinghaoPassportV4IsolatedTestMaterials,
  type LinghaoPassportV4IsolatedTestMaterials,
} from "./linghaoPassportV4IsolatedTestLoader";
import { linghaoPassportV4PublicEntryRequested } from "./linghaoPassportV4ProductionContract";
import {
  hasLinghaoPassportV4ProductCookieHeader,
} from "./linghaoPassportV4ProductionCookies";
import { loadLinghaoPassportV4ProductionMaterials } from "./linghaoPassportV4ProductionLoader";
import {
  LinghaoPassportV4ProductionServer,
  type LinghaoPassportV4ProductionAction,
} from "./linghaoPassportV4ProductionServer";
import {
  getLinghaoPassportV4Server,
  type LinghaoPassportV4Action,
} from "./linghaoPassportV4Server";
import type { LinghaoPassportV4ProductSessionRead } from "./linghaoPassportV4ProductionSession";
import type { LinghaoPassportV4Fetch } from "./linghaoPassportV4Oidc";

function unavailable(status = 404): Response {
  return Response.json(
    { error: "unavailable" },
    {
      status,
      headers: {
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}

function publicCapability(
  body: Readonly<Record<string, unknown>>,
): Response {
  return Response.json(body, {
    headers: {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function isolatedTestUnavailable(
  action: LinghaoPassportV4Action,
  blocker: LinghaoPassportV4IsolatedTestBlocker,
): Response {
  if (action === "capabilities") {
    return publicCapability(
      projectLinghaoPassportV4IsolatedTestCapability(blocker),
    );
  }
  return unavailable(503);
}

function selectorConflictUnavailable(action: LinghaoPassportV4Action): Response {
  if (action === "capabilities") {
    return publicCapability(projectLinghaoPassportV4SelectorConflictCapability());
  }
  return unavailable(503);
}

function isolatedTestServer(
  materials: LinghaoPassportV4IsolatedTestMaterials,
): LinghaoPassportV4ProductionServer {
  // The isolated test profile reuses the production server with the exact
  // injected test registration and the existing durable Supabase authority.
  return new LinghaoPassportV4ProductionServer({
    materials,
    registration: LINGHAO_PASSPORT_V4_ISOLATED_TEST_REGISTRATION,
    publicEntry: true,
    fetch: createLinghaoPassportV4IsolatedTestOidcFetch(materials.oidcProxyUrl),
    // The user's current network reaches the real test issuer through the
    // system path in more than the production default 10 seconds. Keep this
    // bounded relaxation local to the explicit isolated test profile.
    oidcRequestTimeoutMs: 30_000,
  });
}

/**
 * Creates the only proxy-aware transport in AIstory. It is called exclusively
 * by the exact isolated-test profile above; production keeps its injected
 * direct transport. The URL has already passed the strict runtime loader, but
 * is revalidated here so this exported test seam also fails closed.
 */
export function createLinghaoPassportV4IsolatedTestOidcFetch(
  oidcProxyUrl: string,
): LinghaoPassportV4Fetch {
  if (
    linghaoPassportV4IsolatedTestOidcProxyUrl({
      AISTORY_LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_PROXY_URL: oidcProxyUrl,
    }) === null
  ) {
    throw new Error("linghao_passport_v4_isolated_test_proxy_unavailable");
  }
  const { HttpsProxyAgent } = createRequire(import.meta.url)(
    "next/dist/compiled/https-proxy-agent",
  ) as {
    HttpsProxyAgent: new (proxy: string) => import("node:https").Agent;
  };
  const agent = new HttpsProxyAgent(oidcProxyUrl);
  const transport: LinghaoPassportV4Fetch = (input, init) =>
    new Promise<Response>((resolve, reject) => {
      const target = new URL(typeof input === "string" ? input : input.href);
      if (target.protocol !== "https:") {
        reject(new Error("isolated test OIDC endpoint is not HTTPS"));
        return;
      }
      const body = init?.body;
      if (body !== undefined && body !== null && typeof body !== "string") {
        reject(new Error("isolated test OIDC body is unsupported"));
        return;
      }
      let responseStream: import("node:http").IncomingMessage | null = null;
      const abort = () => {
        const error = new DOMException("The operation was aborted", "AbortError");
        responseStream?.destroy(error);
        request.destroy(error);
      };
      const request = httpsRequest(
        target,
        {
          agent,
          method: init?.method ?? "GET",
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
        },
        (incoming) => {
          responseStream = incoming;
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (Array.isArray(value)) {
              for (const item of value) headers.append(name, item);
            } else if (value !== undefined) {
              headers.set(name, value);
            }
          }
          incoming.once("end", () => init?.signal?.removeEventListener("abort", abort));
          incoming.once("close", () => init?.signal?.removeEventListener("abort", abort));
          resolve(
            new Response(Readable.toWeb(incoming) as ReadableStream, {
              status: incoming.statusCode ?? 502,
              statusText: incoming.statusMessage,
              headers,
            }),
          );
        },
      );
      request.once("error", reject);
      if (init?.signal?.aborted) {
        abort();
        return;
      }
      init?.signal?.addEventListener("abort", abort, { once: true });
      if (typeof body === "string") request.write(body);
      request.end();
    });
  return (input, init) =>
    fetchLinghaoPassportV4IsolatedTestOidc(input, init, transport);
}

const LINGHAO_PASSPORT_V4_ISOLATED_TEST_RETRYABLE_GET_STATUSES: ReadonlySet<number> =
  new Set([502, 503, 504]);

/**
 * Bounded retry budget for the isolated test profile only. Three total attempts
 * with at most 450 ms of cumulative backoff stay far inside the existing
 * 30-second OIDC request deadline (`fetchBoundedResponse` arms one timer around
 * the whole injected transport call), so a flaky proxy can never turn login
 * into a long hang. The count and delays are fixed constants, not client input.
 */
const LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_MAX_GET_ATTEMPTS = 3;
const LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_BACKOFF_MS: readonly number[] = [
  150, 300,
];

export type LinghaoPassportV4IsolatedTestOidcDiagnosticStage =
  | "idempotent_get_transport_retry"
  | "idempotent_get_transport_exhausted"
  | "idempotent_get_status_retry"
  | "idempotent_get_status_exhausted";

/**
 * Fixed-shape server-side diagnostic. It deliberately contains only a constant
 * event name, a closed stage enum, the bounded attempt count and the closed set
 * of retryable proxy statuses. It never contains the URL, query string,
 * response body, error message, a cookie, state, authorization code, token,
 * claim, identity, proxy secret or credential, and it is never written to a
 * browser response.
 */
export interface LinghaoPassportV4IsolatedTestOidcDiagnostic {
  readonly event: "linghao_passport_v4_isolated_test_oidc";
  readonly stage: LinghaoPassportV4IsolatedTestOidcDiagnosticStage;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly retryableStatus: 502 | 503 | 504 | null;
}

export type LinghaoPassportV4IsolatedTestOidcDiagnostics = (
  diagnostic: LinghaoPassportV4IsolatedTestOidcDiagnostic,
) => void;

const defaultIsolatedTestOidcDiagnostics: LinghaoPassportV4IsolatedTestOidcDiagnostics =
  (diagnostic) => {
    try {
      console.warn(`[aistory] ${JSON.stringify(diagnostic)}`);
    } catch {
      // Diagnostics must never break the login path.
    }
  };

function emitIsolatedTestOidcDiagnostic(
  diagnostics: LinghaoPassportV4IsolatedTestOidcDiagnostics,
  stage: LinghaoPassportV4IsolatedTestOidcDiagnosticStage,
  attempts: number,
  retryableStatus: 502 | 503 | 504 | null = null,
): void {
  try {
    diagnostics(
      Object.freeze({
        event: "linghao_passport_v4_isolated_test_oidc" as const,
        stage,
        attempts,
        maxAttempts: LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_MAX_GET_ATTEMPTS,
        retryableStatus,
      }),
    );
  } catch {
    // An injected sink that throws must not change request behavior.
  }
}

function isolatedTestOidcRetryableStatus(response: Response): 502 | 503 | 504 | null {
  if (!LINGHAO_PASSPORT_V4_ISOLATED_TEST_RETRYABLE_GET_STATUSES.has(response.status)) {
    return null;
  }
  return response.status as 502 | 503 | 504;
}

function isolatedTestOidcBackoffMs(failedAttempts: number): number {
  const index = Math.min(
    Math.max(failedAttempts, 1),
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_BACKOFF_MS.length,
  ) - 1;
  return LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_BACKOFF_MS[index]!;
}

/**
 * Short bounded backoff that settles early when the caller's signal aborts. The
 * timer is always cleared and the abort listener is always removed exactly
 * once, so repeated discovery failures cannot accumulate timers or listeners.
 * Resolves true when the delay elapsed and false when it was aborted.
 */
function waitIsolatedTestOidcBackoff(
  delayMs: number,
  signal: AbortSignal | null | undefined,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    function finish(elapsed: boolean): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(elapsed);
    }
    function onAbort(): void {
      finish(false);
    }
    // `finish` only runs from the timer or the abort listener, both of which are
    // established after this binding is initialized.
    const timer = setTimeout(() => finish(true), delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A retryable response body still holds the proxy socket open. Cancel it before
 * the next attempt so a dropped 502/503/504 cannot leak a connection.
 */
async function discardRetryableGetResponse(response: Response): Promise<void> {
  const body = response.body;
  if (!body) return;
  try {
    await body.cancel();
  } catch {
    // An already closed or errored body needs no further cleanup.
  }
}

/**
 * The current Windows test network can lose the first outbound TCP attempts or
 * return proxy-generated 502/503/504 responses. Retry only idempotent OIDC
 * metadata/JWKS GETs, with a small fixed attempt cap and short bounded backoff
 * inside the existing 30-second isolated-test deadline. Token, refresh and
 * revocation POSTs, any request with a body, 4xx/success/non-retryable
 * statuses, and an already-aborted signal are never retried.
 *
 * Production never reaches this function: it is used only by the explicit
 * isolated-test profile's injected proxy transport.
 */
export async function fetchLinghaoPassportV4IsolatedTestOidc(
  input: Parameters<LinghaoPassportV4Fetch>[0],
  init?: Parameters<LinghaoPassportV4Fetch>[1],
  transport: LinghaoPassportV4Fetch = (target, options) => globalThis.fetch(target, options),
  diagnostics: LinghaoPassportV4IsolatedTestOidcDiagnostics =
    defaultIsolatedTestOidcDiagnostics,
): Promise<Response> {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const body = init?.body;
  // Only idempotent, body-free OIDC GETs. Token/refresh/revocation POSTs and any
  // request carrying a body are forwarded exactly once.
  if (method !== "GET" || (body !== undefined && body !== null)) {
    return await transport(input, init);
  }
  const signal = init?.signal ?? null;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    let response: Response;
    try {
      response = await transport(input, init);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (attempts >= LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_MAX_GET_ATTEMPTS) {
        emitIsolatedTestOidcDiagnostic(
          diagnostics,
          "idempotent_get_transport_exhausted",
          attempts,
        );
        throw error;
      }
      emitIsolatedTestOidcDiagnostic(
        diagnostics,
        "idempotent_get_transport_retry",
        attempts,
      );
      if (!(await waitIsolatedTestOidcBackoff(isolatedTestOidcBackoffMs(attempts), signal))) {
        throw error;
      }
      continue;
    }
    if (signal?.aborted) return response;
    const retryableStatus = isolatedTestOidcRetryableStatus(response);
    if (retryableStatus === null) return response;
    if (attempts >= LINGHAO_PASSPORT_V4_ISOLATED_TEST_OIDC_MAX_GET_ATTEMPTS) {
      emitIsolatedTestOidcDiagnostic(
        diagnostics,
        "idempotent_get_status_exhausted",
        attempts,
        retryableStatus,
      );
      // The exhausted final response is returned unchanged and undrained so the
      // OIDC client still observes the real status.
      return response;
    }
    emitIsolatedTestOidcDiagnostic(
      diagnostics,
      "idempotent_get_status_retry",
      attempts,
      retryableStatus,
    );
    await discardRetryableGetResponse(response);
    if (!(await waitIsolatedTestOidcBackoff(isolatedTestOidcBackoffMs(attempts), signal))) {
      // The retryable body is already cancelled, so the aborted request cannot
      // be handed back to the caller.
      throw new DOMException("The operation was aborted", "AbortError");
    }
  }
}

export const LINGHAO_PASSPORT_V4_ISOLATED_TEST_INGRESS_RATE_BUCKET =
  "8bdb9c97f3e55fe25bb2df0f542f1c45f86c197c350a07a03eaae30c9e4091ab" as const;

/**
 * The isolated test server is itself the only loopback ingress. It must replace
 * any browser-supplied bucket instead of trusting a client header. Production
 * never calls this adapter and continues to require its external trusted
 * ingress.
 */
export function withLinghaoPassportV4IsolatedTestIngress(
  request: Request,
  ingressRateBucketHeader: string,
): Request {
  const headers = new Headers(request.headers);
  headers.delete(ingressRateBucketHeader);
  headers.set(
    ingressRateBucketHeader,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_INGRESS_RATE_BUCKET,
  );
  return new Request(request, { headers });
}

export async function handleLinghaoPassportV4Request(
  action: LinghaoPassportV4Action,
  request: Request,
): Promise<Response> {
  const profile = resolveLinghaoPassportV4RuntimeProfile(process.env);
  if (profile.kind === "none") {
    return getLinghaoPassportV4Server().handle(action, request);
  }
  if (profile.kind === "selector_conflict") {
    return selectorConflictUnavailable(action);
  }
  if (profile.kind === "isolated_test_blocked") {
    return isolatedTestUnavailable(action, profile.blocker);
  }
  if (profile.kind === "isolated_test") {
    if (action === "draft") return unavailable();
    const loaded = await loadLinghaoPassportV4IsolatedTestMaterials();
    if (loaded.status !== "ready") {
      if (action === "start") {
        try {
          console.warn(JSON.stringify({
            event: "linghao_passport_v4_start_failure",
            stage: "isolated_materials_unavailable",
            blocker: loaded.blocker,
          }));
        } catch {
          // A fixed-shape diagnostic must never affect the request.
        }
      }
      return isolatedTestUnavailable(action, loaded.blocker);
    }
    try {
      return await isolatedTestServer(loaded.materials).handle(
        action as LinghaoPassportV4ProductionAction,
        withLinghaoPassportV4IsolatedTestIngress(
          request,
          loaded.materials.configuration.ingressRateBucketHeader,
        ),
      );
    } finally {
      loaded.materials.stateSealKey.fill(0);
    }
  }
  if (action === "draft") return unavailable();
  let materials;
  try {
    materials = await loadLinghaoPassportV4ProductionMaterials();
  } catch {
    materials = null;
  }
  if (!materials) {
    if (action === "capabilities") {
      return Response.json(
        { enabled: false, mode: "production", publicEntry: false },
        { headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" } },
      );
    }
    return unavailable(503);
  }
  try {
    return await new LinghaoPassportV4ProductionServer({
      materials,
      publicEntry: linghaoPassportV4PublicEntryRequested(process.env),
    }).handle(action as LinghaoPassportV4ProductionAction, request);
  } finally {
    materials.stateSealKey.fill(0);
  }
}

export async function readLinghaoPassportV4ProductSession(
  request?: Request,
): Promise<LinghaoPassportV4ProductSessionRead> {
  const input = request ?? new Request("https://play.hibcglobal.com", {
    headers: await nextHeaders(),
  });
  if (!hasLinghaoPassportV4ProductCookieHeader(input.headers.get("cookie"))) {
    return { state: "absent" };
  }
  const profile = resolveLinghaoPassportV4RuntimeProfile(process.env);
  // A present Passport cookie never falls through to a different identity.
  if (profile.kind !== "production" && profile.kind !== "isolated_test") {
    return { state: "invalid" };
  }
  let stateSealKey: Uint8Array | null = null;
  try {
    if (profile.kind === "isolated_test") {
      const loaded = await loadLinghaoPassportV4IsolatedTestMaterials();
      if (loaded.status !== "ready") return { state: "invalid" };
      stateSealKey = loaded.materials.stateSealKey;
      return await isolatedTestServer(loaded.materials).readProductSession(input);
    }
    const productionMaterials = await loadLinghaoPassportV4ProductionMaterials();
    if (!productionMaterials) return { state: "invalid" };
    stateSealKey = productionMaterials.stateSealKey;
    return await new LinghaoPassportV4ProductionServer({
      materials: productionMaterials,
      publicEntry: linghaoPassportV4PublicEntryRequested(process.env),
    }).readProductSession(input);
  } catch {
    return { state: "invalid" };
  } finally {
    stateSealKey?.fill(0);
  }
}

export async function logoutLinghaoPassportV4ProductSession(
  request: Request,
  response: Response,
): Promise<boolean> {
  if (!hasLinghaoPassportV4ProductCookieHeader(request.headers.get("cookie"))) return true;
  const profile = resolveLinghaoPassportV4RuntimeProfile(process.env);
  if (profile.kind !== "production" && profile.kind !== "isolated_test") return false;
  let stateSealKey: Uint8Array | null = null;
  try {
    if (profile.kind === "isolated_test") {
      const loaded = await loadLinghaoPassportV4IsolatedTestMaterials();
      if (loaded.status !== "ready") return false;
      stateSealKey = loaded.materials.stateSealKey;
      return appendLogoutCookies(
        response,
        await isolatedTestServer(loaded.materials).revokeProductSessionForAccount(request),
      );
    }
    const productionMaterials = await loadLinghaoPassportV4ProductionMaterials();
    if (!productionMaterials) return false;
    stateSealKey = productionMaterials.stateSealKey;
    return appendLogoutCookies(
      response,
      await new LinghaoPassportV4ProductionServer({
        materials: productionMaterials,
        publicEntry: linghaoPassportV4PublicEntryRequested(process.env),
      }).revokeProductSessionForAccount(request),
    );
  } catch {
    return false;
  } finally {
    stateSealKey?.fill(0);
  }
}

function appendLogoutCookies(
  response: Response,
  cookies: readonly string[] | null,
): boolean {
  if (!cookies) return false;
  for (const value of cookies) response.headers.append("Set-Cookie", value);
  return true;
}
