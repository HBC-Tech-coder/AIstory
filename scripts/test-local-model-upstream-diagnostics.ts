import assert from "node:assert/strict";
import { safeUpstreamCause } from "../lib/local-models/upstreamDiagnostics";

const connection = new Error("fetch failed SECRET https://private.invalid", {
  cause: Object.assign(new Error("connect to private hostname"), { code: "UND_ERR_CONNECT_TIMEOUT", address: "private-host", headers: "API_KEY" }),
});
assert.deepEqual(safeUpstreamCause(connection), { name: "TransportError", code: "UND_ERR_CONNECT_TIMEOUT" });
assert.equal(safeUpstreamCause(new AggregateError([Object.assign(new Error("private"), { code: "ECONNREFUSED" })])).code, "ECONNREFUSED");
assert.equal(safeUpstreamCause(new DOMException("private", "AbortError")).code, "request_aborted");
assert.deepEqual(safeUpstreamCause(Object.assign(new Error("private"), { code: "AISTORY_ARK_DOH_TIMEOUT" })), { name: "TransportError", code: "AISTORY_ARK_DOH_TIMEOUT" });
assert.equal(safeUpstreamCause({ code: "SECRET", name: "private", message: "key" }).code, "unclassified_transport_failure");
const cyclic: { cause?: unknown } = {}; cyclic.cause = cyclic;
assert.equal(safeUpstreamCause(cyclic).code, "unclassified_transport_failure");
assert.doesNotMatch(JSON.stringify(safeUpstreamCause(connection)), /SECRET|private|API_KEY/);
console.log("upstream diagnostics: fixed code-only causes, aggregate, abort and secret redaction passed");
