import "server-only";

import { readFile } from "node:fs/promises";

import { ParkComfyClient } from "./client";
import { ParkComfyError } from "./errors";
import { validateParkComfyFixture } from "./fixture";
import type {
  ParkComfyEndpointFixture,
  ParkComfyTransport,
} from "./types";

/**
 * Load an explicit factory fixture from a server-only file. Missing or invalid
 * files fail closed with no built-in default path or endpoint map.
 */
export async function loadParkComfyFixtureFile(
  filePath: unknown,
): Promise<ParkComfyEndpointFixture> {
  if (
    typeof filePath !== "string" ||
    !filePath.trim() ||
    filePath.includes("\0")
  ) {
    throw new ParkComfyError("fixture_missing");
  }
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    throw new ParkComfyError("fixture_missing");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ParkComfyError("fixture_invalid");
  }
  return validateParkComfyFixture(raw);
}

/**
 * Candidate verified-video-byte MEDIA PORT construction, retained for a future
 * media slice only. It is not the park-comfy R3 production path: it has no
 * durable operation ledger and must never be used to submit R3 jobs. The R3
 * factory lives in `lib/park-comfy/r3/production.ts` and requires both a frozen
 * contract and an explicit durable state store.
 */
export async function createParkComfyMediaPortClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { transport?: ParkComfyTransport } = {},
): Promise<ParkComfyClient> {
  const filePath = env.PARK_COMFY_FIXTURE_PATH;
  if (!filePath) throw new ParkComfyError("fixture_missing");
  const fixture = await loadParkComfyFixtureFile(filePath);
  return new ParkComfyClient({
    fixture,
    ...(options.transport === undefined
      ? {}
      : { transport: options.transport }),
  });
}
