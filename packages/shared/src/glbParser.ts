/**
 * Lightweight, zero-dependency GLB (glTF 2.0 binary) parser shared across web,
 * desktop, mobile, and tests.
 *
 * Parses the binary container, validates chunk bounds and required extensions,
 * walks the scene hierarchy to compute world & normal matrices, decodes
 * indexed/non-indexed/strip/fan/quantized/sparse geometry, synthesizes smooth
 * or flat normals when absent, and extracts PBR materials and embedded image
 * byte slices without copying texture buffers.
 */

import { extractGlbBuffers, readValidatedGlbContainer } from "./glbParser/container.ts";
import { extractGlbImages, extractGlbMaterials } from "./glbParser/materials.ts";
import { buildParsedGlbScene } from "./glbParser/scene.ts";
import { type ParsedGlbScene } from "./glbParser/types.ts";

export { validateGlbHeader } from "./glbParser/container.ts";
export {
  GlbParseError,
  type GlbImage,
  type GlbMaterial,
  type GlbParseErrorCode,
  type GlbPrimitive,
  type GlbStats,
  type GlbTextureInfo,
  type ParsedGlbScene,
} from "./glbParser/types.ts";

export function parseGlb(input: ArrayBuffer | Uint8Array): ParsedGlbScene {
  const { bytes, gltf, binChunkBytes } = readValidatedGlbContainer(input);
  const buffers = extractGlbBuffers(gltf.buffers ?? [], binChunkBytes);
  const bufferViews = gltf.bufferViews ?? [];
  const rawTextures = gltf.textures ?? [];
  const rawSamplers = gltf.samplers ?? [];
  const images = extractGlbImages(gltf.images ?? [], buffers, bufferViews);
  const parsedMaterials = extractGlbMaterials(
    gltf.materials ?? [],
    rawTextures,
    rawSamplers,
    images.length,
  );

  return buildParsedGlbScene({
    byteLength: bytes.byteLength,
    gltf,
    buffers,
    images,
    parsedMaterials,
  });
}
