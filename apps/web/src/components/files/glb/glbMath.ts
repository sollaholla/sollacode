/**
 * Minimal Float32 3D camera and matrix math for the built-in GLB viewer.
 * Column-major 4x4 layout matching both WebGPU (WGSL) and WebGL (GLSL).
 */

export interface OrbitCameraState {
  target: [number, number, number];
  desiredTarget: [number, number, number];
  yaw: number;
  desiredYaw: number;
  pitch: number;
  desiredPitch: number;
  distance: number;
  desiredDistance: number;
  radius: number;
}

const MIN_PITCH = -Math.PI * 0.485;
const MAX_PITCH = Math.PI * 0.485;
const DEFAULT_YAW = 0.68;
const DEFAULT_PITCH = 0.32;
export const DEFAULT_FOV_RAD = (42 * Math.PI) / 180;

export function createOrbitCamera(
  center: readonly [number, number, number],
  radius: number,
): OrbitCameraState {
  const safeRadius = Math.max(radius, 1e-4);
  const initialDistance = (safeRadius / Math.sin(DEFAULT_FOV_RAD * 0.5)) * 1.18;
  return {
    target: [center[0], center[1], center[2]],
    desiredTarget: [center[0], center[1], center[2]],
    yaw: DEFAULT_YAW,
    desiredYaw: DEFAULT_YAW,
    pitch: DEFAULT_PITCH,
    desiredPitch: DEFAULT_PITCH,
    distance: initialDistance,
    desiredDistance: initialDistance,
    radius: safeRadius,
  };
}

export function resetOrbitCamera(
  cam: OrbitCameraState,
  center: readonly [number, number, number],
  radius: number,
): void {
  const safeRadius = Math.max(radius, 1e-4);
  const initialDistance = (safeRadius / Math.sin(DEFAULT_FOV_RAD * 0.5)) * 1.18;
  cam.desiredTarget = [center[0], center[1], center[2]];
  cam.desiredYaw = DEFAULT_YAW;
  cam.desiredPitch = DEFAULT_PITCH;
  cam.desiredDistance = initialDistance;
  cam.radius = safeRadius;
}

export function orbitCameraDrag(cam: OrbitCameraState, deltaX: number, deltaY: number): void {
  cam.desiredYaw -= deltaX * 0.0075;
  cam.desiredPitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, cam.desiredPitch + deltaY * 0.0075));
}

export function panCameraDrag(
  cam: OrbitCameraState,
  deltaX: number,
  deltaY: number,
  viewportHeight: number,
): void {
  const safeHeight = Math.max(viewportHeight, 1);
  const scale = (2 * cam.distance * Math.tan(DEFAULT_FOV_RAD * 0.5)) / safeHeight;
  const cosYaw = Math.cos(cam.yaw);
  const sinYaw = Math.sin(cam.yaw);
  const cosPitch = Math.cos(cam.pitch);
  const sinPitch = Math.sin(cam.pitch);

  // Camera right vector (X) and up vector (Y) in world space.
  const rightX = cosYaw;
  const rightZ = -sinYaw;
  const upX = -sinYaw * sinPitch;
  const upY = cosPitch;
  const upZ = -cosYaw * sinPitch;

  const panX = -deltaX * scale;
  const panY = deltaY * scale;
  cam.desiredTarget[0] += rightX * panX + upX * panY;
  cam.desiredTarget[1] += upY * panY;
  cam.desiredTarget[2] += rightZ * panX + upZ * panY;
}

export function zoomOrbitCamera(cam: OrbitCameraState, factor: number): void {
  const minDistance = cam.radius * 0.35;
  const maxDistance = cam.radius * 18;
  cam.desiredDistance = Math.max(minDistance, Math.min(maxDistance, cam.desiredDistance * factor));
}

/**
 * Advances camera damping smoothly. Returns true while motion is still active
 * so the render loop stops immediately once the camera settles (0% idle GPU).
 */
export function stepOrbitCameraDamping(cam: OrbitCameraState, dtSeconds: number): boolean {
  const blend = 1 - Math.exp(-Math.min(Math.max(dtSeconds, 0.001), 0.1) * 14);
  const eps = 1e-4;
  let moving = false;

  const dyaw = cam.desiredYaw - cam.yaw;
  if (Math.abs(dyaw) > eps) {
    cam.yaw += dyaw * blend;
    moving = true;
  } else {
    cam.yaw = cam.desiredYaw;
  }

  const dpitch = cam.desiredPitch - cam.pitch;
  if (Math.abs(dpitch) > eps) {
    cam.pitch += dpitch * blend;
    moving = true;
  } else {
    cam.pitch = cam.desiredPitch;
  }

  const ddist = cam.desiredDistance - cam.distance;
  if (Math.abs(ddist) > Math.max(eps, cam.radius * 1e-4)) {
    cam.distance += ddist * blend;
    moving = true;
  } else {
    cam.distance = cam.desiredDistance;
  }

  for (let i = 0; i < 3; i += 1) {
    const dt = cam.desiredTarget[i]! - cam.target[i]!;
    if (Math.abs(dt) > Math.max(eps, cam.radius * 1e-4)) {
      cam.target[i]! += dt * blend;
      moving = true;
    } else {
      cam.target[i] = cam.desiredTarget[i]!;
    }
  }

  return moving;
}

export function orbitCameraEye(cam: OrbitCameraState): [number, number, number] {
  const cosPitch = Math.cos(cam.pitch);
  const sinPitch = Math.sin(cam.pitch);
  const sinYaw = Math.sin(cam.yaw);
  const cosYaw = Math.cos(cam.yaw);
  return [
    cam.target[0] + cam.distance * cosPitch * sinYaw,
    cam.target[1] + cam.distance * sinPitch,
    cam.target[2] + cam.distance * cosPitch * cosYaw,
  ];
}

/** Perspective projection matrix. `zeroToOneDepth` is true for WebGPU, false for WebGL. */
export function perspectiveMat4(
  fovRad: number,
  aspect: number,
  near: number,
  far: number,
  zeroToOneDepth: boolean,
): Float32Array {
  const f = 1 / Math.tan(fovRad * 0.5);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / Math.max(aspect, 1e-4);
  out[5] = f;
  out[11] = -1;
  if (zeroToOneDepth) {
    out[10] = far * nf;
    out[14] = far * near * nf;
  } else {
    out[10] = (far + near) * nf;
    out[14] = 2 * far * near * nf;
  }
  return out;
}

export function lookAtMat4(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): Float32Array {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  const zLen = Math.hypot(zx, zy, zz) || 1;
  zx /= zLen;
  zy /= zLen;
  zz /= zLen;

  // World up = (0, 1, 0)
  let xx = zz;
  let xy = 0;
  let xz = -zx;
  let xLen = Math.hypot(xx, xy, xz);
  if (xLen < 1e-6) {
    xx = 1;
    xy = 0;
    xz = 0;
    xLen = 1;
  } else {
    xx /= xLen;
    xz /= xLen;
  }

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const out = new Float32Array(16);
  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

export function mulMat4(a: Float32Array, b: Float32Array): Float32Array {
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

export function computeCameraMatrices(
  cam: OrbitCameraState,
  aspect: number,
  zeroToOneDepth: boolean,
): { readonly eye: [number, number, number]; readonly viewProj: Float32Array } {
  const eye = orbitCameraEye(cam);
  const near = Math.max(cam.radius * 0.005, cam.distance * 0.004);
  const far = Math.max(cam.distance + cam.radius * 6, cam.radius * 40);
  const proj = perspectiveMat4(DEFAULT_FOV_RAD, aspect, near, far, zeroToOneDepth);
  const view = lookAtMat4(eye, cam.target);
  return { eye, viewProj: mulMat4(proj, view) };
}
