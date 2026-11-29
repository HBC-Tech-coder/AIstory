import assert from "node:assert/strict";
import { runAdminConsoleAction } from "../lib/admin/consoleAction";

async function simulate(fetcher: typeof fetch) {
  const busy: boolean[] = [];
  const messages: string[] = [];
  let snapshots = 0;
  let sessionEnded = 0;
  let requests = 0;
  await runAdminConsoleAction({ action: "provider.save" }, {
    setBusy: (value) => { busy.push(value); },
    setMessage: (value) => { messages.push(value); },
    setSnapshot: () => { snapshots += 1; },
    onSessionEnded: () => { sessionEnded += 1; },
  }, async (url, init) => {
    requests += 1;
    assert.equal(url, "/api/admin/actions");
    assert.equal(init?.method, "POST");
    return fetcher(url, init);
  });
  assert.deepEqual(busy, [true, false], "every terminal path releases disabled controls");
  assert.equal(requests, 1, "mutations must never be retried automatically");
  return { messages, snapshots, sessionEnded };
}

for (const fetcher of [
  async () => { throw new Error("private provider credential/network failure"); },
  async () => new Response("<html>gateway unavailable</html>", { status: 502 }),
]) {
  const result = await simulate(fetcher);
  assert.match(result.messages.at(-1)!, /无法确认操作结果/);
  assert.doesNotMatch(result.messages.join(" "), /private|credential|gateway/);
  assert.equal(result.snapshots, 0);
}
for (const status of [401, 403]) {
  const result = await simulate(async () => new Response("", { status }));
  assert.equal(result.sessionEnded, 1);
  assert.equal(result.snapshots, 0);
}
const rejected = await simulate(async () => Response.json({ error: "配置无效" }, { status: 400 }));
assert.equal(rejected.messages.at(-1), "配置无效");
const empty = await simulate(async () => Response.json(null));
assert.equal(empty.messages.at(-1), "操作失败");
const success = await simulate(async () => Response.json({ snapshot: { overview: {} } }));
assert.equal(success.snapshots, 1);
assert.match(success.messages.at(-1)!, /操作已完成/);
console.log("admin console action: 7 failure/success/loading-state cases passed");
