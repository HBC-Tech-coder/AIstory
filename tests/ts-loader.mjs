// Minimal TS loader for the shared-local-provider tests.
//
// The workspace intentionally has no node_modules. We reuse the read-only
// TypeScript compiler from the live checkout (as allowed by the task) and
// transpile just the modules under test, so these are real compiled-TS tests,
// not source string checks.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, "..");
const LIVE_TYPESCRIPT =
  "D:/aistory-park-comfy-20261120/node_modules/typescript";
const ts = require(LIVE_TYPESCRIPT);

const cache = new Map();

function resolveFile(specifier, fromFile) {
  let candidate;
  if (specifier.startsWith("@/")) {
    candidate = path.join(repoRoot, specifier.slice(2));
  } else if (specifier.startsWith("@infiplot/types")) {
    candidate = path.join(repoRoot, "lib/types/index.ts");
  } else if (specifier.startsWith(".")) {
    candidate = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }

  const attempts = [
    candidate,
    `${candidate}.ts`,
    `${candidate}.tsx`,
    path.join(candidate, "index.ts"),
    path.join(candidate, "index.tsx"),
  ];
  for (const attempt of attempts) {
    if (fs.existsSync(attempt) && fs.statSync(attempt).isFile()) return attempt;
  }
  throw new Error(`Cannot resolve ${specifier} from ${fromFile}`);
}

function loadFile(filePath) {
  const absolute = path.resolve(filePath);
  const cached = cache.get(absolute);
  if (cached) return cached.exports;

  const source = fs.readFileSync(absolute, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: absolute,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      isolatedModules: true,
    },
  });

  const module = { exports: {} };
  cache.set(absolute, module);
  const localRequire = (specifier) => {
    const resolved = resolveFile(specifier, absolute);
    if (resolved) return loadFile(resolved);
    const native = require(specifier);
    return native;
  };
  const wrapper = vm.runInThisContext(
    `(function (exports, require, module, __filename, __dirname) {\n${outputText}\n})`,
    { filename: absolute },
  );
  wrapper(module.exports, localRequire, module, absolute, path.dirname(absolute));
  return module.exports;
}

export function loadTs(relativePath) {
  return loadFile(path.join(repoRoot, relativePath));
}

export const ROOT = repoRoot;
