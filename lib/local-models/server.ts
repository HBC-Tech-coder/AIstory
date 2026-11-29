import "server-only";

import { randomBytes, randomUUID as nodeRandomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { EngineConfig, ProviderConfig } from "@infiplot/types";
import { bindRuntimeTransport } from "@/lib/ai-client/runtimeTransport";
import { safeUpstreamCause } from "./upstreamDiagnostics";
import { arkDnsRecoveryFetch } from "./arkDnsRecovery";
import {
  isLoopbackReadRequest,
  isTrustedLoopbackMutationRequest,
} from "@/lib/security/localMutation";

/**
 * Server-only local model proxy.
 *
 * The browser homepage talks to this route; the actual provider credentials,
 * database row ids, base URLs and signed media URLs never leave this module.
 * The only thing the browser may influence is the conversation payload and,
 * for a few explicitly fixed operations, the media prompt/voice/reference list.
 *
 * Keep this file free of module-level database or filesystem side effects: the
 * database is opened per request and closed in a finally block.
 */

export type LocalModelRole = "text" | "vision" | "image" | "speech";

export type LocalModelsConfig = {
  version: 1;
  enabled: true;
  roles: Partial<Record<LocalModelRole, { configId: number; model: string }>>;
};

type PinnedRole = { configId: number; model: string };

type DatabaseRow = {
  id?: unknown;
  service_type?: unknown;
  provider?: unknown;
  base_url?: unknown;
  api_key?: unknown;
  model?: unknown;
  is_active?: unknown;
  deleted_at?: unknown;
};

type DatabaseStatement = {
  get(...params: unknown[]): unknown;
};

type DatabaseLike = {
  prepare(sql: string): DatabaseStatement;
  close(): void;
};

type PreparedRow = {
  configId: number;
  model: string;
  provider: string;
  baseUrl: string;
  origin: string;
  apiKey: string;
};

type VendorServices = {
  generate: (args: Record<string, unknown>) => Promise<unknown>;
  assets: {
    readBytes(owner: string, id: string): { buffer?: Buffer } | null;
  };
  catalog: unknown;
};

export type LocalModelsDeps = {
  configPath?: string;
  databasePath?: string;
  vendorRoot?: string;
  timeoutMs?: number;
  readConfig?: () => unknown | Promise<unknown>;
  openDatabase?: (databasePath: string) => DatabaseLike | Promise<DatabaseLike>;
  fetchImpl?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  downloadMedia?: (args: {
    url: string;
    maxBytes: number;
    timeoutMs: number;
  }) => Promise<Buffer>;
  loadServices?: (context: {
    databasePath: string;
    cfg: Record<string, unknown>;
  }) => VendorServices | Promise<VendorServices>;
  randomUUID?: () => string;
};

const ROLES: readonly LocalModelRole[] = ["text", "vision", "image", "speech"];
const REQUIRED_ROLES: readonly LocalModelRole[] = ["text", "image", "vision"];

const MODEL_ALLOWLIST: Readonly<Record<LocalModelRole, readonly string[]>> = {
  text: [
    "deepseek-v4-flash-ga-260731",
    "qwen-plus",
    "qwen3.6-plus",
    "qwen-flash",
    "doubao-seed-2-1-lite-260915",
    "doubao-seed-2-0-lite-260215",
  ],
  vision: [
    "doubao-seed-2-1-lite-260915",
    "doubao-seed-2-0-lite-260215",
    "qwen3.8-omni-flash",
    "qwen3-omni-flash",
  ],
  image: [
    "doubao-seedream-5-0-flash-260915",
    "doubao-seedream-5-0-pro-260628",
  ],
  speech: ["speech-02-hd", "speech-02-turbo"],
};

const ARK_ORIGIN = "https://ark.cn-beijing.volces.com";
const ARK_API_PATH = "/api/v3";
const DASHSCOPE_ORIGIN = "https://dashscope.aliyuncs.com";
const DASHSCOPE_API_PATH = "/compatible-mode/v1";
const MINIMAX_ORIGINS = new Set([
  "https://api.minimaxi.com",
  "https://api-bj.minimaxi.com",
  "https://api.minimax.chat",
]);
const MINIMAX_API_PATH = "/v1";

const ARK_PROVIDERS = new Set(["ark", "volces", "volcengine", "volc", "doubao"]);
const DASHSCOPE_PROVIDERS = new Set([
  "dashscope",
  "bailian",
  "aliyun",
  "alibaba",
  "qwen",
]);
const MINIMAX_PROVIDERS = new Set(["minimax"]);

const ROLE_SERVICE_TYPES: Readonly<Record<LocalModelRole, readonly string[]>> = {
  text: ["text"],
  vision: ["text", "vision"],
  image: ["image"],
  speech: ["tts", "speech"],
};

const SPEECH_VOICES = new Set([
  "Chinese (Mandarin)_Gentleman",
  "Chinese (Mandarin)_Warm_Girl",
  "Chinese (Mandarin)_News_Anchor",
]);
const DEFAULT_SPEECH_VOICE = "Chinese (Mandarin)_News_Anchor";

const DEFAULT_TIMEOUT_MS = 180_000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const CHAT_LIMIT_BYTES = { text: 1024 * 1024, vision: 4 * 1024 * 1024 } as const;
const IMAGE_REQUEST_LIMIT_BYTES = 36 * 1024 * 1024;
const IMAGE_UPSTREAM_LIMIT_BYTES = 2 * 1024 * 1024;
const IMAGE_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 90_000;
const REFERENCE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const MAX_REFERENCE_IMAGES = 4;
const MAX_MESSAGES = 100;
const MAX_SPEECH_CHARS = 2000;

const PUBLIC_MESSAGES: Readonly<Record<number, string>> = {
  400: "请求无效。",
  403: "请从本机工作台或已验证的局域网入口访问。",
  404: "没有此操作。",
  405: "不支持此请求方法。",
  413: "请求内容过大。",
  415: "请求必须为 JSON。",
  500: "请求无法完成。",
  502: "上游模型服务暂不可用。",
  503: "本地模型服务暂不可用。",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function charLength(value: string): number {
  return Array.from(value).length;
}

function publicMessage(status: number): string {
  return PUBLIC_MESSAGES[status] || PUBLIC_MESSAGES[500]!;
}

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
} as const;

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...NO_STORE_HEADERS,
      ...extraHeaders,
    },
  });
}

function failure(status: number, code: string): Response {
  return jsonResponse(
    { ok: false, code, error: publicMessage(status) },
    status,
  );
}

function successResponse(body: unknown, status = 200): Response {
  return jsonResponse(body, status);
}

export class LocalModelsHttpError extends Error {
  readonly status: number;

  readonly code: string;

  constructor(status: number, code: string, message = publicMessage(status), cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "LocalModelsHttpError";
    this.status = status;
    this.code = code;
  }
}

function invalid(code = "invalid_request"): never {
  throw new LocalModelsHttpError(400, code);
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function isUnknownConfigKey(key: string): boolean {
  return key !== "version" && key !== "enabled" && key !== "roles";
}

function isUnknownRoleKey(key: string): boolean {
  return !(ROLES as readonly string[]).includes(key);
}

/**
 * Strict config projection. Anything other than exactly
 * `{version:1,enabled:true,roles:{<known role>:{configId,model}}}` is treated as
 * disabled. Unknown roles and unknown fields fail closed.
 */
export function normalizeLocalModelsConfig(value: unknown): LocalModelsConfig | null {
  if (!isPlainObject(value)) return null;
  if (value.version !== 1 || value.enabled !== true) return null;
  if (Object.keys(value).some(isUnknownConfigKey)) return null;
  const rawRoles = value.roles;
  if (!isPlainObject(rawRoles)) return null;

  const roles: Partial<Record<LocalModelRole, PinnedRole>> = {};
  for (const [roleKey, rawRole] of Object.entries(rawRoles)) {
    if (isUnknownRoleKey(roleKey)) return null;
    const role = roleKey as LocalModelRole;
    if (!isPlainObject(rawRole)) return null;
    const keys = Object.keys(rawRole);
    if (
      keys.length !== 2 ||
      keys.some((key) => key !== "configId" && key !== "model")
    ) {
      return null;
    }
    const configId = rawRole.configId;
    if (typeof configId !== "number" || !Number.isSafeInteger(configId) || configId <= 0) {
      return null;
    }
    const rawModel = rawRole.model;
    if (typeof rawModel !== "string") return null;
    const model = rawModel.trim();
    if (
      model.length === 0 ||
      model.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(model) ||
      !MODEL_ALLOWLIST[role].includes(model)
    ) {
      return null;
    }
    roles[role] = { configId, model };
  }

  return { version: 1, enabled: true, roles };
}

function defaultConfigPath(deps: LocalModelsDeps): string {
  return deps.configPath ?? path.join(process.cwd(), ".aistory-local-models.json");
}

async function loadConfig(deps: LocalModelsDeps): Promise<LocalModelsConfig | null> {
  try {
    const raw = deps.readConfig
      ? await deps.readConfig()
      : JSON.parse(await fsp.readFile(defaultConfigPath(deps), "utf8"));
    return normalizeLocalModelsConfig(raw);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Provider/origin validation
// ---------------------------------------------------------------------------

function normalizedProvider(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function normalizedPathname(url: URL): string {
  const stripped = url.pathname.replace(/\/+$/, "");
  return stripped || "/";
}

function safeProviderBase(
  role: LocalModelRole,
  providerValue: unknown,
  baseValue: unknown,
): { provider: string; origin: string; baseUrl: string } | null {
  if (typeof baseValue !== "string" || baseValue.trim().length === 0) return null;
  let url: URL;
  try {
    url = new URL(baseValue.trim());
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port !== "" && url.port !== "443")
  ) {
    return null;
  }
  const provider = normalizedProvider(providerValue);
  const pathname = normalizedPathname(url);

  if (role === "text" || role === "vision") {
    if (
      ARK_PROVIDERS.has(provider) &&
      url.origin === ARK_ORIGIN &&
      pathname === ARK_API_PATH
    ) {
      return { provider, origin: url.origin, baseUrl: url.origin + ARK_API_PATH };
    }
    if (
      DASHSCOPE_PROVIDERS.has(provider) &&
      url.origin === DASHSCOPE_ORIGIN &&
      pathname === DASHSCOPE_API_PATH
    ) {
      return {
        provider,
        origin: url.origin,
        baseUrl: url.origin + DASHSCOPE_API_PATH,
      };
    }
    return null;
  }

  if (role === "image") {
    if (
      ARK_PROVIDERS.has(provider) &&
      url.origin === ARK_ORIGIN &&
      pathname === ARK_API_PATH
    ) {
      return { provider, origin: url.origin, baseUrl: url.origin + ARK_API_PATH };
    }
    return null;
  }

  if (
    MINIMAX_PROVIDERS.has(provider) &&
    MINIMAX_ORIGINS.has(url.origin) &&
    pathname === MINIMAX_API_PATH
  ) {
    return { provider, origin: url.origin, baseUrl: url.origin + MINIMAX_API_PATH };
  }
  return null;
}

function rowServiceTypeAllowed(role: LocalModelRole, row: DatabaseRow): boolean {
  if (typeof row.service_type !== "string") return false;
  return ROLE_SERVICE_TYPES[role].includes(row.service_type.trim().toLowerCase());
}

function prepareConfiguredRole(
  role: LocalModelRole,
  pin: PinnedRole,
  rawRow: unknown,
): PreparedRow | null {
  if (!isPlainObject(rawRow)) return null;
  const row = rawRow as DatabaseRow;
  if (Number(row.id) !== pin.configId) return null;
  if (Number(row.is_active) !== 1) return null;
  if (row.deleted_at !== null && row.deleted_at !== undefined) return null;
  if (!rowServiceTypeAllowed(role, row)) return null;
  if (typeof row.api_key !== "string" || row.api_key.trim().length === 0) return null;
  const base = safeProviderBase(role, row.provider, row.base_url);
  if (!base) return null;
  return {
    configId: pin.configId,
    model: pin.model,
    provider: base.provider,
    baseUrl: base.baseUrl,
    origin: base.origin,
    apiKey: row.api_key.trim(),
  };
}

// ---------------------------------------------------------------------------
// Database (opened per request, readonly, closed in finally)
// ---------------------------------------------------------------------------

function defaultDatabasePath(deps: LocalModelsDeps): string {
  return (
    deps.databasePath ??
    path.join(
      process.cwd(),
      "vendor",
      "localminidrama",
      "backend-node",
      "data",
      "drama_generator.db",
    )
  );
}

function defaultVendorRoot(deps: LocalModelsDeps): string {
  return (
    deps.vendorRoot ??
    path.join(process.cwd(), "vendor", "localminidrama", "backend-node")
  );
}

function vendorRequire(deps: LocalModelsDeps) {
  // Keep the donor's native SQLite binding outside the Next bundle. Webpack
  // rewrites a static createRequire call with a dynamic base into a context
  // module rather than a Node require function.
  const nodeModule = process.getBuiltinModule("module");
  return nodeModule.createRequire(path.join(defaultVendorRoot(deps), "package.json"));
}

async function openDatabase(deps: LocalModelsDeps): Promise<DatabaseLike> {
  const databasePath = defaultDatabasePath(deps);
  if (deps.openDatabase) return deps.openDatabase(databasePath);
  const requireFromVendor = vendorRequire(deps);
  const BetterSqlite3 = requireFromVendor("better-sqlite3") as new (
    filename: string,
    options: { readonly: true; fileMustExist: true },
  ) => DatabaseLike;
  return new BetterSqlite3(databasePath, { readonly: true, fileMustExist: true });
}

const ROW_SQL =
  "SELECT id, service_type, provider, base_url, api_key, model, is_active, deleted_at " +
  "FROM ai_service_configs WHERE id = ?";

function readConfiguredRows(
  db: DatabaseLike,
  roles: readonly LocalModelRole[],
  config: LocalModelsConfig,
): Partial<Record<LocalModelRole, unknown>> {
  const statement = db.prepare(ROW_SQL);
  const rows: Partial<Record<LocalModelRole, unknown>> = {};
  for (const role of roles) {
    const pin = config.roles[role];
    if (!pin) continue;
    rows[role] = statement.get(pin.configId);
  }
  return rows;
}

async function withDatabase<T>(
  deps: LocalModelsDeps,
  fn: (db: DatabaseLike) => Promise<T> | T,
): Promise<T> {
  const db = await openDatabase(deps);
  try {
    return await fn(db);
  } finally {
    try {
      db.close();
    } catch {
      // A close failure must not mask the response.
    }
  }
}

async function resolveRole(
  deps: LocalModelsDeps,
  config: LocalModelsConfig,
  role: LocalModelRole,
): Promise<PreparedRow | null> {
  const pin = config.roles[role];
  if (!pin) return null;
  try {
    return await withDatabase(deps, (db) => {
      const rows = readConfiguredRows(db, [role], config);
      return prepareConfiguredRole(role, pin, rows[role]);
    });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Vendor services (dynamic runtime require only)
// ---------------------------------------------------------------------------

async function defaultLoadVendorServices(
  deps: LocalModelsDeps,
  context: { databasePath: string; cfg: Record<string, unknown> },
): Promise<VendorServices> {
  const vendorRoot = defaultVendorRoot(deps);
  const requireFromVendor = vendorRequire(deps);
  const assetsModule = requireFromVendor(
    path.join(vendorRoot, "src", "services", "mediaToolsAssets.js"),
  ) as {
    createMediaToolsAssets(options: {
      cfg: Record<string, unknown>;
    }): VendorServices["assets"];
  };
  const generationModule = requireFromVendor(
    path.join(vendorRoot, "src", "services", "mediaToolsGeneration.js"),
  ) as { generate: VendorServices["generate"] };
  const catalogModule = requireFromVendor(
    path.join(vendorRoot, "src", "services", "mediaToolsCatalog.js"),
  ) as unknown;
  const assets = assetsModule.createMediaToolsAssets({ cfg: context.cfg });
  return {
    generate: generationModule.generate,
    assets,
    catalog: catalogModule,
  };
}

async function defaultDownloadProviderMedia(
  deps: LocalModelsDeps,
  args: { url: string; maxBytes: number; timeoutMs: number },
): Promise<Buffer> {
  const vendorRoot = defaultVendorRoot(deps);
  const requireFromVendor = vendorRequire(deps);
  const downloadModule = requireFromVendor(
    path.join(vendorRoot, "src", "services", "mediaToolsDownload.js"),
  ) as {
    downloadProviderMedia(params: {
      url: string;
      maxBytes: number;
      timeoutMs: number;
    }): Promise<Buffer>;
  };
  return downloadModule.downloadProviderMedia(args);
}

// ---------------------------------------------------------------------------
// Request bodies and validation
// ---------------------------------------------------------------------------

async function boundedRequestBody(request: Request, limit: number): Promise<Buffer> {
  const declared = request.headers.get("content-length");
  if (
    declared !== null &&
    (!/^\d+$/.test(declared) || Number(declared) > limit)
  ) {
    throw new LocalModelsHttpError(413, "body_too_large");
  }
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      total += item.value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel failure
        }
        throw new LocalModelsHttpError(413, "body_too_large");
      }
      chunks.push(item.value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return Buffer.concat(chunks, total);
}

async function parseJsonBody(request: Request, limit: number): Promise<unknown> {
  const contentType = request.headers.get("content-type") || "";
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw new LocalModelsHttpError(415, "invalid_content_type");
  }
  const bytes = await boundedRequestBody(request, limit);
  if (bytes.length === 0) invalid("invalid_json");
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw invalid("invalid_json");
  }
}

function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".").map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true;
  }
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (host.includes(":")) {
    const unwrapped = host.replace(/^\[/, "").replace(/\]$/, "");
    if (
      unwrapped === "::1" ||
      unwrapped === "::" ||
      unwrapped.startsWith("fe80:") ||
      unwrapped.startsWith("fc") ||
      unwrapped.startsWith("fd")
    ) {
      return true;
    }
    if (unwrapped.startsWith("::ffff:")) {
      return isPrivateIpv4(unwrapped.slice("::ffff:".length));
    }
    return false;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return isPrivateIpv4(host);
  return false;
}

/**
 * Validate an HTTPS image reference the server will forward to a provider. The
 * server never fetches these references itself; this only rejects localhost,
 * link-local/private literals and non-HTTPS URLs.
 */
export function isSafePublicHttpsImageUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port !== "" && url.port !== "443") return false;
  if (isPrivateHostname(url.hostname)) return false;
  return true;
}

const IMAGE_DATA_URL_RE =
  /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

function parseImageReference(
  value: unknown,
  maxBytes: number,
): { url: string } | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (/^data:/i.test(value)) {
    const match = IMAGE_DATA_URL_RE.exec(value);
    if (!match) return null;
    const payload = match[2]!.replace(/\s/g, "");
    if (!payload || payload.length % 4 !== 0) return null;
    let buffer: Buffer;
    try {
      buffer = Buffer.from(payload, "base64");
    } catch {
      return null;
    }
    if (buffer.length === 0 || buffer.length > maxBytes) return null;
    return { url: `data:${match[1]!.toLowerCase()};base64,${payload}` };
  }
  if (!isSafePublicHttpsImageUrl(value)) return null;
  return { url: value };
}

type NormalizedChatMessage = {
  role: "system" | "user" | "assistant";
  content:
    | string
    | Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string; detail?: string } }
      >;
};

type NormalizedChatRequest = {
  model: string;
  messages: NormalizedChatMessage[];
  stream: boolean;
  temperature?: number;
  max_tokens?: number;
  response_format?: { type: "json_object" };
};

const CHAT_TOP_LEVEL_KEYS = new Set([
  "model",
  "messages",
  "stream",
  "temperature",
  "max_tokens",
  "response_format",
  "stream_options",
]);

function validateChatMessage(
  role: LocalModelRole,
  rawMessage: unknown,
): NormalizedChatMessage {
  if (!isPlainObject(rawMessage)) invalid("invalid_messages");
  const keys = Object.keys(rawMessage);
  if (keys.length !== 2 || keys.some((key) => key !== "role" && key !== "content")) {
    invalid("invalid_messages");
  }
  const messageRole = rawMessage.role;
  if (
    messageRole !== "system" &&
    messageRole !== "user" &&
    messageRole !== "assistant"
  ) {
    invalid("invalid_messages");
  }
  const content = rawMessage.content;
  if (typeof content === "string") {
    return { role: messageRole, content };
  }
  if (!Array.isArray(content) || content.length === 0) {
    invalid("invalid_messages");
  }
  const parts: NormalizedChatMessage["content"] = [];
  for (const rawPart of content) {
    if (!isPlainObject(rawPart)) invalid("invalid_messages");
    if (rawPart.type === "text") {
      if (
        Object.keys(rawPart).length !== 2 ||
        typeof rawPart.text !== "string"
      ) {
        invalid("invalid_messages");
      }
      parts.push({ type: "text", text: rawPart.text });
      continue;
    }
    if (role !== "vision" || rawPart.type !== "image_url") {
      invalid("invalid_messages");
    }
    if (Object.keys(rawPart).length !== 2) invalid("invalid_messages");
    const imageUrl = rawPart.image_url;
    let rawUrl: unknown;
    let detail: unknown;
    if (typeof imageUrl === "string") {
      rawUrl = imageUrl;
    } else if (isPlainObject(imageUrl)) {
      if (
        Object.keys(imageUrl).some((key) => key !== "url" && key !== "detail")
      ) {
        invalid("invalid_messages");
      }
      rawUrl = imageUrl.url;
      detail = imageUrl.detail;
    } else {
      invalid("invalid_messages");
    }
    const reference = parseImageReference(rawUrl, CHAT_LIMIT_BYTES.vision);
    if (!reference) invalid("invalid_image_url");
    if (
      detail !== undefined &&
      detail !== "auto" &&
      detail !== "low" &&
      detail !== "high"
    ) {
      invalid("invalid_messages");
    }
    parts.push({
      type: "image_url",
      image_url: {
        url: reference.url,
        ...(detail === undefined ? {} : { detail: detail as string }),
      },
    });
  }
  return { role: messageRole, content: parts };
}

export function validateChatRequest(
  role: LocalModelRole,
  value: unknown,
  pin: PinnedRole,
): NormalizedChatRequest {
  if (role !== "text" && role !== "vision") invalid("invalid_role");
  if (!isPlainObject(value)) invalid("invalid_json");
  for (const key of Object.keys(value)) {
    if (!CHAT_TOP_LEVEL_KEYS.has(key)) invalid("unsupported_field");
  }
  const rawMessages = value.messages;
  if (
    !Array.isArray(rawMessages) ||
    rawMessages.length === 0 ||
    rawMessages.length > MAX_MESSAGES
  ) {
    invalid("invalid_messages");
  }
  const messages = rawMessages.map((message) => validateChatMessage(role, message));

  if (value.model !== undefined) {
    if (typeof value.model !== "string") invalid("invalid_model");
    if (value.model !== pin.model && value.model !== role) invalid("invalid_model");
  }
  if (value.stream !== undefined && typeof value.stream !== "boolean") {
    invalid("invalid_stream");
  }
  if (value.stream_options !== undefined && (
    value.stream !== true || !isPlainObject(value.stream_options) ||
    Object.keys(value.stream_options).length !== 1 ||
    value.stream_options.include_usage !== true
  )) invalid("invalid_stream_options");
  let temperature: number | undefined;
  if (value.temperature !== undefined) {
    if (
      typeof value.temperature !== "number" ||
      !Number.isFinite(value.temperature) ||
      value.temperature < 0 ||
      value.temperature > 2
    ) {
      invalid("invalid_temperature");
    }
    temperature = value.temperature;
  }
  let maxTokens: number | undefined;
  if (value.max_tokens !== undefined) {
    if (
      typeof value.max_tokens !== "number" ||
      !Number.isInteger(value.max_tokens) ||
      value.max_tokens < 1 ||
      value.max_tokens > 8192
    ) {
      invalid("invalid_max_tokens");
    }
    maxTokens = value.max_tokens;
  }
  let responseFormat: NormalizedChatRequest["response_format"];
  if (value.response_format !== undefined) {
    if (
      !isPlainObject(value.response_format) ||
      value.response_format.type !== "json_object" ||
      Object.keys(value.response_format).length !== 1
    ) {
      invalid("invalid_response_format");
    }
    responseFormat = { type: "json_object" };
  }

  return {
    model: pin.model,
    messages,
    stream: value.stream === true,
    ...(temperature === undefined ? {} : { temperature }),
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
    ...(responseFormat === undefined ? {} : { response_format: responseFormat }),
  };
}

type NormalizedImageRequest = {
  prompt: string;
  orientation: "landscape" | "portrait";
  referenceImages: string[];
};

const IMAGE_TOP_LEVEL_KEYS = new Set([
  "prompt",
  "orientation",
  "referenceImages",
]);

export function validateImageRequest(value: unknown): NormalizedImageRequest {
  if (!isPlainObject(value)) invalid("invalid_json");
  for (const key of Object.keys(value)) {
    if (!IMAGE_TOP_LEVEL_KEYS.has(key)) invalid("unsupported_field");
  }
  if (typeof value.prompt !== "string") invalid("invalid_prompt");
  const prompt = value.prompt.trim();
  if (prompt.length === 0 || charLength(prompt) > 8000) invalid("invalid_prompt");
  const orientation = value.orientation ?? "landscape";
  if (orientation !== "landscape" && orientation !== "portrait") {
    invalid("invalid_orientation");
  }
  const referenceImages: string[] = [];
  if (value.referenceImages !== undefined) {
    if (!Array.isArray(value.referenceImages)) invalid("invalid_reference_images");
    if (value.referenceImages.length > MAX_REFERENCE_IMAGES) {
      invalid("invalid_reference_images");
    }
    for (const rawReference of value.referenceImages) {
      const reference = parseImageReference(rawReference, REFERENCE_IMAGE_MAX_BYTES);
      if (!reference) invalid("invalid_reference_images");
      referenceImages.push(reference.url);
    }
  }
  return { prompt, orientation, referenceImages };
}

type NormalizedSpeechRequest = {
  text: string;
  voiceId: string;
};

const SPEECH_TOP_LEVEL_KEYS = new Set(["text", "voiceId"]);

export function validateSpeechRequest(value: unknown): NormalizedSpeechRequest {
  if (!isPlainObject(value)) invalid("invalid_json");
  for (const key of Object.keys(value)) {
    if (!SPEECH_TOP_LEVEL_KEYS.has(key)) invalid("unsupported_field");
  }
  if (typeof value.text !== "string") invalid("invalid_text");
  if (
    value.text.trim().length === 0 ||
    charLength(value.text) > MAX_SPEECH_CHARS
  ) {
    invalid("invalid_text");
  }
  const voiceId = value.voiceId ?? DEFAULT_SPEECH_VOICE;
  if (typeof voiceId !== "string" || !SPEECH_VOICES.has(voiceId)) {
    invalid("invalid_voice");
  }
  return { text: value.text, voiceId };
}

export function detectImageMime(buffer: Buffer): "image/png" | "image/jpeg" | "image/webp" | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      total += item.value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        throw new LocalModelsHttpError(502, "upstream_response_too_large");
      }
      chunks.push(item.value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

type UpstreamCall = {
  response: Response;
  release(): void;
};

async function fetchWithTimeout(
  deps: LocalModelsDeps,
  request: Request,
  url: string,
  init: RequestInit,
): Promise<UpstreamCall> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (typeof (timeout as { unref?: () => void }).unref === "function") {
    (timeout as { unref?: () => void }).unref!();
  }
  const abortFromClient = () => controller.abort();
  if (request.signal.aborted) controller.abort();
  else request.signal.addEventListener("abort", abortFromClient, { once: true });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timeout);
    request.signal.removeEventListener("abort", abortFromClient);
  };
  try {
    const fetchImpl =
      deps.fetchImpl ?? arkDnsRecoveryFetch;
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    return { response, release };
  } catch (error) {
    release();
    throw error;
  }
}

function safeChatEndpoint(baseUrl: string): string {
  return `${baseUrl}/chat/completions`;
}

function safeImageEndpoint(baseUrl: string): string {
  return `${baseUrl}/images/generations`;
}

function safeContentType(value: string | null): string {
  if (value && /^text\/event-stream(?:\s*;|$)/i.test(value)) {
    return "text/event-stream; charset=utf-8";
  }
  return "application/json; charset=utf-8";
}

async function handleChat(
  deps: LocalModelsDeps,
  request: Request,
  config: LocalModelsConfig,
  role: "text" | "vision",
): Promise<Response> {
  const pin = config.roles[role];
  if (!pin) throw new LocalModelsHttpError(503, "role_unavailable");
  const rawBody = await parseJsonBody(request, CHAT_LIMIT_BYTES[role]);
  const normalized = validateChatRequest(role, rawBody, pin);
  const prepared = await resolveRole(deps, config, role);
  if (!prepared) throw new LocalModelsHttpError(503, "role_unavailable");

  const upstreamBody: Record<string, unknown> = {
    model: prepared.model,
    messages: normalized.messages,
    stream: normalized.stream,
    ...(normalized.stream ? { stream_options: { include_usage: true } } : {}),
    ...(normalized.temperature === undefined
      ? {}
      : { temperature: normalized.temperature }),
    ...(normalized.max_tokens === undefined
      ? {}
      : { max_tokens: normalized.max_tokens }),
    ...(normalized.response_format === undefined
      ? {}
      : { response_format: normalized.response_format }),
  };
  // Ark supports disabling thinking. Do not send Ark-specific flags to other
  // OpenAI-compatible providers.
  if (prepared.origin === ARK_ORIGIN) {
    upstreamBody.thinking = { type: "disabled" };
  }

  let call: UpstreamCall;
  try {
    call = await fetchWithTimeout(deps, request, safeChatEndpoint(prepared.baseUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${prepared.apiKey}`,
        "Content-Type": "application/json",
        Accept: normalized.stream ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(upstreamBody),
      cache: "no-store",
      redirect: "error",
    });
  } catch (error) {
    throw new LocalModelsHttpError(502, "upstream_unavailable", undefined, safeUpstreamCause(error));
  }

  const response = call.response;
  if (response.status < 200 || response.status >= 300) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }
    call.release();
    throw new LocalModelsHttpError(502, "upstream_error");
  }

  if (normalized.stream) {
    if (!response.body) {
      call.release();
      throw new LocalModelsHttpError(502, "upstream_error");
    }
    const reader = response.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(output) {
        try {
          const item = await reader.read();
          if (item.done) {
            call.release();
            output.close();
            return;
          }
          output.enqueue(item.value);
        } catch (error) {
          call.release();
          output.error(error);
        }
      },
      async cancel(reason) {
        call.release();
        try {
          await reader.cancel(reason);
        } catch {
          // ignore
        }
      },
    });
    return new Response(stream, {
      status: response.status,
      headers: {
        "Content-Type": safeContentType(response.headers.get("content-type")),
        ...NO_STORE_HEADERS,
      },
    });
  }

  let bytes: Uint8Array;
  try {
    if (!response.body) throw new LocalModelsHttpError(502, "upstream_error");
    bytes = await readBoundedStream(response.body, MAX_JSON_BYTES);
  } catch {
    call.release();
    throw new LocalModelsHttpError(502, "upstream_error");
  }
  call.release();
  return new Response(new Uint8Array(bytes), {
    status: response.status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...NO_STORE_HEADERS,
    },
  });
}

async function handleImage(
  deps: LocalModelsDeps,
  request: Request,
  config: LocalModelsConfig,
): Promise<Response> {
  const pin = config.roles.image;
  if (!pin) throw new LocalModelsHttpError(503, "role_unavailable");
  const rawBody = await parseJsonBody(request, IMAGE_REQUEST_LIMIT_BYTES);
  const normalized = validateImageRequest(rawBody);
  const prepared = await resolveRole(deps, config, "image");
  if (!prepared) throw new LocalModelsHttpError(503, "role_unavailable");

  const upstreamBody: Record<string, unknown> = {
    model: prepared.model,
    prompt: normalized.prompt,
    size: normalized.orientation === "portrait" ? "1440x2560" : "2560x1440",
    response_format: "url",
    watermark: false,
    ...(normalized.referenceImages.length > 0
      ? { image: normalized.referenceImages }
      : {}),
  };

  let call: UpstreamCall;
  try {
    call = await fetchWithTimeout(
      deps,
      request,
      safeImageEndpoint(prepared.baseUrl),
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${prepared.apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(upstreamBody),
        cache: "no-store",
        redirect: "error",
      },
    );
  } catch {
    throw new LocalModelsHttpError(502, "upstream_unavailable");
  }

  const response = call.response;
  if (response.status < 200 || response.status >= 300) {
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }
    call.release();
    throw new LocalModelsHttpError(502, "upstream_error");
  }

  let payload: Uint8Array;
  try {
    if (!response.body) throw new LocalModelsHttpError(502, "upstream_error");
    payload = await readBoundedStream(response.body, IMAGE_UPSTREAM_LIMIT_BYTES);
  } catch {
    call.release();
    throw new LocalModelsHttpError(502, "upstream_error");
  }
  call.release();

  let document: unknown;
  try {
    document = JSON.parse(Buffer.from(payload).toString("utf8"));
  } catch {
    throw new LocalModelsHttpError(502, "upstream_error");
  }
  if (!isPlainObject(document) || !Array.isArray(document.data)) {
    throw new LocalModelsHttpError(502, "upstream_error");
  }
  const first = document.data[0];
  if (!isPlainObject(first) || typeof first.url !== "string" || !first.url) {
    throw new LocalModelsHttpError(502, "upstream_error");
  }

  let imageBuffer: Buffer;
  try {
    imageBuffer = await (deps.downloadMedia
      ? deps.downloadMedia({
          url: first.url,
          maxBytes: IMAGE_DOWNLOAD_MAX_BYTES,
          timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
        })
      : defaultDownloadProviderMedia(deps, {
          url: first.url,
          maxBytes: IMAGE_DOWNLOAD_MAX_BYTES,
          timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
        }));
  } catch {
    throw new LocalModelsHttpError(502, "image_download_failed");
  }
  if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new LocalModelsHttpError(502, "image_download_failed");
  }
  if (imageBuffer.length > IMAGE_DOWNLOAD_MAX_BYTES) {
    throw new LocalModelsHttpError(502, "image_download_failed");
  }
  const mime = detectImageMime(imageBuffer);
  if (!mime) throw new LocalModelsHttpError(502, "image_download_failed");
  const makeUuid = deps.randomUUID ?? nodeRandomUUID;
  return successResponse({
    imageUrl: `data:${mime};base64,${imageBuffer.toString("base64")}`,
    imageUuid: makeUuid(),
  });
}

async function handleSpeech(
  deps: LocalModelsDeps,
  request: Request,
  config: LocalModelsConfig,
): Promise<Response> {
  const pin = config.roles.speech;
  if (!pin) throw new LocalModelsHttpError(503, "role_unavailable");
  const rawBody = await parseJsonBody(request, CHAT_LIMIT_BYTES.text);
  const normalized = validateSpeechRequest(rawBody);

  const databasePath = defaultDatabasePath(deps);
  let db: DatabaseLike;
  try {
    db = await openDatabase(deps);
  } catch {
    throw new LocalModelsHttpError(503, "database_unavailable");
  }

  try {
    let prepared: PreparedRow | null = null;
    try {
      const rows = readConfiguredRows(db, ["speech"], config);
      prepared = prepareConfiguredRole("speech", pin, rows.speech);
    } catch {
      throw new LocalModelsHttpError(503, "role_unavailable");
    }
    if (!prepared) throw new LocalModelsHttpError(503, "role_unavailable");

    const cfg: Record<string, unknown> = {
      database: { path: databasePath },
      mediaToolsRoot: path.join(
        path.dirname(path.resolve(databasePath)),
        "media-tools-private",
      ),
    };
    let services: VendorServices;
    try {
      services = deps.loadServices
        ? await deps.loadServices({ databasePath, cfg })
        : await defaultLoadVendorServices(deps, { databasePath, cfg });
    } catch {
      throw new LocalModelsHttpError(503, "vendor_unavailable");
    }

    const owner = randomBytes(32).toString("hex");
    let result: unknown;
    try {
      result = await services.generate({
        db,
        cfg,
        assets: services.assets,
        catalog: services.catalog,
        owner,
        body: {
          kind: "speech",
          selectionId: `c${prepared.configId}:${prepared.model}`,
          prompt: normalized.text,
          voice: normalized.voiceId,
          format: "mp3",
          sampleRate: 32000,
          channel: "mono",
          speed: 1,
        },
      });
    } catch {
      throw new LocalModelsHttpError(502, "upstream_error");
    }

    if (!isPlainObject(result) || !isPlainObject(result.asset)) {
      throw new LocalModelsHttpError(502, "upstream_error");
    }
    const assetId = result.asset.id;
    if (typeof assetId !== "string" || assetId.length === 0) {
      throw new LocalModelsHttpError(502, "upstream_error");
    }
    let read: { buffer?: Buffer } | null;
    try {
      read = services.assets.readBytes(owner, assetId);
    } catch {
      throw new LocalModelsHttpError(502, "upstream_error");
    }
    if (!read || !Buffer.isBuffer(read.buffer) || read.buffer.length === 0) {
      throw new LocalModelsHttpError(502, "upstream_error");
    }
    return successResponse({
      audioBase64: read.buffer.toString("base64"),
      mimeType: "audio/mpeg",
    });
  } finally {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
  }
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

async function handleCapabilities(
  deps: LocalModelsDeps,
  config: LocalModelsConfig | null,
): Promise<Response> {
  if (!config) return successResponse({ enabled: false, roles: {} });

  const roles: Partial<
    Record<LocalModelRole, { model?: string; available: boolean; reason?: string }>
  > = {};
  let rows: Partial<Record<LocalModelRole, unknown>> = {};
  try {
    rows = await withDatabase(deps, (db) =>
      readConfiguredRows(db, ROLES, config),
    );
  } catch {
    rows = {};
  }

  const available: Partial<Record<LocalModelRole, boolean>> = {};
  for (const role of ROLES) {
    const pin = config.roles[role];
    if (!pin) {
      roles[role] = { available: false, reason: "not_configured" };
      available[role] = false;
      continue;
    }
    const prepared = prepareConfiguredRole(role, pin, rows[role]);
    if (prepared) {
      roles[role] = { model: pin.model, available: true };
      available[role] = true;
    } else {
      roles[role] = { available: false, reason: "unavailable" };
      available[role] = false;
    }
  }

  const enabled = REQUIRED_ROLES.every((role) => available[role] === true);
  return successResponse({ enabled, roles });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

function methodAllowed(method: string): boolean {
  return method === "GET" || method === "POST";
}

function assertRoute(parts: string[]): string {
  if (!Array.isArray(parts) || parts.length !== 1) {
    throw new LocalModelsHttpError(404, "not_found");
  }
  const operation = parts[0];
  if (
    typeof operation !== "string" ||
    (operation !== "capabilities" &&
      !(ROLES as readonly string[]).includes(operation))
  ) {
    throw new LocalModelsHttpError(404, "not_found");
  }
  return operation;
}

export function createLocalModelsHandler(deps: LocalModelsDeps = {}) {
  return async function handleLocalModels(
    request: Request,
    parts: string[],
  ): Promise<Response> {
    // Hosted project mode is never a local-workstation request. This check is
    // deliberately first so it cannot be bypassed by a crafted Origin/header.
    if (process.env.AISTORY_STUDIO_PROJECTS_MODE === "supabase-v1") {
      return failure(403, "local_workspace_required");
    }
    if (!isLoopbackReadRequest(request)) {
      return failure(403, "local_workspace_required");
    }
    const mutation = request.method !== "GET" && request.method !== "HEAD";
    if (mutation && !isTrustedLoopbackMutationRequest(request)) {
      return failure(403, "local_workspace_required");
    }
    // A same-origin browser fetch sends "same-origin"/"none", while the
    // verified LAN gateway rewrite sends no marker. Only the explicit
    // cross-site marker is refused; no custom bypass header is accepted.
    if (request.headers.get("sec-fetch-site") === "cross-site") {
      return failure(403, "local_workspace_required");
    }

    try {
      if (!methodAllowed(request.method)) {
        return failure(405, "method_not_allowed");
      }
      const operation = assertRoute(parts);
      if (request.method === "GET") {
        if (operation !== "capabilities") {
          return failure(404, "not_found");
        }
        const config = await loadConfig(deps);
        return await handleCapabilities(deps, config);
      }

      // POST: config absence/disable is a service availability problem.
      const config = await loadConfig(deps);
      if (!config) return failure(503, "local_models_disabled");
      if (operation === "text" || operation === "vision") {
        return await handleChat(deps, request, config, operation);
      }
      if (operation === "image") {
        return await handleImage(deps, request, config);
      }
      if (operation === "speech") {
        return await handleSpeech(deps, request, config);
      }
      return failure(404, "not_found");
    } catch (error) {
      if (error instanceof LocalModelsHttpError) {
        return failure(error.status, error.code);
      }
      return failure(500, "internal_error");
    }
  };
}

export const handleLocalModels = createLocalModelsHandler();

/** The story engine reuses the exact validated proxy implementation in-process.
 * No loopback HTTP, credential DTO or arbitrary provider URL is introduced. */
export async function createLocalStoryEngine(deps: LocalModelsDeps = {}): Promise<{
  config: EngineConfig; revision: string; generatedImages: Set<string>;
}> {
  const selected = await loadConfig(deps);
  if (!selected) throw new LocalModelsHttpError(503, "local_models_disabled");
  for (const role of ["text", "image"] as const) {
    if (!await resolveRole(deps, selected, role)) throw new LocalModelsHttpError(503, "role_unavailable");
  }
  const provider = (role: "text" | "image"): ProviderConfig => ({
    baseUrl: "https://local-models.invalid/v1", apiKey: "in-process", model: selected.roles[role]!.model,
  });
  const text = provider("text");
  const image = provider("image");
  const generatedImages = new Set<string>();
  const request = (body: unknown, signal?: AbortSignal | null) => new Request("https://localhost/api/local-models/internal", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  });
  bindRuntimeTransport(text, { chatFetch: async (_input, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    return handleChat(deps, request(body, init?.signal), selected, "text");
  } });
  bindRuntimeTransport(image, { image: async (prompt, options) => {
    const references = await Promise.all((options?.referenceImages ?? []).slice(0, 4).map(async ref => {
      // Prebaked cards reference reviewed public images using root-relative paths.
      if (/^\/home\/(?:first(?:portrait|scene)(?:-portrait)?|firstimage|covers)\/[a-zA-Z0-9_-]+\.(?:png|webp|jpe?g)$/.test(ref)) {
        const bytes = await fsp.readFile(path.join(process.cwd(), "public", ref));
        const mime = detectImageMime(bytes);
        if (!mime || bytes.length > REFERENCE_IMAGE_MAX_BYTES) throw new Error("Invalid reference");
        return `data:${mime};base64,${bytes.toString("base64")}`;
      }
      return ref;
    }));
    options?.onProviderStarted?.();
    const response = await handleImage(deps, request({prompt, orientation: options?.orientation ?? "landscape", referenceImages: references}, options?.signal), selected);
    if (!response.ok) throw new Error("Shared image unavailable");
    const result = await response.json();
    if (typeof result.imageUrl === "string") generatedImages.add(result.imageUrl);
    return result;
  } });
  return { config: { text, image, vision: text }, revision: JSON.stringify(selected.roles), generatedImages };
}
