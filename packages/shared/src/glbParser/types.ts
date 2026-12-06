export type GlbParseErrorCode =
  | "invalid_header"
  | "unsupported_version"
  | "truncated"
  | "invalid_json"
  | "unsupported_extension"
  | "out_of_bounds"
  | "empty_scene";

export class GlbParseError extends Error {
  readonly code: GlbParseErrorCode;
  readonly detail?: string | undefined;

  constructor(code: GlbParseErrorCode, message: string, detail?: string) {
    super(message);
    this.name = "GlbParseError";
    this.code = code;
    this.detail = detail;
  }
}

export interface GlbTextureInfo {
  readonly imageIndex: number;
  readonly texCoord: number;
  readonly scale: number;
  readonly strength: number;
  readonly wrapS: number;
  readonly wrapT: number;
  readonly magFilter: number;
  readonly minFilter: number;
  readonly uvOffset: readonly [number, number];
  readonly uvScale: readonly [number, number];
  readonly uvRotation: number;
}

export interface GlbMaterial {
  readonly name: string;
  readonly baseColorFactor: readonly [number, number, number, number];
  readonly metallicFactor: number;
  readonly roughnessFactor: number;
  readonly emissiveFactor: readonly [number, number, number];
  readonly alphaMode: "OPAQUE" | "MASK" | "BLEND";
  readonly alphaCutoff: number;
  readonly doubleSided: boolean;
  readonly unlit: boolean;
  readonly baseColorTexture: GlbTextureInfo | null;
  readonly metallicRoughnessTexture: GlbTextureInfo | null;
  readonly normalTexture: GlbTextureInfo | null;
  readonly occlusionTexture: GlbTextureInfo | null;
  readonly emissiveTexture: GlbTextureInfo | null;
}

export interface GlbImage {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly name?: string | undefined;
}

export interface GlbPrimitive {
  readonly mode: "triangles" | "lines" | "points";
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array | null;
  readonly colors: Float32Array | null;
  readonly indices: Uint32Array | null;
  readonly materialIndex: number;
  /** 4x4 column-major world transform matrix. */
  readonly worldMatrix: Float32Array;
  /** 3x3 column-major inverse-transpose normal matrix. */
  readonly normalMatrix: Float32Array;
  /** True when the world matrix has negative determinant (mirrored geometry). */
  readonly invertedWinding: boolean;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
}

export interface GlbStats {
  readonly byteLength: number;
  readonly meshCount: number;
  readonly primitiveCount: number;
  readonly triangleCount: number;
  readonly vertexCount: number;
  readonly materialCount: number;
  readonly textureCount: number;
  readonly animationCount: number;
  readonly generator: string | null;
  readonly extensionsUsed: ReadonlyArray<string>;
}

export interface ParsedGlbScene {
  readonly primitives: ReadonlyArray<GlbPrimitive>;
  readonly materials: ReadonlyArray<GlbMaterial>;
  readonly images: ReadonlyArray<GlbImage>;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly stats: GlbStats;
}

export const MAX_NODES = 65_536;
export const MAX_TOTAL_VERTICES = 20_000_000;
export const MAX_TOTAL_INDICES = 60_000_000;

export interface RawGltfBuffer {
  readonly byteLength: number;
  readonly uri?: string;
}

export interface RawGltfBufferView {
  readonly buffer: number;
  readonly byteOffset?: number;
  readonly byteLength: number;
  readonly byteStride?: number;
}

export interface RawGltfAccessorSparse {
  readonly count: number;
  readonly indices: {
    readonly bufferView: number;
    readonly byteOffset?: number;
    readonly componentType: number;
  };
  readonly values: {
    readonly bufferView: number;
    readonly byteOffset?: number;
  };
}

export interface RawGltfAccessor {
  readonly bufferView?: number;
  readonly byteOffset?: number;
  readonly componentType: number;
  readonly normalized?: boolean;
  readonly count: number;
  readonly type: string;
  readonly sparse?: RawGltfAccessorSparse;
}

export interface RawGltfTextureInfo {
  readonly index: number;
  readonly texCoord?: number;
  readonly scale?: number;
  readonly strength?: number;
  readonly extensions?: {
    readonly KHR_texture_transform?: {
      readonly offset?: readonly [number, number];
      readonly scale?: readonly [number, number];
      readonly rotation?: number;
      readonly texCoord?: number;
    };
  };
}

export interface RawGltfMaterial {
  readonly name?: string;
  readonly pbrMetallicRoughness?: {
    readonly baseColorFactor?: readonly number[];
    readonly baseColorTexture?: RawGltfTextureInfo;
    readonly metallicFactor?: number;
    readonly roughnessFactor?: number;
    readonly metallicRoughnessTexture?: RawGltfTextureInfo;
  };
  readonly normalTexture?: RawGltfTextureInfo;
  readonly occlusionTexture?: RawGltfTextureInfo;
  readonly emissiveTexture?: RawGltfTextureInfo;
  readonly emissiveFactor?: readonly number[];
  readonly alphaMode?: string;
  readonly alphaCutoff?: number;
  readonly doubleSided?: boolean;
  readonly extensions?: Record<string, unknown>;
}

export interface RawGltfTexture {
  readonly source?: number;
  readonly sampler?: number;
}

export interface RawGltfSampler {
  readonly magFilter?: number;
  readonly minFilter?: number;
  readonly wrapS?: number;
  readonly wrapT?: number;
}

export interface RawGltfImage {
  readonly name?: string;
  readonly uri?: string;
  readonly mimeType?: string;
  readonly bufferView?: number;
}

export interface RawGltfPrimitive {
  readonly attributes?: Readonly<Record<string, number>>;
  readonly indices?: number;
  readonly material?: number;
  readonly mode?: number;
  readonly extensions?: Record<string, unknown>;
}

export interface RawGltfMesh {
  readonly name?: string;
  readonly primitives?: ReadonlyArray<RawGltfPrimitive>;
}

export interface RawGltfNode {
  readonly name?: string;
  readonly children?: ReadonlyArray<number>;
  readonly mesh?: number;
  readonly matrix?: ReadonlyArray<number>;
  readonly translation?: ReadonlyArray<number>;
  readonly rotation?: ReadonlyArray<number>;
  readonly scale?: ReadonlyArray<number>;
}

export interface RawGltfScene {
  readonly nodes?: ReadonlyArray<number>;
}

export interface RawGltfJson {
  readonly asset?: { readonly version?: string; readonly generator?: string };
  readonly scene?: number;
  readonly scenes?: ReadonlyArray<RawGltfScene>;
  readonly nodes?: ReadonlyArray<RawGltfNode>;
  readonly meshes?: ReadonlyArray<RawGltfMesh>;
  readonly accessors?: ReadonlyArray<RawGltfAccessor>;
  readonly bufferViews?: ReadonlyArray<RawGltfBufferView>;
  readonly buffers?: ReadonlyArray<RawGltfBuffer>;
  readonly materials?: ReadonlyArray<RawGltfMaterial>;
  readonly textures?: ReadonlyArray<RawGltfTexture>;
  readonly samplers?: ReadonlyArray<RawGltfSampler>;
  readonly images?: ReadonlyArray<RawGltfImage>;
  readonly animations?: ReadonlyArray<unknown>;
  readonly extensionsUsed?: ReadonlyArray<string>;
  readonly extensionsRequired?: ReadonlyArray<string>;
}

export interface ValidatedGlbContainer {
  readonly bytes: Uint8Array;
  readonly gltf: RawGltfJson;
  readonly binChunkBytes: Uint8Array | null;
}
