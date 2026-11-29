import assert from "node:assert/strict";
import {
  chooseSupported,
  imageGenerationSizes,
  videoGenerationOptions,
} from "../lib/studio-media/generationOptions";
import type { StudioMediaSelection } from "../lib/studio-media/contracts";

const selection = (model: string, limits?: StudioMediaSelection["limits"], activationUnknown = false): StudioMediaSelection => ({
  id: `fixture:${model}`, label: model, model, operations: ["generate-video"], limits, activationUnknown,
});

const standard = videoGenerationOptions(selection("doubao-seedance-2-5-260628", {
  resolutions: ["1080p", "4k"], ratios: ["16:9", "adaptive", "9:16"],
  minDuration: 4, maxDuration: 30, supportsFirstFrame: true,
}));
assert.deepEqual(standard.resolutions, ["1080p", "4k"]);
assert.deepEqual(standard.ratios, ["16:9", "9:16", "adaptive"]);
assert.equal(standard.supportsFirstFrame, true);
assert.deepEqual(standard.duration, { min: 4, max: 30 });

const flash = videoGenerationOptions(selection("doubao-seedance-2-5-flash-261115", {
  resolutions: ["480p", "720p"], ratios: ["16:9", "adaptive"],
  minDuration: 4, maxDuration: 30, supportsFirstFrame: true,
}));
assert.deepEqual(flash.resolutions, ["480p", "720p"]);
assert.equal(chooseSupported("4k", flash.resolutions, "720p"), "720p");
assert.equal(chooseSupported("9:16", flash.ratios), "16:9");

for (const unknown of [selection("unknown"), selection("unknown", { resolutions: [], ratios: [] }),
  selection("claimed", { resolutions: ["4k"], ratios: ["adaptive"], minDuration: 4, maxDuration: 15 }, true)]) {
  const options = videoGenerationOptions(unknown);
  assert.deepEqual(options.resolutions, []);
  assert.equal(chooseSupported("4k", options.resolutions), "");
  assert.equal(options.supportsFirstFrame, false);
}

const image = selection("doubao-seedream", { sizes: ["2048x2048", "2560x1440"] });
assert.deepEqual(imageGenerationSizes(image), ["2048x2048", "2560x1440"]);
assert.deepEqual(imageGenerationSizes({ ...image, activationUnknown: true }), ["2048x2048", "2560x1440"]);
assert.equal(chooseSupported("3840x2160", imageGenerationSizes(image)), "2048x2048");
assert.deepEqual(imageGenerationSizes(selection("unknown-image")), []);

console.log("PASS studio media generation options: verified model limits and switch normalization");
