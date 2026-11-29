const NETWORK_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
  "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED",
  "AISTORY_ARK_DOH_TIMEOUT", "AISTORY_ARK_DOH_UNAVAILABLE", "AISTORY_ARK_DOH_HTTP_ERROR",
  "AISTORY_ARK_DOH_INVALID_RESPONSE", "AISTORY_ARK_DOH_NO_PUBLIC_IPV4",
]);

/** Preserve only fixed transport classifications; raw provider errors can contain secrets. */
export function safeUpstreamCause(error: unknown): { name: string; code: string } {
  const pending = [error];
  const seen = new Set<unknown>();
  for (let inspected = 0; pending.length && inspected < 8; inspected++) {
    const item = pending.shift();
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    const code = Object.getOwnPropertyDescriptor(item, "code")?.value;
    if (typeof code === "string" && NETWORK_CODES.has(code)) return { name: "TransportError", code };
    const name = item instanceof Error ? item.name : Object.getOwnPropertyDescriptor(item, "name")?.value;
    if (name === "AbortError" || name === "TimeoutError") return { name, code: name === "AbortError" ? "request_aborted" : "request_timeout" };
    pending.push(Object.getOwnPropertyDescriptor(item, "cause")?.value);
    const errors = Object.getOwnPropertyDescriptor(item, "errors")?.value;
    if (Array.isArray(errors)) pending.push(...errors.slice(0, 8));
  }
  return { name: "TransportError", code: "unclassified_transport_failure" };
}
