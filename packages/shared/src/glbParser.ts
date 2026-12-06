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

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_TYPE_JSON = 0x4e4f534a; // "JSON"
const CHUNK_TYPE_BIN = 0x004e4942; // "BIN\0"

const MAX_NODES = 65_536;
const MAX_TOTAL_VERTICES = 20_000_000;
const MAX_TOTAL_INDICES = 60_000_000;

const SUPPORTED_REQUIRED_EXTENSIONS = new Set([
  "KHR_mesh_quantization",
  "KHR_materials_unlit",
  "KHR_materials_emissive_strength",
  "KHR_texture_transform",
]);

const COMPONENT_BYTE_SIZE: Readonly<Record<number, number>> = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
};

const ACCESSOR_COMPONENT_COUNT: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

interface RawGltfBuffer {
  readonly byteLength: number;
  readonly uri?: string;
}

interface RawGltfBufferView {
  readonly buffer: number;
  readonly byteOffset?: number;
  readonly byteLength: number;
  readonly byteStride?: number;
}

interface RawGltfAccessorSparse {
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

interface RawGltfAccessor {
  readonly bufferView?: number;
  readonly byteOffset?: number;
  readonly componentType: number;
  readonly normalized?: boolean;
  readonly count: number;
  readonly type: string;
  readonly sparse?: RawGltfAccessorSparse;
}

interface RawGltfTextureInfo {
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

interface RawGltfMaterial {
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

interface RawGltfTexture {
  readonly source?: number;
  readonly sampler?: number;
}

interface RawGltfSampler {
  readonly magFilter?: number;
  readonly minFilter?: number;
  readonly wrapS?: number;
  readonly wrapT?: number;
}

interface RawGltfImage {
  readonly name?: string;
  readonly uri?: string;
  readonly mimeType?: string;
  readonly bufferView?: number;
}

interface RawGltfPrimitive {
  readonly attributes?: Readonly<Record<string, number>>;
  readonly indices?: number;
  readonly material?: number;
  readonly mode?: number;
  readonly extensions?: Record<string, unknown>;
}

interface RawGltfMesh {
  readonly name?: string;
  readonly primitives?: ReadonlyArray<RawGltfPrimitive>;
}

interface RawGltfNode {
  readonly name?: string;
  readonly children?: ReadonlyArray<number>;
  readonly mesh?: number;
  readonly matrix?: ReadonlyArray<number>;
  readonly translation?: ReadonlyArray<number>;
  readonly rotation?: ReadonlyArray<number>;
  readonly scale?: ReadonlyArray<number>;
}

interface RawGltfScene {
  readonly nodes?: ReadonlyArray<number>;
}

interface RawGltfJson {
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

function decodeBase64DataUri(
  uri: string,
): { readonly mimeType: string; readonly bytes: Uint8Array } | null {
  if (!uri.startsWith("data:")) return null;
  const commaIndex = uri.indexOf(",");
  if (commaIndex < 0) return null;
  const meta = uri.slice(5, commaIndex);
  const payload = uri.slice(commaIndex + 1);
  const mimeType = meta.split(";")[0]?.trim() || "application/octet-stream";
  const isBase64 = meta.toLowerCase().includes(";base64");
  if (!isBase64) {
    try {
      return { mimeType, bytes: new TextEncoder().encode(decodeURIComponent(payload)) };
    } catch {
      return null;
    }
  }
  const clean = payload.replace(/\s+/gu, "");
  if (typeof atob === "function") {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { mimeType, bytes };
  }
  // Node / test fallback when global `atob` is unavailable.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = alphabet.indexOf(clean[i] ?? "A");
    const c1 = alphabet.indexOf(clean[i + 1] ?? "A");
    const c2 = clean[i + 2] === "=" ? -1 : alphabet.indexOf(clean[i + 2] ?? "A");
    const c3 = clean[i + 3] === "=" ? -1 : alphabet.indexOf(clean[i + 3] ?? "A");
    if (c0 < 0 || c1 < 0) return null;
    out.push((c0 << 2) | (c1 >> 4));
    if (c2 >= 0) out.push(((c1 & 0x0f) << 4) | (c2 >> 2));
    if (c3 >= 0) out.push(((c2 & 0x03) << 6) | c3);
  }
  return { mimeType, bytes: new Uint8Array(out) };
}

function sniffImageMimeType(bytes: Uint8Array): string {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return "application/octet-stream";
}

function mat4Identity(): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    const b0 = b[col * 4]!;
    const b1 = b[col * 4 + 1]!;
    const b2 = b[col * 4 + 2]!;
    const b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

function mat4FromNode(node: RawGltfNode): Float32Array {
  if (node.matrix && node.matrix.length === 16) {
    return Float32Array.from(node.matrix);
  }
  const tx = node.translation?.[0] ?? 0;
  const ty = node.translation?.[1] ?? 0;
  const tz = node.translation?.[2] ?? 0;
  let qx = node.rotation?.[0] ?? 0;
  let qy = node.rotation?.[1] ?? 0;
  let qz = node.rotation?.[2] ?? 0;
  let qw = node.rotation?.[3] ?? 1;
  const qLen = Math.hypot(qx, qy, qz, qw);
  if (qLen > 1e-8 && Math.abs(qLen - 1) > 1e-5) {
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw /= qLen;
  }
  const sx = node.scale?.[0] ?? 1;
  const sy = node.scale?.[1] ?? 1;
  const sz = node.scale?.[2] ?? 1;

  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;

  const out = new Float32Array(16);
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;
  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;
  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;
  out[12] = tx;
  out[13] = ty;
  out[14] = tz;
  out[15] = 1;
  return out;
}

function mat3NormalFromMat4(m: Float32Array): {
  readonly normalMatrix: Float32Array;
  readonly determinant: number;
} {
  const a00 = m[0]!;
  const a01 = m[1]!;
  const a02 = m[2]!;
  const a10 = m[4]!;
  const a11 = m[5]!;
  const a12 = m[6]!;
  const a20 = m[8]!;
  const a21 = m[9]!;
  const a22 = m[10]!;

  const b01 = a22 * a11 - a12 * a21;
  const b11 = -a22 * a10 + a12 * a20;
  const b21 = a21 * a10 - a11 * a20;
  const det = a00 * b01 + a01 * b11 + a02 * b21;

  const out = new Float32Array(9);
  if (Math.abs(det) < 1e-12) {
    out[0] = 1;
    out[4] = 1;
    out[8] = 1;
    return { normalMatrix: out, determinant: det };
  }
  const invDet = 1 / det;
  // Inverse-transpose in column-major order.
  out[0] = b01 * invDet;
  out[1] = b11 * invDet;
  out[2] = b21 * invDet;
  out[3] = (-a22 * a01 + a02 * a21) * invDet;
  out[4] = (a22 * a00 - a02 * a20) * invDet;
  out[5] = (-a21 * a00 + a01 * a20) * invDet;
  out[6] = (a12 * a01 - a02 * a11) * invDet;
  out[7] = (-a12 * a00 + a02 * a10) * invDet;
  out[8] = (a11 * a00 - a01 * a10) * invDet;
  return { normalMatrix: out, determinant: det };
}

function readComponent(
  view: DataView,
  offset: number,
  componentType: number,
  normalized: boolean,
): number {
  switch (componentType) {
    case 5120: {
      const value = view.getInt8(offset);
      return normalized ? Math.max(value / 127, -1) : value;
    }
    case 5121: {
      const value = view.getUint8(offset);
      return normalized ? value / 255 : value;
    }
    case 5122: {
      const value = view.getInt16(offset, true);
      return normalized ? Math.max(value / 32767, -1) : value;
    }
    case 5123: {
      const value = view.getUint16(offset, true);
      return normalized ? value / 65535 : value;
    }
    case 5125:
      return view.getUint32(offset, true);
    case 5126:
      return view.getFloat32(offset, true);
    default:
      throw new GlbParseError(
        "invalid_json",
        `Unsupported glTF accessor componentType ${componentType}.`,
      );
  }
}

function readIntegerComponent(view: DataView, offset: number, componentType: number): number {
  switch (componentType) {
    case 5121:
      return view.getUint8(offset);
    case 5123:
      return view.getUint16(offset, true);
    case 5125:
      return view.getUint32(offset, true);
    default:
      throw new GlbParseError("invalid_json", `Unsupported index componentType ${componentType}.`);
  }
}

function sliceBufferView(
  buffers: ReadonlyArray<Uint8Array>,
  bufferViews: ReadonlyArray<RawGltfBufferView>,
  viewIndex: number,
): Uint8Array {
  const bv = bufferViews[viewIndex];
  if (!bv) {
    throw new GlbParseError("out_of_bounds", `BufferView index ${viewIndex} is out of bounds.`);
  }
  const buffer = buffers[bv.buffer];
  if (!buffer) {
    throw new GlbParseError("out_of_bounds", `Buffer index ${bv.buffer} is out of bounds.`);
  }
  const offset = bv.byteOffset ?? 0;
  if (offset < 0 || bv.byteLength < 0 || offset + bv.byteLength > buffer.byteLength) {
    throw new GlbParseError(
      "out_of_bounds",
      `BufferView ${viewIndex} exceeds buffer ${bv.buffer} length.`,
    );
  }
  return buffer.subarray(offset, offset + bv.byteLength);
}

function readAccessorAsFloat32(
  accessor: RawGltfAccessor,
  buffers: ReadonlyArray<Uint8Array>,
  bufferViews: ReadonlyArray<RawGltfBufferView>,
): Float32Array {
  const numComponents = ACCESSOR_COMPONENT_COUNT[accessor.type];
  const compSize = COMPONENT_BYTE_SIZE[accessor.componentType];
  if (!numComponents || !compSize) {
    throw new GlbParseError("invalid_json", `Invalid accessor type "${accessor.type}".`);
  }
  if (accessor.count < 0 || accessor.count > MAX_TOTAL_VERTICES) {
    throw new GlbParseError(
      "out_of_bounds",
      `Accessor vertex count ${accessor.count} exceeds viewer limit.`,
    );
  }

  const out = new Float32Array(accessor.count * numComponents);
  const normalized = accessor.normalized === true;

  if (accessor.bufferView !== undefined) {
    const bv = bufferViews[accessor.bufferView];
    if (!bv) {
      throw new GlbParseError("out_of_bounds", `BufferView ${accessor.bufferView} not found.`);
    }
    const slice = sliceBufferView(buffers, bufferViews, accessor.bufferView);
    const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
    const startOffset = accessor.byteOffset ?? 0;
    const elementBytes = numComponents * compSize;
    const stride = bv.byteStride ?? elementBytes;
    if (accessor.count > 0) {
      const endOffset = startOffset + (accessor.count - 1) * stride + elementBytes;
      if (startOffset < 0 || endOffset > slice.byteLength) {
        throw new GlbParseError("out_of_bounds", "Accessor byte range exceeds its bufferView.");
      }
    }
    for (let i = 0; i < accessor.count; i += 1) {
      const base = startOffset + i * stride;
      for (let c = 0; c < numComponents; c += 1) {
        out[i * numComponents + c] = readComponent(
          view,
          base + c * compSize,
          accessor.componentType,
          normalized,
        );
      }
    }
  }

  if (accessor.sparse && accessor.sparse.count > 0) {
    const sparse = accessor.sparse;
    const idxSlice = sliceBufferView(buffers, bufferViews, sparse.indices.bufferView);
    const idxView = new DataView(idxSlice.buffer, idxSlice.byteOffset, idxSlice.byteLength);
    const idxCompSize = COMPONENT_BYTE_SIZE[sparse.indices.componentType] ?? 0;
    const idxOffset = sparse.indices.byteOffset ?? 0;

    const valSlice = sliceBufferView(buffers, bufferViews, sparse.values.bufferView);
    const valView = new DataView(valSlice.buffer, valSlice.byteOffset, valSlice.byteLength);
    const valOffset = sparse.values.byteOffset ?? 0;
    const valElementBytes = numComponents * compSize;

    if (
      idxCompSize === 0 ||
      idxOffset + sparse.count * idxCompSize > idxSlice.byteLength ||
      valOffset + sparse.count * valElementBytes > valSlice.byteLength
    ) {
      throw new GlbParseError("out_of_bounds", "Sparse accessor exceeds bufferView length.");
    }

    for (let i = 0; i < sparse.count; i += 1) {
      const targetIndex = readIntegerComponent(
        idxView,
        idxOffset + i * idxCompSize,
        sparse.indices.componentType,
      );
      if (targetIndex < 0 || targetIndex >= accessor.count) continue;
      for (let c = 0; c < numComponents; c += 1) {
        out[targetIndex * numComponents + c] = readComponent(
          valView,
          valOffset + i * valElementBytes + c * compSize,
          accessor.componentType,
          normalized,
        );
      }
    }
  }

  return out;
}

function readIndicesAsUint32(
  accessor: RawGltfAccessor,
  buffers: ReadonlyArray<Uint8Array>,
  bufferViews: ReadonlyArray<RawGltfBufferView>,
): Uint32Array {
  if (accessor.type !== "SCALAR") {
    throw new GlbParseError("invalid_json", "Index accessor must be SCALAR.");
  }
  if (accessor.count < 0 || accessor.count > MAX_TOTAL_INDICES) {
    throw new GlbParseError("out_of_bounds", `Index count ${accessor.count} exceeds viewer limit.`);
  }
  const compSize = COMPONENT_BYTE_SIZE[accessor.componentType];
  if (!compSize || accessor.bufferView === undefined) {
    throw new GlbParseError("invalid_json", "Invalid index accessor definition.");
  }
  const bv = bufferViews[accessor.bufferView];
  if (!bv) {
    throw new GlbParseError("out_of_bounds", `Index bufferView ${accessor.bufferView} not found.`);
  }
  const slice = sliceBufferView(buffers, bufferViews, accessor.bufferView);
  const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  const startOffset = accessor.byteOffset ?? 0;
  const stride = bv.byteStride ?? compSize;
  if (
    accessor.count > 0 &&
    startOffset + (accessor.count - 1) * stride + compSize > slice.byteLength
  ) {
    throw new GlbParseError("out_of_bounds", "Index accessor exceeds its bufferView.");
  }

  const out = new Uint32Array(accessor.count);
  for (let i = 0; i < accessor.count; i += 1) {
    out[i] = readIntegerComponent(view, startOffset + i * stride, accessor.componentType);
  }
  return out;
}

function expandTopologyIndices(
  rawMode: number,
  rawIndices: Uint32Array | null,
  vertexCount: number,
): { readonly mode: "triangles" | "lines" | "points"; readonly indices: Uint32Array | null } {
  const indexAt = (i: number) => (rawIndices ? rawIndices[i]! : i);
  const count = rawIndices ? rawIndices.length : vertexCount;

  if (rawMode === 0) {
    return { mode: "points", indices: rawIndices };
  }
  if (rawMode === 1) {
    return { mode: "lines", indices: rawIndices };
  }
  if (rawMode === 2 || rawMode === 3) {
    // LINE_LOOP (2) or LINE_STRIP (3) -> LINES
    if (count < 2) return { mode: "lines", indices: new Uint32Array(0) };
    const segments = rawMode === 2 ? count : count - 1;
    const out = new Uint32Array(segments * 2);
    for (let i = 0; i < count - 1; i += 1) {
      out[i * 2] = indexAt(i);
      out[i * 2 + 1] = indexAt(i + 1);
    }
    if (rawMode === 2) {
      out[(count - 1) * 2] = indexAt(count - 1);
      out[(count - 1) * 2 + 1] = indexAt(0);
    }
    return { mode: "lines", indices: out };
  }
  if (rawMode === 5) {
    // TRIANGLE_STRIP -> TRIANGLES
    if (count < 3) return { mode: "triangles", indices: new Uint32Array(0) };
    const triCount = count - 2;
    const out = new Uint32Array(triCount * 3);
    for (let i = 0; i < triCount; i += 1) {
      const a = indexAt(i);
      const b = indexAt(i + 1);
      const c = indexAt(i + 2);
      if ((i & 1) === 0) {
        out[i * 3] = a;
        out[i * 3 + 1] = b;
        out[i * 3 + 2] = c;
      } else {
        out[i * 3] = b;
        out[i * 3 + 1] = a;
        out[i * 3 + 2] = c;
      }
    }
    return { mode: "triangles", indices: out };
  }
  if (rawMode === 6) {
    // TRIANGLE_FAN -> TRIANGLES
    if (count < 3) return { mode: "triangles", indices: new Uint32Array(0) };
    const triCount = count - 2;
    const out = new Uint32Array(triCount * 3);
    const root = indexAt(0);
    for (let i = 0; i < triCount; i += 1) {
      out[i * 3] = root;
      out[i * 3 + 1] = indexAt(i + 1);
      out[i * 3 + 2] = indexAt(i + 2);
    }
    return { mode: "triangles", indices: out };
  }
  // Default: TRIANGLES (4)
  return { mode: "triangles", indices: rawIndices };
}

function generateNormals(positions: Float32Array, indices: Uint32Array | null): Float32Array {
  const vertexCount = Math.floor(positions.length / 3);
  const normals = new Float32Array(vertexCount * 3);
  const indexCount = indices ? indices.length : vertexCount;

  for (let i = 0; i + 2 < indexCount; i += 3) {
    const i0 = indices ? indices[i]! : i;
    const i1 = indices ? indices[i + 1]! : i + 1;
    const i2 = indices ? indices[i + 2]! : i + 2;
    if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) continue;

    const ax = positions[i0 * 3]!;
    const ay = positions[i0 * 3 + 1]!;
    const az = positions[i0 * 3 + 2]!;
    const bx = positions[i1 * 3]! - ax;
    const by = positions[i1 * 3 + 1]! - ay;
    const bz = positions[i1 * 3 + 2]! - az;
    const cx = positions[i2 * 3]! - ax;
    const cy = positions[i2 * 3 + 1]! - ay;
    const cz = positions[i2 * 3 + 2]! - az;

    const nx = by * cz - bz * cy;
    const ny = bz * cx - bx * cz;
    const nz = bx * cy - by * cx;

    normals[i0 * 3]! += nx;
    normals[i0 * 3 + 1]! += ny;
    normals[i0 * 3 + 2]! += nz;
    normals[i1 * 3]! += nx;
    normals[i1 * 3 + 1]! += ny;
    normals[i1 * 3 + 2]! += nz;
    normals[i2 * 3]! += nx;
    normals[i2 * 3 + 1]! += ny;
    normals[i2 * 3 + 2]! += nz;
  }

  for (let v = 0; v < vertexCount; v += 1) {
    const nx = normals[v * 3]!;
    const ny = normals[v * 3 + 1]!;
    const nz = normals[v * 3 + 2]!;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) {
      normals[v * 3] = nx / len;
      normals[v * 3 + 1] = ny / len;
      normals[v * 3 + 2] = nz / len;
    } else {
      normals[v * 3] = 0;
      normals[v * 3 + 1] = 1;
      normals[v * 3 + 2] = 0;
    }
  }
  return normals;
}

function defaultMaterial(): GlbMaterial {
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

interface ValidatedGlbContainer {
  readonly bytes: Uint8Array;
  readonly gltf: RawGltfJson;
  readonly binChunkBytes: Uint8Array | null;
}

function readValidatedGlbContainer(input: ArrayBuffer | Uint8Array): ValidatedGlbContainer {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) {
    throw new GlbParseError("invalid_header", "This file is too small to be a valid GLB model.");
  }

  const headerView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = headerView.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new GlbParseError(
      "invalid_header",
      "This file does not have a valid GLB (glTF binary) header.",
    );
  }

  const version = headerView.getUint32(4, true);
  if (version !== 2) {
    throw new GlbParseError(
      "unsupported_version",
      `Unsupported glTF binary version ${version}. Only glTF 2.0 (.glb) is supported.`,
    );
  }

  const declaredLength = headerView.getUint32(8, true);
  if (declaredLength < 12 || declaredLength > bytes.byteLength) {
    throw new GlbParseError(
      "truncated",
      "This GLB file appears truncated or incomplete.",
      `Expected ${declaredLength.toLocaleString()} bytes, received ${bytes.byteLength.toLocaleString()} bytes.`,
    );
  }

  let jsonChunkBytes: Uint8Array | null = null;
  let binChunkBytes: Uint8Array | null = null;
  let offset = 12;

  while (offset + 8 <= declaredLength) {
    const chunkLength = headerView.getUint32(offset, true);
    const chunkType = headerView.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLength;
    if (chunkEnd > declaredLength) {
      throw new GlbParseError("truncated", "A GLB chunk extends past the end of the file.");
    }
    if (chunkType === CHUNK_TYPE_JSON && jsonChunkBytes === null) {
      jsonChunkBytes = bytes.subarray(chunkStart, chunkEnd);
    } else if (chunkType === CHUNK_TYPE_BIN && binChunkBytes === null) {
      binChunkBytes = bytes.subarray(chunkStart, chunkEnd);
    }
    offset = chunkEnd;
  }

  if (jsonChunkBytes === null) {
    throw new GlbParseError("invalid_json", "GLB is missing its required JSON scene chunk.");
  }

  let gltf: RawGltfJson;
  try {
    gltf = JSON.parse(new TextDecoder("utf-8").decode(jsonChunkBytes)) as RawGltfJson;
  } catch (cause) {
    throw new GlbParseError(
      "invalid_json",
      "Could not parse the glTF JSON metadata inside this GLB.",
      cause instanceof Error ? cause.message : undefined,
    );
  }

  const requiredExtensions = gltf.extensionsRequired ?? [];
  const unsupportedRequired = requiredExtensions.filter(
    (ext) => !SUPPORTED_REQUIRED_EXTENSIONS.has(ext),
  );
  if (unsupportedRequired.length > 0) {
    throw new GlbParseError(
      "unsupported_extension",
      `This GLB requires ${unsupportedRequired.join(", ")}, which isn't supported by the lightweight built-in viewer yet.`,
      unsupportedRequired.join(", "),
    );
  }

  return { bytes, gltf, binChunkBytes };
}

/**
 * Lightweight header + JSON metadata check for GLB 2.0 containers. Validates
 * magic, version, chunk bounds, JSON parseability, and required extensions
 * without decoding geometry or allocating vertex buffers.
 */
export function validateGlbHeader(input: ArrayBuffer | Uint8Array): void {
  readValidatedGlbContainer(input);
}

export function parseGlb(input: ArrayBuffer | Uint8Array): ParsedGlbScene {
  const { bytes, gltf, binChunkBytes } = readValidatedGlbContainer(input);

  // Decode buffers (BIN chunk and any inline data: URIs).
  const rawBuffers = gltf.buffers ?? [];
  const buffers: Uint8Array[] = rawBuffers.map((buf, index) => {
    if (!buf.uri) {
      if (index === 0 && binChunkBytes !== null) return binChunkBytes;
      throw new GlbParseError("truncated", `GLB buffer ${index} is missing binary data.`);
    }
    const decoded = decodeBase64DataUri(buf.uri);
    if (!decoded) {
      throw new GlbParseError(
        "unsupported_extension",
        "External file URIs inside GLB buffers cannot be loaded.",
      );
    }
    return decoded.bytes;
  });
  if (buffers.length === 0 && binChunkBytes !== null) {
    buffers.push(binChunkBytes);
  }

  const bufferViews = gltf.bufferViews ?? [];
  const accessors = gltf.accessors ?? [];
  const rawTextures = gltf.textures ?? [];
  const rawSamplers = gltf.samplers ?? [];
  const rawImages = gltf.images ?? [];

  // Extract embedded image byte slices without copying buffer bytes.
  const images: GlbImage[] = rawImages.map((img) => {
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

  // Extract materials (index 0 fallback when none exist or primitive has no material).
  const parsedMaterials: GlbMaterial[] = (gltf.materials ?? []).map((mat, index) => {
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
        images.length,
      ),
      metallicRoughnessTexture: resolveTextureInfo(
        pbr?.metallicRoughnessTexture,
        rawTextures,
        rawSamplers,
        images.length,
      ),
      normalTexture: resolveTextureInfo(mat.normalTexture, rawTextures, rawSamplers, images.length),
      occlusionTexture: resolveTextureInfo(
        mat.occlusionTexture,
        rawTextures,
        rawSamplers,
        images.length,
      ),
      emissiveTexture: resolveTextureInfo(
        mat.emissiveTexture,
        rawTextures,
        rawSamplers,
        images.length,
      ),
    };
  });
  let fallbackMaterialIndex: number | null = null;
  const ensureFallbackMaterial = (): number => {
    if (fallbackMaterialIndex === null) {
      fallbackMaterialIndex = parsedMaterials.length;
      parsedMaterials.push(defaultMaterial());
    }
    return fallbackMaterialIndex;
  };

  // Traverse scene graph to collect world transforms for every rendered mesh node.
  const nodes = gltf.nodes ?? [];
  const meshes = gltf.meshes ?? [];
  const primitives: GlbPrimitive[] = [];
  let totalVertices = 0;
  let totalTriangles = 0;
  let visitedNodes = 0;
  const renderedMeshIndices = new Set<number>();

  let sceneMinX = Number.POSITIVE_INFINITY;
  let sceneMinY = Number.POSITIVE_INFINITY;
  let sceneMinZ = Number.POSITIVE_INFINITY;
  let sceneMaxX = Number.NEGATIVE_INFINITY;
  let sceneMaxY = Number.NEGATIVE_INFINITY;
  let sceneMaxZ = Number.NEGATIVE_INFINITY;

  const addMeshPrimitives = (meshIndex: number, worldMatrix: Float32Array) => {
    const mesh = meshes[meshIndex];
    if (!mesh?.primitives || mesh.primitives.length === 0) return;
    renderedMeshIndices.add(meshIndex);
    const { normalMatrix, determinant } = mat3NormalFromMat4(worldMatrix);
    const invertedWinding = determinant < 0;

    for (const prim of mesh.primitives) {
      if (prim.extensions && "KHR_draco_mesh_compression" in prim.extensions) {
        throw new GlbParseError(
          "unsupported_extension",
          "This GLB uses KHR_draco_mesh_compression, which isn't supported by the lightweight built-in viewer yet.",
          "KHR_draco_mesh_compression",
        );
      }
      const posIdx = prim.attributes?.POSITION;
      if (posIdx === undefined) continue;
      const posAccessor = accessors[posIdx];
      if (!posAccessor || posAccessor.type !== "VEC3") continue;

      const positions = readAccessorAsFloat32(posAccessor, buffers, bufferViews);
      const vertexCount = Math.floor(positions.length / 3);
      if (vertexCount === 0) continue;

      totalVertices += vertexCount;
      if (totalVertices > MAX_TOTAL_VERTICES) {
        throw new GlbParseError(
          "out_of_bounds",
          "This GLB exceeds the maximum supported vertex budget for lightweight preview.",
        );
      }

      let rawIndices: Uint32Array | null = null;
      if (prim.indices !== undefined) {
        const idxAccessor = accessors[prim.indices];
        if (idxAccessor) {
          rawIndices = readIndicesAsUint32(idxAccessor, buffers, bufferViews);
          for (let i = 0; i < rawIndices.length; i += 1) {
            if (rawIndices[i]! >= vertexCount) {
              throw new GlbParseError(
                "out_of_bounds",
                `Mesh vertex index ${rawIndices[i]} exceeds vertex count ${vertexCount}.`,
              );
            }
          }
        }
      }
      const { mode, indices } = expandTopologyIndices(prim.mode ?? 4, rawIndices, vertexCount);

      let normals: Float32Array;
      const normIdx = prim.attributes?.NORMAL;
      if (normIdx !== undefined && accessors[normIdx]?.type === "VEC3") {
        normals = readAccessorAsFloat32(accessors[normIdx]!, buffers, bufferViews);
      } else if (mode === "triangles") {
        normals = generateNormals(positions, indices);
      } else {
        normals = new Float32Array(vertexCount * 3);
        for (let v = 0; v < vertexCount; v += 1) {
          normals[v * 3 + 1] = 1;
        }
      }

      const materialIndex =
        prim.material !== undefined && prim.material >= 0 && prim.material < parsedMaterials.length
          ? prim.material
          : ensureFallbackMaterial();
      const primMaterial = parsedMaterials[materialIndex];
      const preferredTexCoord =
        primMaterial?.baseColorTexture?.texCoord ??
        primMaterial?.metallicRoughnessTexture?.texCoord ??
        primMaterial?.normalTexture?.texCoord ??
        0;

      let uvs: Float32Array | null = null;
      const preferredUvAttr = `TEXCOORD_${preferredTexCoord}`;
      const uvIdx = prim.attributes?.[preferredUvAttr] ?? prim.attributes?.TEXCOORD_0;
      if (uvIdx !== undefined && accessors[uvIdx]?.type === "VEC2") {
        uvs = readAccessorAsFloat32(accessors[uvIdx]!, buffers, bufferViews);
      }

      let colors: Float32Array | null = null;
      const colorIdx = prim.attributes?.COLOR_0;
      if (colorIdx !== undefined) {
        const colorAccessor = accessors[colorIdx];
        if (colorAccessor?.type === "VEC4") {
          colors = readAccessorAsFloat32(colorAccessor, buffers, bufferViews);
        } else if (colorAccessor?.type === "VEC3") {
          const rgb = readAccessorAsFloat32(colorAccessor, buffers, bufferViews);
          const rgba = new Float32Array(vertexCount * 4);
          for (let v = 0; v < vertexCount; v += 1) {
            rgba[v * 4] = rgb[v * 3] ?? 1;
            rgba[v * 4 + 1] = rgb[v * 3 + 1] ?? 1;
            rgba[v * 4 + 2] = rgb[v * 3 + 2] ?? 1;
            rgba[v * 4 + 3] = 1;
          }
          colors = rgba;
        }
      }

      // Compute world-space bounds for accurate framing & alpha depth sorting.
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let minZ = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let maxZ = Number.NEGATIVE_INFINITY;
      const m0 = worldMatrix[0]!;
      const m1 = worldMatrix[1]!;
      const m2 = worldMatrix[2]!;
      const m4 = worldMatrix[4]!;
      const m5 = worldMatrix[5]!;
      const m6 = worldMatrix[6]!;
      const m8 = worldMatrix[8]!;
      const m9 = worldMatrix[9]!;
      const m10 = worldMatrix[10]!;
      const m12 = worldMatrix[12]!;
      const m13 = worldMatrix[13]!;
      const m14 = worldMatrix[14]!;

      for (let v = 0; v < vertexCount; v += 1) {
        const px = positions[v * 3]!;
        const py = positions[v * 3 + 1]!;
        const pz = positions[v * 3 + 2]!;
        const wx = m0 * px + m4 * py + m8 * pz + m12;
        const wy = m1 * px + m5 * py + m9 * pz + m13;
        const wz = m2 * px + m6 * py + m10 * pz + m14;
        if (!Number.isFinite(wx) || !Number.isFinite(wy) || !Number.isFinite(wz)) continue;
        if (wx < minX) minX = wx;
        if (wy < minY) minY = wy;
        if (wz < minZ) minZ = wz;
        if (wx > maxX) maxX = wx;
        if (wy > maxY) maxY = wy;
        if (wz > maxZ) maxZ = wz;
      }
      if (Number.isFinite(minX)) {
        if (minX < sceneMinX) sceneMinX = minX;
        if (minY < sceneMinY) sceneMinY = minY;
        if (minZ < sceneMinZ) sceneMinZ = minZ;
        if (maxX > sceneMaxX) sceneMaxX = maxX;
        if (maxY > sceneMaxY) sceneMaxY = maxY;
        if (maxZ > sceneMaxZ) sceneMaxZ = maxZ;
      } else {
        minX = minY = minZ = -0.5;
        maxX = maxY = maxZ = 0.5;
      }

      if (mode === "triangles") {
        const count = indices ? indices.length : vertexCount;
        totalTriangles += Math.floor(count / 3);
      }

      primitives.push({
        mode,
        positions,
        normals,
        uvs,
        colors,
        indices,
        materialIndex,
        worldMatrix,
        normalMatrix,
        invertedWinding,
        boundsMin: [minX, minY, minZ],
        boundsMax: [maxX, maxY, maxZ],
      });
    }
  };

  const visitNode = (nodeIndex: number, parentWorld: Float32Array, ancestors: Set<number>) => {
    if (nodeIndex < 0 || nodeIndex >= nodes.length || ancestors.has(nodeIndex)) return;
    visitedNodes += 1;
    if (visitedNodes > MAX_NODES) {
      throw new GlbParseError(
        "out_of_bounds",
        "Scene graph exceeds the maximum supported node count.",
      );
    }
    const node = nodes[nodeIndex]!;
    const worldMatrix = mat4Multiply(parentWorld, mat4FromNode(node));

    if (node.mesh !== undefined) {
      addMeshPrimitives(node.mesh, worldMatrix);
    }

    if (node.children && node.children.length > 0) {
      ancestors.add(nodeIndex);
      for (const childIndex of node.children) {
        visitNode(childIndex, worldMatrix, ancestors);
      }
      ancestors.delete(nodeIndex);
    }
  };

  const identity = mat4Identity();
  const rootScene = gltf.scenes?.[gltf.scene ?? 0] ?? gltf.scenes?.[0];
  if (rootScene?.nodes && rootScene.nodes.length > 0) {
    const ancestors = new Set<number>();
    for (const rootNodeIndex of rootScene.nodes) {
      visitNode(rootNodeIndex, identity, ancestors);
    }
  } else if (nodes.length > 0) {
    // Fallback for glTF files without a `scenes` array: walk root nodes directly.
    const childSet = new Set<number>();
    for (const node of nodes) {
      for (const child of node.children ?? []) childSet.add(child);
    }
    const ancestors = new Set<number>();
    for (let i = 0; i < nodes.length; i += 1) {
      if (!childSet.has(i)) visitNode(i, identity, ancestors);
    }
  } else if (meshes.length > 0) {
    // Fallback for minimal glTF files with only top-level `meshes` and no `scenes`/`nodes`.
    for (let i = 0; i < meshes.length; i += 1) {
      addMeshPrimitives(i, identity);
    }
  }

  if (primitives.length === 0) {
    throw new GlbParseError("empty_scene", "This GLB file contains no renderable 3D geometry.");
  }

  if (!Number.isFinite(sceneMinX)) {
    sceneMinX = sceneMinY = sceneMinZ = -0.5;
    sceneMaxX = sceneMaxY = sceneMaxZ = 0.5;
  }

  const centerX = (sceneMinX + sceneMaxX) * 0.5;
  const centerY = (sceneMinY + sceneMaxY) * 0.5;
  const centerZ = (sceneMinZ + sceneMaxZ) * 0.5;
  const extentX = sceneMaxX - sceneMinX;
  const extentY = sceneMaxY - sceneMinY;
  const extentZ = sceneMaxZ - sceneMinZ;
  const radius = Math.max(Math.hypot(extentX, extentY, extentZ) * 0.5, 1e-4);

  return {
    primitives,
    materials: parsedMaterials,
    images,
    boundsMin: [sceneMinX, sceneMinY, sceneMinZ],
    boundsMax: [sceneMaxX, sceneMaxY, sceneMaxZ],
    center: [centerX, centerY, centerZ],
    radius,
    stats: {
      byteLength: bytes.byteLength,
      meshCount: renderedMeshIndices.size,
      primitiveCount: primitives.length,
      triangleCount: totalTriangles,
      vertexCount: totalVertices,
      materialCount: gltf.materials?.length ?? 0,
      textureCount: rawTextures.length,
      animationCount: gltf.animations?.length ?? 0,
      generator: gltf.asset?.generator ?? null,
      extensionsUsed: gltf.extensionsUsed ?? [],
    },
  };
}
