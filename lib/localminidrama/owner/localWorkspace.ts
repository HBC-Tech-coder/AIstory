import "server-only";

import { createHash } from "node:crypto";
import { isLoopbackHost } from "@/lib/security/host";

export const LOCAL_WORKSPACE_OWNER_KEY = createHash("sha256")
  .update("aistory:localminidrama:loopback-shared-workspace:v1")
  .digest("hex");

/** Explicit development-only switch. Never trust a browser supplied actor. */
export function isLocalMiniDramaWorkspaceRequest(request: Request): boolean {
  if (process.env.NODE_ENV === "production" ||
      process.env.AISTORY_LOCALMINIDRAMA_WORKSPACE_MODE !== "loopback-shared-v1") return false;
  // The LAN gateway strips client supplied markers and stamps its own. A
  // proxied request must keep the ordinary authenticated owner boundary.
  if (request.headers.has("x-aistory-lan-gateway")) return false;
  const host = request.headers.get("host");
  if (!isLoopbackHost(host) || !isLoopbackHost(new URL(request.url).host)) return false;
  // A LAN gateway must preserve the remote peer in these fields. Reject every
  // non-loopback hop rather than accepting a forged first/last address.
  for (const name of ["x-forwarded-for", "x-forwarded-host", "x-real-ip"]) {
    const value = request.headers.get(name);
    if (value && value.split(",").some((part) => !isLoopbackHost(part.trim()))) return false;
  }
  if (request.headers.has("forwarded")) return false;
  return true;
}
