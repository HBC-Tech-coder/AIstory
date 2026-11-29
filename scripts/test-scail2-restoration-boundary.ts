import assert from "node:assert/strict";

import { scail2MediaOwnerProjects } from "../lib/providers/comfyui/scail2Media.ts";
import { releaseIdleScail2ModelCache } from "../lib/providers/comfyui/transport.ts";
import type { StoredGenerationJob } from "../lib/generation-jobs/types.ts";

const url = "/api/aistory-cache/media/" + "a".repeat(64) + ".mp4";
const jobs = [{
  provider: "comfyui", input: { scail2Restore: { projectId: 7 } },
  artifact: { url }, rawArtifact: { url: "/api/aistory-cache/media/" + "b".repeat(64) + ".mp4" },
}] as StoredGenerationJob[];
assert.deepEqual(scail2MediaOwnerProjects(jobs, "a".repeat(64) + ".mp4"), [7]);
assert.deepEqual(scail2MediaOwnerProjects(jobs, "b".repeat(64) + ".mp4"), [7]);
assert.deepEqual(scail2MediaOwnerProjects(jobs, "c".repeat(64) + ".mp4"), []);

const generator = { enabled: true, baseUrl: "http://127.0.0.1:8189" };
const restoration = { enabled: true, baseUrl: "http://127.0.0.1:8188" };
let freePosts = 0;
await assert.rejects(() => releaseIdleScail2ModelCache(generator, restoration,
  (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/free") && init?.method === "POST") freePosts++;
    return Response.json({ queue_running: [[1, "other-job"]], queue_pending: [] });
  }) as typeof fetch));
assert.equal(freePosts, 0, "busy GPU queue must never receive /free");
let reads = 0;
await releaseIdleScail2ModelCache(generator, restoration,
  (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/free")) {
      assert.equal(init?.method, "POST"); freePosts++;
      assert.deepEqual(JSON.parse(String(init?.body)), { unload_models: true, free_memory: true });
      return new Response(null, { status: 200 });
    }
    reads++;
    return Response.json({ queue_running: [], queue_pending: [] });
  }) as typeof fetch);
assert.equal(freePosts, 1);
assert.equal(reads, 4, "both queues are checked before and after release");
console.log("SCAIL2 restoration media and idle GPU boundary PASS");
