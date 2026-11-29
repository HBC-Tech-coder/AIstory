import type { NextConfig } from "next";
import { readdirSync } from "node:fs";
import path from "node:path";

import { WORLD_MODEL_DEMO_REWRITES } from "./lib/world-model-demos/rewrites";
import { LINGHAO_PASSPORT_V4_CLIENT_SECRET_FILE_PATH } from "./lib/auth/linghaoPassportV4SecretFile";

// Next's file tracer can mistake literal fs/spawn paths for deployable assets.
// On Windows its glob matcher does not match backslash paths reliably, so add
// exact current filenames as well. This walks names only and never opens data.
function windowsRuntimeFileExcludes(): string[] {
  if (process.platform !== "win32") return [];
  const files: string[] = [];
  const visit = (relative: string) => {
    let entries;
    try {
      entries = readdirSync(path.join(__dirname, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.posix.join(relative.replaceAll("\\", "/"), entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile()) files.push(child);
    }
  };
  for (const entry of readdirSync(__dirname, { withFileTypes: true })) {
    if (/^(?:\.aistory-|\.test-|\.tmp$|runs$|qa$|deploy$|release-evidence$|deepseek-tasks$|Downloads$)/.test(entry.name)) {
      if (entry.isDirectory()) visit(entry.name);
      else if (entry.isFile()) files.push(entry.name);
    } else if (entry.isFile() && /^\.env(?:\.|$)/.test(entry.name)) {
      files.push(entry.name);
    }
  }
  for (const relative of [
    "vendor/localminidrama/backend-node/data",
    "vendor/localminidrama/backend-node/storage",
    "vendor/localminidrama/backend-node/configs",
    "vendor/localminidrama/frontweb/dist",
  ]) visit(relative);
  return files;
}

const runtimeTraceExcludes = [
  ".aistory-*/**/*",
  ".test-*/**/*",
  "runs/**/*",
  ".tmp/**/*",
  ".env*",
  "vendor/localminidrama/**/data/**/*",
  "vendor/localminidrama/**/storage/**/*",
  "vendor/localminidrama/backend-node/configs/**/*",
  "vendor/localminidrama/frontweb/dist/**/*",
  "**/client-secret.v1",
  "**/powershell.exe",
  ...windowsRuntimeFileExcludes(),
  ...(process.platform === "win32"
    ? [
        LINGHAO_PASSPORT_V4_CLIENT_SECRET_FILE_PATH.replaceAll("\\", "/"),
        path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe").replaceAll("\\", "/"),
      ]
    : []),
];

const config: NextConfig = {
  output: process.env.BUILD_STANDALONE === "true" ? "standalone" : undefined,
  outputFileTracingExcludes: {
    "/*": runtimeTraceExcludes,
    "next-server": runtimeTraceExcludes,
  },
  images: {
    // The packaged desktop runtime must never mutate its installation tree by
    // creating `.next/cache/images` entries. Steam release assets are already
    // reviewed derivatives, so serve them directly for this explicit build.
    unoptimized: process.env.AISTORY_STEAM_OFFLINE_BUILD === "true",
  },
  serverExternalPackages: ["ali-oss"],
  allowedDevOrigins: ["localhost", "127.0.0.1", "192.168.3.11", "192.168.110.254"],
  reactStrictMode: true,
  typedRoutes: false,
  // Keep the original request origin for middleware's same-origin locale rewrite.
  // Otherwise NextURL's loopback normalization can cause HTTPS self-proxying.
  skipProxyUrlNormalize: true,
  turbopack: {
    root: process.env.AISTORY_STEAM_TURBOPACK_ROOT || __dirname,
  },
  // /public defaults to `max-age=0, must-revalidate`; pin the stable /home/* covers + first-act JSON for 1y so browsers/CDN stop re-downloading them.
  async headers() {
    return [
      {
        source: "/home/:path*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
        ],
      },
    ];
  },
  async rewrites() {
    return {
      beforeFiles: WORLD_MODEL_DEMO_REWRITES,
      afterFiles: [],
      fallback: [],
    };
  },
};

export default config;
