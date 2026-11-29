import { createHash } from "node:crypto";

import type { ComfyUIWorkflowDocument } from "./types";

/** Exact API graph accepted on the isolated 8188 SeedVR2 runtime. */
export const SEEDVR2_V1_GRAPH_SHA256 =
  "6f047f977e2cbbeb183b836007a9759b32488d29e0a2824079ad45729996b17e";

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function buildSeedVR2V1Workflow(
  verifiedGraph: ComfyUIWorkflowDocument,
  input: { video: string; contentFrames: number; outputPrefix: string },
): ComfyUIWorkflowDocument {
  if (createHash("sha256").update(stableJson(verifiedGraph)).digest("hex") !==
    SEEDVR2_V1_GRAPH_SHA256) {
    throw new Error("SeedVR2 v1 graph differs from the verified recipe.");
  }
  if (!Number.isSafeInteger(input.contentFrames) ||
    input.contentFrames < 48 || input.contentFrames > 543 ||
    !/^aistory-seedvr2\/[a-f0-9-]{36}\.mp4$/i.test(input.video) ||
    !/^aistory_seedvr2\/[a-f0-9-]{36}$/i.test(input.outputPrefix)) {
    throw new Error("SeedVR2 input must be a server-staged video and bounded frame count.");
  }
  const graph = structuredClone(verifiedGraph);
  const loader = graph["1"];
  const upscaler = graph["4"];
  const output = graph["5"];
  if (loader?.class_type !== "VHS_LoadVideo" ||
    upscaler?.class_type !== "SeedVR2VideoUpscaler" ||
    output?.class_type !== "VHS_VideoCombine" ||
    JSON.stringify(upscaler.inputs.image) !== '["1",0]' ||
    JSON.stringify(output.inputs.images) !== '["4",0]' ||
    output.inputs.format !== "video/h264-mp4" ||
    output.inputs.frame_rate !== 24) {
    throw new Error("SeedVR2 v1 topology has changed.");
  }
  loader.inputs.video = input.video;
  loader.inputs.frame_load_cap = input.contentFrames;
  output.inputs.filename_prefix = input.outputPrefix;
  return graph;
}
