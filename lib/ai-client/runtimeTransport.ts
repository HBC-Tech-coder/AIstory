import type { ProviderConfig } from "@infiplot/types";
import type { GenerateImageOptions, GenerateImageResult } from "./image";

// Request-scoped, in-process adapters. Functions are never carried in browser DTOs.
type Transport = {
  chatFetch?: typeof fetch;
  image?: (prompt: string, options?: GenerateImageOptions) => Promise<GenerateImageResult>;
};
const transports = new WeakMap<ProviderConfig, Transport>();
export function bindRuntimeTransport(config: ProviderConfig, transport: Transport): void {
  transports.set(config, transport);
}
export function runtimeTransport(config: ProviderConfig): Transport | undefined {
  return transports.get(config);
}
