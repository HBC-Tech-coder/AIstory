import assert from "node:assert/strict";

import {
  LOCAL_MINIDRAMA_EXPLICIT_STORYBOARD_LIMIT,
  normalizeExplicitStoryboardDrafts,
  parseExplicitStoryboardMarkers,
} from "../lib/localminidrama/storyboardDrafts";
import type { DreamFrameMiniDramaDraft } from "../lib/localminidrama/types";

assert.deepEqual(parseExplicitStoryboardMarkers("普通剧本文本，没有编号镜头。"), []);
const parsed = parseExplicitStoryboardMarkers(`镜头1：雨夜包裹
苏晚拆开包裹。
镜头2 录像回望
少女回头看向镜头。
SHOT 3: 空号来电
手机在雨声中亮起。`);
assert.equal(parsed.length, 3);
assert.deepEqual(parsed.map((row) => row.storyboard_number), [1, 2, 3]);
assert.deepEqual(
  parseExplicitStoryboardMarkers(
    Array.from(
      { length: LOCAL_MINIDRAMA_EXPLICIT_STORYBOARD_LIMIT + 1 },
      (_, index) => `镜头${index + 1}：过量`,
    ).join("\n"),
  ),
  [],
);
assert.throws(
  () =>
    normalizeExplicitStoryboardDrafts(
      Array.from(
        { length: LOCAL_MINIDRAMA_EXPLICIT_STORYBOARD_LIMIT + 1 },
        () => ({}),
      ),
    ),
  /limit exceeded/,
);
assert.throws(() => normalizeExplicitStoryboardDrafts(["bad"]), /entry is invalid/);

process.env.LOCAL_MINIDRAMA_BACKEND_URL = "http://127.0.0.1:5689";
process.env.LOCAL_MINIDRAMA_FRONTEND_URL = "http://127.0.0.1:4107";
const { createLocalMiniDramaDraft } = await import("../lib/localminidrama/server");

const calls: Array<{ path: string; method: string; body?: unknown }> = [];
let dramaReads = 0;
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = init?.method || "GET";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  calls.push({ path: url.pathname, method, body });
  let data: unknown = {};
  if (url.pathname === "/api/v1/dramas" && method === "POST") {
    data = { id: 77, title: "三镜测试" };
  } else if (url.pathname === "/api/v1/dramas/77" && method === "GET") {
    dramaReads += 1;
    data = {
      id: 77,
      title: "三镜测试",
      episodes: [
        {
          id: 912,
          drama_id: 77,
          episode_number: 1,
          title: "第一集",
          storyboards: dramaReads > 1 ? parsed.map((row, index) => ({ id: 100 + index, ...row })) : [],
        },
      ],
    };
  } else if (url.pathname === "/api/v1/storyboards" && method === "POST") {
    data = { id: calls.length };
  }
  return new Response(JSON.stringify({ success: true, data }), {
    status: method === "POST" ? 201 : 200,
    headers: { "Content-Type": "application/json" },
  });
};

const draft: DreamFrameMiniDramaDraft = {
  title: "三镜测试",
  summary: "测试",
  genre: "interactive-drama",
  style: "realistic",
  tags: [],
  sourceText: "镜头1 雨夜包裹\n镜头2 录像回望\n镜头3 空号来电",
  characters: [],
  episodes: [
    {
      id: 111,
      episode_number: 1,
      title: "第一集",
      storyboards: parsed.map((row) => ({
        ...row,
        episode_id: 111,
        id: 222,
      })) as never,
    },
  ],
  branches: [],
  continuation: {
    targetEpisodes: 1,
    firstBatchEpisodes: 1,
    keywords: [],
    gender: "X",
    artStyle: "realistic",
    plotStyle: "test",
    voice: "关闭",
    pacing: "test",
    branchMode: "single-line",
  },
};

await createLocalMiniDramaDraft(draft, fakeFetch);
const storyboardPosts = calls.filter(
  (call) => call.path === "/api/v1/storyboards" && call.method === "POST",
);
assert.equal(storyboardPosts.length, 3);
for (const [index, call] of storyboardPosts.entries()) {
  const body = call.body as Record<string, unknown>;
  assert.equal(body.episode_id, 912);
  assert.equal(body.storyboard_number, index + 1);
  assert.equal("id" in body, false);
}
assert.equal(calls.some((call) => call.path.includes("generation")), false);
const episodePut = calls.find(
  (call) => call.path === "/api/v1/dramas/77/episodes" && call.method === "PUT",
);
assert.ok(episodePut);
assert.equal(
  "storyboards" in ((episodePut.body as { episodes: Array<Record<string, unknown>> }).episodes[0] || {}),
  false,
);

console.log("LocalMiniDrama structured storyboard checks passed.");
