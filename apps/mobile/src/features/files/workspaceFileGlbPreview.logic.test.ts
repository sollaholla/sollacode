import { GlbParseError, validateGlbHeader } from "@t3tools/shared/glbParser";
import { describe, expect, it } from "vite-plus/test";

import { iterGlbBase64Chunks, planGlbCacheEviction } from "./workspaceFileGlbPreview.logic";

function buildMinimalGlb(json: Record<string, unknown>, binPayload?: Uint8Array): Uint8Array {
  const jsonText = JSON.stringify(json);
  const rawJson = new TextEncoder().encode(jsonText);
  const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
  const jsonChunkLen = rawJson.byteLength + jsonPad;
  const binLen = binPayload?.byteLength ?? 0;
  const binPad = binLen > 0 ? (4 - (binLen % 4)) % 4 : 0;
  const binChunkLen = binLen + binPad;
  const totalLen = 12 + 8 + jsonChunkLen + (binChunkLen > 0 ? 8 + binChunkLen : 0);

  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonChunkLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(rawJson, 20);
  for (let i = 0; i < jsonPad; i += 1) out[20 + rawJson.byteLength + i] = 0x20;
  if (binPayload && binChunkLen > 0) {
    const binOffset = 20 + jsonChunkLen;
    dv.setUint32(binOffset, binChunkLen, true);
    dv.setUint32(binOffset + 4, 0x004e4942, true);
    out.set(binPayload, binOffset + 8);
  }
  return out;
}

describe("workspaceFileGlbPreview.logic", () => {
  it("validates GLB headers and rejects truncated or unsupported-extension containers without full scene parsing", () => {
    const valid = buildMinimalGlb({ asset: { version: "2.0" } });
    expect(() => validateGlbHeader(valid)).not.toThrow();

    const truncated = valid.subarray(0, valid.byteLength - 4);
    expect(() => validateGlbHeader(truncated)).toThrowError(GlbParseError);

    const draco = buildMinimalGlb({
      asset: { version: "2.0" },
      extensionsRequired: ["KHR_draco_mesh_compression"],
    });
    expect(() => validateGlbHeader(draco)).toThrowError(/KHR_draco_mesh_compression/);
  });

  it("streams base64 chunks aligned on 3-byte boundaries that reconstruct the exact payload", () => {
    const payload = new Uint8Array(25);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17) & 0xff;
    const chunks = [...iterGlbBase64Chunks(payload, 10)]; // aligns down to 9 bytes
    expect(chunks.length).toBe(3);

    const rebuilt = new Uint8Array(payload.length);
    let writeOffset = 0;
    for (const chunk of chunks) {
      const bin = atob(chunk);
      for (let i = 0; i < bin.length; i += 1) {
        rebuilt[writeOffset] = bin.charCodeAt(i);
        writeOffset += 1;
      }
    }
    expect(writeOffset).toBe(payload.length);
    expect([...rebuilt]).toEqual([...payload]);
  });

  it("evicts oldest cached GLB files when exceeding count or byte limits while preserving the active file", () => {
    const evict = planGlbCacheEviction({
      preserveName: "current.glb",
      maxFiles: 2,
      maxBytes: 30,
      entries: [
        { name: "oldest.glb", sizeBytes: 10, modifiedAtMs: 100 },
        { name: "middle.glb", sizeBytes: 15, modifiedAtMs: 200 },
        { name: "newer.glb", sizeBytes: 12, modifiedAtMs: 300 },
        { name: "current.glb", sizeBytes: 18, modifiedAtMs: 400 },
      ],
    });
    // current (18) + newer (12) = 30 bytes & 2 files -> middle & oldest evicted.
    expect(evict).toEqual(["middle.glb", "oldest.glb"]);
  });
});
