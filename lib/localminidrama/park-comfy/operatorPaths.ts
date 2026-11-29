import "server-only";

import path from "node:path";

import { LocalMiniDramaParkComfyError } from "./errors";

const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Strict private server-only path selector.
 *
 * Every operator-supplied config/plan/journal file must be an explicit absolute
 * path outside any `public` directory. Nothing here reads or writes the file,
 * so a rejected selector never touches the filesystem or a host.
 */
export function assertPrivateOperatorPath(
  value: unknown,
  label: string,
): string {
  if (typeof value !== "string" || !value.trim() || CONTROL.test(value)) {
    throw new LocalMiniDramaParkComfyError("state_store_path_unsafe", {
      message: `The ${label} path is missing.`,
    });
  }
  if (!path.isAbsolute(value)) {
    throw new LocalMiniDramaParkComfyError("state_store_path_unsafe", {
      message: `The ${label} path must be an explicit absolute server path.`,
    });
  }
  const resolved = path.resolve(value);
  if (
    resolved
      .split(path.sep)
      .some((segment) => segment.toLowerCase() === "public")
  ) {
    throw new LocalMiniDramaParkComfyError("state_store_path_unsafe", {
      message: `The ${label} path must not live under a public directory.`,
    });
  }
  return resolved;
}
