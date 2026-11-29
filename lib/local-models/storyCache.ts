import "server-only";

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const MAX_STORY_CACHE_RESULT_BYTES = 64 * 1024 * 1024;

export class StoryCacheError extends Error {
  constructor(public readonly code: "invalid_json" | "invalid_key" | "result_too_large" | "storage_unavailable" | "corrupt_entry" | "closed" | "busy") {
    super(`Local story cache: ${code}`);
    this.name = "StoryCacheError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Only JSON values are accepted: lossy coercions must never alias request keys. */
function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== "object" || ancestors.has(value)) throw new StoryCacheError("invalid_json");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) throw new StoryCacheError("invalid_json");
        parts.push(canonicalJson(value[i], ancestors));
      }
      return `[${parts.join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new StoryCacheError("invalid_json");
    if (Object.getOwnPropertySymbols(value).length) throw new StoryCacheError("invalid_json");
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], ancestors)}`).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** Callers include every generation-relevant setting and a contract version. */
export function createStoryCacheKey(request: unknown): string {
  return sha256(canonicalJson(request));
}

export type StoryCacheResult<T> = { status: "hit" | "miss" | "shared"; value: T };
export type LocalStoryCacheOptions = { path?: string; maxResultBytes?: number };

// Share serialized data, never caller-mutable objects. This is process-local singleflight;
// SQLite's primary key independently preserves the first committed result across processes.
const flights = new Map<string, Promise<string>>();

/** Local, server-owned generated results only; this is not a browser upload API. */
export class LocalStoryCache {
  readonly path: string;
  private readonly maxResultBytes: number;
  private readonly db: DatabaseSync;
  private closed = false;
  private pending = 0;

  constructor(options: LocalStoryCacheOptions = {}) {
    this.path = path.resolve(options.path ?? path.join(process.cwd(), ".aistory-cache", "story-library.sqlite"));
    this.maxResultBytes = options.maxResultBytes ?? MAX_STORY_CACHE_RESULT_BYTES;
    if (!Number.isSafeInteger(this.maxResultBytes) || this.maxResultBytes < 1 || this.maxResultBytes > MAX_STORY_CACHE_RESULT_BYTES) {
      throw new RangeError("maxResultBytes must be between 1 and 67108864");
    }
    let db: DatabaseSync | undefined;
    try {
      mkdirSync(path.dirname(this.path), { recursive: true });
      db = new DatabaseSync(this.path);
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      db.exec(`CREATE TABLE IF NOT EXISTS story_results_v1 (
        request_key TEXT PRIMARY KEY NOT NULL,
        result_json TEXT NOT NULL,
        result_sha256 TEXT NOT NULL
      ) STRICT`);
      this.db = db;
    } catch {
      try { db?.close(); } catch { /* Preserve the sanitized storage error. */ }
      throw new StoryCacheError("storage_unavailable");
    }
  }

  private checkJson(json: string, expectedHash?: string): void {
    if (Buffer.byteLength(json, "utf8") > this.maxResultBytes) throw new StoryCacheError("result_too_large");
    if (expectedHash !== undefined && sha256(json) !== expectedHash) throw new StoryCacheError("corrupt_entry");
    try { JSON.parse(json); } catch { throw new StoryCacheError("corrupt_entry"); }
  }

  private read(key: string): string | undefined {
    try {
      const row = this.db.prepare("SELECT result_json, result_sha256 FROM story_results_v1 WHERE request_key = ?").get(key);
      if (!row) return undefined;
      if (typeof row.result_json !== "string" || typeof row.result_sha256 !== "string") throw new StoryCacheError("corrupt_entry");
      this.checkJson(row.result_json, row.result_sha256);
      return row.result_json;
    } catch (error) {
      if (error instanceof StoryCacheError) throw error;
      throw new StoryCacheError("storage_unavailable");
    }
  }

  async run<T>(key: string, factory: () => T | Promise<T>): Promise<StoryCacheResult<T>> {
    if (this.closed) throw new StoryCacheError("closed");
    if (!/^[a-f0-9]{64}$/.test(key)) throw new StoryCacheError("invalid_key");
    const cached = this.read(key); // Storage failures must never trigger an implicit provider replay.
    if (cached !== undefined) return { status: "hit", value: JSON.parse(cached) as T };
    const flightKey = `${process.platform === "win32" ? this.path.toLowerCase() : this.path}\0${key}`;
    let flight = flights.get(flightKey);
    const status = flight ? "shared" : "miss";
    if (!flight) {
      this.pending++;
      flight = Promise.resolve().then(async () => {
        const generated = canonicalJson(await factory());
        this.checkJson(generated);
        try {
          this.db.prepare("INSERT INTO story_results_v1 (request_key, result_json, result_sha256) VALUES (?, ?, ?) ON CONFLICT(request_key) DO NOTHING")
            .run(key, generated, sha256(generated));
        } catch { throw new StoryCacheError("storage_unavailable"); }
        // A different process may have committed first. Always return the durable winner.
        const committed = this.read(key);
        if (committed === undefined) throw new StoryCacheError("storage_unavailable");
        return committed;
      }).finally(() => {
        flights.delete(flightKey);
        this.pending--;
      });
      flights.set(flightKey, flight);
    }
    const json = await flight;
    this.checkJson(json);
    return { status, value: JSON.parse(json) as T };
  }

  close(): void {
    if (this.closed) return;
    if (this.pending) throw new StoryCacheError("busy");
    try { this.db.close(); } catch { throw new StoryCacheError("storage_unavailable"); }
    this.closed = true;
  }
}
