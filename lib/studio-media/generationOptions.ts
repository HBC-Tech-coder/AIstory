import type { StudioMediaSelection } from "./contracts";

const VIDEO_RESOLUTIONS = ["480p", "720p", "1080p", "4k"] as const;
const VIDEO_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "adaptive"] as const;
const IMAGE_SIZES = ["2048x2048", "2560x1440", "1440x2560", "3840x2160"] as const;

function intersect(declared: readonly string[] | undefined, known: readonly string[]): string[] {
  if (!declared) return [];
  return known.filter(value => declared.includes(value));
}

export function chooseSupported(value: string, allowed: readonly string[], preferred = ""): string {
  return allowed.includes(value) ? value :
    allowed.includes(preferred) ? preferred : allowed[0] ?? "";
}

/** Only the current server capability may authorize a native generation option. */
export function videoGenerationOptions(selection: StudioMediaSelection | null) {
  const limits = selection?.limits;
  const resolutions = selection?.activationUnknown === true ? [] : intersect(
    limits?.resolutions ?? limits?.resolution ?? limits?.nativeResolutions, VIDEO_RESOLUTIONS,
  );
  const ratios = intersect(limits?.ratios ?? limits?.ratio, VIDEO_RATIOS);
  const min = limits?.minDuration ?? limits?.minDurationSeconds;
  const max = limits?.maxDuration ?? limits?.maxDurationSeconds;
  const duration = Number.isInteger(min) && Number.isInteger(max) &&
    (min as number) > 0 && (max as number) >= (min as number)
    ? { min: min as number, max: max as number } : null;
  return {
    resolutions,
    ratios,
    duration,
    supportsFirstFrame: limits?.supportsFirstFrame === true && ratios.includes("adaptive"),
  };
}

export function imageGenerationSizes(selection: StudioMediaSelection | null): string[] {
  // An unverified image model still needs one explicit, paid trial. The
  // server-declared size allowlist constrains that trial; verification is
  // reflected separately in the model label and submit action.
  return intersect(selection?.limits?.sizes, IMAGE_SIZES);
}
