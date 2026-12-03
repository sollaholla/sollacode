import type { GlbMaterial, GlbTextureInfo, ParsedGlbScene } from "@t3tools/shared/glbParser";

import {
  buildStudioGridVertices,
  buildWireframeIndices,
  type DecodedGlbImage,
  GLB_VERTEX_STRIDE_BYTES,
  type GlbGpuBackend,
  type GlbGpuRenderer,
  type GlbRenderFrameOptions,
  packPrimitiveVertices,
  primitiveCenterDistanceSq,
} from "./glbRendererTypes";

const PBR_VS_GL2 = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;
layout(location = 3) in vec4 aColor;

uniform mat4 uViewProj;
uniform mat4 uModel;
uniform mat3 uNormalMat;
uniform vec4 uUvTransform;
uniform vec2 uUvRot;

out vec3 vWorldPos;
out vec3 vWorldNormal;
out vec2 vUv;
out vec4 vColor;

void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  gl_Position = uViewProj * wp;
  vWorldPos = wp.xyz;
  vec3 rawNormal = uNormalMat * aNormal;
  vWorldNormal = dot(rawNormal, rawNormal) > 1e-10 ? normalize(rawNormal) : vec3(0.0, 1.0, 0.0);
  vec2 scaled = aUv * uUvTransform.zw;
  vUv = vec2(scaled.x * uUvRot.x - scaled.y * uUvRot.y, scaled.x * uUvRot.y + scaled.y * uUvRot.x) + uUvTransform.xy;
  vColor = aColor;
}
`;

const PBR_FS_GL2 = `#version 300 es
precision highp float;

in vec3 vWorldPos;
in vec3 vWorldNormal;
in vec2 vUv;
in vec4 vColor;

uniform vec4 uEyeAndMode;
uniform vec4 uBaseColor;
uniform vec4 uEmissiveRoughness;
uniform vec4 uMetallicAlphaFlags;
uniform float uOcclusionStrength;
uniform float uWireframe;

uniform sampler2D uBaseColorTex;
uniform sampler2D uMrTex;
uniform sampler2D uNormalTex;
uniform sampler2D uOcclusionTex;
uniform sampler2D uEmissiveTex;

out vec4 fragColor;

vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }
vec3 linearToSrgb(vec3 c) { return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2)); }
vec3 acesToneMap(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

vec3 evalLight(vec3 N, vec3 V, vec3 L, vec3 radiance, vec3 albedo, float metallic, float roughness) {
  float NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0) return vec3(0.0);
  vec3 H = normalize(V + L);
  float NdotV = max(dot(N, V), 0.001);
  float NdotH = max(dot(N, H), 0.0);
  float HdotV = max(dot(H, V), 0.0);

  float a = max(roughness * roughness, 0.045);
  float a2 = a * a;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float D = a2 / max(3.14159265 * denom * denom, 1e-5);

  float k = roughness + 1.0;
  float k2 = (k * k) / 8.0;
  float G = (NdotV / (NdotV * (1.0 - k2) + k2)) * (NdotL / (NdotL * (1.0 - k2) + k2));

  vec3 F0 = mix(vec3(0.04), albedo, metallic);
  vec3 F = F0 + (vec3(1.0) - F0) * pow(clamp(1.0 - HdotV, 0.0, 1.0), 5.0);
  vec3 spec = (D * G * F) / max(4.0 * NdotV * NdotL, 1e-4);
  vec3 kD = (vec3(1.0) - F) * (1.0 - metallic);
  return (kD * albedo / 3.14159265 + spec) * radiance * NdotL;
}

vec3 studioEnv(vec3 dir, float roughness, float isDark) {
  float y = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 sky = mix(vec3(0.55, 0.62, 0.72), vec3(0.36, 0.39, 0.45), isDark);
  vec3 horizon = mix(vec3(0.82, 0.80, 0.76), vec3(0.24, 0.22, 0.19), isDark);
  vec3 ground = mix(vec3(0.38, 0.36, 0.34), vec3(0.10, 0.10, 0.11), isDark);
  vec3 band = y > 0.5 ? mix(horizon, sky, (y - 0.5) * 2.0) : mix(ground, horizon, y * 2.0);
  float softbox = pow(max(dot(normalize(dir), normalize(vec3(0.55, 0.80, 0.45))), 0.0), mix(24.0, 2.0, roughness));
  return band + vec3(1.05, 0.98, 0.88) * softbox * (1.0 - roughness * 0.75) * 0.75;
}

void main() {
  if (uWireframe > 0.5) {
    fragColor = vec4(0.88, 0.72, 0.30, 0.62);
    return;
  }

  int flags = int(uMetallicAlphaFlags.z + 0.5);
  bool hasBaseTex = (flags & 1) != 0;
  bool hasMrTex = (flags & 2) != 0;
  bool hasNormalTex = (flags & 4) != 0;
  bool hasOcclusionTex = (flags & 8) != 0;
  bool hasEmissiveTex = (flags & 16) != 0;
  bool isMask = (flags & 32) != 0;
  bool isUnlit = (flags & 64) != 0;

  vec4 baseSample = vec4(1.0);
  if (hasBaseTex) {
    vec4 raw = texture(uBaseColorTex, vUv);
    baseSample = vec4(srgbToLinear(raw.rgb), raw.a);
  }
  vec4 baseCol = uBaseColor * vColor * baseSample;
  if (isMask && baseCol.a < uMetallicAlphaFlags.y) discard;
  if (isUnlit) {
    fragColor = vec4(linearToSrgb(acesToneMap(baseCol.rgb)), baseCol.a);
    return;
  }

  vec3 N = dot(vWorldNormal, vWorldNormal) > 1e-10 ? normalize(vWorldNormal) : vec3(0.0, 1.0, 0.0);
  if (!gl_FrontFacing) N = -N;

  if (hasNormalTex) {
    vec3 dp1 = dFdx(vWorldPos);
    vec3 dp2 = dFdy(vWorldPos);
    vec2 duv1 = dFdx(vUv);
    vec2 duv2 = dFdy(vUv);
    vec3 dp2perp = cross(dp2, N);
    vec3 dp1perp = cross(N, dp1);
    vec3 T = dp2perp * duv1.x + dp1perp * duv2.x;
    vec3 B = dp2perp * duv1.y + dp1perp * duv2.y;
    float invmax = inversesqrt(max(dot(T, T), dot(B, B)) + 1e-8);
    vec3 mapN = (texture(uNormalTex, vUv).xyz * 2.0 - 1.0) * vec3(uMetallicAlphaFlags.w, uMetallicAlphaFlags.w, 1.0);
    vec3 perturbed = T * (invmax * mapN.x) + B * (invmax * mapN.y) + N * mapN.z;
    if (dot(perturbed, perturbed) > 1e-10) N = normalize(perturbed);
  }

  float roughness = clamp(uEmissiveRoughness.a, 0.04, 1.0);
  float metallic = clamp(uMetallicAlphaFlags.x, 0.0, 1.0);
  if (hasMrTex) {
    vec4 mr = texture(uMrTex, vUv);
    roughness = clamp(roughness * mr.g, 0.04, 1.0);
    metallic = clamp(metallic * mr.b, 0.0, 1.0);
  }

  float ao = 1.0;
  if (hasOcclusionTex) {
    ao = mix(1.0, texture(uOcclusionTex, vUv).r, uOcclusionStrength);
  }

  vec3 emissive = uEmissiveRoughness.rgb;
  if (hasEmissiveTex) {
    emissive *= srgbToLinear(texture(uEmissiveTex, vUv).rgb);
  }

  vec3 toEye = uEyeAndMode.xyz - vWorldPos;
  vec3 V = dot(toEye, toEye) > 1e-10 ? normalize(toEye) : vec3(0.0, 0.0, 1.0);
  float isDark = uEyeAndMode.w;
  vec3 Lo = vec3(0.0);
  Lo += evalLight(N, V, normalize(vec3(0.65, 0.85, 0.60)), vec3(2.4, 2.28, 2.08), baseCol.rgb, metallic, roughness);
  Lo += evalLight(N, V, normalize(vec3(-0.75, 0.35, 0.45)), vec3(0.82, 0.92, 1.10), baseCol.rgb, metallic, roughness);
  Lo += evalLight(N, V, normalize(vec3(-0.20, 0.65, -0.85)), vec3(1.15, 1.08, 0.96), baseCol.rgb, metallic, roughness);

  vec3 R = reflect(-V, N);
  vec3 F0 = mix(vec3(0.04), baseCol.rgb, metallic);
  vec3 fresnel = F0 + (max(vec3(1.0 - roughness), F0) - F0) * pow(clamp(1.0 - max(dot(N, V), 0.0), 0.0, 1.0), 5.0);
  vec3 diffIbl = studioEnv(N, 1.0, isDark) * baseCol.rgb * (1.0 - metallic) * 0.72;
  vec3 specIbl = studioEnv(R, roughness, isDark) * fresnel * 0.85;
  fragColor = vec4(linearToSrgb(acesToneMap(Lo + (diffIbl + specIbl) * ao + emissive)), baseCol.a);
}
`;

// WebGL1 graceful fallback shader (GLSL ES 1.00)
const PBR_VS_GL1 = `
precision highp float;
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec2 aUv;
attribute vec4 aColor;

uniform mat4 uViewProj;
uniform mat4 uModel;
uniform mat3 uNormalMat;
uniform vec4 uUvTransform;
uniform vec2 uUvRot;

varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec4 vColor;

void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  gl_Position = uViewProj * wp;
  vWorldPos = wp.xyz;
  vec3 rawNormal = uNormalMat * aNormal;
  vWorldNormal = dot(rawNormal, rawNormal) > 1e-10 ? normalize(rawNormal) : vec3(0.0, 1.0, 0.0);
  vec2 scaled = aUv * uUvTransform.zw;
  vUv = vec2(scaled.x * uUvRot.x - scaled.y * uUvRot.y, scaled.x * uUvRot.y + scaled.y * uUvRot.x) + uUvTransform.xy;
  vColor = aColor;
}
`;

const PBR_FS_GL1 = `
precision highp float;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec4 vColor;

uniform vec4 uEyeAndMode;
uniform vec4 uBaseColor;
uniform vec4 uEmissiveRoughness;
uniform vec4 uMetallicAlphaFlags;
uniform float uOcclusionStrength;
uniform float uWireframe;

uniform sampler2D uBaseColorTex;
uniform sampler2D uMrTex;
uniform sampler2D uOcclusionTex;
uniform sampler2D uEmissiveTex;

vec3 srgbToLinear(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }
vec3 linearToSrgb(vec3 c) { return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2)); }
vec3 acesToneMap(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

bool hasFlag(float bitmask, float bit) {
  return mod(floor(bitmask / bit), 2.0) >= 0.5;
}

vec3 evalLight(vec3 N, vec3 V, vec3 L, vec3 radiance, vec3 albedo, float metallic, float roughness) {
  float NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0) return vec3(0.0);
  vec3 H = normalize(V + L);
  float NdotV = max(dot(N, V), 0.001);
  float NdotH = max(dot(N, H), 0.0);
  float HdotV = max(dot(H, V), 0.0);
  float a = max(roughness * roughness, 0.045);
  float a2 = a * a;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float D = a2 / max(3.14159265 * denom * denom, 1e-5);
  float k = roughness + 1.0;
  float k2 = (k * k) / 8.0;
  float G = (NdotV / (NdotV * (1.0 - k2) + k2)) * (NdotL / (NdotL * (1.0 - k2) + k2));
  vec3 F0 = mix(vec3(0.04), albedo, metallic);
  vec3 F = F0 + (vec3(1.0) - F0) * pow(clamp(1.0 - HdotV, 0.0, 1.0), 5.0);
  vec3 spec = (D * G * F) / max(4.0 * NdotV * NdotL, 1e-4);
  vec3 kD = (vec3(1.0) - F) * (1.0 - metallic);
  return (kD * albedo / 3.14159265 + spec) * radiance * NdotL;
}

void main() {
  if (uWireframe > 0.5) {
    gl_FragColor = vec4(0.88, 0.72, 0.30, 0.62);
    return;
  }
  float f = uMetallicAlphaFlags.z;
  vec4 baseSample = vec4(1.0);
  if (hasFlag(f, 1.0)) {
    vec4 raw = texture2D(uBaseColorTex, vUv);
    baseSample = vec4(srgbToLinear(raw.rgb), raw.a);
  }
  vec4 baseCol = uBaseColor * vColor * baseSample;
  if (hasFlag(f, 32.0) && baseCol.a < uMetallicAlphaFlags.y) discard;
  if (hasFlag(f, 64.0)) {
    gl_FragColor = vec4(linearToSrgb(acesToneMap(baseCol.rgb)), baseCol.a);
    return;
  }
  vec3 N = dot(vWorldNormal, vWorldNormal) > 1e-10 ? normalize(vWorldNormal) : vec3(0.0, 1.0, 0.0);
  if (!gl_FrontFacing) N = -N;
  float roughness = clamp(uEmissiveRoughness.a, 0.04, 1.0);
  float metallic = clamp(uMetallicAlphaFlags.x, 0.0, 1.0);
  if (hasFlag(f, 2.0)) {
    vec4 mr = texture2D(uMrTex, vUv);
    roughness = clamp(roughness * mr.g, 0.04, 1.0);
    metallic = clamp(metallic * mr.b, 0.0, 1.0);
  }
  float ao = hasFlag(f, 8.0) ? mix(1.0, texture2D(uOcclusionTex, vUv).r, uOcclusionStrength) : 1.0;
  vec3 emissive = uEmissiveRoughness.rgb;
  if (hasFlag(f, 16.0)) emissive *= srgbToLinear(texture2D(uEmissiveTex, vUv).rgb);

  vec3 toEye = uEyeAndMode.xyz - vWorldPos;
  vec3 V = dot(toEye, toEye) > 1e-10 ? normalize(toEye) : vec3(0.0, 0.0, 1.0);
  vec3 Lo = vec3(0.0);
  Lo += evalLight(N, V, normalize(vec3(0.65, 0.85, 0.60)), vec3(2.4, 2.28, 2.08), baseCol.rgb, metallic, roughness);
  Lo += evalLight(N, V, normalize(vec3(-0.75, 0.35, 0.45)), vec3(0.82, 0.92, 1.10), baseCol.rgb, metallic, roughness);
  Lo += evalLight(N, V, normalize(vec3(-0.20, 0.65, -0.85)), vec3(1.15, 1.08, 0.96), baseCol.rgb, metallic, roughness);
  float isDark = uEyeAndMode.w;
  vec3 hemi = mix(mix(vec3(0.38), vec3(0.75), N.y * 0.5 + 0.5), mix(vec3(0.12), vec3(0.32), N.y * 0.5 + 0.5), isDark);
  vec3 color = Lo + hemi * baseCol.rgb * ao * 0.72 + emissive;
  gl_FragColor = vec4(linearToSrgb(acesToneMap(color)), baseCol.a);
}
`;

const GRID_VS_GL = `
precision highp float;
attribute vec3 aPos;
attribute float aAlpha;
uniform mat4 uViewProj;
uniform vec2 uCenterXZ;
uniform float uInvRadius;
varying float vAlpha;
void main() {
  gl_Position = uViewProj * vec4(aPos, 1.0);
  float d = length(aPos.xz - uCenterXZ) * uInvRadius;
  vAlpha = aAlpha * clamp(1.0 - smoothstep(0.55, 1.0, d), 0.0, 1.0);
}
`;

const GRID_FS_GL = `
precision highp float;
uniform vec3 uColor;
varying float vAlpha;
void main() {
  gl_FragColor = vec4(uColor, vAlpha);
}
`;

function compileProgram(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
  vsSource: string,
  fsSource: string,
): WebGLProgram | null {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  if (!vs || !fs) return null;
  gl.shaderSource(vs, vsSource);
  gl.compileShader(vs);
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.shaderSource(fs, fsSource);
  gl.compileShader(fs);
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.bindAttribLocation(program, 0, "aPos");
  gl.bindAttribLocation(program, 1, "aNormal");
  gl.bindAttribLocation(program, 1, "aAlpha");
  gl.bindAttribLocation(program, 2, "aUv");
  gl.bindAttribLocation(program, 3, "aColor");
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function isPowerOfTwo(v: number): boolean {
  return v > 0 && (v & (v - 1)) === 0;
}

function createSolidGlTexture(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
  rgba: readonly [number, number, number, number],
): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array(rgba),
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

function uploadDecodedGlTexture(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
  isWebGl2: boolean,
  image: DecodedGlbImage,
): WebGLTexture | null {
  const tex = gl.createTexture();
  if (!tex) return null;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image.source);
  const canMip = isWebGl2 || (isPowerOfTwo(image.width) && isPowerOfTwo(image.height));
  if (canMip) {
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  } else {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }
  return tex;
}

export function createWebGlGlbRenderer(input: {
  readonly canvas: HTMLCanvasElement;
  readonly scene: ParsedGlbScene;
  readonly decodedImages: ReadonlyArray<DecodedGlbImage | null>;
  readonly onContextLost?: (() => void) | undefined;
}): GlbGpuRenderer | null {
  const contextOptions: WebGLContextAttributes = {
    antialias: true,
    alpha: false,
    depth: true,
    powerPreference: "high-performance",
  };
  let isWebGl2 = true;
  let gl: WebGLRenderingContext | WebGL2RenderingContext | null = input.canvas.getContext(
    "webgl2",
    contextOptions,
  );
  if (!gl) {
    isWebGl2 = false;
    gl = input.canvas.getContext("webgl", contextOptions);
  }
  if (!gl) return null;

  const backend: GlbGpuBackend = isWebGl2 ? "webgl2" : "webgl";
  const supportsUint32Indices = isWebGl2 || Boolean(gl.getExtension("OES_element_index_uint"));

  const pbrProgram = compileProgram(
    gl,
    isWebGl2 ? PBR_VS_GL2 : PBR_VS_GL1,
    isWebGl2 ? PBR_FS_GL2 : PBR_FS_GL1,
  );
  const gridProgram = compileProgram(gl, GRID_VS_GL, GRID_FS_GL);
  if (!pbrProgram || !gridProgram) {
    if (pbrProgram) gl.deleteProgram(pbrProgram);
    if (gridProgram) gl.deleteProgram(gridProgram);
    return null;
  }

  let disposed = false;
  let contextLost = false;
  const handleContextLost = (event: Event) => {
    event.preventDefault();
    contextLost = true;
    input.onContextLost?.();
  };
  input.canvas.addEventListener("webglcontextlost", handleContextLost);

  const ownedBuffers: WebGLBuffer[] = [];
  const ownedTextures: WebGLTexture[] = [];

  const whiteTexture = createSolidGlTexture(gl, [255, 255, 255, 255]);
  const flatNormalTexture = createSolidGlTexture(gl, [128, 128, 255, 255]);
  if (whiteTexture) ownedTextures.push(whiteTexture);
  if (flatNormalTexture) ownedTextures.push(flatNormalTexture);

  const imageTextures: Array<{
    readonly texture: WebGLTexture;
    readonly canMip: boolean;
  } | null> = input.decodedImages.map((decoded) => {
    if (!decoded) return null;
    try {
      const texture = uploadDecodedGlTexture(gl, isWebGl2, decoded);
      if (!texture) return null;
      ownedTextures.push(texture);
      const canMip = isWebGl2 || (isPowerOfTwo(decoded.width) && isPowerOfTwo(decoded.height));
      return { texture, canMip };
    } catch {
      return null;
    }
  });

  const uViewProj = gl.getUniformLocation(pbrProgram, "uViewProj");
  const uModel = gl.getUniformLocation(pbrProgram, "uModel");
  const uNormalMat = gl.getUniformLocation(pbrProgram, "uNormalMat");
  const uUvTransform = gl.getUniformLocation(pbrProgram, "uUvTransform");
  const uUvRot = gl.getUniformLocation(pbrProgram, "uUvRot");
  const uEyeAndMode = gl.getUniformLocation(pbrProgram, "uEyeAndMode");
  const uBaseColor = gl.getUniformLocation(pbrProgram, "uBaseColor");
  const uEmissiveRoughness = gl.getUniformLocation(pbrProgram, "uEmissiveRoughness");
  const uMetallicAlphaFlags = gl.getUniformLocation(pbrProgram, "uMetallicAlphaFlags");
  const uOcclusionStrength = gl.getUniformLocation(pbrProgram, "uOcclusionStrength");
  const uWireframe = gl.getUniformLocation(pbrProgram, "uWireframe");
  const uBaseColorTex = gl.getUniformLocation(pbrProgram, "uBaseColorTex");
  const uMrTex = gl.getUniformLocation(pbrProgram, "uMrTex");
  const uNormalTex = gl.getUniformLocation(pbrProgram, "uNormalTex");
  const uOcclusionTex = gl.getUniformLocation(pbrProgram, "uOcclusionTex");
  const uEmissiveTex = gl.getUniformLocation(pbrProgram, "uEmissiveTex");

  const gViewProj = gl.getUniformLocation(gridProgram, "uViewProj");
  const gCenterXZ = gl.getUniformLocation(gridProgram, "uCenterXZ");
  const gInvRadius = gl.getUniformLocation(gridProgram, "uInvRadius");
  const gColor = gl.getUniformLocation(gridProgram, "uColor");

  const gridVertices = buildStudioGridVertices(input.scene);
  const gridBuffer = gl.createBuffer();
  if (gridBuffer) {
    gl.bindBuffer(gl.ARRAY_BUFFER, gridBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, gridVertices, gl.STATIC_DRAW);
    ownedBuffers.push(gridBuffer);
  }
  const gridVertexCount = gridVertices.length / 4;

  interface GlDrawItem {
    readonly primitiveIndex: number;
    readonly mode: number;
    readonly vbo: WebGLBuffer;
    readonly ibo: WebGLBuffer | null;
    readonly indexType: number;
    readonly drawCount: number;
    readonly wireIbo: WebGLBuffer | null;
    readonly wireIndexType: number;
    readonly wireCount: number;
    readonly material: GlbMaterial;
    readonly worldMatrix: Float32Array;
    readonly normalMatrix: Float32Array;
    readonly invertedWinding: boolean;
    readonly flags: number;
    readonly uvSource: GlbTextureInfo | null;
  }

  const uploadIndexBuffer = (
    indices: Uint32Array,
  ): { readonly buffer: WebGLBuffer; readonly type: number; readonly count: number } | null => {
    const ibo = gl.createBuffer();
    if (!ibo) return null;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    if (supportsUint32Indices) {
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
      ownedBuffers.push(ibo);
      return { buffer: ibo, type: gl.UNSIGNED_INT, count: indices.length };
    }
    // WebGL1 without OES_element_index_uint: clamp to uint16 when vertices fit.
    const u16 = new Uint16Array(indices.length);
    for (let i = 0; i < indices.length; i += 1) u16[i] = indices[i]! & 0xffff;
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, u16, gl.STATIC_DRAW);
    ownedBuffers.push(ibo);
    return { buffer: ibo, type: gl.UNSIGNED_SHORT, count: u16.length };
  };

  const drawItems: GlDrawItem[] = [];
  for (let i = 0; i < input.scene.primitives.length; i += 1) {
    const prim = input.scene.primitives[i]!;
    const material = input.scene.materials[prim.materialIndex] ?? input.scene.materials[0]!;
    const packed = packPrimitiveVertices(prim);
    const vertexCount = Math.floor(prim.positions.length / 3);
    const vbo = gl.createBuffer();
    if (!vbo) continue;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, packed, gl.STATIC_DRAW);
    ownedBuffers.push(vbo);

    const uploadedIdx = prim.indices ? uploadIndexBuffer(prim.indices) : null;
    const wireRaw =
      prim.mode === "triangles" ? buildWireframeIndices(prim.indices, vertexCount) : null;
    const uploadedWire = wireRaw && wireRaw.length > 0 ? uploadIndexBuffer(wireRaw) : null;

    let flags = 0;
    if (material.baseColorTexture) flags |= 1;
    if (material.metallicRoughnessTexture) flags |= 2;
    if (material.normalTexture) flags |= 4;
    if (material.occlusionTexture) flags |= 8;
    if (material.emissiveTexture) flags |= 16;
    if (material.alphaMode === "MASK") flags |= 32;
    if (material.unlit) flags |= 64;

    const uvSource =
      material.baseColorTexture ??
      material.metallicRoughnessTexture ??
      material.normalTexture ??
      material.emissiveTexture;

    drawItems.push({
      primitiveIndex: i,
      mode: prim.mode === "lines" ? gl.LINES : prim.mode === "points" ? gl.POINTS : gl.TRIANGLES,
      vbo,
      ibo: uploadedIdx?.buffer ?? null,
      indexType: uploadedIdx?.type ?? gl.UNSIGNED_INT,
      drawCount: uploadedIdx ? uploadedIdx.count : vertexCount,
      wireIbo: uploadedWire?.buffer ?? null,
      wireIndexType: uploadedWire?.type ?? gl.UNSIGNED_INT,
      wireCount: uploadedWire?.count ?? 0,
      material,
      worldMatrix: prim.worldMatrix,
      normalMatrix: prim.normalMatrix,
      invertedWinding: prim.invertedWinding,
      flags,
      uvSource,
    });
  }

  let width = Math.max(1, input.canvas.width);
  let height = Math.max(1, input.canvas.height);
  const invGridRadius = 1 / Math.max(input.scene.radius * 2.2, 1);

  const bindPbrVertexLayout = (vbo: WebGLBuffer) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, GLB_VERTEX_STRIDE_BYTES, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, GLB_VERTEX_STRIDE_BYTES, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, GLB_VERTEX_STRIDE_BYTES, 24);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, GLB_VERTEX_STRIDE_BYTES, 32);
  };

  const bindTextureUnit = (
    unit: number,
    info: GlbTextureInfo | null,
    fallback: WebGLTexture | null,
  ) => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    const uploaded = info ? (imageTextures[info.imageIndex] ?? null) : null;
    if (!uploaded) {
      gl.bindTexture(gl.TEXTURE_2D, fallback);
      return;
    }
    gl.bindTexture(gl.TEXTURE_2D, uploaded.texture);
    if (info) {
      const wrapS = uploaded.canMip ? info.wrapS : gl.CLAMP_TO_EDGE;
      const wrapT = uploaded.canMip ? info.wrapT : gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapS);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrapT);
      gl.texParameteri(
        gl.TEXTURE_2D,
        gl.TEXTURE_MAG_FILTER,
        info.magFilter === 9728 ? gl.NEAREST : gl.LINEAR,
      );
      gl.texParameteri(
        gl.TEXTURE_2D,
        gl.TEXTURE_MIN_FILTER,
        info.minFilter === 9728
          ? gl.NEAREST
          : uploaded.canMip
            ? gl.LINEAR_MIPMAP_LINEAR
            : gl.LINEAR,
      );
    }
  };

  return {
    backend,
    zeroToOneDepth: false,
    resize(nextWidth, nextHeight) {
      width = Math.max(1, Math.floor(nextWidth));
      height = Math.max(1, Math.floor(nextHeight));
    },
    render(options: GlbRenderFrameOptions) {
      if (disposed || contextLost) return;
      gl.viewport(0, 0, width, height);
      if (options.isDark) gl.clearColor(0.055, 0.055, 0.06, 1);
      else gl.clearColor(0.955, 0.952, 0.945, 1);
      gl.depthMask(true);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      if (options.showGrid && gridBuffer) {
        gl.useProgram(gridProgram);
        gl.disable(gl.CULL_FACE);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        gl.uniformMatrix4fv(gViewProj, false, options.viewProj);
        gl.uniform2f(gCenterXZ, input.scene.center[0], input.scene.center[2]);
        gl.uniform1f(gInvRadius, invGridRadius);
        if (options.isDark) gl.uniform3f(gColor, 0.62, 0.58, 0.52);
        else gl.uniform3f(gColor, 0.35, 0.34, 0.32);

        gl.bindBuffer(gl.ARRAY_BUFFER, gridBuffer);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 16, 0);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 16, 12);
        gl.disableVertexAttribArray(2);
        gl.disableVertexAttribArray(3);
        gl.drawArrays(gl.LINES, 0, gridVertexCount);
      }

      gl.useProgram(pbrProgram);
      gl.uniformMatrix4fv(uViewProj, false, options.viewProj);
      gl.uniform4f(
        uEyeAndMode,
        options.eye[0],
        options.eye[1],
        options.eye[2],
        options.isDark ? 1 : 0,
      );
      gl.uniform1i(uBaseColorTex, 0);
      gl.uniform1i(uMrTex, 1);
      if (uNormalTex) gl.uniform1i(uNormalTex, 2);
      gl.uniform1i(uOcclusionTex, 3);
      gl.uniform1i(uEmissiveTex, 4);

      const opaqueItems: GlDrawItem[] = [];
      const blendItems: GlDrawItem[] = [];
      for (const item of drawItems) {
        if (item.material.alphaMode === "BLEND") blendItems.push(item);
        else opaqueItems.push(item);
      }
      if (blendItems.length > 1) {
        blendItems.sort(
          (a, b) =>
            primitiveCenterDistanceSq(input.scene.primitives[b.primitiveIndex]!, options.eye) -
            primitiveCenterDistanceSq(input.scene.primitives[a.primitiveIndex]!, options.eye),
        );
      }

      const drawPass = (items: ReadonlyArray<GlDrawItem>, blend: boolean) => {
        if (blend) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
          gl.depthMask(false);
        } else {
          gl.disable(gl.BLEND);
          gl.depthMask(true);
        }
        gl.uniform1f(uWireframe, 0);
        for (const item of items) {
          const mat = item.material;
          if (mat.doubleSided || item.mode !== gl.TRIANGLES) {
            gl.disable(gl.CULL_FACE);
          } else {
            gl.enable(gl.CULL_FACE);
            gl.cullFace(gl.BACK);
            gl.frontFace(item.invertedWinding ? gl.CW : gl.CCW);
          }

          gl.uniformMatrix4fv(uModel, false, item.worldMatrix);
          gl.uniformMatrix3fv(uNormalMat, false, item.normalMatrix);
          gl.uniform4f(
            uBaseColor,
            mat.baseColorFactor[0],
            mat.baseColorFactor[1],
            mat.baseColorFactor[2],
            mat.baseColorFactor[3],
          );
          gl.uniform4f(
            uEmissiveRoughness,
            mat.emissiveFactor[0],
            mat.emissiveFactor[1],
            mat.emissiveFactor[2],
            mat.roughnessFactor,
          );
          gl.uniform4f(
            uMetallicAlphaFlags,
            mat.metallicFactor,
            mat.alphaCutoff,
            item.flags,
            mat.normalTexture?.scale ?? 1,
          );
          gl.uniform1f(uOcclusionStrength, mat.occlusionTexture?.strength ?? 1);
          gl.uniform4f(
            uUvTransform,
            item.uvSource?.uvOffset[0] ?? 0,
            item.uvSource?.uvOffset[1] ?? 0,
            item.uvSource?.uvScale[0] ?? 1,
            item.uvSource?.uvScale[1] ?? 1,
          );
          const rot = item.uvSource?.uvRotation ?? 0;
          gl.uniform2f(uUvRot, Math.cos(rot), Math.sin(rot));

          bindTextureUnit(0, mat.baseColorTexture, whiteTexture);
          bindTextureUnit(1, mat.metallicRoughnessTexture, whiteTexture);
          if (uNormalTex) bindTextureUnit(2, mat.normalTexture, flatNormalTexture);
          bindTextureUnit(3, mat.occlusionTexture, whiteTexture);
          bindTextureUnit(4, mat.emissiveTexture, whiteTexture);

          bindPbrVertexLayout(item.vbo);
          if (item.ibo) {
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, item.ibo);
            gl.drawElements(item.mode, item.drawCount, item.indexType, 0);
          } else {
            gl.drawArrays(item.mode, 0, item.drawCount);
          }
        }
      };

      drawPass(opaqueItems, false);
      drawPass(blendItems, true);

      if (options.wireframe) {
        gl.disable(gl.CULL_FACE);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        gl.uniform1f(uWireframe, 1);
        for (const item of drawItems) {
          if (!item.wireIbo || item.wireCount === 0) continue;
          gl.uniformMatrix4fv(uModel, false, item.worldMatrix);
          gl.uniformMatrix3fv(uNormalMat, false, item.normalMatrix);
          bindPbrVertexLayout(item.vbo);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, item.wireIbo);
          gl.drawElements(gl.LINES, item.wireCount, item.wireIndexType, 0);
        }
      }
      gl.depthMask(true);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      input.canvas.removeEventListener("webglcontextlost", handleContextLost);
      for (const buf of ownedBuffers) gl.deleteBuffer(buf);
      for (const tex of ownedTextures) gl.deleteTexture(tex);
      gl.deleteProgram(pbrProgram);
      gl.deleteProgram(gridProgram);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
