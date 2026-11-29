// ──────────────────────────────────────────────────────────────────────
//  Shared local-model plumbing (browser side).
//
//  A deployment can expose an already-configured model backend through a
//  small set of SAME-ORIGIN proxy routes:
//
//    GET  /api/local-models/capabilities
//    POST /api/local-models/text
//    POST /api/local-models/vision
//    POST /api/local-models/image
//    POST /api/local-models/speech
//
//  The browser must only talk to those fixed endpoints. There is no real API
//  key in the browser: every shared config carries the public, non-secret
//  marker "local-workspace". A config is treated as shared ONLY when all three
//  of these hold:
//
//    1. parsed URL origin === window.location.origin (exact same-origin)
//    2. parsed URL href === origin + the role's EXACT fixed path
//       (no trailing slash, no extra path segments, no query, no hash,
//        no userinfo)
//    3. apiKey === LOCAL_SHARED_API_KEY exactly
//
//  Anything else (foreign host with the same path, a lookalike path, a
//  rewritten URL, a different marker) is a normal BYOK config and must keep
//  the existing personal-provider behavior.
//
//  This module intentionally has no runtime dependency on other project
//  modules so it stays cheap to import from every adapter and easy to test.
// ──────────────────────────────────────────────────────────────────────

import type {
  ProviderConfig,
  TtsConfig,
} from "@infiplot/types";

export const LOCAL_SHARED_API_KEY = "local-workspace" as const;

export type LocalModelRole = "text" | "image" | "vision" | "speech";

/** Fixed endpoint paths. These are proxies, not OpenAI base URLs: callers
 *  must never append `/chat/completions` or `/images/generations` to them. */
export const LOCAL_MODEL_PATHS: Readonly<Record<LocalModelRole, string>> = {
  text: "/api/local-models/text",
  image: "/api/local-models/image",
  vision: "/api/local-models/vision",
  speech: "/api/local-models/speech",
};

export const LOCAL_MODEL_CAPABILITIES_PATH = "/api/local-models/capabilities";

export type LocalModelRoleCapability = {
  /** Non-empty model name reported by the backend. Never fabricated. */
  model: string;
};

export type LocalModelCapabilities = {
  enabled: boolean;
  /** Only roles actually present in the backend response. */
  roles: Partial<Record<LocalModelRole, LocalModelRoleCapability>>;
};

function disabledCapabilities(): LocalModelCapabilities {
  return { enabled: false, roles: {} };
}

// ── Detection helpers ─────────────────────────────────────────────────

function normalizeOrigin(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Resolve an origin from an explicit test override or the browser. Returns
 *  null outside the browser (or when an override is not a bare origin). */
export function resolveLocalModelOrigin(origin?: string | null): string | null {
  if (typeof origin === "string") return normalizeOrigin(origin);
  if (typeof window !== "undefined" && typeof window.location?.origin === "string") {
    return normalizeOrigin(window.location.origin);
  }
  return null;
}

/** Build the exact fixed endpoint for a role. Never derives it from mutable
 *  config; the expected same-origin location is the source of truth. */
export function localSharedEndpoint(
  role: LocalModelRole,
  origin?: string | null,
): string | null {
  const resolvedOrigin = resolveLocalModelOrigin(origin);
  if (!resolvedOrigin) return null;
  return `${resolvedOrigin}${LOCAL_MODEL_PATHS[role]}`;
}

type MarkedConfigLike = {
  baseUrl?: unknown;
  apiKey?: unknown;
};

/**
 * Strong shared-config detector: exact same-origin + exact fixed path +
 * non-secret marker. Foreign hosts, lookalike paths, trailing slashes,
 * queries, hashes, userinfo and marker mismatches all return false.
 */
export function isLocalSharedConfig(
  config: MarkedConfigLike | null | undefined,
  role: LocalModelRole,
  origin?: string | null,
): boolean {
  if (!config) return false;
  if (config.apiKey !== LOCAL_SHARED_API_KEY) return false;
  if (typeof config.baseUrl !== "string") return false;
  if (config.baseUrl.length === 0 || config.baseUrl !== config.baseUrl.trim()) {
    return false;
  }

  const expectedOrigin = resolveLocalModelOrigin(origin);
  if (!expectedOrigin) return false;

  let parsed: URL;
  try {
    parsed = new URL(config.baseUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.origin !== expectedOrigin) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.pathname !== LOCAL_MODEL_PATHS[role]) return false;
  if (parsed.search !== "" || parsed.hash !== "") return false;

  // Final exact-string check — this also rejects `#`, `?`, encoded slashes
  // and any other URL shape that still happens to parse to the same pathname.
  return parsed.href === `${expectedOrigin}${LOCAL_MODEL_PATHS[role]}`;
}

export function isLocalSharedProviderConfig(
  config: ProviderConfig | null | undefined,
  role: Exclude<LocalModelRole, "speech">,
  origin?: string | null,
): boolean {
  return isLocalSharedConfig(config, role, origin);
}

/** TtsConfig detection — the speech endpoint uses the same marker rule. */
export function isLocalSharedTtsConfig(
  config: Pick<TtsConfig, "baseUrl" | "apiKey"> | null | undefined,
  origin?: string | null,
): boolean {
  return isLocalSharedConfig(config, "speech", origin);
}

/** Construct the canonical shared ProviderConfig for a role. The marker is a
 *  public constant, never a credential. */
export function buildLocalSharedProviderConfig(
  role: Exclude<LocalModelRole, "speech">,
  model: string,
  origin?: string | null,
): ProviderConfig | null {
  const baseUrl = localSharedEndpoint(role, origin);
  if (!baseUrl || !model.trim()) return null;
  return {
    baseUrl,
    apiKey: LOCAL_SHARED_API_KEY,
    model: model.trim(),
    // Preferred protocol: the proxy speaks OpenAI chat-completions, and this
    // keeps us from having to expand every ProviderProtocol Record union.
    provider: "openai_compatible",
  };
}

export function buildLocalSharedTtsConfig(
  model: string,
  origin?: string | null,
): TtsConfig | null {
  const baseUrl = localSharedEndpoint("speech", origin);
  if (!baseUrl || !model.trim()) return null;
  return {
    baseUrl,
    apiKey: LOCAL_SHARED_API_KEY,
    speechModel: model.trim(),
    provider: "local_shared",
  };
}

// ── Capability parsing ────────────────────────────────────────────────

function parseRoleCapability(raw: unknown): LocalModelRoleCapability | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if ((raw as { available?: unknown }).available === false) return null;
  const model = (raw as { model?: unknown }).model;
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  return { model: trimmed };
}

/**
 * Parse the capabilities payload defensively. Missing roles stay missing;
 * malformed roles are omitted rather than fabricated. `enabled:true` with a
 * malformed/missing roles object is still enabled but exposes no roles.
 */
export function parseLocalModelCapabilities(raw: unknown): LocalModelCapabilities {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return disabledCapabilities();
  }
  if ((raw as { enabled?: unknown }).enabled !== true) {
    return disabledCapabilities();
  }

  const rolesRaw = (raw as { roles?: unknown }).roles;
  const roles: Partial<Record<LocalModelRole, LocalModelRoleCapability>> = {};
  if (rolesRaw && typeof rolesRaw === "object" && !Array.isArray(rolesRaw)) {
    for (const role of Object.keys(LOCAL_MODEL_PATHS) as LocalModelRole[]) {
      const parsed = parseRoleCapability(
        (rolesRaw as Record<string, unknown>)[role],
      );
      if (parsed) roles[role] = parsed;
    }
  }
  return { enabled: true, roles };
}

// ── Capabilities fetch: timeout + in-flight dedupe, no permanent failure ──

type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type CapabilityFetchOptions = {
  /** Test/SSR override. Defaults to window.location.origin. */
  origin?: string | null;
  /** Test injection; defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Bounded metadata timeout. */
  timeoutMs?: number;
  /** Bypass the short-lived success cache (never used to cache failures). */
  forceRefresh?: boolean;
  /** Test clock injection. */
  now?: () => number;
};

const CAPABILITY_TTL_MS = 30_000;
const DEFAULT_CAPABILITY_TIMEOUT_MS = 15_000;

const capabilityCache = new Map<
  string,
  { at: number; value: LocalModelCapabilities }
>();
const capabilityInFlight = new Map<string, Promise<LocalModelCapabilities>>();

/** Test hook: clear the module-level capability cache/dedupe maps. */
export function resetLocalModelCapabilitiesCache(): void {
  capabilityCache.clear();
  capabilityInFlight.clear();
}

function defaultFetch(): FetchLike | null {
  return typeof fetch === "function" ? fetch.bind(globalThis) : null;
}

/**
 * Fetch shared capabilities. Same-origin credentials, bounded timeout and
 * in-flight dedupe. Failures and timeouts are returned as disabled AND are
 * never cached, so a transient backend failure can recover on the next call.
 */
export async function fetchLocalModelCapabilities(
  options: CapabilityFetchOptions = {},
): Promise<LocalModelCapabilities> {
  const origin = resolveLocalModelOrigin(options.origin);
  if (!origin) return disabledCapabilities();

  const now = options.now ?? Date.now;
  const cacheKey = origin;
  const cached = capabilityCache.get(cacheKey);
  if (
    cached &&
    !options.forceRefresh &&
    now() - cached.at < CAPABILITY_TTL_MS
  ) {
    return cached.value;
  }

  const inFlight = capabilityInFlight.get(cacheKey);
  if (inFlight && !options.forceRefresh) return inFlight;

  const fetchImpl = options.fetchImpl ?? defaultFetch();
  if (!fetchImpl) return disabledCapabilities();

  const timeoutMs = options.timeoutMs ?? DEFAULT_CAPABILITY_TIMEOUT_MS;
  const endpoint = `${origin}${LOCAL_MODEL_CAPABILITIES_PATH}`;

  const request = (async (): Promise<LocalModelCapabilities> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await new Promise<Response>((resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("local-model capabilities timed out"));
        }, timeoutMs);
        fetchImpl(endpoint, {
          method: "GET",
          credentials: "same-origin",
          mode: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        }).then(resolve, reject);
      });

      if (!response.ok) return disabledCapabilities();
      const raw = await response.json().catch(() => null);
      const parsed = parseLocalModelCapabilities(raw);
      capabilityCache.set(cacheKey, { at: now(), value: parsed });
      return parsed;
    } catch {
      // Deliberately do NOT cache failures/timeouts. A later call retries.
      return disabledCapabilities();
    } finally {
      if (timer) clearTimeout(timer);
      capabilityInFlight.delete(cacheKey);
    }
  })();

  capabilityInFlight.set(cacheKey, request);
  return request;
}

// ── Async fallback config resolution (only when no personal config) ────

function roleConfig(
  capabilities: LocalModelCapabilities,
  role: LocalModelRole,
  origin?: string | null,
): ProviderConfig | null {
  if (!capabilities.enabled) return null;
  const capability = capabilities.roles[role];
  if (!capability) return null;
  if (role === "speech") return null;
  return buildLocalSharedProviderConfig(role, capability.model, origin);
}

/** Resolve a single shared role config (text/image/vision). Missing role →
 *  null; no synthetic model name is ever created. */
export async function resolveSharedProviderConfig(
  role: Exclude<LocalModelRole, "speech">,
  options: CapabilityFetchOptions = {},
): Promise<ProviderConfig | null> {
  if (readLocalModelSource() === "personal") return null;
  const capabilities = await fetchLocalModelCapabilities(options);
  return roleConfig(capabilities, role, options.origin);
}

export async function resolveSharedTextConfig(
  options: CapabilityFetchOptions = {},
): Promise<ProviderConfig | null> {
  return resolveSharedProviderConfig("text", options);
}

export async function resolveSharedVisionConfig(
  options: CapabilityFetchOptions = {},
): Promise<ProviderConfig | null> {
  return resolveSharedProviderConfig("vision", options);
}

export async function resolveSharedImageConfig(
  options: CapabilityFetchOptions = {},
): Promise<ProviderConfig | null> {
  return resolveSharedProviderConfig("image", options);
}

/** Resolve a same-origin shared TTS config for the speech role. */
export async function resolveSharedTtsConfig(
  options: CapabilityFetchOptions = {},
): Promise<TtsConfig | null> {
  if (readLocalModelSource() === "personal") return null;
  const capabilities = await fetchLocalModelCapabilities(options);
  if (!capabilities.enabled) return null;
  const speech = capabilities.roles.speech;
  if (!speech) return null;
  return buildLocalSharedTtsConfig(speech.model, options.origin);
}

/**
 * Full browser EngineConfig backed by the shared proxies. Text and image are
 * required (without them a story cannot start); the vision role is optional
 * and, when absent, reuses the text config shape only as an internal
 * placeholder — callers that actually perform vision must resolve the role
 * first (see resolveSharedVisionConfig). No model name is fabricated.
 */
export async function resolveSharedEngineConfig(
  options: CapabilityFetchOptions = {},
): Promise<import("@infiplot/types").EngineConfig | null> {
  if (readLocalModelSource() === "personal") return null;
  const capabilities = await fetchLocalModelCapabilities(options);
  if (!capabilities.enabled) return null;
  const text = roleConfig(capabilities, "text", options.origin);
  const image = roleConfig(capabilities, "image", options.origin);
  if (!text || !image) return null;
  const vision = roleConfig(capabilities, "vision", options.origin) ?? text;
  const tts = await resolveSharedTtsConfig(options);
  return {
    text,
    image,
    vision,
    tts: tts ?? undefined,
    mockImage: false,
  };
}

/** Personal configuration always wins, including an incomplete personal
 *  config (whose resolver throws before this helper is reached). */
export function preferPersonalConfiguration<T>(
  personal: T | null | undefined,
  shared: T | null,
): T | null {
  if (personal !== null && personal !== undefined) return personal;
  return shared;
}

export type LocalModelSource = "auto" | "shared" | "personal";
const MODEL_SOURCE_KEY = "infiplot:model-source";

export function readLocalModelSource(): LocalModelSource {
  try {
    const value = window.localStorage.getItem(MODEL_SOURCE_KEY);
    return value === "shared" || value === "personal" ? value : "auto";
  } catch {
    return "auto";
  }
}

export function writeLocalModelSource(value: LocalModelSource): void {
  window.localStorage.setItem(MODEL_SOURCE_KEY, value);
}

export function preferSharedLocalModels(): boolean {
  return readLocalModelSource() === "shared";
}

// ── OpenAI SDK fetch bridge for fixed chat/vision endpoints ───────────

function stripCredentialHeaders(headers: Headers): void {
  headers.delete("authorization");
  headers.delete("api-key");
  headers.delete("x-api-key");
}

/**
 * Build a custom fetch for the OpenAI SDK so a shared config's SDK-generated
 * URL (`<fixed>/chat/completions`) is mapped back to the exact fixed endpoint.
 * Real credentials are stripped; same-origin credentials are used; the
 * incoming AbortSignal and body are preserved (SSE stays streaming).
 */
export function createLocalSharedChatFetch(
  config: ProviderConfig,
  role: "text" | "vision",
  origin?: string | null,
): FetchLike | undefined {
  if (!isLocalSharedConfig(config, role, origin)) return undefined;

  return async (_input, init) => {
    const endpoint = localSharedEndpoint(role, origin);
    if (!endpoint) {
      throw new Error("Shared local model endpoint is unavailable.");
    }
    const fetchImpl = defaultFetch();
    if (!fetchImpl) throw new Error("fetch is unavailable.");

    const headers = new Headers(init?.headers);
    stripCredentialHeaders(headers);

    return fetchImpl(endpoint, {
      ...init,
      headers,
      credentials: "same-origin",
      mode: "same-origin",
    });
  };
}
