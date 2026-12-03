// @vitest-environment happy-dom
import { parseGlb } from "@t3tools/shared/glbParser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createWebGpuGlbRenderer } from "./webgpuRenderer";

function buildTriangleScene() {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const binBytes = new Uint8Array(positions.buffer);
  const gltf = {
    asset: { version: "2.0" },
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: binBytes.byteLength }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: binBytes.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const jsonLen = jsonBytes.byteLength + jsonPad;
  const total = 12 + 8 + jsonLen + 8 + binBytes.byteLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.byteLength, 20 + jsonLen);
  const binOff = 20 + jsonLen;
  dv.setUint32(binOff, binBytes.byteLength, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  out.set(binBytes, binOff + 8);
  return parseGlb(out);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createWebGpuGlbRenderer", () => {
  it("returns null and destroys the GPU device when WGSL shader compilation reports an error", async () => {
    const destroyDevice = vi.fn();
    const fakeDevice = {
      queue: {
        writeBuffer: vi.fn(),
        writeTexture: vi.fn(),
        copyExternalImageToTexture: vi.fn(),
        submit: vi.fn(),
      },
      lost: new Promise(() => {}),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(async () => null),
      createShaderModule: vi.fn(() => ({
        getCompilationInfo: async () => ({ messages: [{ type: "error" }] }),
      })),
      createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
      createTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
      createSampler: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({ getBindGroupLayout: vi.fn(() => ({})) })),
      createCommandEncoder: vi.fn(),
      destroy: destroyDevice,
    };

    vi.stubGlobal("navigator", {
      gpu: {
        requestAdapter: vi.fn(async () => ({
          requestDevice: vi.fn(async () => fakeDevice),
        })),
        getPreferredCanvasFormat: () => "bgra8unorm",
      },
    });

    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getContext").mockReturnValue({
      configure: vi.fn(),
      getCurrentTexture: vi.fn(),
    } as unknown as RenderingContext);

    const renderer = await createWebGpuGlbRenderer({
      canvas,
      scene: buildTriangleScene(),
      decodedImages: [],
    });

    expect(renderer).toBeNull();
    expect(destroyDevice).toHaveBeenCalledTimes(1);
  });

  it("returns null and destroys resources when WebGPU validation error scope catches a setup error", async () => {
    const destroyDevice = vi.fn();
    const fakeDevice = {
      queue: {
        writeBuffer: vi.fn(),
        writeTexture: vi.fn(),
        copyExternalImageToTexture: vi.fn(),
        submit: vi.fn(),
      },
      lost: new Promise(() => {}),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(async () => ({ message: "pipeline validation failed" })),
      createShaderModule: vi.fn(() => ({
        getCompilationInfo: async () => ({ messages: [] }),
      })),
      createBuffer: vi.fn(() => ({ destroy: vi.fn() })),
      createTexture: vi.fn(() => ({ createView: vi.fn(() => ({})), destroy: vi.fn() })),
      createSampler: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({ getBindGroupLayout: vi.fn(() => ({})) })),
      createCommandEncoder: vi.fn(),
      destroy: destroyDevice,
    };

    vi.stubGlobal("navigator", {
      gpu: {
        requestAdapter: vi.fn(async () => ({
          requestDevice: vi.fn(async () => fakeDevice),
        })),
        getPreferredCanvasFormat: () => "bgra8unorm",
      },
    });

    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getContext").mockReturnValue({
      configure: vi.fn(),
      getCurrentTexture: vi.fn(),
    } as unknown as RenderingContext);

    const renderer = await createWebGpuGlbRenderer({
      canvas,
      scene: buildTriangleScene(),
      decodedImages: [],
    });

    expect(renderer).toBeNull();
    expect(destroyDevice).toHaveBeenCalledTimes(1);
  });
});
