import type { GlbImage, GlbPrimitive, ParsedGlbScene } from "@t3tools/shared/glbParser";

export type GlbGpuBackend = "webgpu" | "webgl2" | "webgl";

export interface GlbRenderFrameOptions {
  readonly viewProj: Float32Array;
  readonly eye: readonly [number, number, number];
  readonly wireframe: boolean;
  readonly showGrid: boolean;
  readonly isDark: boolean;
}

export interface GlbGpuRenderer {
  readonly backend: GlbGpuBackend;
  readonly zeroToOneDepth: boolean;
  resize(width: number, height: number): void;
  render(options: GlbRenderFrameOptions): void;
  dispose(): void;
}

export interface DecodedGlbImage {
  readonly source: ImageBitmap | HTMLImageElement;
  readonly width: number;
  readonly height: number;
  readonly dispose: () => void;
}

async function decodeOneImage(image: GlbImage): Promise<DecodedGlbImage | null> {
  if (image.bytes.byteLength === 0) return null;
  // Copy into a standalone ArrayBuffer so Blob accepts views backed by any ArrayBufferLike.
  const copy = new Uint8Array(image.bytes.byteLength);
  copy.set(image.bytes);
  const blob = new Blob([copy.buffer], { type: image.mimeType });

  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob, { colorSpaceConversion: "none" });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        dispose: () => bitmap.close(),
      };
    } catch {
      // Fall through to HTMLImageElement decoding for browsers with partial ImageBitmap support.
    }
  }

  return await new Promise<DecodedGlbImage | null>((resolve) => {
    const objectUrl = URL.createObjectURL(blob);
    const element = new Image();
    element.decoding = "async";
    element.addEventListener(
      "load",
      () => {
        URL.revokeObjectURL(objectUrl);
        resolve({
          source: element,
          width: element.naturalWidth || element.width,
          height: element.naturalHeight || element.height,
          dispose: () => undefined,
        });
      },
      { once: true },
    );
    element.addEventListener(
      "error",
      () => {
        URL.revokeObjectURL(objectUrl);
        resolve(null);
      },
      { once: true },
    );
    element.src = objectUrl;
  });
}

export async function decodeGlbImages(
  images: ReadonlyArray<GlbImage>,
  signal?: AbortSignal,
): Promise<ReadonlyArray<DecodedGlbImage | null>> {
  const results: Array<DecodedGlbImage | null> = [];
  for (const image of images) {
    if (signal?.aborted) {
      for (const decoded of results) decoded?.dispose();
      return [];
    }
    results.push(await decodeOneImage(image));
  }
  return results;
}

/**
 * Interleaves vertex attributes into one GPU-friendly buffer:
 * [pos.xyz, normal.xyz, uv.xy, color.rgba] = 12 floats (48 bytes) per vertex.
 */
export const GLB_VERTEX_STRIDE_FLOATS = 12;
export const GLB_VERTEX_STRIDE_BYTES = GLB_VERTEX_STRIDE_FLOATS * 4;

export function packPrimitiveVertices(primitive: GlbPrimitive): Float32Array {
  const vertexCount = Math.floor(primitive.positions.length / 3);
  const packed = new Float32Array(vertexCount * GLB_VERTEX_STRIDE_FLOATS);
  const { positions, normals, uvs, colors } = primitive;

  for (let v = 0; v < vertexCount; v += 1) {
    const o = v * GLB_VERTEX_STRIDE_FLOATS;
    packed[o] = positions[v * 3] ?? 0;
    packed[o + 1] = positions[v * 3 + 1] ?? 0;
    packed[o + 2] = positions[v * 3 + 2] ?? 0;
    packed[o + 3] = normals[v * 3] ?? 0;
    packed[o + 4] = normals[v * 3 + 1] ?? 1;
    packed[o + 5] = normals[v * 3 + 2] ?? 0;
    packed[o + 6] = uvs ? (uvs[v * 2] ?? 0) : 0;
    packed[o + 7] = uvs ? (uvs[v * 2 + 1] ?? 0) : 0;
    packed[o + 8] = colors ? (colors[v * 4] ?? 1) : 1;
    packed[o + 9] = colors ? (colors[v * 4 + 1] ?? 1) : 1;
    packed[o + 10] = colors ? (colors[v * 4 + 2] ?? 1) : 1;
    packed[o + 11] = colors ? (colors[v * 4 + 3] ?? 1) : 1;
  }
  return packed;
}

/** Builds triangle-edge line indices so wireframe works on both WebGPU and WebGL. */
export function buildWireframeIndices(
  indices: Uint32Array | null,
  vertexCount: number,
  maxTriangles = 150_000,
): Uint32Array {
  const triCount = Math.min(Math.floor((indices ? indices.length : vertexCount) / 3), maxTriangles);
  const lines = new Uint32Array(triCount * 6);
  for (let t = 0; t < triCount; t += 1) {
    const i0 = indices ? indices[t * 3]! : t * 3;
    const i1 = indices ? indices[t * 3 + 1]! : t * 3 + 1;
    const i2 = indices ? indices[t * 3 + 2]! : t * 3 + 2;
    const o = t * 6;
    lines[o] = i0;
    lines[o + 1] = i1;
    lines[o + 2] = i1;
    lines[o + 3] = i2;
    lines[o + 4] = i2;
    lines[o + 5] = i0;
  }
  return lines;
}

/** Builds a clean studio floor grid aligned to the model's base plane (`boundsMin[1]`). */
export function buildStudioGridVertices(scene: ParsedGlbScene): Float32Array {
  const halfExtent = Math.max(scene.radius * 2.2, 1);
  const divisions = 16;
  const step = (halfExtent * 2) / divisions;
  const y = scene.boundsMin[1] - scene.radius * 0.004;
  const cx = scene.center[0];
  const cz = scene.center[2];

  // (divisions + 1) lines along X + (divisions + 1) lines along Z, each 2 vertices * 4 floats (xyz + alpha)
  const verts = new Float32Array((divisions + 1) * 2 * 2 * 4);
  let cursor = 0;

  for (let i = 0; i <= divisions; i += 1) {
    const offset = -halfExtent + i * step;
    const isMajor = i === divisions / 2;
    const alpha = isMajor ? 0.42 : 0.16;

    // Parallel to Z
    verts[cursor++] = cx + offset;
    verts[cursor++] = y;
    verts[cursor++] = cz - halfExtent;
    verts[cursor++] = alpha;
    verts[cursor++] = cx + offset;
    verts[cursor++] = y;
    verts[cursor++] = cz + halfExtent;
    verts[cursor++] = alpha;

    // Parallel to X
    verts[cursor++] = cx - halfExtent;
    verts[cursor++] = y;
    verts[cursor++] = cz + offset;
    verts[cursor++] = alpha;
    verts[cursor++] = cx + halfExtent;
    verts[cursor++] = y;
    verts[cursor++] = cz + offset;
    verts[cursor++] = alpha;
  }

  return verts;
}

export function primitiveCenterDistanceSq(
  primitive: GlbPrimitive,
  eye: readonly [number, number, number],
): number {
  const cx = (primitive.boundsMin[0] + primitive.boundsMax[0]) * 0.5 - eye[0];
  const cy = (primitive.boundsMin[1] + primitive.boundsMax[1]) * 0.5 - eye[1];
  const cz = (primitive.boundsMin[2] + primitive.boundsMax[2]) * 0.5 - eye[2];
  return cx * cx + cy * cy + cz * cz;
}
