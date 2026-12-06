import { decodeBase64DataUri, sniffImageMimeType } from "./container.ts";
import { sliceBufferView } from "./geometry.ts";
import {
  type GlbImage,
  type GlbMaterial,
  type GlbTextureInfo,
  type RawGltfBufferView,
  type RawGltfImage,
  type RawGltfMaterial,
  type RawGltfSampler,
  type RawGltfTexture,
  type RawGltfTextureInfo,
} from "./types.ts";

export function defaultMaterial(): GlbMaterial {
  return {
    name: "Default",
    baseColorFactor: [0.82, 0.82, 0.84, 1],
    metallicFactor: 0.1,
    roughnessFactor: 0.72,
    emissiveFactor: [0, 0, 0],
    alphaMode: "OPAQUE",
    alphaCutoff: 0.5,
    doubleSided: false,
    unlit: false,
    baseColorTexture: null,
    metallicRoughnessTexture: null,
    normalTexture: null,
    occlusionTexture: null,
    emissiveTexture: null,
  };
}

function resolveTextureInfo(
  raw: RawGltfTextureInfo | undefined,
  textures: ReadonlyArray<RawGltfTexture>,
  samplers: ReadonlyArray<RawGltfSampler>,
  imageCount: number,
): GlbTextureInfo | null {
  if (!raw) return null;
  const tex = textures[raw.index];
  if (!tex || tex.source === undefined || tex.source < 0 || tex.source >= imageCount) return null;
  const sampler = tex.sampler !== undefined ? samplers[tex.sampler] : undefined;
  const transform = raw.extensions?.KHR_texture_transform;
  return {
    imageIndex: tex.source,
    texCoord: transform?.texCoord ?? raw.texCoord ?? 0,
    scale: raw.scale ?? 1,
    strength: raw.strength ?? 1,
    wrapS: sampler?.wrapS ?? 10497, // REPEAT
    wrapT: sampler?.wrapT ?? 10497,
    magFilter: sampler?.magFilter ?? 9729, // LINEAR
    minFilter: sampler?.minFilter ?? 9987, // LINEAR_MIPMAP_LINEAR
    uvOffset: [transform?.offset?.[0] ?? 0, transform?.offset?.[1] ?? 0],
    uvScale: [transform?.scale?.[0] ?? 1, transform?.scale?.[1] ?? 1],
    uvRotation: transform?.rotation ?? 0,
  };
}

/** Extract embedded image byte slices without copying buffer bytes. */
export function extractGlbImages(
  rawImages: ReadonlyArray<RawGltfImage>,
  buffers: ReadonlyArray<Uint8Array>,
  bufferViews: ReadonlyArray<RawGltfBufferView>,
): GlbImage[] {
  return rawImages.map((img) => {
    if (img.bufferView !== undefined) {
      const slice = sliceBufferView(buffers, bufferViews, img.bufferView);
      const mimeType = img.mimeType || sniffImageMimeType(slice);
      return { mimeType, bytes: slice, name: img.name };
    }
    if (img.uri) {
      const decoded = decodeBase64DataUri(img.uri);
      if (decoded) {
        return {
          mimeType: img.mimeType || decoded.mimeType || sniffImageMimeType(decoded.bytes),
          bytes: decoded.bytes,
          name: img.name,
        };
      }
    }
    return { mimeType: "application/octet-stream", bytes: new Uint8Array(0), name: img.name };
  });
}

export function extractGlbMaterials(
  rawMaterials: ReadonlyArray<RawGltfMaterial>,
  rawTextures: ReadonlyArray<RawGltfTexture>,
  rawSamplers: ReadonlyArray<RawGltfSampler>,
  imageCount: number,
): GlbMaterial[] {
  return rawMaterials.map((mat, index) => {
    const pbr = mat.pbrMetallicRoughness;
    const baseColor = pbr?.baseColorFactor;
    const emissive = mat.emissiveFactor;
    const emissiveStrengthExt = mat.extensions?.KHR_materials_emissive_strength as
      | { readonly emissiveStrength?: number }
      | undefined;
    const emissiveStrength =
      typeof emissiveStrengthExt?.emissiveStrength === "number" &&
      Number.isFinite(emissiveStrengthExt.emissiveStrength) &&
      emissiveStrengthExt.emissiveStrength >= 0
        ? emissiveStrengthExt.emissiveStrength
        : 1;
    const alphaMode =
      mat.alphaMode === "MASK" || mat.alphaMode === "BLEND" ? mat.alphaMode : "OPAQUE";
    return {
      name: mat.name ?? `Material ${index + 1}`,
      baseColorFactor: [
        baseColor?.[0] ?? 1,
        baseColor?.[1] ?? 1,
        baseColor?.[2] ?? 1,
        baseColor?.[3] ?? 1,
      ],
      metallicFactor: pbr?.metallicFactor ?? 1,
      roughnessFactor: pbr?.roughnessFactor ?? 1,
      emissiveFactor: [
        (emissive?.[0] ?? 0) * emissiveStrength,
        (emissive?.[1] ?? 0) * emissiveStrength,
        (emissive?.[2] ?? 0) * emissiveStrength,
      ],
      alphaMode,
      alphaCutoff: mat.alphaCutoff ?? 0.5,
      doubleSided: mat.doubleSided === true,
      unlit: Boolean(mat.extensions && "KHR_materials_unlit" in mat.extensions),
      baseColorTexture: resolveTextureInfo(
        pbr?.baseColorTexture,
        rawTextures,
        rawSamplers,
        imageCount,
      ),
      metallicRoughnessTexture: resolveTextureInfo(
        pbr?.metallicRoughnessTexture,
        rawTextures,
        rawSamplers,
        imageCount,
      ),
      normalTexture: resolveTextureInfo(mat.normalTexture, rawTextures, rawSamplers, imageCount),
      occlusionTexture: resolveTextureInfo(
        mat.occlusionTexture,
        rawTextures,
        rawSamplers,
        imageCount,
      ),
      emissiveTexture: resolveTextureInfo(
        mat.emissiveTexture,
        rawTextures,
        rawSamplers,
        imageCount,
      ),
    };
  });
}
