import "server-only";

import { ParkComfyError } from "../errors";
import type { ParkComfyTransport } from "../types";
import { ParkComfyR3Client } from "./client";
import { loadParkComfyR3ContractFile } from "./contract";
import {
  FileParkComfyOperationLedger,
  resolveParkComfyStateFile,
  type ParkComfyOperationLedger,
} from "./ledger";
import type { ParkComfyR3AuthHeader } from "./types";

export type ParkComfyR3ProductionOptions = {
  /** Host-owned authentication proof. Never a browser value or fixture token. */
  readonly authHeader: ParkComfyR3AuthHeader;
  /** Explicit durable ledger. When omitted, an env state path is required. */
  readonly ledger?: ParkComfyOperationLedger;
  readonly transport?: ParkComfyTransport;
  readonly now?: () => number;
};

/**
 * Production construction for the R3 client.
 *
 * It fails closed unless BOTH an explicit validated HTTP fixture and an explicit
 * state store (injected ledger or `PARK_COMFY_R3_STATE_FILE` /
 * `PARK_COMFY_R3_STATE_DIR`) are supplied. There is no built-in default origin,
 * fixture path or state location, and there is no in-memory fallback.
 */
export async function createParkComfyR3ProductionClientFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: ParkComfyR3ProductionOptions,
): Promise<ParkComfyR3Client> {
  if (!options || typeof options !== "object") {
    throw new ParkComfyError("auth_missing");
  }
  if (typeof options.authHeader !== "function") {
    throw new ParkComfyError("auth_missing");
  }
  const fixturePath = env.PARK_COMFY_R3_FIXTURE_PATH;
  if (typeof fixturePath !== "string" || !fixturePath.trim()) {
    throw new ParkComfyError("fixture_missing");
  }
  const serviceUrl = env.PARK_COMFY_R3_SERVICE_URL;
  if (typeof serviceUrl !== "string" || !serviceUrl.trim()) {
    throw new ParkComfyError("fixture_missing", {
      message: "PARK_COMFY_R3_SERVICE_URL is required; there is no default.",
    });
  }
  const frozen = await loadParkComfyR3ContractFile(fixturePath);
  let ledger = options.ledger;
  if (ledger === undefined) {
    const stateFile = resolveParkComfyStateFile({
      stateFile: env.PARK_COMFY_R3_STATE_FILE,
      stateDir: env.PARK_COMFY_R3_STATE_DIR,
    });
    ledger = new FileParkComfyOperationLedger(stateFile);
  }
  await ledger.open();
  return new ParkComfyR3Client({
    contract: frozen.contract,
    endpoint: { baseUrl: serviceUrl },
    ledger,
    authHeader: options.authHeader,
    ...(options.transport === undefined
      ? {}
      : { transport: options.transport }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}
