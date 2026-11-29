"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
  LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
} from "@/lib/auth/linghaoPassportV4IsolatedTestPublic";
import {
  LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK,
  LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID,
  LINGHAO_PASSPORT_V4_PRODUCTION_ISSUER,
  LINGHAO_PASSPORT_V4_PRODUCTION_RETURN_PATH,
  LINGHAO_PASSPORT_V4_PRODUCTION_SCOPES,
} from "@/lib/auth/linghaoPassportV4ProductionPublic";

const AUTHORIZATION_PATH = "/login/oauth/authorize";
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const RETURN_INTENT_KEY = "aistory:linghao-passport-v4:return-intent:v1";
const ROOT_RETURN_PATH = "/";
const STUDIO_RETURN_PATH = "/studio";

/**
 * The ordinary Passport entry starts with the official top-level popup, plus
 * an explicit user-initiated same-page fallback when the popup path is
 * unreliable (for example in embedded browsers). The opener never reads a
 * code/state/token, never listens for postMessage, and detects popup success
 * solely by probing its own HttpOnly product-session endpoint.
 */
export const LINGHAO_PASSPORT_V4_POPUP_NAME = "aistory-linghao-passport-v4-login";
const LINGHAO_PASSPORT_V4_POPUP_FEATURES =
  "popup=yes,width=520,height=720,left=120,top=80";
const LINGHAO_PASSPORT_V4_SESSION_PATH =
  "/api/auth/linghao-passport-v4/session";
const LINGHAO_PASSPORT_V4_ACCOUNT_PATH = "/api/account/me";
export const LINGHAO_PASSPORT_V4_LOGIN_POLL_INTERVAL_MS = 3_000;
// The server transaction lasts ten minutes. Leave a one-minute margin after
// /start returns for the browser and network to complete the callback.
export const LINGHAO_PASSPORT_V4_LOGIN_POLL_TIMEOUT_MS = 9 * 60 * 1_000;
/** Bounded network waits so a stuck request cannot spin forever. */
export const LINGHAO_PASSPORT_V4_START_TIMEOUT_MS = 45_000;
export const LINGHAO_PASSPORT_V4_PROBE_TIMEOUT_MS = 8_000;
const LINGHAO_PASSPORT_V4_CAPABILITY_TIMEOUT_MS = 30_000;

/**
 * The only two public profiles this browser entry may start. Each profile is a
 * separate frozen public registration; nothing is derived, normalized or
 * defaulted from the other one.
 */
export type LinghaoPassportV4PublicProfile = "production" | "isolated-test";

type LinghaoPassportV4PublicTuple = Readonly<{
  issuer: string;
  clientId: string;
  callback: string;
  scopes: readonly string[];
}>;

const PUBLIC_PROFILE_TUPLES = Object.freeze({
  production: Object.freeze({
    issuer: LINGHAO_PASSPORT_V4_PRODUCTION_ISSUER,
    clientId: LINGHAO_PASSPORT_V4_PRODUCTION_CLIENT_ID,
    callback: LINGHAO_PASSPORT_V4_PRODUCTION_CALLBACK,
    scopes: LINGHAO_PASSPORT_V4_PRODUCTION_SCOPES,
  } satisfies LinghaoPassportV4PublicTuple),
  "isolated-test": Object.freeze({
    issuer: LINGHAO_PASSPORT_V4_ISOLATED_TEST_ISSUER,
    clientId: LINGHAO_PASSPORT_V4_ISOLATED_TEST_CLIENT_ID,
    callback: LINGHAO_PASSPORT_V4_ISOLATED_TEST_CALLBACK,
    scopes: LINGHAO_PASSPORT_V4_ISOLATED_TEST_SCOPES,
  } satisfies LinghaoPassportV4PublicTuple),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/**
 * Exact public tuple for a validated profile. An unknown runtime profile value
 * selects nothing, so a caller can never fall back to a different registration.
 */
function selectPublicTuple(
  profile: LinghaoPassportV4PublicProfile,
): LinghaoPassportV4PublicTuple | null {
  if (profile === "production") return PUBLIC_PROFILE_TUPLES.production;
  if (profile === "isolated-test") return PUBLIC_PROFILE_TUPLES["isolated-test"];
  return null;
}

/**
 * Resolves the enabled public-entry profile from the exact capability body.
 * A disabled capability, the local mock selector, an unknown mode or any extra
 * field resolves to null rather than to a startable profile.
 */
export function linghaoPassportV4PublicEntryProfile(
  value: unknown,
): LinghaoPassportV4PublicProfile | null {
  if (!isRecord(value)) return null;
  if (!hasExactKeys(value, ["enabled", "mode", "publicEntry"])) return null;
  if (value.enabled !== true || value.publicEntry !== true) return null;
  const mode = value.mode;
  if (mode === "production") return "production";
  if (mode === "isolated-test") return "isolated-test";
  return null;
}

export function isLinghaoPassportV4PublicEntryCapability(value: unknown): boolean {
  return linghaoPassportV4PublicEntryProfile(value) !== null;
}

/**
 * Validates an authorization URL against exactly one frozen public profile.
 * The profile defaults to production so historical callers keep the exact
 * production-only validation; the button passes the profile it observed.
 */
export function allowedLinghaoPassportV4AuthorizationUrl(
  value: unknown,
  profile: LinghaoPassportV4PublicProfile = "production",
): string | null {
  const tuple = selectPublicTuple(profile);
  if (!tuple) return null;
  if (typeof value !== "string" || value.length > 8192) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (
    url.protocol !== "https:" ||
    url.origin !== tuple.issuer ||
    url.pathname !== AUTHORIZATION_PATH ||
    url.username || url.password || url.hash
  ) return null;
  const required = new Map<string, string>([
    ["response_type", "code"],
    ["client_id", tuple.clientId],
    ["redirect_uri", tuple.callback],
    ["scope", tuple.scopes.join(" ")],
    ["code_challenge_method", "S256"],
  ]);
  for (const [key, expected] of required) {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1 || values[0] !== expected) return null;
  }
  for (const key of ["state", "nonce", "code_challenge"]) {
    const values = url.searchParams.getAll(key);
    if (values.length !== 1 || !OPAQUE.test(values[0] ?? "")) return null;
  }
  const known = new Set([...required.keys(), "state", "nonce", "code_challenge"]);
  for (const key of url.searchParams.keys()) if (!known.has(key)) return null;
  return url.href;
}

/**
 * Reads the exact public-entry capability. Pending, invalid, non-OK and
 * network-failed responses all resolve to null so the caller keeps a
 * distinguishable "unavailable" state instead of a phone fallback flash.
 */
type PublicCapabilityResponse = Readonly<{ ok: boolean; body: unknown }>;
let publicCapabilityInFlight: Promise<PublicCapabilityResponse | null> | null = null;

/** One in-flight read of a public, no-store DTO; no result or identity cache. */
export function readLinghaoPassportV4PublicCapability(): Promise<PublicCapabilityResponse | null> {
  if (publicCapabilityInFlight) return publicCapabilityInFlight;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LINGHAO_PASSPORT_V4_CAPABILITY_TIMEOUT_MS);
  const request = (async (): Promise<PublicCapabilityResponse | null> => {
    try {
      const response = await fetch("/api/auth/linghao-passport-v4/capabilities", {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      return { ok: response.ok, body: await response.json().catch(() => null) };
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  })();
  publicCapabilityInFlight = request;
  void request.finally(() => { if (publicCapabilityInFlight === request) publicCapabilityInFlight = null; });
  return request;
}

export async function readLinghaoPassportV4PublicEntryProfile(): Promise<
  LinghaoPassportV4PublicProfile | null
> {
  const result = await readLinghaoPassportV4PublicCapability();
  return result?.ok ? linghaoPassportV4PublicEntryProfile(result.body) : null;
}

export function allowedLinghaoPassportV4ReturnPath(value: unknown): string | null {
  if (value === STUDIO_RETURN_PATH) return STUDIO_RETURN_PATH;
  if (value === ROOT_RETURN_PATH) return ROOT_RETURN_PATH;
  return null;
}

/**
 * Effective return intent for the same-page flow: an explicitly allowlisted
 * path wins, otherwise only the exact current homepage or Studio page is
 * remembered. Any other page keeps no intent and therefore no invented path.
 */
export function resolveLinghaoPassportV4SamePageReturnPath(
  returnPath: unknown,
  currentPath: string,
): string | null {
  return allowedLinghaoPassportV4ReturnPath(returnPath)
    ?? (currentPath === STUDIO_RETURN_PATH ? STUDIO_RETURN_PATH
      : currentPath === ROOT_RETURN_PATH ? ROOT_RETURN_PATH
        : null);
}

export function consumeLinghaoPassportV4ReturnIntent(
  storage: Pick<Storage, "getItem" | "removeItem">,
): string | null {
  let value: string | null = null;
  try {
    value = storage.getItem(RETURN_INTENT_KEY);
    storage.removeItem(RETURN_INTENT_KEY);
  } catch {
    return null;
  }
  return allowedLinghaoPassportV4ReturnPath(value);
}

function rememberReturnIntent(value: unknown): void {
  const path = allowedLinghaoPassportV4ReturnPath(value);
  if (!path) return;
  try {
    window.sessionStorage.setItem(RETURN_INTENT_KEY, path);
  } catch {
    // Login remains usable when browser storage is unavailable; the account
    // entry page still offers an explicit same-origin Studio link.
  }
}

/**
 * Pure continuation decision for a completed popup login. Only the exact
 * allowlisted destination is ever returned, and the current page is kept when
 * it already is that destination (the original safe page).
 */
export function resolveLinghaoPassportV4ReturnNavigation(
  returnPath: unknown,
  storedPath: unknown,
  currentPath: string,
): string | null {
  const intended =
    allowedLinghaoPassportV4ReturnPath(returnPath)
    ?? allowedLinghaoPassportV4ReturnPath(storedPath);
  if (!intended || intended === currentPath) return null;
  return intended;
}

/**
 * The popup session endpoint must prove an exact Passport product account.
 * Anything else (phone, AIUser, malformed body) is not a completion signal.
 */
export function isLinghaoPassportV4SessionAuthenticated(value: unknown): boolean {
  return isRecord(value)
    && value.authenticated === true
    && isRecord(value.account)
    && value.account.authType === "passport_v4";
}

export type LinghaoPassportV4Popup = {
  navigate: (url: string) => void;
  close: () => void;
  isClosed: () => boolean;
  /** True only after the exact same-origin callback return reports failure. */
  isFailedReturn?: () => boolean;
};

export type LinghaoPassportV4LoginFailure =
  | "popup_blocked"
  | "start_rejected"
  | "popup_closed"
  | "callback_failed"
  | "timeout";

export function isLinghaoPassportV4FailedReturnUrl(value: unknown, origin: string): boolean {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.origin === origin
      && url.pathname === LINGHAO_PASSPORT_V4_PRODUCTION_RETURN_PATH
      && !url.hash
      && [...url.searchParams.keys()].length === 1
      && url.searchParams.get("status") === "failed";
  } catch { return false; }
}

export type LinghaoPassportV4LoginStatus =
  | "idle"
  | "starting"
  | "waiting"
  | "failed";

export type LinghaoPassportV4LoginResult =
  | { kind: "authenticated"; returnPath: string | null }
  | { kind: "navigated" }
  | { kind: "cancelled" }
  | { kind: "failed"; reason: LinghaoPassportV4LoginFailure }
  | { kind: "busy" };

export type LinghaoPassportV4LoginDeps = {
  profile: LinghaoPassportV4PublicProfile;
  returnPath?: unknown;
  /** Called synchronously from the click so browsers keep the popup allowed. */
  openPopup: () => LinghaoPassportV4Popup | null;
  requestStart: () => Promise<{ ok: boolean; body: unknown }>;
  /** Same-origin session probe; never a code/state/token or postMessage read. */
  probeAuthenticated: () => Promise<boolean>;
  rememberReturnIntent: (path: string) => void;
  sleep: (milliseconds: number) => Promise<void>;
  onStatus?: (status: LinghaoPassportV4LoginStatus) => void;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
};

export type LinghaoPassportV4SamePageDeps = {
  profile: LinghaoPassportV4PublicProfile;
  returnPath?: unknown;
  requestStart: () => Promise<{ ok: boolean; body: unknown }>;
  rememberReturnIntent: (path: string) => void;
  /** Current top-level window only, and only after exact URL validation. */
  navigateCurrent: (url: string) => void;
};

function beginLinghaoPassportV4Login(deps: LinghaoPassportV4LoginDeps): {
  result: Promise<LinghaoPassportV4LoginResult>;
  cancel: () => void;
} {
  // Synchronous blank popup open: the browser still sees the click gesture.
  const popup = deps.openPopup();
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    popup?.close();
  };
  const emit = (status: LinghaoPassportV4LoginStatus) => {
    if (!cancelled) deps.onStatus?.(status);
  };
  if (!popup) {
    return {
      result: Promise.resolve({ kind: "failed", reason: "popup_blocked" } as const),
      cancel,
    };
  }
  emit("starting");
  const { profile } = deps;
  const result = (async (): Promise<LinghaoPassportV4LoginResult> => {
    let started: { ok: boolean; body: unknown } = { ok: false, body: null };
    try {
      started = await deps.requestStart();
    } catch {
      started = { ok: false, body: null };
    }
    if (cancelled) return { kind: "cancelled" };
    // A user-closed popup before navigation is a definitive failure; never
    // navigate it or reuse the abandoned transaction.
    if (popup.isClosed()) return { kind: "failed", reason: "popup_closed" };
    const body = started.body;
    const target = started.ok
      && isRecord(body)
      && hasExactKeys(body, ["authorizationUrl"])
      ? allowedLinghaoPassportV4AuthorizationUrl(body.authorizationUrl, profile)
      : null;
    if (!target) {
      popup.close();
      return { kind: "failed", reason: "start_rejected" };
    }
    const allowedReturnPath = allowedLinghaoPassportV4ReturnPath(deps.returnPath);
    if (allowedReturnPath) deps.rememberReturnIntent(allowedReturnPath);
    popup.navigate(target);
    emit("waiting");
    const deadline = Date.now()
      + (deps.pollTimeoutMs ?? LINGHAO_PASSPORT_V4_LOGIN_POLL_TIMEOUT_MS);
    while (!cancelled) {
      // After navigation the popup can disappear for reasons beyond the
      // transaction (embedded browsers, blank tabs, user action). Always probe
      // the exact same-origin Passport session first, and honour a probe that
      // was already pending when the popup closed before declaring failure.
      let authenticated = false;
      try {
        authenticated = await deps.probeAuthenticated();
      } catch {
        authenticated = false;
      }
      if (cancelled) break;
      if (authenticated) {
        popup.close();
        return { kind: "authenticated", returnPath: allowedReturnPath };
      }
      if (popup.isFailedReturn?.()) {
        popup.close();
        return { kind: "failed", reason: "callback_failed" };
      }
      if (popup.isClosed()) return { kind: "failed", reason: "popup_closed" };
      if (Date.now() >= deadline) {
        // The server transaction outlives the UI poll window. Close the old
        // top-level flow before offering retry so it cannot complete after a
        // brand-new transaction has started in the opener.
        popup.close();
        return { kind: "failed", reason: "timeout" };
      }
      await deps.sleep(deps.pollIntervalMs ?? LINGHAO_PASSPORT_V4_LOGIN_POLL_INTERVAL_MS);
    }
    return { kind: "cancelled" };
  })();
  return { result, cancel };
}

/**
 * Explicit same-page alternative: one fresh /start request, the same exact
 * profile/URL/body validation, and a top-level navigation only when the
 * response validates. No popup, no automatic navigation on failure, and a
 * cancelled or unmounted attempt never navigates.
 */
function beginLinghaoPassportV4SamePageLogin(
  deps: LinghaoPassportV4SamePageDeps,
): {
  result: Promise<LinghaoPassportV4LoginResult>;
  cancel: () => void;
} {
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
  };
  const { profile } = deps;
  const result = (async (): Promise<LinghaoPassportV4LoginResult> => {
    let started: { ok: boolean; body: unknown } = { ok: false, body: null };
    try {
      started = await deps.requestStart();
    } catch {
      started = { ok: false, body: null };
    }
    if (cancelled) return { kind: "cancelled" };
    const body = started.body;
    const target = started.ok
      && isRecord(body)
      && hasExactKeys(body, ["authorizationUrl"])
      ? allowedLinghaoPassportV4AuthorizationUrl(body.authorizationUrl, profile)
      : null;
    if (!target) return { kind: "failed", reason: "start_rejected" };
    const allowedReturnPath = allowedLinghaoPassportV4ReturnPath(deps.returnPath);
    if (cancelled) return { kind: "cancelled" };
    if (allowedReturnPath) deps.rememberReturnIntent(allowedReturnPath);
    if (cancelled) return { kind: "cancelled" };
    try {
      deps.navigateCurrent(target);
    } catch {
      // A blocked top-level navigation is a failure, never a second attempt.
      return { kind: "failed", reason: "start_rejected" };
    }
    return { kind: "navigated" };
  })();
  return { result, cancel };
}

export type LinghaoPassportV4LoginSession = {
  readonly inFlight: boolean;
  start: (deps: LinghaoPassportV4LoginDeps) => Promise<LinghaoPassportV4LoginResult>;
  startSamePage: (
    deps: LinghaoPassportV4SamePageDeps,
  ) => Promise<LinghaoPassportV4LoginResult>;
  cancel: () => void;
};

/**
 * One in-flight submit per mounted entry, shared by the popup and the
 * same-page fallback. A definitive failure, a cancelled attempt or a
 * user-closed popup releases the slot so the next click starts a brand-new
 * transaction.
 */
export function createLinghaoPassportV4LoginSession(): LinghaoPassportV4LoginSession {
  let sequence = 0;
  let active: { cancel: () => void } | null = null;
  const track = (handle: {
    result: Promise<LinghaoPassportV4LoginResult>;
    cancel: () => void;
  }) => {
    sequence += 1;
    const currentSequence = sequence;
    active = handle;
    return handle.result.finally(() => {
      if (currentSequence === sequence) active = null;
    });
  };
  return {
    get inFlight() {
      return active !== null;
    },
    start(deps) {
      if (active !== null) {
        return Promise.resolve({ kind: "busy" } as LinghaoPassportV4LoginResult);
      }
      return track(beginLinghaoPassportV4Login(deps));
    },
    startSamePage(deps) {
      if (active !== null) {
        return Promise.resolve({ kind: "busy" } as LinghaoPassportV4LoginResult);
      }
      return track(beginLinghaoPassportV4SamePageLogin(deps));
    },
    cancel() {
      active?.cancel();
      active = null;
      sequence += 1;
    },
  };
}

function openLinghaoPassportV4Popup(): LinghaoPassportV4Popup | null {
  let opened: Window | null = null;
  try {
    opened = window.open(
      "",
      LINGHAO_PASSPORT_V4_POPUP_NAME,
      LINGHAO_PASSPORT_V4_POPUP_FEATURES,
    );
  } catch {
    opened = null;
  }
  if (!opened) return null;
  try {
    opened.focus();
  } catch {
    // A focus denial never blocks the login transaction.
  }
  const target = opened;
  return {
    navigate(url) {
      try {
        target.location.replace(url);
      } catch {
        try {
          target.location.href = url;
        } catch {
          // Navigation failure is surfaced by the caller's next poll.
        }
      }
    },
    close() {
      try {
        target.close();
      } catch {
        // Closing an already-closed popup is a no-op.
      }
    },
    isClosed() {
      try {
        return target.closed;
      } catch {
        return true;
      }
    },
    isFailedReturn() {
      try {
        return isLinghaoPassportV4FailedReturnUrl(target.location.href, window.location.origin);
      } catch { return false; }
    },
  };
}

/**
 * Bounded request signal. AbortSignal.timeout is preferred; an AbortController
 * fallback keeps the wait bounded in older embedded browsers.
 */
function boundedAbortSignal(milliseconds: number): AbortSignal | undefined {
  try {
    if (
      typeof AbortSignal !== "undefined"
      && typeof AbortSignal.timeout === "function"
    ) {
      return AbortSignal.timeout(milliseconds);
    }
  } catch {
    // Fall through to the controller-based timeout.
  }
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), milliseconds);
    return controller.signal;
  } catch {
    return undefined;
  }
}

async function requestLinghaoPassportV4Start(): Promise<{
  ok: boolean;
  body: unknown;
}> {
  const signal = boundedAbortSignal(LINGHAO_PASSPORT_V4_START_TIMEOUT_MS);
  const response = await fetch("/api/auth/linghao-passport-v4/start", {
    method: "POST",
    cache: "no-store",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: "{}",
    ...(signal ? { signal } : {}),
  });
  const body: unknown = await response.json().catch(() => null);
  return { ok: response.ok, body };
}

async function probeLinghaoPassportV4Session(): Promise<boolean> {
  try {
    const signal = boundedAbortSignal(LINGHAO_PASSPORT_V4_PROBE_TIMEOUT_MS);
    const response = await fetch(LINGHAO_PASSPORT_V4_SESSION_PATH, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      ...(signal ? { signal } : {}),
    });
    if (
      response.ok
      && isLinghaoPassportV4SessionAuthenticated(await response.json().catch(() => null))
    ) {
      return true;
    }
  } catch {
    // Fall through to the account read only; both are same-origin GETs.
  }
  try {
    const signal = boundedAbortSignal(LINGHAO_PASSPORT_V4_PROBE_TIMEOUT_MS);
    const response = await fetch(LINGHAO_PASSPORT_V4_ACCOUNT_PATH, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) return false;
    return isLinghaoPassportV4SessionAuthenticated(
      await response.json().catch(() => null),
    );
  } catch {
    return false;
  }
}

function completeLinghaoPassportV4Return(returnPath: unknown): void {
  const stored = consumeLinghaoPassportV4ReturnIntent(window.sessionStorage);
  const target = resolveLinghaoPassportV4ReturnNavigation(
    returnPath,
    stored,
    window.location.pathname,
  );
  if (target) window.location.assign(target);
}

function linghaoPassportV4FailureNotice(
  reason: LinghaoPassportV4LoginFailure,
): string {
  switch (reason) {
    case "popup_blocked":
      return "浏览器阻止了登录窗口；请允许后重试，或在当前页登录。";
    case "popup_closed":
      return "登录窗口已关闭；可以重试，或在当前页登录。";
    case "timeout":
      return "登录等待超时；可以重试，或在当前页登录。";
    case "callback_failed":
      return "本次登录未完成，可能已超时；请重新点击登录。";
    default:
      return "灵号通行证登录暂不可用；没有执行导航。";
  }
}

/**
 * Shared popup-login behaviour for the ordinary login button and the modal
 * entry, plus the explicit same-page fallback. `start` must be called directly
 * from the click handler so the blank popup keeps the user gesture.
 */
export function useLinghaoPassportV4PopupLogin(options: {
  profile: LinghaoPassportV4PublicProfile | null | undefined;
  returnPath?: unknown;
  onAuthenticated?: (returnPath: string | null) => void;
}): {
  status: LinghaoPassportV4LoginStatus;
  busy: boolean;
  waiting: boolean;
  fallbackAvailable: boolean;
  notice: string;
  start: () => void;
  startSamePage: () => void;
  cancel: () => void;
} {
  const { profile, returnPath, onAuthenticated } = options;
  const [status, setStatus] = useState<LinghaoPassportV4LoginStatus>("idle");
  const [notice, setNotice] = useState("");
  const sessionRef = useRef<LinghaoPassportV4LoginSession | null>(null);
  const mountedRef = useRef(true);
  const attemptEpochRef = useRef(0);
  const attemptKindRef = useRef<"popup" | "same-page" | null>(null);
  const waitingRef = useRef(false);
  const onAuthenticatedRef = useRef(onAuthenticated);
  if (!sessionRef.current) {
    sessionRef.current = createLinghaoPassportV4LoginSession();
  }

  useEffect(() => {
    onAuthenticatedRef.current = onAuthenticated;
  }, [onAuthenticated]);

  useEffect(() => {
    mountedRef.current = true;
    const session = sessionRef.current;
    return () => {
      mountedRef.current = false;
      attemptEpochRef.current += 1;
      attemptKindRef.current = null;
      waitingRef.current = false;
      session?.cancel();
    };
  }, []);

  const start = useCallback(() => {
    const session = sessionRef.current;
    if (!session || !profile || session.inFlight) return;
    const epoch = ++attemptEpochRef.current;
    attemptKindRef.current = "popup";
    waitingRef.current = false;
    setNotice("");
    setStatus("starting");
    void session.start({
      profile,
      returnPath,
      openPopup: openLinghaoPassportV4Popup,
      requestStart: requestLinghaoPassportV4Start,
      probeAuthenticated: probeLinghaoPassportV4Session,
      rememberReturnIntent,
      sleep: (milliseconds) =>
        new Promise<void>((resolve) => {
          window.setTimeout(resolve, milliseconds);
        }),
      onStatus: (next) => {
        waitingRef.current = next === "waiting";
        if (mountedRef.current && epoch === attemptEpochRef.current) setStatus(next);
      },
    }).then((result) => {
      if (epoch !== attemptEpochRef.current) return;
      attemptKindRef.current = null;
      waitingRef.current = false;
      if (!mountedRef.current) return;
      if (result.kind === "authenticated") {
        setStatus("idle");
        completeLinghaoPassportV4Return(result.returnPath);
        window.dispatchEvent(new Event("aistory:account-changed"));
        onAuthenticatedRef.current?.(result.returnPath);
        return;
      }
      if (result.kind === "failed") {
        setStatus("failed");
        setNotice(linghaoPassportV4FailureNotice(result.reason));
        return;
      }
      setStatus("idle");
    });
  }, [profile, returnPath]);

  const startSamePage = useCallback(() => {
    const session = sessionRef.current;
    if (!session || !profile) return;
    if (session.inFlight) {
      // Only an already-navigated popup attempt may be replaced: cancel it
      // (closing the old popup) so no stale transaction can win. A duplicate
      // same-page click or a still-starting popup is ignored.
      if (attemptKindRef.current !== "popup" || !waitingRef.current) return;
      session.cancel();
    }
    const epoch = ++attemptEpochRef.current;
    attemptKindRef.current = "same-page";
    waitingRef.current = false;
    const currentPath = typeof window === "undefined" ? "" : window.location.pathname;
    const effectiveReturnPath = resolveLinghaoPassportV4SamePageReturnPath(
      returnPath,
      currentPath,
    );
    setNotice("");
    setStatus("starting");
    void session.startSamePage({
      profile,
      returnPath: effectiveReturnPath,
      requestStart: requestLinghaoPassportV4Start,
      rememberReturnIntent,
      navigateCurrent: (url) => {
        window.location.assign(url);
      },
    }).then((result) => {
      if (epoch !== attemptEpochRef.current) return;
      attemptKindRef.current = null;
      if (!mountedRef.current) return;
      // Keep the controls disabled until the browser leaves this document.
      if (result.kind === "navigated") return;
      if (result.kind === "failed") {
        setStatus("failed");
        setNotice(linghaoPassportV4FailureNotice(result.reason));
        return;
      }
      setStatus("idle");
    });
  }, [profile, returnPath]);

  const cancel = useCallback(() => {
    attemptEpochRef.current += 1;
    attemptKindRef.current = null;
    waitingRef.current = false;
    sessionRef.current?.cancel();
    if (mountedRef.current) setStatus("idle");
  }, []);

  return {
    status,
    busy: status === "starting" || status === "waiting",
    waiting: status === "waiting",
    fallbackAvailable: status === "waiting" || status === "failed",
    notice,
    start,
    startSamePage,
    cancel,
  };
}

function PassportStartButton({
  profile,
  returnPath,
  onAuthenticated,
}: {
  profile: LinghaoPassportV4PublicProfile;
  returnPath?: unknown;
  onAuthenticated?: (returnPath: string | null) => void;
}): ReactNode {
  const login = useLinghaoPassportV4PopupLogin({
    profile,
    returnPath,
    onAuthenticated,
  });
  return (
    <div
      className="space-y-1.5"
      data-passport-v4-primary="true"
      data-passport-v4-login-state={login.status}
    >
      <button
        type="button"
        disabled={login.busy}
        aria-busy={login.busy}
        onClick={login.start}
        className="ui-button-primary w-full rounded-md px-4 py-2.5 text-[13px] font-medium disabled:opacity-50"
      >
        {login.busy
          ? login.waiting
            ? "等待灵号通行证登录…"
            : "正在连接灵号通行证…"
          : "使用灵号通行证登录"}
      </button>
      {login.busy ? (
        <p className="text-center text-[11px] text-clay-600" aria-live="polite">
          {login.waiting
            ? "登录窗口没有响应时，可改用当前页登录。"
            : "正在准备灵号通行证登录…"}
        </p>
      ) : null}
      {login.waiting ? (
        <button
          type="button"
          onClick={login.cancel}
          className="w-full text-center text-[12px] text-clay-500 transition-colors hover:text-ember-500"
        >
          取消登录
        </button>
      ) : null}
      {login.fallbackAvailable ? (
        <button
          type="button"
          data-passport-v4-same-page="true"
          onClick={login.startSamePage}
          className="w-full rounded-md border border-ember-500/30 px-3 py-2 text-[12px] font-medium text-ember-500 transition-colors hover:border-ember-500/55 hover:bg-ember-500/10"
        >
          在当前页登录
        </button>
      ) : null}
      {login.notice ? (
        <p className="text-[11px] text-red-400/90" aria-live="polite">
          {login.notice}
        </p>
      ) : null}
    </div>
  );
}

export function LinghaoPassportV4LoginButton({
  returnPath,
  onAuthenticated,
  showChecking = false,
  showUnavailable = false,
}: {
  returnPath?: unknown;
  onAuthenticated?: (returnPath: string | null) => void;
  /** Render an explicit pending label instead of nothing while checking. */
  showChecking?: boolean;
  /** Render an explicit unavailable label instead of nothing when disabled. */
  showUnavailable?: boolean;
} = {}): ReactNode {
  const [profile, setProfile] = useState<
    LinghaoPassportV4PublicProfile | null | undefined
  >(undefined);
  useEffect(() => {
    let active = true;
    void readLinghaoPassportV4PublicEntryProfile().then((next) => {
      if (active) setProfile(next);
    });
    return () => {
      active = false;
    };
  }, []);
  if (profile === undefined) {
    return showChecking
      ? (
        <p className="text-[11px] text-clay-600" data-passport-v4-checking="true">
          正在检查灵号通行证登录…
        </p>
      )
      : null;
  }
  if (profile === null) {
    return showUnavailable
      ? (
        <p className="text-[11px] text-clay-600" data-passport-v4-unavailable="true">
          灵号通行证登录暂不可用。
        </p>
      )
      : null;
  }
  return (
    <PassportStartButton
      profile={profile}
      returnPath={returnPath}
      onAuthenticated={onAuthenticated}
    />
  );
}

export function LinghaoPassportV4LoginBoundary({
  children,
  returnPath,
  onAuthenticated,
}: {
  children: ReactNode;
  returnPath?: unknown;
  onAuthenticated?: (returnPath: string | null) => void;
}): ReactNode {
  const [profile, setProfile] = useState<
    LinghaoPassportV4PublicProfile | null | undefined
  >(undefined);
  useEffect(() => {
    let active = true;
    void readLinghaoPassportV4PublicEntryProfile().then((next) => {
      if (active) setProfile(next);
    });
    return () => {
      active = false;
    };
  }, []);
  if (profile === undefined) {
    // Pending capability never exposes the legacy phone/AIUser form, so there
    // is no ordinary-login fallback flash.
    return (
      <p className="text-[12px] text-clay-600" data-passport-v4-pending="true">
        正在检查登录方式…
      </p>
    );
  }
  if (profile === null) return children;
  return (
    <PassportStartButton
      profile={profile}
      returnPath={returnPath}
      onAuthenticated={onAuthenticated}
    />
  );
}
