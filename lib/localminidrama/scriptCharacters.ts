import type { LocalMiniDramaCharacter } from "./types";

// Structural labels are not dialogue speakers or character-card names.
const COMMON_WORDS = new Set([
  "故事",
  "故事梗概",
  "人物卡",
  "角色表",
  "角色设定",
  "简介",
  "大纲",
  "标题",
  "剧名",
  "片名",
  "项目名",
  "梗概",
  "角色",
  "人物",
  "主角",
  "配角",
  "旁白",
  "镜头",
  "画面",
  "地点",
  "时间",
]);

export function inferCharacters(text: string): LocalMiniDramaCharacter[] {
  const candidates: LocalMiniDramaCharacter[] = [];
  const characterBlock = text.match(/(?:人物卡|角色表|角色设定)[：:]?\s*([\s\S]*?)(?=\n\s*(?:第\s*[0-9一二三四五六七八九十百千万]+\s*[集章幕]|EP|Episode)|$)/i)?.[1] || "";
  const lines = characterBlock.split("\n").map((line) => line.trim()).filter(Boolean);

  for (const line of lines) {
    const match = line.match(/^([^：:，,、\s]{2,12})[：:，,、\s]+(.+)$/);
    if (!match?.[1] || COMMON_WORDS.has(match[1])) continue;
    const name = match[1].replace(/^(角色|人物|姓名)/, "").trim();
    if (!name || COMMON_WORDS.has(name)) continue;
    const desc = match[2]?.trim() || "";
    candidates.push({
      name,
      role: candidates.length === 0 ? "主角" : "重要角色",
      description: desc.slice(0, 240),
      personality: desc.slice(0, 120),
      appearance: "",
      sort_order: candidates.length,
    });
  }

  const dialogueNames = Array.from(text.matchAll(/(?:^|\n)\s*([\u4e00-\u9fa5]{2,4})[：:]/g))
    .map((match) => match[1] || "")
    .filter((name) => !COMMON_WORDS.has(name));

  for (const name of new Set(dialogueNames)) {
    if (candidates.some((item) => item.name === name)) continue;
    candidates.push({
      name,
      role: candidates.length === 0 ? "主角" : "角色",
      description: "从剧本文本中识别出的角色，等待创作者补充人物卡。",
      personality: "",
      appearance: "",
      sort_order: candidates.length,
    });
  }

  if (candidates.length === 0) {
    return [
      {
        name: "主角",
        role: "主角",
        description: "从导入剧本中继续细化的人物。",
        personality: "由创作者补充",
        appearance: "",
        sort_order: 0,
      },
    ];
  }
  return candidates.slice(0, 12);
}
