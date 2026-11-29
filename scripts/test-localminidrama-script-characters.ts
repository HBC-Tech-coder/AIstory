import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inferCharacters } from "../lib/localminidrama/scriptCharacters";

// Exercise the actual default script displayed by the Studio, including headings.
const studioSource = readFileSync(new URL("../components/LocalMiniDramaStudio.tsx", import.meta.url), "utf8");
const defaultScript = studioSource.match(/const DEFAULT_SCRIPT = `([\s\S]*?)`;/)?.[1];
assert.ok(defaultScript?.includes("《雨巷回声》"));
const characters = inferCharacters(defaultScript);
assert.deepEqual(characters.map((character) => character.name), ["苏晚", "沈砚", "阿梨"]);
assert.match(characters[0].description ?? "", /纪录片剪辑师/);
assert.deepEqual(characters.map((character) => character.sort_order), [0, 1, 2]);

// Heading exclusions must preserve real dialogue speakers and card order.
assert.deepEqual(inferCharacters(`剧名：雨巷回声
简介：故事简介
人物卡：
苏晚：剪辑师
第 1 集：来电
沈砚：你听见了吗？
苏晚：听见了。
阿梨：不要进巷子。`).map((character) => character.name), ["苏晚", "沈砚", "阿梨"]);
assert.deepEqual(inferCharacters("故事梗概：一段尚未设定角色的故事。\n人物卡：").map((character) => character.name), ["主角"]);

console.log("localminidrama script characters: default script and dialogue regressions passed");
