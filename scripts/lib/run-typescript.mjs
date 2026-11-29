/**
 * In-process TypeScript runner used when the sandbox forbids tsx/esbuild child
 * processes. Node 24 strips erasable TypeScript syntax natively; this hook only
 * adds Next-style extensionless and `@/` alias resolution. It starts no child
 * process, socket or server.
 */
import { existsSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const workspaceRoot = path.resolve(process.cwd());

const CANDIDATE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".mjs",
  ".js",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];

function probe(base) {
  for (const suffix of CANDIDATE_SUFFIXES) {
    const candidate = base + suffix;
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // Ignore unreadable candidates; the next resolution step reports it.
    }
  }
  return undefined;
}

function resolveFromParent(specifier, parentURL) {
  const parentPath = parentURL?.startsWith("file:")
    ? fileURLToPath(parentURL)
    : path.join(workspaceRoot, "index.ts");
  return probe(path.resolve(path.dirname(parentPath), specifier));
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const target = probe(path.join(workspaceRoot, specifier.slice(2)));
      if (target !== undefined) {
        return { url: pathToFileURL(target).href, shortCircuit: true };
      }
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      path.extname(specifier) === ""
    ) {
      const target = resolveFromParent(specifier, context.parentURL);
      if (target !== undefined) {
        return { url: pathToFileURL(target).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const entry = process.argv[2];
if (!entry) {
  console.error("usage: node --experimental-strip-types scripts/lib/run-typescript.mjs <entry.ts>");
  process.exit(2);
}
await import(pathToFileURL(path.resolve(entry)).href);
