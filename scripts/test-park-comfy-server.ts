import { readFileSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { validateParkComfyFixture } from "../lib/park-comfy/fixture";
import {
  PARK_COMFY_PROVIDER,
  PARK_COMFY_PROTOCOL,
  type ParkComfyArtifactMetadata,
  type ParkComfyEndpointKey,
  type ParkComfyEndpointFixture,
  type ParkComfyOperationState,
} from "../lib/park-comfy/types";
import { sha256Hex } from "./test-park-comfy-fake-media";
import {
  ARTIFACT_BAD_BYTES,
  ARTIFACT_BAD_HASH,
  ARTIFACT_BAD_MIME,
  ARTIFACT_EMPTY,
  ARTIFACT_GOOD,
  ARTIFACT_OVERSIZE,
  ARTIFACT_REDIRECT,
  ARTIFACT_TEXT,
  TEST_ARTIFACT_BYTES,
  TEST_ARTIFACT_SHA,
  buildParkComfyTestCapabilities,
} from "./test-park-comfy-fixture";

type Behavior =
  | "success"
  | "dup"
  | "ambiguous"
  | "notfound"
  | "running"
  | "queued"
  | "race";

type Job = {
  requestId: string;
  contextId: string;
  projectId: string;
  operation: unknown;
  behavior: Behavior;
  createdAt: string;
  submitPosts: number;
  duplicateSubmitReplays: number;
  queries: number;
  cancels: number;
  cancelRequested: boolean;
  forcedStatus?: "succeeded" | "cancelled";
  artifactGets: Record<string, number>;
};

type Matcher = {
  key: ParkComfyEndpointKey;
  regex: RegExp;
  names: string[];
};

const LOOPBACK_REMOTE = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
  "::ffff:7f00:1",
]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const testDir = process.env.PARK_COMFY_TEST_DIR;
const templatePath = process.env.PARK_COMFY_FIXTURE_TEMPLATE;
if (!testDir || !templatePath) {
  console.error("park-comfy fake server requires test environment paths.");
  process.exit(1);
}

const fixture: ParkComfyEndpointFixture = validateParkComfyFixture(
  JSON.parse(readFileSync(templatePath, "utf8")) as unknown,
);

const jobs = new Map<string, Job>();
const artifactGets: Record<string, number> = {};
let capabilitiesGets = 0;
let submitPosts = 0;
let cancelPosts = 0;
let redirectFollows = 0;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compile(template: string): { regex: RegExp; names: string[] } {
  const names: string[] = [];
  const source = template
    .split("/")
    .map((segment) => {
      if (/^\{[A-Za-z][A-Za-z0-9]*\}$/.test(segment)) {
        names.push(segment.slice(1, -1));
        return "([^/]+)";
      }
      return escapeRegex(segment);
    })
    .join("/");
  return { regex: new RegExp(`^${source}$`), names };
}

const matchers: Matcher[] = (
  [
    "artifact",
    "cancel",
    "query",
    "submit",
    "capabilities",
  ] as const
).map((key) => ({ key, ...compile(fixture.endpoints[key]) }));

function safeId(value: unknown): string | undefined {
  return typeof value === "string" && ID.test(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function behaviorFor(requestId: string): Behavior {
  if (requestId.startsWith("req-success") || requestId.startsWith("req-collision")) {
    return "success";
  }
  if (requestId.startsWith("req-dup")) return "dup";
  if (requestId.startsWith("req-amb")) return "ambiguous";
  if (requestId.startsWith("req-404")) return "notfound";
  if (requestId.startsWith("req-running")) return "running";
  if (requestId.startsWith("req-queued")) return "queued";
  if (requestId.startsWith("req-race")) return "race";
  return "success";
}

function computeState(job: Job): ParkComfyOperationState {
  switch (job.behavior) {
    case "success":
      return job.queries >= 2 ? "succeeded" : job.queries >= 1 ? "running" : "queued";
    case "dup":
    case "ambiguous":
    case "notfound":
    case "running":
      return "running";
    case "queued":
      return job.cancelRequested ? "cancelled" : "queued";
    case "race":
      // A queued cancel intent races with a completion that wins.
      return job.forcedStatus ?? "queued";
  }
}

function artifactMetadata(): ParkComfyArtifactMetadata[] {
  const good = TEST_ARTIFACT_BYTES;
  const common = {
    width: 768,
    height: 480,
    fps: 24,
    frames: 81,
    durationSeconds: 3.375,
    hasAudio: false,
  };
  return [
    {
      artifactId: ARTIFACT_GOOD,
      sha256: TEST_ARTIFACT_SHA,
      bytes: good.length,
      contentType: "video/mp4",
      ...common,
    },
    {
      artifactId: ARTIFACT_BAD_MIME,
      sha256: TEST_ARTIFACT_SHA,
      bytes: good.length,
      contentType: "text/plain",
      ...common,
    },
    {
      artifactId: ARTIFACT_BAD_HASH,
      sha256: "0".repeat(64),
      bytes: good.length,
      contentType: "video/mp4",
      ...common,
    },
    {
      artifactId: ARTIFACT_BAD_BYTES,
      sha256: TEST_ARTIFACT_SHA,
      bytes: good.length + 100,
      contentType: "video/mp4",
      ...common,
    },
    {
      artifactId: ARTIFACT_REDIRECT,
      sha256: TEST_ARTIFACT_SHA,
      bytes: good.length,
      contentType: "video/mp4",
      ...common,
    },
    {
      artifactId: ARTIFACT_EMPTY,
      sha256: sha256Hex(new Uint8Array()),
      bytes: 0,
      contentType: "video/mp4",
      ...common,
    },
    {
      artifactId: ARTIFACT_OVERSIZE,
      sha256: TEST_ARTIFACT_SHA,
      bytes: fixture.limits.maxArtifactBytes + 1,
      contentType: "video/mp4",
      ...common,
    },
    {
      artifactId: ARTIFACT_TEXT,
      sha256: TEST_ARTIFACT_SHA,
      bytes: good.length,
      contentType: "video/mp4",
      ...common,
    },
  ];
}

function statusPayload(job: Job, stateOverride?: ParkComfyOperationState) {
  const status = stateOverride ?? computeState(job);
  return {
    provider: PARK_COMFY_PROVIDER,
    protocol: PARK_COMFY_PROTOCOL,
    requestId: job.requestId,
    projectRef: job.projectId,
    jobId: `job_${sha256Hex(Buffer.from(job.requestId, "utf8")).slice(0, 16)}`,
    requestHash: sha256Hex(
      Buffer.from(`${job.requestId}\0${job.contextId}`, "utf8"),
    ),
    status,
    cancelRequested: job.cancelRequested,
    artifacts: status === "succeeded" ? artifactMetadata() : [],
    createdAt: job.createdAt,
    updatedAt: new Date().toISOString(),
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
): void {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.length),
  });
  res.end(body);
}

function sendData(res: ServerResponse, status: number, data: unknown): void {
  sendJson(res, status, { [fixture.envelope.dataKey]: data });
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  retryable = false,
): void {
  sendJson(res, status, {
    [fixture.envelope.errorKey]: {
      [fixture.envelope.codeKey]: code,
      [fixture.envelope.messageKey]: message,
      [fixture.envelope.retryableKey]: retryable,
    },
  });
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    total += buffer.length;
    if (total > 1_048_576) throw new Error("body too large");
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

async function handleSubmit(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req);
  if (!isRecord(body)) {
    sendError(res, 400, "invalid_request", "Invalid submit body.");
    return;
  }
  const requestId = safeId(body.requestId);
  const contextId = safeId(body.contextId);
  const context = body.context;
  const operation = body.operation;
  if (
    body.provider !== PARK_COMFY_PROVIDER ||
    body.protocol !== PARK_COMFY_PROTOCOL ||
    !requestId ||
    !contextId ||
    !isRecord(context) ||
    !safeId(context.projectId) ||
    !isRecord(operation)
  ) {
    sendError(res, 400, "invalid_request", "Invalid submit body.");
    return;
  }
  submitPosts += 1;
  const existing = jobs.get(requestId);
  if (existing) {
    if (
      existing.contextId !== contextId ||
      JSON.stringify(existing.operation) !== JSON.stringify(operation)
    ) {
      sendError(
        res,
        409,
        "operation_conflict",
        "Operation id was reused with different input.",
      );
      return;
    }
    existing.duplicateSubmitReplays += 1;
    sendData(res, 200, statusPayload(existing));
    return;
  }
  const job: Job = {
    requestId,
    contextId,
    projectId: context.projectId as string,
    operation,
    behavior: behaviorFor(requestId),
    createdAt: new Date().toISOString(),
    submitPosts: 1,
    duplicateSubmitReplays: 0,
    queries: 0,
    cancels: 0,
    cancelRequested: false,
    artifactGets: {},
  };
  jobs.set(requestId, job);
  if (job.behavior === "ambiguous") {
    // Accept admission, then lose the response without a status body.
    req.socket.destroy();
    return;
  }
  sendData(res, 202, statusPayload(job));
}

function handleQuery(res: ServerResponse, requestId: string): void {
  const job = jobs.get(requestId);
  if (!job) {
    sendError(res, 404, "not_found", "Operation was not found.");
    return;
  }
  job.queries += 1;
  if (job.behavior === "notfound") {
    sendError(res, 404, "not_found", "Operation was not found.");
    return;
  }
  sendData(res, 200, statusPayload(job));
}

async function handleCancel(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJsonBody(req);
  if (!isRecord(body)) {
    sendError(res, 400, "invalid_request", "Invalid cancel body.");
    return;
  }
  const requestId = safeId(body.requestId);
  const contextId = safeId(body.contextId);
  if (
    body.provider !== PARK_COMFY_PROVIDER ||
    body.protocol !== PARK_COMFY_PROTOCOL ||
    !requestId ||
    !contextId ||
    !safeId(body.cancelRequestId)
  ) {
    sendError(res, 400, "invalid_request", "Invalid cancel body.");
    return;
  }
  const job = jobs.get(requestId);
  if (!job) {
    sendError(res, 404, "not_found", "Operation was not found.");
    return;
  }
  if (job.contextId !== contextId) {
    sendError(res, 403, "forbidden", "Operation belongs to another context.");
    return;
  }
  if (job.behavior === "running") {
    sendError(
      res,
      422,
      "cancel_unsupported",
      "This fixture does not cancel a running operation.",
    );
    return;
  }
  job.cancels += 1;
  cancelPosts += 1;
  job.cancelRequested = true;
  if (job.behavior === "race") {
    job.forcedStatus = "succeeded";
    sendData(res, 200, statusPayload(job));
    return;
  }
  sendData(
    res,
    200,
    statusPayload(job, job.behavior === "queued" ? "queued" : undefined),
  );
}

function serveArtifact(res: ServerResponse, artifactId: string): void {
  if (artifactId === ARTIFACT_REDIRECT) {
    res.writeHead(302, {
      location: "/__park_comfy_test_redirect_target__",
      "content-length": "0",
    });
    res.end();
    return;
  }
  if (artifactId === ARTIFACT_TEXT || artifactId === ARTIFACT_BAD_MIME) {
    const text = Buffer.from("not a video", "utf8");
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(text.length),
    });
    res.end(text);
    return;
  }
  if (artifactId === ARTIFACT_EMPTY) {
    res.writeHead(200, {
      "content-type": "video/mp4",
      "content-length": "0",
    });
    res.end();
    return;
  }
  if (
    artifactId === ARTIFACT_GOOD ||
    artifactId === ARTIFACT_BAD_HASH ||
    artifactId === ARTIFACT_BAD_BYTES
  ) {
    const body = Buffer.from(TEST_ARTIFACT_BYTES);
    res.writeHead(200, {
      "content-type": "video/mp4",
      "content-length": String(body.length),
    });
    res.end(body);
    return;
  }
  sendError(res, 404, "not_found", "Artifact was not found.");
}

function handleArtifact(
  res: ServerResponse,
  requestId: string,
  artifactId: string,
): void {
  const job = jobs.get(requestId);
  if (!job) {
    sendError(res, 404, "not_found", "Operation was not found.");
    return;
  }
  artifactGets[artifactId] = (artifactGets[artifactId] ?? 0) + 1;
  job.artifactGets[artifactId] = (job.artifactGets[artifactId] ?? 0) + 1;
  serveArtifact(res, artifactId);
}

async function dispatch(
  key: ParkComfyEndpointKey,
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): Promise<void> {
  if (key === "capabilities") {
    if (req.method !== "GET") {
      sendError(res, 405, "method_not_allowed", "GET required.");
      return;
    }
    capabilitiesGets += 1;
    sendData(res, 200, {
      provider: PARK_COMFY_PROVIDER,
      protocol: PARK_COMFY_PROTOCOL,
      capabilities: buildParkComfyTestCapabilities(),
    });
    return;
  }
  if (key === "submit") {
    if (req.method !== "POST") {
      sendError(res, 405, "method_not_allowed", "POST required.");
      return;
    }
    await handleSubmit(req, res);
    return;
  }
  if (key === "query") {
    if (req.method !== "GET") {
      sendError(res, 405, "method_not_allowed", "GET required.");
      return;
    }
    handleQuery(res, params.requestId ?? "");
    return;
  }
  if (key === "cancel") {
    if (req.method !== "POST") {
      sendError(res, 405, "method_not_allowed", "POST required.");
      return;
    }
    await handleCancel(req, res);
    return;
  }
  if (key === "artifact") {
    if (req.method !== "GET") {
      sendError(res, 405, "method_not_allowed", "GET required.");
      return;
    }
    handleArtifact(res, params.requestId ?? "", params.artifactId ?? "");
  }
}

function testState() {
  return {
    capabilitiesGets,
    submitPosts,
    cancelPosts,
    redirectFollows,
    artifacts: artifactGets,
    jobs: [...jobs.values()].map((job) => ({
      requestId: job.requestId,
      contextId: job.contextId,
      projectId: job.projectId,
      behavior: job.behavior,
      createdAt: job.createdAt,
      submitPosts: job.submitPosts,
      duplicateSubmitReplays: job.duplicateSubmitReplays,
      queries: job.queries,
      cancels: job.cancels,
      cancelRequested: job.cancelRequested,
      status: computeState(job),
      artifactGets: job.artifactGets,
    })),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const remote = req.socket.remoteAddress ?? "";
  if (!LOOPBACK_REMOTE.has(remote)) {
    sendError(res, 403, "forbidden", "Fixture server is loopback only.");
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/__park_comfy_test_state__") {
    sendJson(res, 200, testState());
    return;
  }
  if (url.pathname === "/__park_comfy_test_redirect_target__") {
    redirectFollows += 1;
    sendJson(res, 200, { followed: true });
    return;
  }
  for (const matcher of matchers) {
    const match = matcher.regex.exec(url.pathname);
    if (!match) continue;
    const params: Record<string, string> = {};
    matcher.names.forEach((name, index) => {
      params[name] = decodeURIComponent(match[index + 1] ?? "");
    });
    await dispatch(matcher.key, req, res, params);
    return;
  }
  sendError(res, 404, "not_found", "Unknown fixture endpoint.");
}

const server = createServer((req, res) => {
  void handle(req, res).catch(() => {
    if (!res.headersSent) {
      sendError(res, 500, "internal_error", "Fixture server failed closed.");
    } else {
      res.destroy();
    }
  });
});

server.on("error", (error) => {
  console.error(error);
  process.exitCode = 1;
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address() as AddressInfo;
  writeFileSync(
    path.join(testDir, "ready.json"),
    JSON.stringify({ port: address.port, pid: process.pid }),
    "utf8",
  );
});

function shutdown(): void {
  server.close(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
