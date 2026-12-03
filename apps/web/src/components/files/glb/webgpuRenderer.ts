import type { GlbMaterial, GlbTextureInfo, ParsedGlbScene } from "@t3tools/shared/glbParser";

import {
  buildStudioGridVertices,
  buildWireframeIndices,
  type DecodedGlbImage,
  GLB_VERTEX_STRIDE_BYTES,
  type GlbGpuRenderer,
  type GlbRenderFrameOptions,
  packPrimitiveVertices,
  primitiveCenterDistanceSq,
} from "./glbRendererTypes";

// Minimal structural types for WebGPU so the viewer needs zero `@webgpu/types` dependency.
interface GpuBufferLike {
  destroy(): void;
}
interface GpuTextureViewLike {}
interface GpuTextureLike {
  createView(): GpuTextureViewLike;
  destroy(): void;
}
interface GpuSamplerLike {}
interface GpuBindGroupLike {}
interface GpuRenderPipelineLike {
  getBindGroupLayout(index: number): unknown;
}
interface GpuRenderPassLike {
  setPipeline(pipeline: GpuRenderPipelineLike): void;
  setBindGroup(index: number, bindGroup: GpuBindGroupLike): void;
  setVertexBuffer(slot: number, buffer: GpuBufferLike): void;
  setIndexBuffer(buffer: GpuBufferLike, format: "uint32"): void;
  draw(vertexCount: number): void;
  drawIndexed(indexCount: number): void;
  end(): void;
}
interface GpuCommandEncoderLike {
  beginRenderPass(descriptor: unknown): GpuRenderPassLike;
  finish(): unknown;
}
interface GpuShaderModuleLike {
  getCompilationInfo?(): Promise<{
    readonly messages: ReadonlyArray<{ readonly type: string }>;
  }>;
}
interface GpuQueueLike {
  writeBuffer(buffer: GpuBufferLike, offset: number, data: ArrayBufferView): void;
  writeTexture(
    destination: { texture: GpuTextureLike },
    data: ArrayBufferView,
    layout: { bytesPerRow: number; rowsPerImage?: number },
    size: { width: number; height: number },
  ): void;
  copyExternalImageToTexture(
    source: { source: ImageBitmap | HTMLImageElement | HTMLCanvasElement; flipY?: boolean },
    destination: { texture: GpuTextureLike },
    copySize: [number, number],
  ): void;
  submit(commands: ReadonlyArray<unknown>): void;
}
interface GpuDeviceLike {
  readonly queue: GpuQueueLike;
  readonly lost: Promise<{ readonly message?: string; readonly reason?: string }>;
  readonly limits?: { readonly maxTextureDimension2D?: number };
  pushErrorScope?(filter: "validation" | "out-of-memory" | "internal"): void;
  popErrorScope?(): Promise<{ readonly message?: string } | null>;
  createShaderModule(descriptor: { code: string }): GpuShaderModuleLike;
  createBuffer(descriptor: {
    size: number;
    usage: number;
    mappedAtCreation?: boolean;
  }): GpuBufferLike;
  createTexture(descriptor: {
    size: [number, number] | [number, number, number];
    format: string;
    usage: number;
    sampleCount?: number;
  }): GpuTextureLike;
  createSampler(descriptor: Record<string, unknown>): GpuSamplerLike;
  createBindGroup(descriptor: {
    layout: unknown;
    entries: ReadonlyArray<unknown>;
  }): GpuBindGroupLike;
  createRenderPipeline(descriptor: unknown): GpuRenderPipelineLike;
  createCommandEncoder(): GpuCommandEncoderLike;
  destroy(): void;
}
interface GpuCanvasContextLike {
  configure(config: { device: GpuDeviceLike; format: string; alphaMode?: string }): void;
  getCurrentTexture(): GpuTextureLike;
}
interface GpuNavigatorLike {
  requestAdapter(options?: { powerPreference?: "high-performance" | "low-power" }): Promise<{
    requestDevice(): Promise<GpuDeviceLike>;
  } | null>;
  getPreferredCanvasFormat(): string;
}

const GPU_BUFFER_USAGE_VERTEX = 0x0020;
const GPU_BUFFER_USAGE_INDEX = 0x0010;
const GPU_BUFFER_USAGE_UNIFORM = 0x0040;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;

const GPU_TEXTURE_USAGE_COPY_DST = 0x02;
const GPU_TEXTURE_USAGE_TEXTURE_BINDING = 0x04;
const GPU_TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;

const PBR_WGSL = /* wgsl */ `
struct FrameUniforms {
  viewProj: mat4x4<f32>,
  eyeAndMode: vec4<f32>, // xyz = eye, w = isDark (1.0 dark, 0.0 light)
};

struct DrawUniforms {
  model: mat4x4<f32>,
  normalRow0: vec4<f32>,
  normalRow1: vec4<f32>,
  normalRow2: vec4<f32>,
  baseColor: vec4<f32>,
  emissiveAndRoughness: vec4<f32>, // rgb = emissive, a = roughness
  metallicAlphaFlags: vec4<f32>,   // x = metallic, y = alphaCutoff, z = flags bitmask, w = normalScale
  uvTransform: vec4<f32>,          // xy = offset, zw = scale
  uvRotAndOcclusion: vec4<f32>,    // x = cos(rot), y = sin(rot), z = occlusionStrength, w = wireframeMode
};

@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@group(1) @binding(0) var<uniform> draw: DrawUniforms;
@group(1) @binding(1) var baseColorTex: texture_2d<f32>;
@group(1) @binding(2) var baseColorSampler: sampler;
@group(1) @binding(3) var mrTex: texture_2d<f32>;
@group(1) @binding(4) var normalTex: texture_2d<f32>;
@group(1) @binding(5) var occlusionTex: texture_2d<f32>;
@group(1) @binding(6) var emissiveTex: texture_2d<f32>;

struct VsIn {
  @location(0) pos: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) color: vec4<f32>,
};

struct VsOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) worldNormal: vec3<f32>,
  @location(2) uv: vec2<f32>,
  @location(3) color: vec4<f32>,
};

@vertex
fn vsMain(input: VsIn) -> VsOut {
  var out: VsOut;
  let wp = draw.model * vec4<f32>(input.pos, 1.0);
  out.clipPos = frame.viewProj * wp;
  out.worldPos = wp.xyz;
  let nMat = mat3x3<f32>(draw.normalRow0.xyz, draw.normalRow1.xyz, draw.normalRow2.xyz);
  let rawNormal = nMat * input.normal;
  out.worldNormal = select(vec3<f32>(0.0, 1.0, 0.0), normalize(rawNormal), dot(rawNormal, rawNormal) > 1e-10);
  let scaledUv = input.uv * draw.uvTransform.zw;
  let c = draw.uvRotAndOcclusion.x;
  let s = draw.uvRotAndOcclusion.y;
  out.uv = vec2<f32>(
    scaledUv.x * c - scaledUv.y * s,
    scaledUv.x * s + scaledUv.y * c,
  ) + draw.uvTransform.xy;
  out.color = input.color;
  return out;
}

fn srgbToLinear(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.2));
}

fn linearToSrgb(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2));
}

fn acesToneMap(x: vec3<f32>) -> vec3<f32> {
  let a = 2.51;
  let b = 0.03;
  let c = 2.43;
  let d = 0.59;
  let e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn evalLight(
  N: vec3<f32>,
  V: vec3<f32>,
  L: vec3<f32>,
  radiance: vec3<f32>,
  albedo: vec3<f32>,
  metallic: f32,
  roughness: f32,
) -> vec3<f32> {
  let NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0) { return vec3<f32>(0.0); }
  let H = normalize(V + L);
  let NdotV = max(dot(N, V), 0.001);
  let NdotH = max(dot(N, H), 0.0);
  let HdotV = max(dot(H, V), 0.0);

  let a = max(roughness * roughness, 0.045);
  let a2 = a * a;
  let denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  let D = a2 / max(3.14159265 * denom * denom, 1e-5);

  let k = (roughness + 1.0);
  let k2 = (k * k) / 8.0;
  let Gv = NdotV / (NdotV * (1.0 - k2) + k2);
  let Gl = NdotL / (NdotL * (1.0 - k2) + k2);
  let G = Gv * Gl;

  let F0 = mix(vec3<f32>(0.04), albedo, metallic);
  let F = F0 + (vec3<f32>(1.0) - F0) * pow(clamp(1.0 - HdotV, 0.0, 1.0), 5.0);

  let spec = (D * G * F) / max(4.0 * NdotV * NdotL, 1e-4);
  let kD = (vec3<f32>(1.0) - F) * (1.0 - metallic);
  return (kD * albedo / 3.14159265 + spec) * radiance * NdotL;
}

fn studioEnv(dir: vec3<f32>, roughness: f32, isDark: f32) -> vec3<f32> {
  let y = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  let sky = mix(vec3<f32>(0.55, 0.62, 0.72), vec3<f32>(0.36, 0.39, 0.45), isDark);
  let horizon = mix(vec3<f32>(0.82, 0.80, 0.76), vec3<f32>(0.24, 0.22, 0.19), isDark);
  let ground = mix(vec3<f32>(0.38, 0.36, 0.34), vec3<f32>(0.10, 0.10, 0.11), isDark);
  let band = select(mix(ground, horizon, y * 2.0), mix(horizon, sky, (y - 0.5) * 2.0), y > 0.5);
  let softbox = pow(max(dot(normalize(dir), normalize(vec3<f32>(0.55, 0.80, 0.45))), 0.0), mix(24.0, 2.0, roughness));
  return band + vec3<f32>(1.05, 0.98, 0.88) * softbox * (1.0 - roughness * 0.75) * 0.75;
}

@fragment
fn fsMain(input: VsOut, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4<f32> {
  if (draw.uvRotAndOcclusion.w > 0.5) {
    return vec4<f32>(0.88, 0.72, 0.30, 0.62);
  }

  let flags = u32(draw.metallicAlphaFlags.z + 0.5);
  let hasBaseTex = (flags & 1u) != 0u;
  let hasMrTex = (flags & 2u) != 0u;
  let hasNormalTex = (flags & 4u) != 0u;
  let hasOcclusionTex = (flags & 8u) != 0u;
  let hasEmissiveTex = (flags & 16u) != 0u;
  let isMask = (flags & 32u) != 0u;
  let isUnlit = (flags & 64u) != 0u;

  // Sample textures and screen-space derivatives in uniform control flow BEFORE
  // any non-uniform alpha-mask discard so WGSL uniformity validation succeeds.
  var baseSample = vec4<f32>(1.0);
  if (hasBaseTex) {
    let raw = textureSample(baseColorTex, baseColorSampler, input.uv);
    baseSample = vec4<f32>(srgbToLinear(raw.rgb), raw.a);
  }
  var normalMapRaw = vec3<f32>(0.5, 0.5, 1.0);
  var dp1 = vec3<f32>(0.0);
  var dp2 = vec3<f32>(0.0);
  var duv1 = vec2<f32>(0.0);
  var duv2 = vec2<f32>(0.0);
  if (hasNormalTex) {
    dp1 = dpdx(input.worldPos);
    dp2 = dpdy(input.worldPos);
    duv1 = dpdx(input.uv);
    duv2 = dpdy(input.uv);
    normalMapRaw = textureSample(normalTex, baseColorSampler, input.uv).xyz;
  }
  var mrSample = vec4<f32>(1.0);
  if (hasMrTex) {
    mrSample = textureSample(mrTex, baseColorSampler, input.uv);
  }
  var occSample = 1.0;
  if (hasOcclusionTex) {
    occSample = textureSample(occlusionTex, baseColorSampler, input.uv).r;
  }
  var emissiveSample = vec3<f32>(1.0);
  if (hasEmissiveTex) {
    emissiveSample = srgbToLinear(textureSample(emissiveTex, baseColorSampler, input.uv).rgb);
  }

  let baseCol = draw.baseColor * input.color * baseSample;
  if (isMask && baseCol.a < draw.metallicAlphaFlags.y) {
    discard;
  }

  if (isUnlit) {
    return vec4<f32>(linearToSrgb(acesToneMap(baseCol.rgb)), baseCol.a);
  }

  var N = select(
    vec3<f32>(0.0, 1.0, 0.0),
    normalize(input.worldNormal),
    dot(input.worldNormal, input.worldNormal) > 1e-10,
  );
  if (!frontFacing) {
    N = -N;
  }

  if (hasNormalTex) {
    let dp2perp = cross(dp2, N);
    let dp1perp = cross(N, dp1);
    let T = dp2perp * duv1.x + dp1perp * duv2.x;
    let B = dp2perp * duv1.y + dp1perp * duv2.y;
    let invmax = inverseSqrt(max(dot(T, T), dot(B, B)) + 1e-8);
    let mapN = (normalMapRaw * 2.0 - 1.0)
      * vec3<f32>(draw.metallicAlphaFlags.w, draw.metallicAlphaFlags.w, 1.0);
    let perturbed = T * (invmax * mapN.x) + B * (invmax * mapN.y) + N * mapN.z;
    if (dot(perturbed, perturbed) > 1e-10) {
      N = normalize(perturbed);
    }
  }

  var roughness = clamp(draw.emissiveAndRoughness.a, 0.04, 1.0);
  var metallic = clamp(draw.metallicAlphaFlags.x, 0.0, 1.0);
  if (hasMrTex) {
    roughness = clamp(roughness * mrSample.g, 0.04, 1.0);
    metallic = clamp(metallic * mrSample.b, 0.0, 1.0);
  }

  let ao = select(1.0, mix(1.0, occSample, draw.uvRotAndOcclusion.z), hasOcclusionTex);
  let emissive = draw.emissiveAndRoughness.rgb * emissiveSample;

  let toEye = frame.eyeAndMode.xyz - input.worldPos;
  let V = select(vec3<f32>(0.0, 0.0, 1.0), normalize(toEye), dot(toEye, toEye) > 1e-10);
  let isDark = frame.eyeAndMode.w;

  // 3-point studio rig: warm key, cool fill, crisp rim.
  var Lo = vec3<f32>(0.0);
  Lo += evalLight(N, V, normalize(vec3<f32>(0.65, 0.85, 0.60)), vec3<f32>(2.4, 2.28, 2.08), baseCol.rgb, metallic, roughness);
  Lo += evalLight(N, V, normalize(vec3<f32>(-0.75, 0.35, 0.45)), vec3<f32>(0.82, 0.92, 1.10), baseCol.rgb, metallic, roughness);
  Lo += evalLight(N, V, normalize(vec3<f32>(-0.20, 0.65, -0.85)), vec3<f32>(1.15, 1.08, 0.96), baseCol.rgb, metallic, roughness);

  // Procedural hemisphere diffuse + glossy studio reflection.
  let R = reflect(-V, N);
  let F0 = mix(vec3<f32>(0.04), baseCol.rgb, metallic);
  let fresnel = F0 + (max(vec3<f32>(1.0 - roughness), F0) - F0) * pow(clamp(1.0 - max(dot(N, V), 0.0), 0.0, 1.0), 5.0);
  let diffIbl = studioEnv(N, 1.0, isDark) * baseCol.rgb * (1.0 - metallic) * 0.72;
  let specIbl = studioEnv(R, roughness, isDark) * fresnel * 0.85;

  let color = (Lo + (diffIbl + specIbl) * ao + emissive);
  return vec4<f32>(linearToSrgb(acesToneMap(color)), baseCol.a);
}
`;

const GRID_WGSL = /* wgsl */ `
struct GridUniforms {
  viewProj: mat4x4<f32>,
  colorAndCenter: vec4<f32>, // rgb = line color, a = invMaxRadius
  centerXZ: vec4<f32>,       // xy = center xz
};
@group(0) @binding(0) var<uniform> grid: GridUniforms;

struct VsOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) alpha: f32,
};

@vertex
fn vsMain(@location(0) pos: vec3<f32>, @location(1) baseAlpha: f32) -> VsOut {
  var out: VsOut;
  out.clipPos = grid.viewProj * vec4<f32>(pos, 1.0);
  let d = length(pos.xz - grid.centerXZ.xy) * grid.colorAndCenter.a;
  out.alpha = baseAlpha * clamp(1.0 - smoothstep(0.55, 1.0, d), 0.0, 1.0);
  return out;
}

@fragment
fn fsMain(input: VsOut) -> @location(0) vec4<f32> {
  return vec4<f32>(grid.colorAndCenter.rgb, input.alpha);
}
`;

function glWrapToWebGpu(wrap: number): "repeat" | "clamp-to-edge" | "mirror-repeat" {
  if (wrap === 33071) return "clamp-to-edge";
  if (wrap === 33648) return "mirror-repeat";
  return "repeat";
}

function createSolidTexture(
  device: GpuDeviceLike,
  rgba: readonly [number, number, number, number],
): GpuTextureLike {
  const tex = device.createTexture({
    size: [1, 1],
    format: "rgba8unorm",
    usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
  });
  device.queue.writeTexture(
    { texture: tex },
    new Uint8Array(rgba),
    { bytesPerRow: 4, rowsPerImage: 1 },
    { width: 1, height: 1 },
  );
  return tex;
}

function uploadDecodedTexture(device: GpuDeviceLike, image: DecodedGlbImage): GpuTextureLike {
  const maxDim = device.limits?.maxTextureDimension2D ?? 8192;
  let source: ImageBitmap | HTMLImageElement | HTMLCanvasElement = image.source;
  let texWidth = Math.max(1, image.width);
  let texHeight = Math.max(1, image.height);
  if (texWidth > maxDim || texHeight > maxDim) {
    const scale = Math.min(maxDim / texWidth, maxDim / texHeight);
    texWidth = Math.max(1, Math.floor(texWidth * scale));
    texHeight = Math.max(1, Math.floor(texHeight * scale));
    const downscale = document.createElement("canvas");
    downscale.width = texWidth;
    downscale.height = texHeight;
    downscale.getContext("2d")?.drawImage(image.source, 0, 0, texWidth, texHeight);
    source = downscale;
  }
  const tex = device.createTexture({
    size: [texWidth, texHeight],
    format: "rgba8unorm",
    usage:
      GPU_TEXTURE_USAGE_TEXTURE_BINDING |
      GPU_TEXTURE_USAGE_COPY_DST |
      GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  });
  device.queue.copyExternalImageToTexture({ source, flipY: false }, { texture: tex }, [
    texWidth,
    texHeight,
  ]);
  return tex;
}

function buildDrawUniformData(
  worldMatrix: Float32Array,
  normalMatrix: Float32Array,
  material: GlbMaterial,
  wireframe: boolean,
): Float32Array {
  // 16 + 4*3 + 4 + 4 + 4 + 4 + 4 = 48 floats (192 bytes)
  const buf = new Float32Array(48);
  buf.set(worldMatrix, 0);
  // Column-major 3x3 normal matrix unpacked into three vec4 columns for mat3x3<f32>.
  buf[16] = normalMatrix[0]!;
  buf[17] = normalMatrix[1]!;
  buf[18] = normalMatrix[2]!;
  buf[20] = normalMatrix[3]!;
  buf[21] = normalMatrix[4]!;
  buf[22] = normalMatrix[5]!;
  buf[24] = normalMatrix[6]!;
  buf[25] = normalMatrix[7]!;
  buf[26] = normalMatrix[8]!;

  buf[28] = material.baseColorFactor[0];
  buf[29] = material.baseColorFactor[1];
  buf[30] = material.baseColorFactor[2];
  buf[31] = material.baseColorFactor[3];

  buf[32] = material.emissiveFactor[0];
  buf[33] = material.emissiveFactor[1];
  buf[34] = material.emissiveFactor[2];
  buf[35] = material.roughnessFactor;

  let flags = 0;
  if (material.baseColorTexture) flags |= 1;
  if (material.metallicRoughnessTexture) flags |= 2;
  if (material.normalTexture) flags |= 4;
  if (material.occlusionTexture) flags |= 8;
  if (material.emissiveTexture) flags |= 16;
  if (material.alphaMode === "MASK") flags |= 32;
  if (material.unlit) flags |= 64;

  buf[36] = material.metallicFactor;
  buf[37] = material.alphaCutoff;
  buf[38] = flags;
  buf[39] = material.normalTexture?.scale ?? 1;

  const uvSource: GlbTextureInfo | null =
    material.baseColorTexture ??
    material.metallicRoughnessTexture ??
    material.normalTexture ??
    material.emissiveTexture;
  buf[40] = uvSource?.uvOffset[0] ?? 0;
  buf[41] = uvSource?.uvOffset[1] ?? 0;
  buf[42] = uvSource?.uvScale[0] ?? 1;
  buf[43] = uvSource?.uvScale[1] ?? 1;

  const rot = uvSource?.uvRotation ?? 0;
  buf[44] = Math.cos(rot);
  buf[45] = Math.sin(rot);
  buf[46] = material.occlusionTexture?.strength ?? 1;
  buf[47] = wireframe ? 1 : 0;
  return buf;
}

export async function createWebGpuGlbRenderer(input: {
  readonly canvas: HTMLCanvasElement;
  readonly scene: ParsedGlbScene;
  readonly decodedImages: ReadonlyArray<DecodedGlbImage | null>;
  readonly onDeviceLost?: ((reason: string) => void) | undefined;
}): Promise<GlbGpuRenderer | null> {
  const nav =
    typeof navigator !== "undefined" ? (navigator as unknown as { gpu?: GpuNavigatorLike }) : null;
  if (!nav?.gpu) return null;

  let adapter: Awaited<ReturnType<GpuNavigatorLike["requestAdapter"]>> = null;
  try {
    adapter =
      (await nav.gpu.requestAdapter({ powerPreference: "high-performance" })) ??
      (await nav.gpu.requestAdapter());
  } catch {
    return null;
  }
  if (!adapter) return null;

  let device: GpuDeviceLike;
  try {
    device = await adapter.requestDevice();
  } catch {
    return null;
  }

  const context = input.canvas.getContext("webgpu") as unknown as GpuCanvasContextLike | null;
  if (!context) {
    device.destroy();
    return null;
  }

  let disposed = false;
  void device.lost.then((info) => {
    if (!disposed) {
      input.onDeviceLost?.(info?.message || info?.reason || "WebGPU device lost.");
    }
  });

  const format = nav.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: "opaque" });

  // Capture asynchronous WebGPU shader/pipeline validation errors so any
  // driver or WGSL rejection falls back cleanly to WebGL2 instead of painting blank.
  device.pushErrorScope?.("validation");

  const ownedBuffers: GpuBufferLike[] = [];
  const ownedTextures: GpuTextureLike[] = [];
  const cleanupOnSetupFailure = () => {
    disposed = true;
    for (const buf of ownedBuffers) buf.destroy();
    for (const tex of ownedTextures) tex.destroy();
    device.destroy();
  };

  const createUploadedBuffer = (data: ArrayBufferView, usage: number): GpuBufferLike => {
    const alignedSize = Math.max(4, Math.ceil(data.byteLength / 4) * 4);
    const buffer = device.createBuffer({
      size: alignedSize,
      usage: usage | GPU_BUFFER_USAGE_COPY_DST,
    });
    device.queue.writeBuffer(buffer, 0, data);
    ownedBuffers.push(buffer);
    return buffer;
  };

  // Upload decoded images once, sharing fallback 1x1 neutral textures when missing.
  const whiteTexture = createSolidTexture(device, [255, 255, 255, 255]);
  const flatNormalTexture = createSolidTexture(device, [128, 128, 255, 255]);
  ownedTextures.push(whiteTexture, flatNormalTexture);

  const imageTextures: Array<GpuTextureLike | null> = input.decodedImages.map((decoded) => {
    if (!decoded) return null;
    try {
      const tex = uploadDecodedTexture(device, decoded);
      ownedTextures.push(tex);
      return tex;
    } catch {
      return null;
    }
  });

  const shaderModule = device.createShaderModule({ code: PBR_WGSL });
  const gridShaderModule = device.createShaderModule({ code: GRID_WGSL });

  const [pbrCompInfo, gridCompInfo] = await Promise.all([
    shaderModule.getCompilationInfo?.() ?? Promise.resolve(null),
    gridShaderModule.getCompilationInfo?.() ?? Promise.resolve(null),
  ]);
  const hasShaderError =
    Boolean(pbrCompInfo?.messages.some((m) => m.type === "error")) ||
    Boolean(gridCompInfo?.messages.some((m) => m.type === "error"));
  if (hasShaderError) {
    await device.popErrorScope?.().catch(() => null);
    cleanupOnSetupFailure();
    return null;
  }

  // Use 4x MSAA for crisp edges, dropping back to 1x if pipeline creation rejects 4x.
  const vertexBufferLayout = {
    arrayStride: GLB_VERTEX_STRIDE_BYTES,
    attributes: [
      { shaderLocation: 0, offset: 0, format: "float32x3" },
      { shaderLocation: 1, offset: 12, format: "float32x3" },
      { shaderLocation: 2, offset: 24, format: "float32x2" },
      { shaderLocation: 3, offset: 32, format: "float32x4" },
    ],
  };

  let sampleCount = 4;
  const pipelineCache = new Map<string, GpuRenderPipelineLike>();
  const getPipeline = (
    topology: "triangle-list" | "line-list" | "point-list",
    cullMode: "back" | "none",
    frontFace: "ccw" | "cw",
    blend: boolean,
  ): GpuRenderPipelineLike => {
    const key = `${topology}:${cullMode}:${frontFace}:${blend ? "blend" : "opaque"}:${sampleCount}`;
    const existing = pipelineCache.get(key);
    if (existing) return existing;

    const pipeline = device.createRenderPipeline({
      layout: "auto",
      vertex: {
        module: shaderModule,
        entryPoint: "vsMain",
        buffers: [vertexBufferLayout],
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fsMain",
        targets: [
          {
            format,
            ...(blend
              ? {
                  blend: {
                    color: {
                      srcFactor: "src-alpha",
                      dstFactor: "one-minus-src-alpha",
                      operation: "add",
                    },
                    alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                  },
                }
              : {}),
          },
        ],
      },
      primitive: { topology, cullMode, frontFace },
      depthStencil: {
        format: "depth24plus",
        depthWriteEnabled: !blend,
        depthCompare: "less-equal",
      },
      multisample: { count: sampleCount },
    });
    pipelineCache.set(key, pipeline);
    return pipeline;
  };

  let basePipeline: GpuRenderPipelineLike;
  try {
    basePipeline = getPipeline("triangle-list", "back", "ccw", false);
  } catch {
    sampleCount = 1;
    pipelineCache.clear();
    basePipeline = getPipeline("triangle-list", "back", "ccw", false);
  }

  const gridPipeline = device.createRenderPipeline({
    layout: "auto",
    vertex: {
      module: gridShaderModule,
      entryPoint: "vsMain",
      buffers: [
        {
          arrayStride: 16,
          attributes: [
            { shaderLocation: 0, offset: 0, format: "float32x3" },
            { shaderLocation: 1, offset: 12, format: "float32" },
          ],
        },
      ],
    },
    fragment: {
      module: gridShaderModule,
      entryPoint: "fsMain",
      targets: [
        {
          format,
          blend: {
            color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          },
        },
      ],
    },
    primitive: { topology: "line-list" },
    depthStencil: { format: "depth24plus", depthWriteEnabled: false, depthCompare: "less-equal" },
    multisample: { count: sampleCount },
  });

  const frameUniformBuffer = device.createBuffer({
    size: 80, // mat4 (64) + vec4 (16)
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
  });
  ownedBuffers.push(frameUniformBuffer);

  const gridUniformBuffer = device.createBuffer({
    size: 96, // mat4 (64) + vec4 (16) + vec4 (16)
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
  });
  ownedBuffers.push(gridUniformBuffer);

  const gridVertices = buildStudioGridVertices(input.scene);
  const gridVertexBuffer = createUploadedBuffer(gridVertices, GPU_BUFFER_USAGE_VERTEX);
  const gridVertexCount = gridVertices.length / 4;
  const gridBindGroup = device.createBindGroup({
    layout: gridPipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: gridUniformBuffer } }],
  });

  const frameBindGroupByPipeline = new Map<GpuRenderPipelineLike, GpuBindGroupLike>();
  const getFrameBindGroup = (pipeline: GpuRenderPipelineLike): GpuBindGroupLike => {
    let group = frameBindGroupByPipeline.get(pipeline);
    if (!group) {
      group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: frameUniformBuffer } }],
      });
      frameBindGroupByPipeline.set(pipeline, group);
    }
    return group;
  };

  interface GpuDrawItem {
    readonly primitiveIndex: number;
    readonly topology: "triangle-list" | "line-list" | "point-list";
    readonly vertexBuffer: GpuBufferLike;
    readonly indexBuffer: GpuBufferLike | null;
    readonly drawCount: number;
    readonly wireframeIndexBuffer: GpuBufferLike | null;
    readonly wireframeIndexCount: number;
    readonly cullMode: "back" | "none";
    readonly frontFace: "ccw" | "cw";
    readonly blend: boolean;
    readonly drawUniformBuffer: GpuBufferLike;
    readonly wireUniformBuffer: GpuBufferLike | null;
    readonly solidPipeline: GpuRenderPipelineLike;
    readonly solidBindGroup: GpuBindGroupLike;
    readonly wireBindGroup: GpuBindGroupLike | null;
  }

  const wirePipeline = getPipeline("line-list", "none", "ccw", true);
  const samplerCache = new Map<string, GpuSamplerLike>();
  const getSampler = (info: GlbTextureInfo | null): GpuSamplerLike => {
    const magFilter = info?.magFilter === 9728 ? "nearest" : "linear";
    const minFilter = info?.minFilter === 9728 ? "nearest" : "linear";
    const addressModeU = glWrapToWebGpu(info?.wrapS ?? 10497);
    const addressModeV = glWrapToWebGpu(info?.wrapT ?? 10497);
    const key = `${magFilter}:${minFilter}:${addressModeU}:${addressModeV}`;
    let sampler = samplerCache.get(key);
    if (!sampler) {
      sampler = device.createSampler({ magFilter, minFilter, addressModeU, addressModeV });
      samplerCache.set(key, sampler);
    }
    return sampler;
  };
  const drawItems: GpuDrawItem[] = [];

  for (let i = 0; i < input.scene.primitives.length; i += 1) {
    const prim = input.scene.primitives[i]!;
    const material = input.scene.materials[prim.materialIndex] ?? input.scene.materials[0]!;
    const packed = packPrimitiveVertices(prim);
    const vertexCount = Math.floor(prim.positions.length / 3);
    const vertexBuffer = createUploadedBuffer(packed, GPU_BUFFER_USAGE_VERTEX);
    const indexBuffer = prim.indices
      ? createUploadedBuffer(prim.indices, GPU_BUFFER_USAGE_INDEX)
      : null;
    const drawCount = prim.indices ? prim.indices.length : vertexCount;

    let wireframeIndexBuffer: GpuBufferLike | null = null;
    let wireframeIndexCount = 0;
    if (prim.mode === "triangles") {
      const wireIndices = buildWireframeIndices(prim.indices, vertexCount);
      if (wireIndices.length > 0) {
        wireframeIndexBuffer = createUploadedBuffer(wireIndices, GPU_BUFFER_USAGE_INDEX);
        wireframeIndexCount = wireIndices.length;
      }
    }

    const topology =
      prim.mode === "lines" ? "line-list" : prim.mode === "points" ? "point-list" : "triangle-list";
    const cullMode: "back" | "none" =
      material.doubleSided || topology !== "triangle-list" ? "none" : "back";
    const frontFace: "ccw" | "cw" = prim.invertedWinding ? "cw" : "ccw";
    const blend = material.alphaMode === "BLEND";

    const solidPipeline = getPipeline(topology, cullMode, frontFace, blend);

    const drawUniformData = buildDrawUniformData(
      prim.worldMatrix,
      prim.normalMatrix,
      material,
      false,
    );
    const drawUniformBuffer = createUploadedBuffer(drawUniformData, GPU_BUFFER_USAGE_UNIFORM);

    const sampler = getSampler(material.baseColorTexture);

    const texView = (info: GlbTextureInfo | null, fallback: GpuTextureLike): GpuTextureViewLike =>
      (info ? imageTextures[info.imageIndex] : null)?.createView() ?? fallback.createView();

    const makeDrawBindGroup = (pipeline: GpuRenderPipelineLike, uniformBuffer: GpuBufferLike) =>
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(1),
        entries: [
          { binding: 0, resource: { buffer: uniformBuffer } },
          { binding: 1, resource: texView(material.baseColorTexture, whiteTexture) },
          { binding: 2, resource: sampler },
          { binding: 3, resource: texView(material.metallicRoughnessTexture, whiteTexture) },
          { binding: 4, resource: texView(material.normalTexture, flatNormalTexture) },
          { binding: 5, resource: texView(material.occlusionTexture, whiteTexture) },
          { binding: 6, resource: texView(material.emissiveTexture, whiteTexture) },
        ],
      });

    const solidBindGroup = makeDrawBindGroup(solidPipeline, drawUniformBuffer);

    let wireUniformBuffer: GpuBufferLike | null = null;
    let wireBindGroup: GpuBindGroupLike | null = null;
    if (wireframeIndexBuffer) {
      wireUniformBuffer = createUploadedBuffer(
        buildDrawUniformData(prim.worldMatrix, prim.normalMatrix, material, true),
        GPU_BUFFER_USAGE_UNIFORM,
      );
      wireBindGroup = makeDrawBindGroup(wirePipeline, wireUniformBuffer);
    }

    drawItems.push({
      primitiveIndex: i,
      topology,
      vertexBuffer,
      indexBuffer,
      drawCount,
      wireframeIndexBuffer,
      wireframeIndexCount,
      cullMode,
      frontFace,
      blend,
      drawUniformBuffer,
      wireUniformBuffer,
      solidPipeline,
      solidBindGroup,
      wireBindGroup,
    });
  }

  let width = Math.max(1, input.canvas.width);
  let height = Math.max(1, input.canvas.height);
  let depthTexture: GpuTextureLike | null = null;
  let msaaTexture: GpuTextureLike | null = null;

  const destroyAttachments = () => {
    depthTexture?.destroy();
    msaaTexture?.destroy();
    depthTexture = null;
    msaaTexture = null;
  };

  const rebuildAttachments = (nextWidth: number, nextHeight: number) => {
    width = Math.max(1, Math.floor(nextWidth));
    height = Math.max(1, Math.floor(nextHeight));
    destroyAttachments();
    depthTexture = device.createTexture({
      size: [width, height],
      format: "depth24plus",
      usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
      sampleCount,
    });
    msaaTexture =
      sampleCount > 1
        ? device.createTexture({
            size: [width, height],
            format,
            usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
            sampleCount,
          })
        : null;
  };
  rebuildAttachments(width, height);

  const setupValidationError = await device.popErrorScope?.().catch(() => null);
  if (setupValidationError) {
    destroyAttachments();
    cleanupOnSetupFailure();
    return null;
  }

  const frameData = new Float32Array(20);
  const gridData = new Float32Array(24);
  const invGridRadius = 1 / Math.max(input.scene.radius * 2.2, 1);

  return {
    backend: "webgpu",
    zeroToOneDepth: true,
    resize(nextWidth, nextHeight) {
      if (disposed) return;
      if (nextWidth === width && nextHeight === height) return;
      rebuildAttachments(nextWidth, nextHeight);
    },
    render(options: GlbRenderFrameOptions) {
      if (disposed || !depthTexture) return;

      frameData.set(options.viewProj, 0);
      frameData[16] = options.eye[0];
      frameData[17] = options.eye[1];
      frameData[18] = options.eye[2];
      frameData[19] = options.isDark ? 1 : 0;
      device.queue.writeBuffer(frameUniformBuffer, 0, frameData);

      if (options.showGrid) {
        gridData.set(options.viewProj, 0);
        gridData[16] = options.isDark ? 0.62 : 0.35;
        gridData[17] = options.isDark ? 0.58 : 0.34;
        gridData[18] = options.isDark ? 0.52 : 0.32;
        gridData[19] = invGridRadius;
        gridData[20] = input.scene.center[0];
        gridData[21] = input.scene.center[2];
        device.queue.writeBuffer(gridUniformBuffer, 0, gridData);
      }

      const swapView = context.getCurrentTexture().createView();
      const clearColor = options.isDark
        ? { r: 0.055, g: 0.055, b: 0.06, a: 1 }
        : { r: 0.955, g: 0.952, b: 0.945, a: 1 };

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          msaaTexture
            ? {
                view: msaaTexture.createView(),
                resolveTarget: swapView,
                clearValue: clearColor,
                loadOp: "clear",
                storeOp: "discard",
              }
            : {
                view: swapView,
                clearValue: clearColor,
                loadOp: "clear",
                storeOp: "store",
              },
        ],
        depthStencilAttachment: {
          view: depthTexture.createView(),
          depthClearValue: 1.0,
          depthLoadOp: "clear",
          depthStoreOp: "discard",
        },
      });

      if (options.showGrid) {
        pass.setPipeline(gridPipeline);
        pass.setBindGroup(0, gridBindGroup);
        pass.setVertexBuffer(0, gridVertexBuffer);
        pass.draw(gridVertexCount);
      }

      const opaqueItems: GpuDrawItem[] = [];
      const blendItems: GpuDrawItem[] = [];
      for (const item of drawItems) {
        if (item.blend) blendItems.push(item);
        else opaqueItems.push(item);
      }
      if (blendItems.length > 1) {
        blendItems.sort(
          (a, b) =>
            primitiveCenterDistanceSq(input.scene.primitives[b.primitiveIndex]!, options.eye) -
            primitiveCenterDistanceSq(input.scene.primitives[a.primitiveIndex]!, options.eye),
        );
      }

      const drawList = (items: ReadonlyArray<GpuDrawItem>) => {
        for (const item of items) {
          pass.setPipeline(item.solidPipeline);
          pass.setBindGroup(0, getFrameBindGroup(item.solidPipeline));
          pass.setBindGroup(1, item.solidBindGroup);
          pass.setVertexBuffer(0, item.vertexBuffer);
          if (item.indexBuffer) {
            pass.setIndexBuffer(item.indexBuffer, "uint32");
            pass.drawIndexed(item.drawCount);
          } else {
            pass.draw(item.drawCount);
          }
        }
      };

      drawList(opaqueItems);
      drawList(blendItems);

      if (options.wireframe) {
        pass.setPipeline(wirePipeline);
        pass.setBindGroup(0, getFrameBindGroup(wirePipeline));
        for (const item of drawItems) {
          if (!item.wireframeIndexBuffer || !item.wireBindGroup) continue;
          pass.setBindGroup(1, item.wireBindGroup);
          pass.setVertexBuffer(0, item.vertexBuffer);
          pass.setIndexBuffer(item.wireframeIndexBuffer, "uint32");
          pass.drawIndexed(item.wireframeIndexCount);
        }
      }

      pass.end();
      device.queue.submit([encoder.finish()]);
      void basePipeline;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      depthTexture?.destroy();
      msaaTexture?.destroy();
      for (const buffer of ownedBuffers) buffer.destroy();
      for (const texture of ownedTextures) texture.destroy();
      device.destroy();
    },
  };
}
