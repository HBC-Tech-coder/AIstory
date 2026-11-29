import "server-only";

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { startSession, requestScene } from "@infiplot/engine";
import type { EngineConfig, SceneRequest, SceneResponse, SceneStreamEvent, Session, StartRequest, StartResponse } from "@infiplot/types";
import { isAuthoredAiContinuationAllowed } from "@/lib/case-studies/schema";
import { isLoopbackReadRequest, isTrustedLoopbackMutationRequest } from "@/lib/security/localMutation";
import { createLocalStoryEngine, LocalModelsHttpError } from "./server";
import { createStoryCacheKey, LocalStoryCache, StoryCacheError } from "./storyCache";

export const LOCAL_STORY_BODY_BYTES = 64 * 1024 * 1024;
const CONTRACT = "local-shared-story-v1";
const GENERATION_CONCURRENCY = 2;
const MAX_QUEUED_GENERATIONS = 64;
type Operation = "start" | "scene";
type Result = StartResponse | SceneResponse;
type Input = Record<string, unknown>;
type Runtime = { config: EngineConfig; revision: string; generatedImages?: Set<string> };
export type LocalStoryGenerationDeps = {
  cachePath?: string;
  createEngine?: () => Promise<Runtime>;
  start?: typeof startSession;
  scene?: typeof requestScene;
};

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}
class UncachedResult extends Error {
  constructor(readonly value: Result) { super("degraded_image"); }
}

type QueuedGeneration = { key: string; prefetch: boolean; start: () => void };
const generationQueue: QueuedGeneration[] = [];
let activeGenerations = 0;

function promoteQueuedGeneration(key: string): boolean {
  const queued = generationQueue.find((job) => job.key === key);
  if (!queued) return false;
  queued.prefetch = false;
  return true;
}

function generationQueueKey(cachePath: string | undefined, key: string): string {
  const resolved = path.resolve(cachePath ?? path.join(process.cwd(), ".aistory-cache", "story-library.sqlite"));
  return `${process.platform === "win32" ? resolved.toLowerCase() : resolved}\0${key}`;
}

function drainGenerationQueue(): void {
  while (activeGenerations < GENERATION_CONCURRENCY && generationQueue.length) {
    const foreground = generationQueue.findIndex((job) => !job.prefetch);
    const [job] = generationQueue.splice(foreground === -1 ? 0 : foreground, 1);
    job!.start();
  }
}

// Only cache misses enter this process-local queue. Disconnecting a reader never
// cancels an accepted job: its one generation continues to the durable cache.
function scheduleGeneration(key: string, prefetch: boolean, factory: () => Promise<Result>, accepted?: () => void): Promise<Result> {
  if (activeGenerations >= GENERATION_CONCURRENCY && generationQueue.length >= MAX_QUEUED_GENERATIONS) {
    throw new RequestError(503, "generation_queue_full");
  }
  return new Promise<Result>((resolve, reject) => {
    const start = () => {
      activeGenerations++;
      void Promise.resolve().then(factory).then(resolve, reject).finally(() => {
        activeGenerations--;
        drainGenerationQueue();
      });
    };
    if (activeGenerations < GENERATION_CONCURRENCY) start();
    else generationQueue.push({ key, prefetch, start });
    accepted?.();
  });
}
function record(value: unknown): value is Input {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function nonempty(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}
function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
function stripCharacterVoices(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((character) => {
    if (!record(character)) return character;
    const result = { ...character };
    delete result.voice;
    return result;
  });
}
function generationSession(session: Input): Input {
  const result: Input = { ...session, characters: stripCharacterVoices(session.characters) };
  delete result.timeline;
  return result;
}
function shareableSession(session: Input): boolean {
  const value = session.cacheIdentity;
  return record(value) && value.visibility === "public" && typeof value.storyId === "string"
    && /^(?:card|preset):[a-zA-Z0-9_-]+$/.test(value.storyId) && nonempty(value.version)
    && !session.playerName && !session.styleReferenceImage && !session.authoredStory
    && (session.worldBooks == null || (Array.isArray(session.worldBooks) && session.worldBooks.length === 0))
    && Array.isArray(session.history) && !session.history.some((entry) => record(entry) && record(entry.exit) && entry.exit.kind === "freeform");
}

/** Full carried narrative state is hashed, including branch exits and storyStateAfter. */
export function localStoryGenerationKey(operation: Operation, input: Input, revision: string, privateScope: string): string {
  const base = operation === "scene" ? generationSession(input.session as Input) : { ...input };
  const identity = operation === "scene" ? base.cacheIdentity : input.cacheIdentity;
  for (const key of ["id", "sessionId", "createdAt", "timeline", "speculation", "clientTts", "credentialMode", "byo"]) delete base[key];
  return createStoryCacheKey(jsonClone({
    contract: CONTRACT,
    operation,
    revision,
    scope: operation === "scene" && shareableSession(base) ? { visibility: "public", identity } : { visibility: "private", sessionId: privateScope },
    input: base,
  }));
}

async function readBody(request: Request): Promise<Input> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw new RequestError(415, "json_required");
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > LOCAL_STORY_BODY_BYTES)) throw new RequestError(413, "body_too_large");
  if (!request.body) throw new RequestError(400, "invalid_json");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LOCAL_STORY_BODY_BYTES) {
        await reader.cancel();
        throw new RequestError(413, "body_too_large");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new RequestError(400, "invalid_json"); }
  if (!record(parsed)) throw new RequestError(400, "invalid_request");
  return parsed;
}

function normalizeInput(operation: Operation, body: Input): Input {
  if (body.byo != null) throw new RequestError(400, "shared_config_only");
  const source = operation === "scene" ? body.session : body;
  if (!record(source) || !nonempty(source.worldSetting) || !nonempty(source.styleGuide)) throw new RequestError(400, "invalid_story");
  if (source.worldBooks != null && !Array.isArray(source.worldBooks)) throw new RequestError(400, "invalid_story");
  for (const key of ["styleReferenceImage", "playerName", "language", "narrativeStyle", "visualStyleRevision", "narrativeStyleRevision"]) {
    if (source[key] != null && typeof source[key] !== "string") throw new RequestError(400, "invalid_story");
  }
  if (typeof source.styleReferenceImage === "string" && (!source.styleReferenceImage.startsWith("data:image/") || Buffer.byteLength(source.styleReferenceImage) > 3 * 1024 * 1024)) {
    throw new RequestError(400, "invalid_style_reference");
  }
  const normalized: Input = { ...source, orientation: source.orientation === "portrait" ? "portrait" : "landscape" };
  if (operation === "start") {
    const result: Input = {};
    for (const key of ["worldSetting", "styleGuide", "styleReferenceImage", "orientation", "playerName", "language", "cacheIdentity", "sessionId"]) {
      if (normalized[key] !== undefined) result[key] = normalized[key];
    }
    if (result.sessionId != null && !nonempty(result.sessionId)) throw new RequestError(400, "invalid_session");
    return result;
  }
  if (!nonempty(source.id) || !Array.isArray(source.history) || !Array.isArray(source.characters)) throw new RequestError(400, "invalid_session");
  if (!source.history.every((entry) => record(entry) && record(entry.scene) && Array.isArray(entry.visitedBeatIds)) || !source.characters.every(record)) throw new RequestError(400, "invalid_session");
  if (source.authoredStory != null) {
    if (!record(source.authoredStory) || !Array.isArray(source.authoredStory.visitedNodeIds)) throw new RequestError(400, "invalid_authored_story");
    if (source.authoredStory.authorLocked && !isAuthoredAiContinuationAllowed(source.authoredStory as Session["authoredStory"] & {})) throw new RequestError(409, "author_locked");
  }
  return { session: generationSession(normalized) };
}

function failure(error: unknown): { status: number; code: string; message: string } {
  // Keep a bounded local diagnostic without request bodies, provider messages or credentials.
  if (error instanceof Error) {
    try { writeFileSync(path.join(process.cwd(), ".aistory-cache", "story-failure-last.json"), JSON.stringify({
      at: new Date().toISOString(), name: error.name,
      causes: [error, error.cause, error.cause instanceof Error ? error.cause.cause : undefined].filter(Boolean).map((cause) => {
        const value = cause as { name?: unknown; code?: unknown; status?: unknown; hostname?: unknown };
        return { name: value.name, code: typeof value.code === "string" && /^[A-Za-z0-9_]+$/.test(value.code) ? value.code : undefined,
          status: typeof value.status === "number" ? value.status : undefined,
          internalTransport: value.hostname === "local-models.invalid" };
      }),
      frames: error.stack?.split("\n").slice(1).filter((line) => /^\s+at /.test(line)).slice(0, 8),
    })); } catch { /* Diagnostics must not change the response. */ }
  }
  if (error instanceof RequestError && error.code === "generation_queue_full") return { status: 503, code: error.code, message: "故事生成队列已满，请稍后重试。" };
  if (error instanceof RequestError) return { status: error.status, code: error.code, message: error.code };
  if (error instanceof LocalModelsHttpError) return { status: error.status, code: "local_models_unavailable", message: "共享模型暂不可用。" };
  if (error instanceof StoryCacheError) return { status: 503, code: "story_cache_unavailable", message: "故事缓存暂不可用，请稍后重试。" };
  return { status: 502, code: "story_generation_failed", message: "故事生成暂未完成，请稍后重试。" };
}

export function createLocalStoryGenerationHandler(deps: LocalStoryGenerationDeps = {}) {
  return async function handle(request: Request, operation: string): Promise<Response> {
    if (process.env.AISTORY_STUDIO_PROJECTS_MODE === "supabase-v1" || !isLoopbackReadRequest(request) || !isTrustedLoopbackMutationRequest(request) || request.headers.get("sec-fetch-site") === "cross-site") {
      return Response.json({ error: "local_workspace_required", code: "local_workspace_required" }, { status: 403 });
    }
    if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
    if (operation !== "start" && operation !== "scene") return Response.json({ error: "not_found" }, { status: 404 });
    let input: Input;
    let prefetch = false;
    let promotion = false;
    try {
      const body = await readBody(request);
      if (body.command !== undefined && (body.command !== "promote" || operation !== "scene")) throw new RequestError(400, "invalid_command");
      promotion = body.command === "promote";
      prefetch = record(body.speculation) && body.speculation.mode === "prefetch";
      input = normalizeInput(operation, body);
    }
    catch (error) { const problem = failure(error); return Response.json({ error: problem.message, code: problem.code }, { status: problem.status }); }

    if (promotion) {
      try {
        const engine = await (deps.createEngine ?? createLocalStoryEngine)();
        const session = input.session as Input;
        const key = localStoryGenerationKey("scene", input, engine.revision, String(session.id));
        const promoted = promoteQueuedGeneration(generationQueueKey(deps.cachePath, key));
        return Response.json({ promoted }, { headers: { "Cache-Control": "no-store" } });
      } catch (error) {
        const problem = failure(error);
        return Response.json({ error: problem.message, code: problem.code }, { status: problem.status });
      }
    }

    async function generate(emit?: (event: SceneStreamEvent) => void, accepted?: () => void): Promise<Result> {
      const engine: Runtime = await (deps.createEngine ?? createLocalStoryEngine)();
      const session = input.session as Input | undefined;
      const privateScope = String(session?.id ?? input.sessionId ?? randomUUID());
      const key = localStoryGenerationKey(operation as Operation, input, engine.revision, privateScope);
      const cache = new LocalStoryCache({ path: deps.cachePath });
      const queueKey = generationQueueKey(cache.path, key);
      if (!prefetch) promoteQueuedGeneration(queueKey);
      try {
        const cached = await cache.run(key, () => scheduleGeneration(queueKey, prefetch, async () => {
          const config = { ...engine.config, tts: undefined };
          const value = jsonClone(operation === "start"
            ? await (deps.start ?? startSession)(config, input as StartRequest, emit)
            : await (deps.scene ?? requestScene)(config, input as SceneRequest, emit));
          value.characters = stripCharacterVoices(value.characters) as Result["characters"];
          if (!engine.generatedImages?.has(value.imageUrl) || typeof value.scene.imageUrl !== "string" || !engine.generatedImages.has(value.scene.imageUrl)) throw new UncachedResult(value);
          return value;
        }, accepted));
        accepted?.();
        const response: Result = { ...cached.value, cache: { status: cached.status === "miss" ? "write" : "hit", reason: cached.status === "shared" ? "shared" : undefined } };
        if (operation === "start") (response as StartResponse).sessionId = `s_${randomUUID()}`;
        return response;
      } catch (error) {
        if (!(error instanceof UncachedResult)) throw error;
        const response: Result = { ...jsonClone(error.value), cache: { status: "skip", reason: "degraded_image" } };
        if (operation === "start") (response as StartResponse).sessionId = `s_${randomUUID()}`;
        return response;
      } finally { cache.close(); }
    }

    if (!request.headers.get("accept")?.includes("text/event-stream")) {
      try { return Response.json(await generate(), { headers: { "Cache-Control": "no-store" } }); }
      catch (error) { const problem = failure(error); return Response.json({ error: problem.message, code: problem.code }, { status: problem.status }); }
    }
    let cancelled = false;
    let acceptStream!: () => void;
    let rejectStream!: (error: unknown) => void;
    const admitted = new Promise<void>((resolve, reject) => { acceptStream = resolve; rejectStream = reject; });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const emit = (event: { type: string; [key: string]: unknown }) => {
          if (!cancelled) controller.enqueue(new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
        };
        void generate(emit, acceptStream).then((response) => { acceptStream(); emit({ type: "done", response }); }).catch((error: unknown) => {
          rejectStream(error);
          const problem = failure(error);
          emit({ type: "error", message: problem.message, code: problem.code });
        }).finally(() => { if (!cancelled) controller.close(); });
      },
      cancel() { cancelled = true; },
    });
    try { await admitted; }
    catch (error) { const problem = failure(error); return Response.json({ error: problem.message, code: problem.code }, { status: problem.status }); }
    return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } });
  };
}

export const handleLocalStoryGeneration = createLocalStoryGenerationHandler();
