import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const shell = await readFile(
  path.join(process.cwd(), "components", "CreatorStudioShell.tsx"),
  "utf8",
);
const panel = await readFile(
  path.join(process.cwd(), "components", "CreatorProjectContextPanel.tsx"),
  "utf8",
);

assert.match(shell, /const \[capabilityChecked, setCapabilityChecked\] = useState\(false\)/);
assert.match(shell, /setCapabilities\(local\);\s*setCapabilityChecked\(true\)/);
assert.match(shell, /const localChecking = !capabilityChecked/);
assert.match(shell, /localChecking \? "检查中" : localReady \? "已连接" : "未连接"/);
assert.match(shell, /正在检查本地制作引擎/);
assert.match(shell, /\) : !localReady \? \(/);

assert.match(shell, /projectList\.status === 401 \|\| projectList\.status === 403/);
assert.match(shell, /setProjectListState\("login"\)/);
assert.match(shell, /projectList\.payload\?\.ok !== true/);
assert.match(shell, /setProjectListState\("ready"\)/);
assert.match(shell, /setProjectContextState\("empty"\)/);

assert.match(panel, /state === "login"[\s\S]*?"请先登录"/);
assert.match(panel, /state === "error"[\s\S]*?"项目暂不可用"/);
assert.match(panel, /: "暂无项目"/);
assert.match(panel, /projects\.map\(\(project\)/);

console.log("PASS_CREATOR_STUDIO_CONNECTION_PROJECTION");
