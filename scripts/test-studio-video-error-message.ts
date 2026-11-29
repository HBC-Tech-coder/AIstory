import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StudioVideoErrorNotice } from "../components/StudioVideoErrorNotice";
import { videoErrorMessage } from "../lib/studio-media/videoErrorMessage";

assert.match(videoErrorMessage("provider_output_expired"), /链接已过期.*无法继续获取/);
assert.match(videoErrorMessage("download_failed"), /下载失败.*重新获取.*不会再次生成/);
assert.match(videoErrorMessage("provider_rate_limited", undefined, 21), /等待 21 秒/);
assert.match(videoErrorMessage("submission_uncertain"), /勿重复点击生成/);
assert.equal(videoErrorMessage("unknown", "服务端错误"), "服务端错误");

const expired = renderToStaticMarkup(createElement(StudioVideoErrorNotice, {
  message: videoErrorMessage("provider_output_expired"),
  retrievable: false,
  jobQueryFailed: false,
  retryDisabled: false,
  onRetryDelivery: () => {},
  onRetryJobQuery: () => {},
}));
const temporary = renderToStaticMarkup(createElement(StudioVideoErrorNotice, {
  message: videoErrorMessage("download_failed"),
  retrievable: true,
  jobQueryFailed: false,
  retryDisabled: false,
  onRetryDelivery: () => {},
  onRetryJobQuery: () => {},
}));
assert.match(expired, /链接已过期/);
assert.doesNotMatch(expired, /重新获取结果/);
assert.match(temporary, /下载失败/);
assert.match(temporary, /重新获取结果/);

if (process.argv.includes("--write-browser-fixture")) {
  const target = path.resolve("runs/browser-acceptance-20261121/studio-video-error-fixture.html");
  const html = `<!doctype html><html lang="zh"><meta charset="utf-8"><title>Studio 视频交付状态合成夹具</title><style>body{font:16px sans-serif;max-width:760px;margin:48px auto;color:#242638}section{padding:24px;margin:24px 0;border:1px solid #ddd;background:#fff4f4}button{margin-top:10px;padding:8px 16px}</style><h1>Studio 视频交付状态合成夹具</h1><p>合成状态，仅验证真实组件的中文提示和按钮显示；不含用户任务、凭据或服务商请求。</p><section><h2>过期且无法收件</h2>${expired}</section><section><h2>临时下载失败</h2>${temporary}</section></html>`;
  fs.writeFileSync(target, html, "utf8");
  process.stdout.write(`browserFixture=${target}\n`);
}

process.stdout.write("Studio video error projection/render: 9/9 PASS\n");
