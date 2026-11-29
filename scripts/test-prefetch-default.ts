import assert from "node:assert/strict";

import { coercePublicPrefetchDepth } from "../lib/credentials/publicSettings";

for (const value of [0, "0"]) {
  assert.equal(coercePublicPrefetchDepth(value), 0, "explicit zero disables prefetch");
}

const defaultCases: [string, unknown][] = [
  ["missing localStorage entry", null],
  ["undefined preference", undefined],
  ["empty preference", ""],
  ["whitespace preference", " \t\n"],
  ["boolean false", false],
  ["boolean true", true],
  ["invalid string", "invalid"],
  ["NaN", Number.NaN],
  ["object", {}],
  ["empty array", []],
  ["zero array", [0]],
  ["noncanonical zero string", "00"],
  ["padded zero string", " 0 "],
  ["enabled preference", 1],
  ["stored enabled preference", "1"],
  ["legacy depth two", 2],
  ["stored legacy depth two", "2"],
];

for (const [label, value] of defaultCases) {
  assert.equal(coercePublicPrefetchDepth(value), 1, `${label} defaults to one layer`);
}

// Reopening a browser preserves an explicit local preference; a new profile
// reads null and must not accidentally behave like an explicit opt-out.
const stored = new Map<string, string>();
const key = "infiplot:branchPrefetchDepth";
const readPreference = () => coercePublicPrefetchDepth(stored.get(key) ?? null);
assert.equal(readPreference(), 1);
stored.set(key, "0");
assert.equal(readPreference(), 0);
stored.set(key, "1");
assert.equal(readPreference(), 1);
stored.delete(key);
assert.equal(readPreference(), 1);

console.log("PASS: prefetch defaults (23 assertions)");
