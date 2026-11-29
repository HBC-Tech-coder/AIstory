/**
 * Test-only `next/headers` shim for the bundled focused acceptance script.
 * The synthetic authentication dependencies never call these request-context
 * helpers, so reaching them is a hard test error.
 */
function unavailable(): never {
  throw new Error("next/headers is not available in the bundled focused test.");
}

export function cookies(): never {
  return unavailable();
}

export function headers(): never {
  return unavailable();
}

export function draftMode(): never {
  return unavailable();
}
