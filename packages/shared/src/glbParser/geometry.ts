import {
  GlbParseError,
  MAX_TOTAL_INDICES,
  MAX_TOTAL_VERTICES,
  type RawGltfAccessor,
  type RawGltfBufferView,
} from "./types.ts";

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

export function sliceBufferView(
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

export function readAccessorAsFloat32(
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

export function readIndicesAsUint32(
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

export function expandTopologyIndices(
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

export function generateNormals(
  positions: Float32Array,
  indices: Uint32Array | null,
): Float32Array {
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

export function computePrimitiveWorldBounds(
  positions: Float32Array,
  vertexCount: number,
  worldMatrix: Float32Array,
): {
  readonly hasFiniteBounds: boolean;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} {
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
    return {
      hasFiniteBounds: true,
      boundsMin: [minX, minY, minZ],
      boundsMax: [maxX, maxY, maxZ],
    };
  }
  return {
    hasFiniteBounds: false,
    boundsMin: [-0.5, -0.5, -0.5],
    boundsMax: [0.5, 0.5, 0.5],
  };
}
