/**
 * Child-process helper for the frozen combined LocalDrama App fixture.
 *
 * This is the same child-process pattern the existing
 * `scripts/test-park-comfy-local-drama-app-consumer.ts` test uses inline:
 * spawn `scripts/fixtures/local-drama-app-fixture-server.py` in its own Python
 * process, wait for its atomic ready/status file, drive the clearly-labelled
 * file-based fixture control channel and always terminate the child. Extracting
 * it here lets the focused `local-drama-project-r1` cross-process evidence spawn
 * (and later restart) the same real fixture without copying lifecycle logic.
 *
 * No production package file is edited; no GPU, Comfy endpoint, public network
 * or real credential is involved.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { openSync } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

export type LocalDramaFixtureCounters = {
  readonly keyframe: number;
  readonly video: number;
  readonly compose: number;
};

export type LocalDramaFixtureState = {
  readonly port: number;
  readonly origin: string;
  /** Static-mapping fixture project id, or null in provisioning mode. */
  readonly projectId: string | null;
  readonly provisioning: boolean;
  readonly pid: number;
};

export type LocalDramaFixtureFiles = {
  readonly settingsFile: string;
  readonly readyFile: string;
  readonly errorFile: string;
  readonly statusFile: string;
  readonly commandFile: string;
  readonly commandResultFile: string;
  readonly stopFile: string;
  readonly countersFile: string;
  readonly logFile: string;
};

export type LocalDramaAppFixtureStartInput = {
  /** Explicit Python interpreter path. Never inferred from PATH. */
  readonly python: string;
  /** Absolute path to `scripts/fixtures/local-drama-app-fixture-server.py`. */
  readonly fixtureScript: string;
  /** Workspace root used as the child cwd. */
  readonly cwd: string;
  /** Test-owned temp root; every fixture file lives under it. */
  readonly root: string;
  /** Distinguishes successive sessions (e.g. `first`, `restart`). */
  readonly label: string;
  /** Base fixture settings; the file paths above are added by this helper. */
  readonly settings: Readonly<Record<string, unknown>>;
  readonly env?: NodeJS.ProcessEnv;
  readonly readyTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
};

const DEFAULT_READY_TIMEOUT_MS = 90_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 90_000;
const CHILD_STOP_TIMEOUT_MS = 15_000;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export async function readJsonFile<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, "utf8")) as T;
}

export async function writeJsonAtomic(
  file: string,
  value: unknown,
): Promise<void> {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`;
  await writeFile(temp, JSON.stringify(value), "utf8");
  await rename(temp, file);
}

export async function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(25);
  }
  throw new Error(
    `Timed out waiting for ${label}${
      lastError === undefined ? "" : `: ${String(lastError)}`
    }`,
  );
}

/**
 * Temp cleanup must never mask the real test result: the frozen release catalog
 * can create an owner-only blob directory on this Windows host.
 */
export async function safeRemoveTree(target: string): Promise<void> {
  try {
    await rm(target, { recursive: true, force: true });
  } catch {
    // Best effort, see above.
  }
}

/** Redact known secrets from any diagnostic text before it reaches a log. */
export function sanitizeDiagnostics(
  text: string,
  secrets: readonly string[],
): string {
  let output = text;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 8) {
      output = output.split(secret).join("[redacted]");
    }
  }
  return output;
}

/**
 * One real fixture child process. `stop()` is idempotent and always reached by
 * the caller's `finally`, so a failing assertion cannot leak Python children or
 * their temp data root.
 */
export class LocalDramaAppFixture {
  readonly files: LocalDramaFixtureFiles;
  private readonly child: ChildProcess;
  private readonly commandTimeoutMs: number;
  private readonly secrets: readonly string[];
  private current: LocalDramaFixtureState;
  private exitCodeValue: number | null = null;
  private isStopped = false;
  private commandSeq = 0;

  private constructor(input: {
    child: ChildProcess;
    files: LocalDramaFixtureFiles;
    state: LocalDramaFixtureState;
    commandTimeoutMs: number;
    secrets: readonly string[];
  }) {
    this.child = input.child;
    this.files = input.files;
    this.current = input.state;
    this.commandTimeoutMs = input.commandTimeoutMs;
    this.secrets = input.secrets;
  }

  static async start(
    input: LocalDramaAppFixtureStartInput,
  ): Promise<LocalDramaAppFixture> {
    await mkdir(input.root, { recursive: true });
    const file = (suffix: string): string =>
      path.join(input.root, `fixture-${input.label}-${suffix}`);
    const files: LocalDramaFixtureFiles = {
      settingsFile: file("settings.json"),
      readyFile: file("ready.json"),
      errorFile: file("error.json"),
      statusFile: file("status.json"),
      commandFile: file("command.json"),
      commandResultFile: file("command-result.json"),
      stopFile: file("stop"),
      countersFile: file("counters.json"),
      logFile: file("process.log"),
    };
    await writeJsonAtomic(files.settingsFile, {
      ...input.settings,
      readyFile: files.readyFile,
      errorFile: files.errorFile,
      statusFile: files.statusFile,
      commandFile: files.commandFile,
      commandResultFile: files.commandResultFile,
      stopFile: files.stopFile,
      countersFile: files.countersFile,
    });

    const logFd = openSync(files.logFile, "a");
    const child = spawn(
      input.python,
      ["-B", input.fixtureScript, files.settingsFile],
      {
        cwd: input.cwd,
        stdio: ["ignore", logFd, logFd],
        windowsHide: true,
        env: input.env ?? process.env,
      },
    );
    const token =
      typeof input.settings.token === "string"
        ? input.settings.token
        : undefined;
    const session = new LocalDramaAppFixture({
      child,
      files,
      state: {
        port: 0,
        origin: "",
        projectId: null,
        provisioning: false,
        pid: child.pid ?? 0,
      },
      commandTimeoutMs: input.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      secrets: token === undefined ? [] : [token],
    });
    child.on("exit", (code) => {
      session.recordExit(code ?? -1);
    });
    child.on("error", (error) => {
      session.recordExit(-1);
      void writeFile(
        files.errorFile,
        JSON.stringify({ error: `spawn failed: ${String(error)}` }),
        "utf8",
      ).catch(() => undefined);
    });
    try {
      session.current = await session.awaitReady(
        input.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
      );
      return session;
    } catch (error) {
      const diagnostics = await session.diagnostics();
      await session.stop();
      throw new Error(
        `${String(error)}${
          diagnostics.trim()
            ? `\n--- fixture diagnostics ---\n${diagnostics}`
            : ""
        }`,
      );
    }
  }

  recordExit(code: number): void {
    this.exitCodeValue = code;
  }

  get origin(): string {
    return this.current.origin;
  }

  get port(): number {
    return this.current.port;
  }

  get projectId(): string | null {
    return this.current.projectId;
  }

  get provisioning(): boolean {
    return this.current.provisioning;
  }

  get pid(): number {
    return this.current.pid;
  }

  get exitCode(): number | null {
    return this.exitCodeValue;
  }

  private async awaitReady(timeoutMs: number): Promise<LocalDramaFixtureState> {
    return waitFor("fixture App ready", timeoutMs, async () => {
      if (await fileExists(this.files.readyFile)) {
        return readJsonFile<LocalDramaFixtureState>(this.files.readyFile);
      }
      if (await fileExists(this.files.errorFile)) {
        throw new Error(
          `fixture App failed: ${await readFile(this.files.errorFile, "utf8")}`,
        );
      }
      if (this.exitCodeValue !== null) {
        throw new Error(
          `fixture App exited early with code ${this.exitCodeValue}`,
        );
      }
      return undefined;
    });
  }

  async counters(): Promise<LocalDramaFixtureCounters> {
    try {
      return await readJsonFile<LocalDramaFixtureCounters>(
        this.files.countersFile,
      );
    } catch {
      return { keyframe: 0, video: 0, compose: 0 };
    }
  }

  async command<T = unknown>(
    action: string,
    extra: Readonly<Record<string, unknown>> = {},
  ): Promise<T> {
    this.commandSeq += 1;
    const seq = this.commandSeq;
    await writeJsonAtomic(this.files.commandFile, { seq, action, ...extra });
    return waitFor(
      `fixture command ${action}`,
      this.commandTimeoutMs,
      async () => {
        try {
          const payload = await readJsonFile<{
            seq: number;
            ok: boolean;
            result?: T;
            error?: string;
          }>(this.files.commandResultFile);
          if (payload.seq !== seq) return undefined;
          if (!payload.ok) {
            throw new Error(
              `fixture ${action} failed: ${sanitizeDiagnostics(
                payload.error ?? "unknown",
                this.secrets,
              )}`,
            );
          }
          return payload.result;
        } catch (error) {
          if (error instanceof Error && error.message.includes("failed")) {
            throw error;
          }
          return undefined;
        }
      },
    );
  }

  async diagnostics(): Promise<string> {
    try {
      return sanitizeDiagnostics(
        await readFile(this.files.logFile, "utf8"),
        this.secrets,
      );
    } catch {
      return "";
    }
  }

  /** Always terminate the Python child (idempotent). */
  async stop(): Promise<number | null> {
    if (!this.isStopped) {
      this.isStopped = true;
      try {
        await writeFile(this.files.stopFile, "stop", "utf8");
      } catch {
        // Best effort; the kill below is the fallback.
      }
      const deadline = Date.now() + CHILD_STOP_TIMEOUT_MS;
      while (this.exitCodeValue === null && Date.now() < deadline) {
        await sleep(50);
      }
      if (this.exitCodeValue === null) {
        this.child.kill();
        await sleep(500);
      }
    }
    return this.exitCodeValue;
  }
}
