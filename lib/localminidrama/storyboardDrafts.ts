import type { DreamFrameStoryboardDraft } from "./types";

export const LOCAL_MINIDRAMA_EXPLICIT_STORYBOARD_LIMIT = 32;

const TEXT_LIMITS = {
  title: 160,
  description: 2_000,
  location: 240,
  time: 120,
  dialogue: 2_000,
  action: 2_000,
  result: 2_000,
  atmosphere: 600,
  image_prompt: 4_000,
  video_prompt: 4_000,
} as const;

type TextKey = keyof typeof TEXT_LIMITS;

function normalizedText(
  value: unknown,
  key: TextKey,
): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new TypeError(`LocalMiniDrama storyboard ${key} must be text.`);
  }
  const text = value.trim();
  if (!text) return undefined;
  return text.slice(0, TEXT_LIMITS[key]);
}

/** Strict server-boundary normalization. Array order is authoritative. */
export function normalizeExplicitStoryboardDrafts(
  value: unknown,
): DreamFrameStoryboardDraft[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new TypeError("LocalMiniDrama storyboards must be an array.");
  }
  if (value.length > LOCAL_MINIDRAMA_EXPLICIT_STORYBOARD_LIMIT) {
    throw new RangeError("LocalMiniDrama storyboard limit exceeded.");
  }

  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new TypeError("LocalMiniDrama storyboard entry is invalid.");
    }
    const row = item as Record<string, unknown>;
    const rawDuration = row.duration;
    let duration = 0;
    if (rawDuration !== undefined && rawDuration !== null && rawDuration !== "") {
      if (typeof rawDuration !== "number" || !Number.isFinite(rawDuration)) {
        throw new TypeError("LocalMiniDrama storyboard duration is invalid.");
      }
      duration = Math.max(0, Math.min(600, rawDuration));
    }

    const normalized: DreamFrameStoryboardDraft = {
      storyboard_number: index + 1,
      duration,
    };
    for (const key of Object.keys(TEXT_LIMITS) as TextKey[]) {
      const text = normalizedText(row[key], key);
      if (text !== undefined) normalized[key] = text;
    }
    return normalized;
  });
}

/**
 * Parse only explicit numbered shot markers. Ordinary prose never produces a
 * storyboard, so this is authoring import rather than a hidden generation path.
 */
export function parseExplicitStoryboardMarkers(
  text: string,
): DreamFrameStoryboardDraft[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const markers: Array<{ line: number; rest: string }> = [];
  const pattern = /^\s*(?:镜头|SHOT)\s*\d{1,3}\s*[：:、.\-\s]*(.*)$/i;
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index]?.match(pattern);
    if (match) markers.push({ line: index, rest: match[1]?.trim() || "" });
  }
  if (
    markers.length === 0 ||
    markers.length > LOCAL_MINIDRAMA_EXPLICIT_STORYBOARD_LIMIT
  ) {
    return [];
  }

  const rows = markers.map((marker, index) => {
    const end = markers[index + 1]?.line ?? lines.length;
    const content = [
      marker.rest,
      ...lines.slice(marker.line + 1, end).map((line) => line.trim()),
    ]
      .filter(Boolean)
      .join("\n")
      .trim();
    const firstLine = content.split("\n").find(Boolean) || `镜头 ${index + 1}`;
    return {
      storyboard_number: index + 1,
      title: firstLine.slice(0, TEXT_LIMITS.title),
      description: content.slice(0, TEXT_LIMITS.description),
      duration: 0,
    } satisfies DreamFrameStoryboardDraft;
  });
  return normalizeExplicitStoryboardDrafts(rows);
}
