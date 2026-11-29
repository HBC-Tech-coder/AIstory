import { createHash } from "node:crypto";

import type { ComfyUIWorkflowDocument } from "./types";

/** The one locally verified SCAIL2 recipe: 832×480, 24 fps, six steps. */
export const SCAIL2_V1 = {
  width: 832,
  height: 480,
  fps: 24,
  steps: 6,
  maxFrames: 545,
} as const;

/** Sorted-key SHA-256 of the delivered, successful API graph. */
export const SCAIL2_V1_GRAPH_SHA256 =
  "2942da1aef12e85f4be98ece9896e47084487eefe7299f4f27d5d2d77652f72b";

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

export type Scail2V1Inputs = Readonly<{
  motionVideo: string;
  characterImage: string;
  prompt: string;
  frames: number;
  outputPrefix: string;
}>;

function inputNode(
  graph: ComfyUIWorkflowDocument,
  id: string,
  classType: string,
): Record<string, unknown> {
  const node = graph[id];
  if (node?.class_type !== classType || !node.inputs) {
    throw new Error("SCAIL2 v1 workflow does not match the verified graph.");
  }
  return node.inputs;
}

function safeInput(value: string, extension: RegExp): string {
  if (
    !/^aistory(?:-[a-z0-9-]+)?\/[a-f0-9-]{20,80}\.[a-z0-9]+$/i.test(value) ||
    !extension.test(value)
  ) {
    throw new Error("SCAIL2 source must be a server-staged Comfy input.");
  }
  return value;
}

/**
 * Clone the operator-owned successful API graph and change only reviewed
 * inputs. This function never reads a path, uploads bytes or queues a prompt.
 * An optional left/right mirror must be applied to a separate validated source
 * video before calling this function; SCAIL2's sort_by has no reverse option.
 */
export function buildScail2V1Workflow(
  verifiedGraph: ComfyUIWorkflowDocument,
  input: Scail2V1Inputs,
): ComfyUIWorkflowDocument {
  if (
    createHash("sha256").update(stableJson(verifiedGraph)).digest("hex") !==
    SCAIL2_V1_GRAPH_SHA256
  ) {
    throw new Error("SCAIL2 v1 graph fingerprint differs from the accepted result.");
  }
  if (
    !Number.isSafeInteger(input.frames) ||
    input.frames < 48 ||
    input.frames > 543
  ) {
    throw new Error("SCAIL2 v1 supports 48–543 content frames at 24 fps.");
  }
  // SCAIL2's segment length is 4n+1. Preserve the caller's content frame
  // count separately so downstream delivery can trim the padding, rather than
  // presenting the padded model output as the requested duration.
  const modelFrames = Math.ceil((input.frames - 1) / 4) * 4 + 1;
  const prompt = input.prompt.trim();
  if (
    prompt.length < 3 ||
    prompt.length > 1000 ||
    /[|\r\n\u0000-\u001f\u007f]/.test(prompt)
  ) {
    throw new Error("SCAIL2 prompt must be one line without separators.");
  }
  if (!/^aistory_scail2\/[a-f0-9-]{20,80}$/i.test(input.outputPrefix)) {
    throw new Error("SCAIL2 output prefix is invalid.");
  }
  const video = safeInput(input.motionVideo, /\.mp4$/i);
  const image = safeInput(input.characterImage, /\.(?:png|jpe?g|webp)$/i);
  const graph = structuredClone(verifiedGraph);
  const loader = inputNode(graph, "14", "VHS_LoadVideo");
  const imageLoader = inputNode(graph, "16", "LoadImage");
  const imageResize = inputNode(graph, "18", "ImageResizeKJv2");
  const scail = inputNode(graph, "2", "SCAIL2ScheduledLongVideoWithSAM");
  const scheduler = inputNode(graph, "8", "BasicScheduler");
  const output = inputNode(graph, "100", "VHS_VideoCombine");
  // Exact topology and recipe checks prevent an imported graph from silently
  // selecting a different model, step count, input, or output node.
  if (
    JSON.stringify(scail.pose_video) !== '["14",0]' ||
    JSON.stringify(scail.reference_1) !== '["18",0]' ||
    JSON.stringify(imageResize.image) !== '["16",0]' ||
    JSON.stringify(output.images) !== '["2",0]' ||
    scheduler.steps !== SCAIL2_V1.steps ||
    scail.mode !== "animation" ||
    scail.sam_max_objects !== 2 ||
    output.format !== "video/h264-mp4"
  ) {
    throw new Error("SCAIL2 v1 workflow recipe has changed.");
  }
  const oldPlan = String(scail.segment_plan ?? "");
  const parts = oldPlan.split("|").map((part) => part.trim());
  if (parts.length !== 5 || parts[1] !== "1" || parts[4] !== "5") {
    throw new Error("SCAIL2 v1 segment plan has changed.");
  }
  loader.video = video;
  loader.force_rate = SCAIL2_V1.fps;
  loader.custom_width = SCAIL2_V1.width;
  loader.custom_height = SCAIL2_V1.height;
  loader.frame_load_cap = modelFrames;
  imageLoader.image = image;
  imageResize.width = SCAIL2_V1.width;
  imageResize.height = SCAIL2_V1.height;
  scail.segment_plan = `${modelFrames} | 1 | ${prompt} | ${parts[3]} | 5`;
  scail.max_frames = modelFrames;
  scail.sort_by = "left_to_right";
  output.frame_rate = SCAIL2_V1.fps;
  output.filename_prefix = input.outputPrefix;
  return graph;
}
