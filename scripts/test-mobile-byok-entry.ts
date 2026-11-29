import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

async function main(): Promise<void> {
  const mobileSource = await readFile(
    path.join(process.cwd(), "components", "MobileDreamFrameApp.tsx"),
    "utf8",
  );
  const settingsSource = await readFile(
    path.join(process.cwd(), "components", "SettingsModal.tsx"),
    "utf8",
  );
  const homeSource = await readFile(
    path.join(process.cwd(), "app", "[locale]", "page.tsx"),
    "utf8",
  );

assert.match(
  mobileSource,
  /import\s*\{[^}]*\bSettingsModal\b[^}]*\}\s*from "@\/components\/SettingsModal"/,
);
  assert.match(mobileSource, /我的 API（BYOK）/);
  assert.match(mobileSource, /打开我的 API 设置/);
  assert.match(mobileSource, /initialTab="models"/);
  assert.equal(mobileSource.includes("infiplot:model"), false);
  assert.equal(mobileSource.includes("infiplot:tts"), false);
  assert.equal(mobileSource.includes("platform_managed"), false);

  // Mobile must disclose the selected shared workspace source just as home
  // does, and refresh that decision after settings close. Checking personal
  // keys alone incorrectly labeled shared use as a platform-paid operation.
  assert.match(mobileSource, /fetchLocalModelCapabilities\(\)/);
  assert.match(mobileSource, /mode === "shared" \|\| \(mode === "auto" && !readStoredModelConfig\(\)\)/);
  assert.match(mobileSource, /sharedLocal=\{sharedModelsReady\}/);
  assert.match(mobileSource, /audioEnabled=\{!sharedModelsReady \|\| sharedSpeechReady\}/);
  assert.match(mobileSource, /\}, \[settingsOpen\]\)/);

  // Entering creation is navigation to the existing localized home form,
  // not a placeholder toast or a chargeable generation on navigation.
  assert.match(mobileSource, /if \(action\.title === "写一句故事"\) window\.location\.href = lp\("\/\?compose=1"\);/);
  // The home route normally renders only its mobile shell below md. An
  // explicit composition request must hide that shell and remove `hidden`
  // from the existing form wrapper, not merely navigate back to the feed.
  assert.match(homeSource, /setComposeRequested\(new URLSearchParams\(window\.location\.search\)\.get\("compose"\) === "1"\)/);
  assert.match(homeSource, /\{!composeRequested && <div className="md:hidden">/);
  assert.match(homeSource, /composeRequested \? "flex" : "hidden md:flex"/);
  assert.doesNotMatch(mobileSource, /\b(?:startSession|requestScene)\s*\(/);
  assert.match(mobileSource, /上传文档（预览）/);
  assert.match(mobileSource, /withMobileReturnTo\(lp\(activeStory\.href\)\)/);
  assert.match(mobileSource, /withMobileReturnTo\(lp\(story\.href\)\)/);
  assert.doesNotMatch(mobileSource, /withMobileReturnTo\([^\n]+, lp\("\/mobile"\)\)/);
  assert.match(mobileSource, /searchMobileStories\(stories, searchQuery\)/);
  assert.doesNotMatch(mobileSource, /已搜索：/);

  for (const modality of ["text", "image", "vision", "video"]) {
    assert.match(settingsSource, new RegExp(`key: "${modality}"`));
  }
  assert.match(settingsSource, /settings\.tts\.title/);
  assert.match(settingsSource, /\(\[0, 1\] as BranchPrefetchDepth\[\]\)/);
  assert.equal(
    settingsSource.includes("([0, 1, 2] as BranchPrefetchDepth[])"),
    false,
  );
  assert.match(settingsSource, /settings\.models\.costResponsibility/);
  assert.match(settingsSource, /settings\.models\.persistence/);

  console.log("mobile BYOK entry contract tests passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
