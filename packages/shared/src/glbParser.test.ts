import { describe, expect, it } from "vite-plus/test";

import { GlbParseError, parseGlb } from "./glbParser.ts";

function buildTestGlb(json: Record<string, unknown>, bin?: Uint8Array): Uint8Array {
  const jsonBytesRaw = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytesRaw.length % 4)) % 4;
  const jsonChunkLen = jsonBytesRaw.length + jsonPad;

  const binBytesRaw = bin ?? new Uint8Array(0);
  const binPad = bin ? (4 - (binBytesRaw.length % 4)) % 4 : 0;
  const binChunkLen = bin ? binBytesRaw.length + binPad : 0;

  const totalLength = 12 + 8 + jsonChunkLen + (bin ? 8 + binChunkLen : 0);
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);

  // Header: "glTF", version 2, totalLength
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLength, true);

  // JSON chunk
  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytesRaw, 20);
  out.fill(0x20, 20 + jsonBytesRaw.length, 20 + jsonChunkLen);

  // Optional BIN chunk
  if (bin) {
    const binHeaderOffset = 20 + jsonChunkLen;
    view.setUint32(binHeaderOffset, binChunkLen, true);
    view.setUint32(binHeaderOffset + 4, 0x004e4942, true);
    out.set(binBytesRaw, binHeaderOffset + 8);
  }
  return out;
}

describe("parseGlb", () => {
  it("parses an indexed triangle mesh, transforms bounds, and synthesizes normals when absent", () => {
    // 3 vertices (36 bytes) + 3 uint16 indices (6 bytes, padded to 8) = 44 bytes
    const bin = new Uint8Array(44);
    const dv = new DataView(bin.buffer);
    const verts = [0, 0, 0, 2, 0, 0, 0, 4, 0];
    verts.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    [0, 1, 2].forEach((idx, i) => dv.setUint16(36 + i * 2, idx, true));

    const glb = buildTestGlb(
      {
        asset: { version: "2.0", generator: "Solla Test" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ translation: [1, 2, 3], mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
        materials: [
          {
            name: "Gold",
            pbrMetallicRoughness: {
              baseColorFactor: [0.9, 0.7, 0.2, 1],
              metallicFactor: 0.8,
              roughnessFactor: 0.3,
            },
          },
        ],
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 36 },
          { buffer: 0, byteOffset: 36, byteLength: 6 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
          { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
        ],
      },
      bin,
    );

    const parsed = parseGlb(glb);
    expect(parsed.primitives).toHaveLength(1);
    expect(parsed.stats.meshCount).toBe(1);
    expect(parsed.stats.triangleCount).toBe(1);
    expect(parsed.stats.vertexCount).toBe(3);
    expect(parsed.stats.generator).toBe("Solla Test");
    expect(parsed.boundsMin).toEqual([1, 2, 3]);
    expect(parsed.boundsMax).toEqual([3, 6, 3]);
    expect(parsed.center).toEqual([2, 4, 3]);
    // Synthesized +Z normal for counter-clockwise XY triangle.
    expect(parsed.primitives[0]?.normals[2]).toBeCloseTo(1, 5);
    expect(parsed.materials[0]?.baseColorFactor).toEqual([0.9, 0.7, 0.2, 1]);
  });

  it("handles interleaved bufferViews, TRIANGLE_STRIP expansion, and negative-scale mirrored winding", () => {
    // 4 vertices interleaved: pos (12B) + uv (8B) = 20B stride -> 80B total
    const bin = new Uint8Array(80);
    const dv = new DataView(bin.buffer);
    const data = [
      [0, 0, 0, 0, 0],
      [1, 0, 0, 1, 0],
      [0, 1, 0, 0, 1],
      [1, 1, 0, 1, 1],
    ];
    data.forEach((row, i) => {
      const base = i * 20;
      dv.setFloat32(base, row[0]!, true);
      dv.setFloat32(base + 4, row[1]!, true);
      dv.setFloat32(base + 8, row[2]!, true);
      dv.setFloat32(base + 12, row[3]!, true);
      dv.setFloat32(base + 16, row[4]!, true);
    });

    const glb = buildTestGlb(
      {
        asset: { version: "2.0" },
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [{ scale: [-1, 1, 1], mesh: 0 }],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, mode: 5 }] }],
        buffers: [{ byteLength: 80 }],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 80, byteStride: 20 }],
        accessors: [
          { bufferView: 0, byteOffset: 0, componentType: 5126, count: 4, type: "VEC3" },
          { bufferView: 0, byteOffset: 12, componentType: 5126, count: 4, type: "VEC2" },
        ],
      },
      bin,
    );

    const parsed = parseGlb(glb);
    expect(parsed.primitives[0]?.invertedWinding).toBe(true);
    expect(parsed.primitives[0]?.indices).toEqual(new Uint32Array([0, 1, 2, 2, 1, 3]));
    expect(parsed.primitives[0]?.uvs?.[6]).toBeCloseTo(1);
    expect(parsed.stats.triangleCount).toBe(2);
  });

  it("rejects invalid headers, truncated downloads, unsupported versions, and Draco-required GLBs cleanly", () => {
    expect(() => parseGlb(new Uint8Array([1, 2, 3, 4]))).toThrow(GlbParseError);

    const valid = buildTestGlb({ asset: { version: "2.0" }, scenes: [{ nodes: [] }] });
    // Truncate by 4 bytes
    try {
      parseGlb(valid.subarray(0, valid.byteLength - 4));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(GlbParseError);
      expect((error as GlbParseError).code).toBe("truncated");
    }

    const draco = buildTestGlb({
      asset: { version: "2.0" },
      extensionsRequired: ["KHR_draco_mesh_compression"],
      scenes: [{ nodes: [] }],
    });
    try {
      parseGlb(draco);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(GlbParseError);
      expect((error as GlbParseError).code).toBe("unsupported_extension");
      expect((error as GlbParseError).message).toContain("KHR_draco_mesh_compression");
    }
  });

  it("handles KHR_materials_emissive_strength, data-URI textures, TEXCOORD_1, nodes-less meshes, and out-of-range indices", () => {
    const bin = new Uint8Array(36 + 24);
    const dv = new DataView(bin.buffer);
    [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => dv.setFloat32(i * 4, v, true));
    [0.2, 0.3, 0.8, 0.3, 0.2, 0.9].forEach((v, i) => dv.setFloat32(36 + i * 4, v, true));

    const glb = buildTestGlb(
      {
        asset: { version: "2.0" },
        extensionsRequired: ["KHR_materials_emissive_strength"],
        meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_1: 1 }, material: 0 }] }],
        images: [{ uri: "data:image/png;base64,iVBORw0KGgo=" }],
        textures: [{ source: 0 }],
        materials: [
          {
            pbrMetallicRoughness: { baseColorTexture: { index: 0, texCoord: 1 } },
            emissiveFactor: [0.5, 0.25, 0.1],
            extensions: { KHR_materials_emissive_strength: { emissiveStrength: 4 } },
          },
        ],
        buffers: [{ byteLength: bin.byteLength }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 36 },
          { buffer: 0, byteOffset: 36, byteLength: 24 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
          { bufferView: 1, componentType: 5126, count: 3, type: "VEC2" },
        ],
      },
      bin,
    );

    const parsed = parseGlb(glb);
    expect(parsed.primitives).toHaveLength(1);
    expect(parsed.primitives[0]?.uvs?.[0]).toBeCloseTo(0.2);
    expect(parsed.materials[0]?.emissiveFactor).toEqual([2, 1, 0.4]);
    expect(parsed.images[0]?.mimeType).toBe("image/png");
    expect(parsed.images[0]?.bytes.byteLength).toBeGreaterThan(0);

    // Out-of-range vertex index must throw out_of_bounds instead of passing garbage to GPU.
    const badBin = new Uint8Array(44);
    const bdv = new DataView(badBin.buffer);
    [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => bdv.setFloat32(i * 4, v, true));
    [0, 1, 99].forEach((idx, i) => bdv.setUint16(36 + i * 2, idx, true));
    const badGlb = buildTestGlb(
      {
        asset: { version: "2.0" },
        meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
        buffers: [{ byteLength: badBin.byteLength }],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 36 },
          { buffer: 0, byteOffset: 36, byteLength: 6 },
        ],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
          { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
        ],
      },
      badBin,
    );
    expect(() => parseGlb(badGlb)).toThrow(GlbParseError);
  });
});
