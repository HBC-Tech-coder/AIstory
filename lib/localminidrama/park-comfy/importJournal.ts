import "server-only";

import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

import { LocalDramaImportError } from "./localDramaImport/errors";

export const PARK_COMFY_IMPORT_JOURNAL_VERSION = 1 as const;

export type ParkComfyImportJournalEntry = {
  readonly importKey: string;
  readonly payloadHash: string;
  readonly hostProjectId: string;
  readonly externalProjectId: string;
  readonly requestId: string;
  readonly importId: string;
  readonly updatedAt: string;
};

type JournalState = {
  version: 1;
  entries: Record<string, ParkComfyImportJournalEntry>;
};

export interface ParkComfyImportJournal {
  readonly kind: "memory" | "file";
  get(importKey: string): Promise<ParkComfyImportJournalEntry | undefined>;
  record(entry: ParkComfyImportJournalEntry): Promise<void>;
  stateFile(): string | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const BOUNDED = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

function corrupt(message: string): never {
  throw new LocalDramaImportError("import_journal_unavailable", { message });
}

function assertEntry(value: unknown): asserts value is ParkComfyImportJournalEntry {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    corrupt("The park-comfy import journal entry is invalid.");
  }
  const keys = Object.keys(value);
  const allowed = [
    "importKey",
    "payloadHash",
    "hostProjectId",
    "externalProjectId",
    "requestId",
    "importId",
    "updatedAt",
  ];
  if (keys.length !== allowed.length) {
    corrupt("The park-comfy import journal entry is invalid.");
  }
  for (const key of keys) {
    if (!allowed.includes(key)) {
      corrupt("The park-comfy import journal entry is invalid.");
    }
  }
  for (const key of ["importKey", "hostProjectId", "externalProjectId", "requestId", "importId"] as const) {
    const field = (value as Record<string, unknown>)[key];
    if (typeof field !== "string" || !BOUNDED.test(field)) {
      corrupt("The park-comfy import journal entry is invalid.");
    }
  }
  if (
    typeof (value as Record<string, unknown>).payloadHash !== "string" ||
    !SHA256_HEX.test((value as Record<string, unknown>).payloadHash as string)
  ) {
    corrupt("The park-comfy import journal entry is invalid.");
  }
  const updatedAt = (value as Record<string, unknown>).updatedAt;
  if (
    typeof updatedAt !== "string" ||
    updatedAt.length > 64 ||
    CONTROL.test(updatedAt) ||
    !Number.isFinite(Date.parse(updatedAt))
  ) {
    corrupt("The park-comfy import journal entry is invalid.");
  }
}

function assertState(value: unknown): asserts value is JournalState {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    corrupt("The park-comfy import journal is invalid.");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || record.version !== PARK_COMFY_IMPORT_JOURNAL_VERSION) {
    corrupt("The park-comfy import journal is invalid.");
  }
  if (
    typeof record.entries !== "object" ||
    record.entries === null ||
    Array.isArray(record.entries) ||
    Object.getPrototypeOf(record.entries) !== Object.prototype
  ) {
    corrupt("The park-comfy import journal is invalid.");
  }
  for (const [key, entry] of Object.entries(
    record.entries as Record<string, unknown>,
  )) {
    assertEntry(entry);
    if (entry.importKey !== key) {
      corrupt("The park-comfy import journal is invalid.");
    }
  }
}

function emptyState(): JournalState {
  return { version: PARK_COMFY_IMPORT_JOURNAL_VERSION, entries: {} };
}

/**
 * Read and validate the current on-disk journal. A missing file is an empty
 * journal; any other read/parse/shape failure is a closed error. It is called
 * inside the per-path serialization so a record never writes stale cached
 * entries over another instance's durable state.
 */
async function readStateFile(filePath: string): Promise<JournalState> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return emptyState();
    }
    throw new LocalDramaImportError("import_journal_unavailable", {
      message: "The park-comfy import journal is unavailable.",
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new LocalDramaImportError("import_journal_unavailable", {
      message: "The park-comfy import journal is not valid JSON.",
    });
  }
  assertState(parsed);
  return parsed;
}

function validateFile(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.includes("\0")
  ) {
    throw new LocalDramaImportError("import_journal_unavailable", {
      message: "The park-comfy import journal path is missing.",
    });
  }
  const resolved = path.resolve(value);
  if (resolved.split(path.sep).some((part) => part.toLowerCase() === "public")) {
    throw new LocalDramaImportError("import_journal_unavailable", {
      message: "The park-comfy import journal must not live under a public directory.",
    });
  }
  return resolved;
}

const FILE_QUEUES = new Map<string, Promise<void>>();

async function serialized<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = FILE_QUEUES.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  FILE_QUEUES.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (FILE_QUEUES.get(key) === tail) FILE_QUEUES.delete(key);
  }
}

async function writeStateFile(
  filePath: string,
  state: JournalState,
): Promise<void> {
  const directory = path.dirname(filePath);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } catch {
    throw new LocalDramaImportError("import_journal_unavailable", {
      message: "The park-comfy import journal directory is unavailable.",
    });
  }
  const temp = path.join(
    directory,
    `.park-comfy-imports-${process.pid}-${Date.now()}-${randomBytes(8).toString("hex")}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temp, "wx", 0o600);
    await handle.writeFile(JSON.stringify(state, null, 2) + "\n", "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, filePath);
  } catch {
    await handle?.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    throw new LocalDramaImportError("import_journal_unavailable", {
      message: "The park-comfy import journal could not be written.",
    });
  }
}

/** Durable server-only journal of trusted import identities. */
export class FileParkComfyImportJournal implements ParkComfyImportJournal {
  readonly kind = "file" as const;

  private readonly filePath: string;
  private state: JournalState | undefined;
  private openPromise: Promise<void> | undefined;

  constructor(stateFile: unknown) {
    this.filePath = validateFile(stateFile);
  }

  stateFile(): string {
    return this.filePath;
  }

  private async load(): Promise<void> {
    if (this.state !== undefined) return;
    if (this.openPromise === undefined) {
      this.openPromise = this.loadFromDisk();
    }
    await this.openPromise;
  }

  private async loadFromDisk(): Promise<void> {
    this.state = await readStateFile(this.filePath);
  }

  async get(importKey: string): Promise<ParkComfyImportJournalEntry | undefined> {
    await this.load();
    return this.state?.entries[importKey];
  }

  async record(entry: ParkComfyImportJournalEntry): Promise<void> {
    assertEntry(entry);
    await serialized(this.filePath, async () => {
      // Re-read and validate the durable file inside the serialized operation.
      // The cached state alone would silently drop another instance's entries.
      const current = await readStateFile(this.filePath);
      const next: JournalState = {
        version: PARK_COMFY_IMPORT_JOURNAL_VERSION,
        entries: { ...current.entries, [entry.importKey]: entry },
      };
      assertState(next);
      await writeStateFile(this.filePath, next);
      this.state = next;
    });
  }
}

/** In-memory journal for focused tests and explicit ephemeral wiring. */
export class InMemoryParkComfyImportJournal implements ParkComfyImportJournal {
  readonly kind = "memory" as const;

  private readonly entries = new Map<string, ParkComfyImportJournalEntry>();

  stateFile(): string | null {
    return null;
  }

  async get(importKey: string): Promise<ParkComfyImportJournalEntry | undefined> {
    return this.entries.get(importKey);
  }

  async record(entry: ParkComfyImportJournalEntry): Promise<void> {
    assertEntry(entry);
    this.entries.set(entry.importKey, entry);
  }
}

export function createParkComfyImportJournal(
  stateFile?: unknown,
): ParkComfyImportJournal {
  return stateFile === undefined
    ? new InMemoryParkComfyImportJournal()
    : new FileParkComfyImportJournal(stateFile);
}
