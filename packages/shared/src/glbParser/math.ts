import { type RawGltfNode } from "./types.ts";

export function mat4Identity(): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

export function mat4Multiply(a: Float32Array, b: Float32Array): Float32Array {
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

export function mat4FromNode(node: RawGltfNode): Float32Array {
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

export function mat3NormalFromMat4(m: Float32Array): {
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
