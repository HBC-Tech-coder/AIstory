import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  LINGHAO_PASSPORT_V4_LOGIN_POLL_INTERVAL_MS,
  LINGHAO_PASSPORT_V4_LOGIN_POLL_TIMEOUT_MS,
  LINGHAO_PASSPORT_V4_POPUP_NAME,
  LINGHAO_PASSPORT_V4_PROBE_TIMEOUT_MS,
  LINGHAO_PASSPORT_V4_START_TIMEOUT_MS,
  allowedLinghaoPassportV4AuthorizationUrl,
  allowedLinghaoPassportV4ReturnPath,
  consumeLinghaoPassportV4ReturnIntent,
  createLinghaoPassportV4LoginSession,
  isLinghaoPassportV4PublicEntryCapability,
  isLinghaoPassportV4SessionAuthenticated,
  isLinghaoPassportV4FailedReturnUrl,
  linghaoPassportV4PublicEntryProfile,
  readLinghaoPassportV4PublicCapability,
  resolveLinghaoPassportV4ReturnNavigation,
  resolveLinghaoPassportV4SamePageReturnPath,
  type LinghaoPassportV4LoginDeps,
  type LinghaoPassportV4Popup,
  type LinghaoPassportV4SamePageDeps,
} from "../components/LinghaoPassportV4LoginButton";
import {
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
} from "../lib/auth/linghaoPassportV4IsolatedTestPublic";
import {
  LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK,
  LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID,
  LINGHAO_PASSPORT_V4_PRODUCTION_ISSUER,
} from "../lib/auth/linghaoPassportV4ProductionPublic";

const opaque = "a".repeat(43);

function authorizationUrl(
  issuer: string,
  clientId: string,
  callback: string,
  scopes: readonly string[],
): URL {
  const url = new URL("/login/oauth/authorize", issuer);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", callback);
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", opaque);
  url.searchParams.set("nonce", opaque);
  url.searchParams.set("code_challenge", opaque);
  url.searchParams.set("code_challenge_method", "S256");
  return url;
}

const exact = authorizationUrl(
  LINGHAO_PASSPORT_V4_PRODUCTION_ISSUER,
  LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID,
  LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK,
  ["openid", "profile", "email"],
);
const isolatedExact = authorizationUrl(
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
);

// Production stays byte-exact, including for historical default-profile callers.
assert.equal(allowedLinghaoPassportV4AuthorizationUrl(exact.href), exact.href);
assert.equal(allowedLinghaoPassportV4AuthorizationUrl(exact.href, "production"), exact.href);
for (const mutate of [
  (url: URL) => { url.protocol = "http:"; },
  (url: URL) => { url.hostname = "evil.invalid"; },
  (url: URL) => { url.pathname = "/other"; },
  (url: URL) => { url.searchParams.set("scope", "openid profile email offline_access"); },
  (url: URL) => { url.searchParams.append("state", opaque); },
  (url: URL) => { url.searchParams.set("redirect_uri", `${LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK}/near`); },
  (url: URL) => { url.searchParams.set("extra", "1"); },
]) {
  const candidate = new URL(exact);
  mutate(candidate);
  assert.equal(allowedLinghaoPassportV4AuthorizationUrl(candidate.href), null);
  assert.equal(allowedLinghaoPassportV4AuthorizationUrl(candidate.href, "production"), null);
}
assert.equal(allowedLinghaoPassportV4AuthorizationUrl("not-a-url"), null);
assert.equal(allowedLinghaoPassportV4AuthorizationUrl("not-a-url", "isolated-test"), null);

// The frozen isolated-test tuple is accepted under its own explicit profile.
assert.equal(
  allowedLinghaoPassportV4AuthorizationUrl(isolatedExact.href, "isolated-test"),
  isolatedExact.href,
);
for (const mutate of [
  (url: URL) => { url.protocol = "http:"; },
  (url: URL) => { url.hostname = "evil.invalid"; },
  (url: URL) => { url.pathname = "/other"; },
  (url: URL) => { url.username = "user"; url.password = "secret"; },
  (url: URL) => { url.hash = "#fragment"; },
  (url: URL) => { url.searchParams.set("scope", "openid profile email offline_access"); },
  (url: URL) => { url.searchParams.set("scope", "openid profile"); },
  (url: URL) => { url.searchParams.append("state", opaque); },
  (url: URL) => { url.searchParams.append("nonce", opaque); },
  (url: URL) => { url.searchParams.set("code_challenge", "short"); },
  (url: URL) => { url.searchParams.set("code_challenge_method", "plain"); },
  (url: URL) => { url.searchParams.set("response_type", "token"); },
  (url: URL) => { url.searchParams.set("redirect_uri", `${LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK}/near`); },
  (url: URL) => { url.searchParams.set("redirect_uri", LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK); },
  (url: URL) => { url.searchParams.set("prompt", "none"); },
  (url: URL) => { url.searchParams.set("extra", "1"); },
]) {
  const candidate = new URL(isolatedExact);
  mutate(candidate);
  assert.equal(
    allowedLinghaoPassportV4AuthorizationUrl(candidate.href, "isolated-test"),
    null,
  );
}
assert.equal(
  allowedLinghaoPassportV4AuthorizationUrl(`${isolatedExact.href}&extra=1`, "isolated-test"),
  null,
);
assert.equal(allowedLinghaoPassportV4AuthorizationUrl(`${isolatedExact.href}#f`, "isolated-test"), null);

assert.equal(allowedLinghaoPassportV4ReturnPath("/studio"), "/studio");
assert.equal(allowedLinghaoPassportV4ReturnPath("/"), "/");
for (const value of [
  "/studio/", "/?project=3", "/#top", "https://localhost:4312/studio",
  "//evil.invalid/studio", "/studio?project=3", "javascript:alert(1)", "",
  null, undefined,
]) {
  assert.equal(allowedLinghaoPassportV4ReturnPath(value), null);
}
// The same-page helper only ever derives the exact homepage or Studio path.
assert.equal(resolveLinghaoPassportV4SamePageReturnPath(undefined, "/"), "/");
assert.equal(resolveLinghaoPassportV4SamePageReturnPath(undefined, "/studio"), "/studio");
assert.equal(resolveLinghaoPassportV4SamePageReturnPath("/studio", "/"), "/studio");
assert.equal(resolveLinghaoPassportV4SamePageReturnPath("/", "/studio"), "/");
for (const [explicit, current] of [
  [undefined, "/other"],
  [undefined, "/studio/"],
  ["/studio/", "/other"],
  ["//evil.invalid/studio", "/other"],
  ["https://evil.invalid/studio", "/other"],
  ["/?project=3", "/other"],
] as const) {
  assert.equal(resolveLinghaoPassportV4SamePageReturnPath(explicit, current), null);
}
const stored = new Map<string, string>([
  ["aistory:linghao-passport-v4:return-intent:v1", "/studio"],
]);
const storage = {
  getItem: (key: string) => stored.get(key) ?? null,
  removeItem: (key: string) => { stored.delete(key); },
};
assert.equal(consumeLinghaoPassportV4ReturnIntent(storage), "/studio");
assert.equal(consumeLinghaoPassportV4ReturnIntent(storage), null);
stored.set("aistory:linghao-passport-v4:return-intent:v1", "/");
assert.equal(consumeLinghaoPassportV4ReturnIntent(storage), "/");
assert.equal(consumeLinghaoPassportV4ReturnIntent(storage), null);
stored.set("aistory:linghao-passport-v4:return-intent:v1", "/?project=3");
assert.equal(consumeLinghaoPassportV4ReturnIntent(storage), null);

// Cross-profile acceptance is refused in both directions.
assert.equal(allowedLinghaoPassportV4AuthorizationUrl(isolatedExact.href), null);
assert.equal(allowedLinghaoPassportV4AuthorizationUrl(isolatedExact.href, "production"), null);
assert.equal(allowedLinghaoPassportV4AuthorizationUrl(exact.href, "isolated-test"), null);

// Mixed tuples are refused: a valid issuer/path with a client or callback from
// the other profile never forms an accepted authorization URL.
for (const mixed of [
  authorizationUrl(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
    LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
  ),
  authorizationUrl(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
    LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
  ),
  authorizationUrl(
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
    ["openid", "profile", "email", "offline_access"],
  ),
  authorizationUrl(
    "https://localhost:4312",
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
    LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
  ),
]) {
  assert.equal(allowedLinghaoPassportV4AuthorizationUrl(mixed.href, "production"), null);
  assert.equal(allowedLinghaoPassportV4AuthorizationUrl(mixed.href, "isolated-test"), null);
}

// Capability acceptance is per exact frozen profile; production is unchanged.
assert.equal(isLinghaoPassportV4PublicEntryCapability({
  enabled: true,
  mode: "production",
  publicEntry: true,
}), true);
assert.equal(linghaoPassportV4PublicEntryProfile({
  enabled: true,
  mode: "production",
  publicEntry: true,
}), "production");
assert.equal(isLinghaoPassportV4PublicEntryCapability({
  enabled: true,
  mode: "isolated-test",
  publicEntry: true,
}), true);
assert.equal(linghaoPassportV4PublicEntryProfile({
  enabled: true,
  mode: "isolated-test",
  publicEntry: true,
}), "isolated-test");
for (const value of [
  { enabled: true, mode: "production", publicEntry: false },
  { enabled: false, mode: "production", publicEntry: false },
  { enabled: true, mode: "local", publicEntry: true },
  { enabled: true, mode: "production", publicEntry: true, extra: true },
  { enabled: "true", mode: "production", publicEntry: true },
  { enabled: true, mode: "isolated-test", publicEntry: false },
  { enabled: false, mode: "isolated-test", publicEntry: false },
  { enabled: false, mode: "isolated-test", publicEntry: true },
  { enabled: true, mode: "isolated-test" },
  { enabled: true, mode: "isolated-test", publicEntry: true, blocker: "posture_not_isolated_windows_development" },
  { enabled: true, mode: "unavailable", publicEntry: true },
  { enabled: true, mode: "isolated-test", publicEntry: "true" },
  { enabled: true, mode: "isolated-test", publicEntry: true, publicEntry2: true },
  { enabled: true },
  {},
  null,
  "isolated-test",
]) {
  assert.equal(isLinghaoPassportV4PublicEntryCapability(value), false);
  assert.equal(linghaoPassportV4PublicEntryProfile(value), null);
}

const root = process.cwd();
const sources = Object.fromEntries(await Promise.all([
  "components/AuthModal.tsx",
  "components/LinghaoPassportV4EntryPanel.tsx",
  "components/LinghaoPassportV4LoginButton.tsx",
  "components/UserChip.tsx",
  "components/CreatorStudioShell.tsx",
  "components/ParkComfyProductionPanel.tsx",
  "components/CreditBalance.tsx",
  "lib/auth/accountLogoutRoute.ts",
  "app/api/credentials/hosted/route.ts",
  "lib/admin/security.ts",
  "app/api/admin/bootstrap/route.ts",
].map(async (file) => [file, await readFile(path.join(root, file), "utf8")] as const)));

assert.match(sources["components/AuthModal.tsx"]!, /LinghaoPassportV4LoginBoundary/);
assert.match(sources["components/AuthModal.tsx"]!, /!requirement && !phoneProofOnly/);
assert.match(sources["components/LinghaoPassportV4EntryPanel.tsx"]!, /进入 AIstory 创作中心/);
assert.match(sources["components/LinghaoPassportV4EntryPanel.tsx"]!, /consumeLinghaoPassportV4ReturnIntent/);
assert.match(sources["components/UserChip.tsx"]!, /PASSPORT_V4_SESSION_UNAVAILABLE/);
const entryPanelSource = sources["components/LinghaoPassportV4EntryPanel.tsx"]!;
assert.ok(
  entryPanelSource.indexOf("{account ? (")
    < entryPanelSource.indexOf(") : !capability.enabled || !capability.publicEntry ? ("),
  "an existing Passport session must keep its logout control when new public starts are disabled",
);
assert.match(sources["components/UserChip.tsx"]!, /!aiuserActive\.current && !wasPassport/);
assert.match(sources["components/CreditBalance.tsx"]!, /passport_no_wallet/);
assert.match(sources["components/CreditBalance.tsx"]!, /knownIsolatedIdentity/);
assert.match(sources["lib/auth/accountLogoutRoute.ts"]!, /Preserve every legacy phone/);
assert.match(sources["app/api/credentials/hosted/route.ts"]!, /const auth = await requireUser\(\)/);
assert.match(sources["app/api/credentials/hosted/route.ts"]!, /auth\.authType !== "phone"/);
assert.match(sources["lib/admin/security.ts"]!, /LINGHAO_PASSPORT_V4_PRODUCT_SESSION_COOKIE/);
assert.match(sources["app/api/admin/bootstrap/route.ts"]!, /hasLinghaoPassportV4ProductCookieHeader/);
// One button serves both profiles: the tuple values come from the two frozen
// public modules instead of a duplicated component or inline literals.
const loginButtonSource = sources["components/LinghaoPassportV4LoginButton.tsx"]!;
assert.match(loginButtonSource, /@\/lib\/auth\/linghaoPassportV4ProductionPublic/);
assert.match(loginButtonSource, /@\/lib\/auth\/linghaoPassportV4IsolatedTestPublic/);
assert.match(loginButtonSource, /allowedLinghaoPassportV4AuthorizationUrl\(body\.authorizationUrl, profile\)/);
assert.match(loginButtonSource, /value === STUDIO_RETURN_PATH/);
assert.match(loginButtonSource, /正在检查登录方式/);
assert.doesNotMatch(loginButtonSource, /\{children\}[\s\S]*PassportStartButton/);
assert.doesNotMatch(loginButtonSource, /aistory-isolated-test-passport-v4-web/);
assert.doesNotMatch(loginButtonSource, /aistory-production-passport-v4-web/);
assert.match(entryPanelSource, /value\.mode !== "production" && value\.mode !== "isolated-test"/);
assert.doesNotMatch(entryPanelSource, /mode:\s*"production";/);

// ---------------------------------------------------------------------------
// Ordinary Passport popup login: direct start, one in-flight submit,
// definitive-failure retry, user-closed popup, and safe continuation.
// ---------------------------------------------------------------------------

let popupChecks = 0;
async function check(name: string, run: () => Promise<void> | void) {
  await run();
  popupChecks += 1;
  console.log(`ok ${popupChecks} - ${name}`);
}

function fakePopup(): {
  popup: LinghaoPassportV4Popup;
  navigations: string[];
  isClosed: () => boolean;
  closeExternally: () => void;
} {
  let closed = false;
  const navigations: string[] = [];
  return {
    popup: {
      navigate(url) {
        navigations.push(url);
      },
      close() {
        closed = true;
      },
      isClosed: () => closed,
    },
    navigations,
    isClosed: () => closed,
    closeExternally() {
      closed = true;
    },
  };
}

function deps(
  overrides: Partial<LinghaoPassportV4LoginDeps>,
): LinghaoPassportV4LoginDeps {
  return {
    profile: "production",
    openPopup: () => null,
    requestStart: async () => ({ ok: false, body: null }),
    probeAuthenticated: async () => false,
    rememberReturnIntent: () => {},
    sleep: async () => {},
    pollIntervalMs: 0,
    ...overrides,
  };
}

function samePageDeps(
  overrides: Partial<LinghaoPassportV4SamePageDeps>,
): LinghaoPassportV4SamePageDeps {
  return {
    profile: "production",
    requestStart: async () => ({ ok: false, body: null }),
    rememberReturnIntent: () => {},
    navigateCurrent: () => {},
    ...overrides,
  };
}

assert.ok(LINGHAO_PASSPORT_V4_POPUP_NAME.length > 0);
assert.notEqual(LINGHAO_PASSPORT_V4_POPUP_NAME, "_blank");
assert.equal(LINGHAO_PASSPORT_V4_LOGIN_POLL_INTERVAL_MS, 3_000);
assert.equal(LINGHAO_PASSPORT_V4_LOGIN_POLL_TIMEOUT_MS, 9 * 60 * 1_000);
assert.equal(LINGHAO_PASSPORT_V4_START_TIMEOUT_MS, 45_000);
assert.equal(LINGHAO_PASSPORT_V4_PROBE_TIMEOUT_MS, 8_000);

await check("public capability shares only the in-flight no-store GET", async () => {
  const previousFetch = globalThis.fetch;
  let calls = 0;
  let release: (response: Response) => void = () => {};
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.credentials, "same-origin");
    assert.ok(init?.signal instanceof AbortSignal);
    return await new Promise<Response>((resolve) => { release = resolve; });
  };
  try {
    const first = readLinghaoPassportV4PublicCapability();
    const second = readLinghaoPassportV4PublicCapability();
    assert.equal(first, second);
    assert.equal(calls, 1);
    release(Response.json({ enabled: true, mode: "isolated-test", publicEntry: true }));
    assert.deepEqual(await first, { ok: true, body: { enabled: true, mode: "isolated-test", publicEntry: true } });
    await Promise.resolve();
    globalThis.fetch = async () => {
      calls += 1;
      return Response.json({ enabled: false, mode: "isolated-test", publicEntry: false });
    };
    assert.equal((await readLinghaoPassportV4PublicCapability())?.body && calls, 2);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

await check("only an exact same-origin callback failure can end the popup wait", async () => {
  const returnUrl = "https://play.hibcglobal.com/auth/linghao-passport-v4?status=failed";
  assert.equal(isLinghaoPassportV4FailedReturnUrl(returnUrl, "https://play.hibcglobal.com"), true);
  for (const url of [
    "https://evil.invalid/auth/linghao-passport-v4?status=failed",
    "http://play.hibcglobal.com/auth/linghao-passport-v4?status=failed",
    "https://play.hibcglobal.com/auth/linghao-passport-v4?status=failed&code=secret",
    "https://play.hibcglobal.com/auth/linghao-passport-v4?status=authenticated",
    "https://play.hibcglobal.com/auth/linghao-passport-v4/near?status=failed",
  ]) assert.equal(isLinghaoPassportV4FailedReturnUrl(url, "https://play.hibcglobal.com"), false);
  const journey = fakePopup();
  const result = await createLinghaoPassportV4LoginSession().start(deps({
    openPopup: () => ({...journey.popup, isFailedReturn: () => true}),
    requestStart: async () => ({ok:true,body:{authorizationUrl:exact.href}}),
    probeAuthenticated: async () => false,
  }));
  assert.deepEqual(result,{kind:"failed",reason:"callback_failed"});
  assert.equal(journey.isClosed(),true);
});

await check("direct start opens the named blank popup synchronously before /start resolves", async () => {
  const journey = fakePopup();
  const order: string[] = [];
  let releaseStart: (value: { ok: boolean; body: unknown }) => void = () => {};
  const session = createLinghaoPassportV4LoginSession();
  const started = session.start(deps({
    returnPath: "/studio",
    openPopup: () => {
      order.push("open-popup");
      return journey.popup;
    },
    requestStart: () => {
      order.push("request-start");
      return new Promise((resolve) => {
        releaseStart = resolve;
      });
    },
    probeAuthenticated: async () => true,
    rememberReturnIntent: (path) => order.push(`intent:${path}`),
  }));
  // The popup must already be open before the asynchronous start response.
  assert.deepEqual(order, ["open-popup", "request-start"]);
  assert.equal(session.inFlight, true);
  releaseStart({ ok: true, body: { authorizationUrl: exact.href } });
  const result = await started;
  assert.deepEqual(result, { kind: "authenticated", returnPath: "/studio" });
  assert.deepEqual(journey.navigations, [exact.href]);
  assert.equal(journey.isClosed(), true);
  assert.ok(order.includes("intent:/studio"));
  assert.equal(session.inFlight, false);
});

await check("one in-flight submit ignores a duplicate click and opens no second popup", async () => {
  const first = fakePopup();
  const second = fakePopup();
  let opened = 0;
  let releaseStart: (value: { ok: boolean; body: unknown }) => void = () => {};
  const session = createLinghaoPassportV4LoginSession();
  const firstRun = session.start(deps({
    openPopup: () => {
      opened += 1;
      return first.popup;
    },
    requestStart: () => new Promise((resolve) => {
      releaseStart = resolve;
    }),
    probeAuthenticated: async () => true,
  }));
  const duplicate = await session.start(deps({
    openPopup: () => {
      opened += 1;
      return second.popup;
    },
    requestStart: async () => ({ ok: true, body: { authorizationUrl: exact.href } }),
    probeAuthenticated: async () => true,
  }));
  assert.deepEqual(duplicate, { kind: "busy" });
  assert.equal(opened, 1);
  releaseStart({ ok: true, body: { authorizationUrl: exact.href } });
  assert.deepEqual(await firstRun, { kind: "authenticated", returnPath: null });
  assert.equal(session.inFlight, false);
});

await check("a non-exact authorization URL closes the popup and never navigates it", async () => {
  const journey = fakePopup();
  const hostile = new URL(exact.href);
  hostile.searchParams.set("extra", "1");
  const session = createLinghaoPassportV4LoginSession();
  const result = await session.start(deps({
    openPopup: () => journey.popup,
    requestStart: async () => ({ ok: true, body: { authorizationUrl: hostile.href } }),
    probeAuthenticated: async () => true,
  }));
  assert.deepEqual(result, { kind: "failed", reason: "start_rejected" });
  assert.deepEqual(journey.navigations, []);
  assert.equal(journey.isClosed(), true);
  assert.equal(session.inFlight, false);
  // The invalid body shape is rejected too.
  for (const body of [
    { authorizationUrl: exact.href, extra: true },
    { authorizationUrl: { href: exact.href } },
    {},
    null,
  ]) {
    const rejected = await session.start(deps({
      openPopup: () => fakePopup().popup,
      requestStart: async () => ({ ok: true, body }),
      probeAuthenticated: async () => true,
    }));
    assert.deepEqual(rejected, { kind: "failed", reason: "start_rejected" });
  }
});

await check("a definitive failure allows retry in a brand-new popup transaction", async () => {
  const stale = fakePopup();
  const fresh = fakePopup();
  const session = createLinghaoPassportV4LoginSession();
  const failed = await session.start(deps({
    openPopup: () => stale.popup,
    requestStart: async () => ({ ok: false, body: { error: "unavailable" } }),
    probeAuthenticated: async () => true,
  }));
  assert.deepEqual(failed, { kind: "failed", reason: "start_rejected" });
  assert.equal(stale.isClosed(), true);
  assert.deepEqual(stale.navigations, []);
  const retried = await session.start(deps({
    openPopup: () => fresh.popup,
    requestStart: async () => ({ ok: true, body: { authorizationUrl: exact.href } }),
    probeAuthenticated: async () => true,
  }));
  assert.deepEqual(retried, { kind: "authenticated", returnPath: null });
  assert.deepEqual(fresh.navigations, [exact.href]);
  assert.deepEqual(stale.navigations, []);
});

await check("a user-closed popup before navigation is a retryable failure that is never navigated", async () => {
  const journey = fakePopup();
  let releaseStart: (value: { ok: boolean; body: unknown }) => void = () => {};
  const session = createLinghaoPassportV4LoginSession();
  const pending = session.start(deps({
    openPopup: () => journey.popup,
    requestStart: () => new Promise((resolve) => {
      releaseStart = resolve;
    }),
    probeAuthenticated: async () => true,
  }));
  journey.closeExternally();
  releaseStart({ ok: true, body: { authorizationUrl: exact.href } });
  assert.deepEqual(await pending, { kind: "failed", reason: "popup_closed" });
  assert.deepEqual(journey.navigations, []);
  assert.equal(session.inFlight, false);
});

await check("a popup closed after navigation still succeeds when the exact Passport session is authenticated", async () => {
  const journey = fakePopup();
  const closingPopup: LinghaoPassportV4Popup = {
    ...journey.popup,
    navigate(url) {
      journey.popup.navigate(url);
      journey.closeExternally();
    },
  };
  let probes = 0;
  const result = await createLinghaoPassportV4LoginSession().start(deps({
    openPopup: () => closingPopup,
    requestStart: async () => ({ ok: true, body: { authorizationUrl: exact.href } }),
    probeAuthenticated: async () => {
      probes += 1;
      return true;
    },
  }));
  assert.deepEqual(result, { kind: "authenticated", returnPath: null });
  assert.deepEqual(journey.navigations, [exact.href]);
  assert.equal(probes, 1, "the session must be probed before popup closure is reported");
});

await check("a probe pending when the popup closes is honoured instead of reporting popup_closed", async () => {
  const journey = fakePopup();
  let releaseProbe: (value: boolean) => void = () => {};
  let markProbeStarted: () => void = () => {};
  const probeStarted = new Promise<void>((resolve) => {
    markProbeStarted = resolve;
  });
  let markNavigated: () => void = () => {};
  const navigated = new Promise<void>((resolve) => {
    markNavigated = resolve;
  });
  const popup: LinghaoPassportV4Popup = {
    ...journey.popup,
    navigate(url) {
      journey.popup.navigate(url);
      markNavigated();
    },
  };
  const session = createLinghaoPassportV4LoginSession();
  const pending = session.start(deps({
    openPopup: () => popup,
    requestStart: async () => ({ ok: true, body: { authorizationUrl: exact.href } }),
    probeAuthenticated: () => new Promise<boolean>((resolve) => {
      releaseProbe = resolve;
      markProbeStarted();
    }),
  }));
  await navigated;
  await probeStarted;
  journey.closeExternally();
  releaseProbe(true);
  assert.deepEqual(await pending, { kind: "authenticated", returnPath: null });
  assert.deepEqual(journey.navigations, [exact.href]);
});

await check("a popup closed after navigation fails when the Passport session is not authenticated", async () => {
  const journey = fakePopup();
  const closingPopup: LinghaoPassportV4Popup = {
    ...journey.popup,
    navigate(url) {
      journey.popup.navigate(url);
      journey.closeExternally();
    },
  };
  let probes = 0;
  const result = await createLinghaoPassportV4LoginSession().start(deps({
    openPopup: () => closingPopup,
    requestStart: async () => ({ ok: true, body: { authorizationUrl: exact.href } }),
    probeAuthenticated: async () => {
      probes += 1;
      return false;
    },
  }));
  assert.deepEqual(result, { kind: "failed", reason: "popup_closed" });
  assert.deepEqual(journey.navigations, [exact.href]);
  assert.equal(probes, 1);
});

await check("popup-blocked and timeout are definitive retryable failures", async () => {
  const blockedSession = createLinghaoPassportV4LoginSession();
  const blocked = await blockedSession.start(deps({
    openPopup: () => null,
    requestStart: async () => {
      throw new Error("must not reach /start without a popup");
    },
  }));
  assert.deepEqual(blocked, { kind: "failed", reason: "popup_blocked" });
  assert.equal(blockedSession.inFlight, false);

  const journey = fakePopup();
  const timedOut = await createLinghaoPassportV4LoginSession().start(deps({
    openPopup: () => journey.popup,
    requestStart: async () => ({ ok: true, body: { authorizationUrl: exact.href } }),
    probeAuthenticated: async () => false,
    pollTimeoutMs: 0,
  }));
  assert.deepEqual(timedOut, { kind: "failed", reason: "timeout" });
  assert.deepEqual(journey.navigations, [exact.href]);
  assert.equal(journey.isClosed(), true);
});

await check("same-page login needs no popup and navigates only the exact validated URL", async () => {
  const navigations: string[] = [];
  const remembered: string[] = [];
  const session = createLinghaoPassportV4LoginSession();
  const result = await session.startSamePage(samePageDeps({
    returnPath: "/",
    requestStart: async () => ({ ok: true, body: { authorizationUrl: exact.href } }),
    rememberReturnIntent: (path) => remembered.push(path),
    navigateCurrent: (url) => navigations.push(url),
  }));
  assert.deepEqual(result, { kind: "navigated" });
  assert.deepEqual(navigations, [exact.href]);
  assert.deepEqual(remembered, ["/"]);
  assert.equal(session.inFlight, false);
});

await check("same-page login refuses invalid bodies, hostile URLs and cross-profile URLs without navigating", async () => {
  const hostile = new URL(exact.href);
  hostile.searchParams.set("extra", "1");
  const session = createLinghaoPassportV4LoginSession();
  for (const [profile, body] of [
    ["production", { authorizationUrl: hostile.href }],
    ["production", { authorizationUrl: isolatedExact.href }],
    ["production", { authorizationUrl: `${exact.href}#fragment` }],
    ["isolated-test", { authorizationUrl: exact.href }],
    ["isolated-test", { authorizationUrl: isolatedExact.href, extra: true }],
    ["production", { authorizationUrl: { href: exact.href } }],
    ["production", {}],
    ["production", null],
  ] as const) {
    const navigations: string[] = [];
    const remembered: string[] = [];
    const result = await session.startSamePage(samePageDeps({
      profile,
      returnPath: "/studio",
      requestStart: async () => ({ ok: true, body }),
      rememberReturnIntent: (path) => remembered.push(path),
      navigateCurrent: (url) => navigations.push(url),
    }));
    assert.deepEqual(result, { kind: "failed", reason: "start_rejected" });
    assert.deepEqual(navigations, []);
    assert.deepEqual(remembered, []);
  }
  // An exact tuple is accepted only under its own profile.
  const isolatedNavigations: string[] = [];
  const isolatedResult = await session.startSamePage(samePageDeps({
    profile: "isolated-test",
    requestStart: async () => ({ ok: true, body: { authorizationUrl: isolatedExact.href } }),
    navigateCurrent: (url) => isolatedNavigations.push(url),
  }));
  assert.deepEqual(isolatedResult, { kind: "navigated" });
  assert.deepEqual(isolatedNavigations, [isolatedExact.href]);
});

await check("cancelling a pending same-page start never navigates or remembers an intent", async () => {
  const navigations: string[] = [];
  const remembered: string[] = [];
  let releaseStart: (value: { ok: boolean; body: unknown }) => void = () => {};
  const session = createLinghaoPassportV4LoginSession();
  const pending = session.startSamePage(samePageDeps({
    returnPath: "/",
    requestStart: () => new Promise((resolve) => {
      releaseStart = resolve;
    }),
    rememberReturnIntent: (path) => remembered.push(path),
    navigateCurrent: (url) => navigations.push(url),
  }));
  assert.equal(session.inFlight, true);
  session.cancel();
  assert.equal(session.inFlight, false);
  releaseStart({ ok: true, body: { authorizationUrl: exact.href } });
  assert.deepEqual(await pending, { kind: "cancelled" });
  assert.deepEqual(navigations, []);
  assert.deepEqual(remembered, []);
  assert.equal(session.inFlight, false);
});

await check("the shared single-flight guard blocks duplicate popup and same-page submits", async () => {
  const navigations: string[] = [];
  let popupOpens = 0;
  let releaseStart: (value: { ok: boolean; body: unknown }) => void = () => {};
  const session = createLinghaoPassportV4LoginSession();
  const first = session.startSamePage(samePageDeps({
    requestStart: () => new Promise((resolve) => {
      releaseStart = resolve;
    }),
    navigateCurrent: (url) => navigations.push(url),
  }));
  const duplicateSamePage = await session.startSamePage(samePageDeps({
    requestStart: async () => ({ ok: true, body: { authorizationUrl: exact.href } }),
    navigateCurrent: (url) => navigations.push(url),
  }));
  assert.deepEqual(duplicateSamePage, { kind: "busy" });
  const duplicatePopup = await session.start(deps({
    openPopup: () => {
      popupOpens += 1;
      return fakePopup().popup;
    },
    requestStart: async () => ({ ok: true, body: { authorizationUrl: exact.href } }),
    probeAuthenticated: async () => true,
  }));
  assert.deepEqual(duplicatePopup, { kind: "busy" });
  assert.equal(popupOpens, 0);
  releaseStart({ ok: true, body: { authorizationUrl: exact.href } });
  assert.deepEqual(await first, { kind: "navigated" });
  assert.deepEqual(navigations, [exact.href]);
  assert.equal(session.inFlight, false);
});

await check("completion is only an exact Passport product session body", async () => {
  assert.equal(isLinghaoPassportV4SessionAuthenticated({
    authenticated: true,
    account: { authType: "passport_v4", displayName: "灵号通行证用户" },
  }), true);
  for (const value of [
    { authenticated: true, account: { authType: "phone" } },
    { authenticated: true, account: { authType: "aiuser" } },
    { authenticated: true, account: null },
    { authenticated: "true", account: { authType: "passport_v4" } },
    { authenticated: true },
    { account: { authType: "passport_v4" } },
    null,
    undefined,
    "passport_v4",
  ]) {
    assert.equal(isLinghaoPassportV4SessionAuthenticated(value), false);
  }
});

await check("continuation uses only the exact / and /studio allowlist and keeps the current page", async () => {
  assert.equal(
    resolveLinghaoPassportV4ReturnNavigation("/studio", null, "/"),
    "/studio",
  );
  assert.equal(
    resolveLinghaoPassportV4ReturnNavigation("/studio", null, "/studio"),
    null,
  );
  assert.equal(
    resolveLinghaoPassportV4ReturnNavigation(undefined, "/studio", "/"),
    "/studio",
  );
  assert.equal(
    resolveLinghaoPassportV4ReturnNavigation("/", null, "/studio"),
    "/",
  );
  assert.equal(
    resolveLinghaoPassportV4ReturnNavigation("/", null, "/"),
    null,
  );
  assert.equal(
    resolveLinghaoPassportV4ReturnNavigation(undefined, "/", "/studio"),
    "/",
  );
  for (const hostile of [
    "https://evil.invalid/studio",
    "//evil.invalid/studio",
    "/studio/",
    "/studio?project=3",
    "/?project=3",
    "/#top",
    "javascript:alert(1)",
    "/api/auth/linghao-passport-v4/session",
  ]) {
    assert.equal(
      resolveLinghaoPassportV4ReturnNavigation(hostile, null, "/"),
      null,
      hostile,
    );
    // A hostile explicit target can never override the stored safe target.
    assert.equal(
      resolveLinghaoPassportV4ReturnNavigation(hostile, "/studio", "/"),
      "/studio",
      hostile,
    );
  }
});

// Source-level guarantees: the popup opener only opens a blank named popup,
// navigates it after exact /start validation, and detects completion only by
// probing its own same-origin session. The explicit same-page fallback uses
// the same exact validation, no popup and a bounded /start request.
assert.match(
  loginButtonSource,
  /window\.open\(\s*""\s*,\s*LINGHAO_PASSPORT_V4_POPUP_NAME/,
);
assert.match(loginButtonSource, /allowedLinghaoPassportV4AuthorizationUrl\(body\.authorizationUrl, profile\)/);
assert.match(loginButtonSource, /"\/api\/auth\/linghao-passport-v4\/session"/);
assert.match(loginButtonSource, /"\/api\/account\/me"/);
assert.match(loginButtonSource, /aistory:account-changed/);
assert.match(loginButtonSource, /completeLinghaoPassportV4Return/);
assert.match(loginButtonSource, /在当前页登录/);
assert.match(loginButtonSource, /startSamePage/);
assert.match(loginButtonSource, /window\.location\.assign\(url\)/);
assert.match(loginButtonSource, /AbortSignal\.timeout/);
assert.match(loginButtonSource, /LINGHAO_PASSPORT_V4_START_TIMEOUT_MS/);
assert.match(loginButtonSource, /LINGHAO_PASSPORT_V4_PROBE_TIMEOUT_MS/);
assert.doesNotMatch(loginButtonSource, /addEventListener\("message"|postMessage\(/);
assert.doesNotMatch(loginButtonSource, /window\.location\.(search|hash)/);
assert.doesNotMatch(loginButtonSource, /document\.cookie/);
assert.doesNotMatch(loginButtonSource, /<iframe|srcdoc|frame-ancestors/i);
assert.doesNotMatch(loginButtonSource, /sessionStorage\.setItem\([^)]*token/i);

// Pending capability must render the explicit loading label and never the
// legacy phone/AIUser fallback (no ordinary-login flash).
const pendingIndex = loginButtonSource.indexOf("data-passport-v4-pending");
const childrenIndex = loginButtonSource.indexOf("return children;");
assert.ok(pendingIndex > 0, "the boundary must expose a pending state");
assert.ok(childrenIndex > pendingIndex, "pending capability renders before the legacy fallback");
assert.doesNotMatch(
  loginButtonSource.slice(pendingIndex, childrenIndex),
  /phoneLoginFields|AiUserLoginButton/,
);

const modalSource = sources["components/AuthModal.tsx"]!;
assert.match(modalSource, /LinghaoPassportV4LoginBoundary\s+onAuthenticated=\{\(\) => onSuccess\(\)\}/);
assert.match(modalSource, /!requirement && !phoneProofOnly \? \(/);
assert.match(modalSource, /\) : phoneLoginFields/);

const userChipSource = sources["components/UserChip.tsx"]!;
assert.match(userChipSource, /useLinghaoPassportV4PopupLogin/);
assert.match(userChipSource, /passportLogin\.start\(\)/);
assert.match(userChipSource, /passportLogin\.startSamePage/);
assert.match(userChipSource, /data-passport-v4-same-page/);
assert.match(userChipSource, /在当前页登录/);
assert.match(userChipSource, /正在检查登录状态/);
assert.match(userChipSource, /data-passport-entry=/);
assert.match(userChipSource, /灵号通行证 · 已登录/);
assert.match(userChipSource, /退出登录/);
assert.doesNotMatch(userChipSource, /独立新账号空间|无旧积分|迁移旧账号/);

// The Studio header must reuse the already-tested entry instead of a second
// auth flow: UserChip is imported and rendered inside the existing header
// action group, so a signed-out /studio visitor gets the one-click Passport
// control and a signed-in visitor gets the account/logout control.
const studioShellSource = sources["components/CreatorStudioShell.tsx"]!;
assert.match(
  studioShellSource,
  /import \{ UserChip \} from "@\/components\/UserChip";/,
);
assert.match(studioShellSource, /<UserChip \/>/);
const studioActionGroupIndex = studioShellSource.indexOf(
  "flex flex-wrap items-center gap-2 text-xs",
);
assert.ok(
  studioActionGroupIndex > 0
    && studioActionGroupIndex < studioShellSource.indexOf("<UserChip />"),
  "UserChip renders in the existing Studio header action group",
);
assert.doesNotMatch(studioShellSource, /AuthModal|new WebSocket|window\.open\(/);

assert.doesNotMatch(
  entryPanelSource,
  /完全隔离|迁移旧账号数据|独立的新账号空间|旧余额|旧作品|正式入口尚未开放/,
);
assert.match(entryPanelSource, /已通过灵号通行证登录/);
assert.match(entryPanelSource, /showChecking/);

const parkComfySource = sources["components/ParkComfyProductionPanel.tsx"]!;
assert.match(parkComfySource, /正在检查登录状态/);
assert.match(parkComfySource, /已登录，暂无本地项目/);
assert.match(parkComfySource, /登录不可用/);
assert.match(parkComfySource, /data-park-comfy-access=/);
assert.match(parkComfySource, /data-park-comfy-projects=/);
assert.match(parkComfySource, /LinghaoPassportV4LoginButton[\s\S]*returnPath="\/studio"/);
assert.doesNotMatch(parkComfySource, /QA 项目|项目 3|#3\b/);

console.log(`\n${popupChecks} popup-login checks passed.`);
console.log("PASS_LINGHAO_PASSPORT_V4_UI_BOUNDARY");
console.log(JSON.stringify({
  exactAuthorizationUrlOnly: true,
  publicEntryExactTupleOnly: true,
  productionProfileUnchanged: true,
  isolatedTestProfileExactTupleOnly: true,
  crossProfileRefused: true,
  samePageFallback: true,
  exactSafeReturnPathsOnly: true,
  boundedStartAndProbeSignals: true,
  legacyRollbackLabeled: true,
  oldBalanceFallbackBlocked: true,
  hostedByokFallbackBlocked: true,
  legacyAdminFallbackBlocked: true,
}));
