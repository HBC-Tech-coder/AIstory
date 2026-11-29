export function coercePublicPrefetchDepth(value: unknown): 0 | 1 {
  // Missing storage values must retain the default next-layer prefetch.
  return value === 0 || value === "0" ? 0 : 1;
}
