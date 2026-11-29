import { createHash } from "node:crypto";

export function fakeParkComfyMedia(
  label: string,
  byteLength = 256,
): Uint8Array {
  // Synthetic MP4-like header; the bridge verifies MIME/hash/bytes, not codec.
  const header = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
    0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
    0x6d, 0x70, 0x34, 0x31,
  ]);
  const body = Buffer.alloc(
    Math.max(0, byteLength - header.length),
    label.slice(0, 1) || "x",
  );
  return new Uint8Array(Buffer.concat([header, body]));
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
