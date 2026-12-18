// @vitest-environment happy-dom
import { clearGlbDownloadCache } from "@t3tools/client-runtime/state/glb-download";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { GlbGpuRenderer } from "./glbRendererTypes";
import GlbViewerSurface from "./GlbViewerSurface";

const { createWebGpuMock, createWebGlMock } = vi.hoisted(() => ({
  createWebGpuMock: vi.fn<() => Promise<GlbGpuRenderer | null>>(),
  createWebGlMock: vi.fn<() => GlbGpuRenderer | null>(),
}));

vi.mock("./webgpuRenderer", () => ({
  createWebGpuGlbRenderer: createWebGpuMock,
}));

vi.mock("./webglRenderer", () => ({
  createWebGlGlbRenderer: createWebGlMock,
}));

vi.mock("~/hooks/useTheme", () => ({
  useTheme: () => ({ resolvedTheme: "dark" as const }),
}));

function buildMinimalValidGlb(): Uint8Array {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const binBytes = new Uint8Array(positions.buffer);
  const binPad = (4 - (binBytes.byteLength % 4)) % 4;
  const binChunkLen = binBytes.byteLength + binPad;
  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    buffers: [{ byteLength: binBytes.byteLength }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: binBytes.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const jsonChunkLen = jsonBytes.byteLength + jsonPad;
  const totalLen = 12 + 8 + jsonChunkLen + 8 + binChunkLen;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.byteLength, 20 + jsonChunkLen);
  const binOff = 20 + jsonChunkLen;
  view.setUint32(binOff, binChunkLen, true);
  view.setUint32(binOff + 4, 0x004e4942, true);
  out.set(binBytes, binOff + 8);
  return out;
}

function makeFakeRenderer(backend: "webgpu" | "webgl2"): GlbGpuRenderer {
  return {
    backend,
    zeroToOneDepth: backend === "webgpu",
    resize: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
  };
}

const mounted: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  clearGlbDownloadCache();
  createWebGpuMock.mockReset();
  createWebGlMock.mockReset();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(async () => {
  for (const cleanup of mounted.splice(0)) await cleanup();
  clearGlbDownloadCache();
  vi.unstubAllGlobals();
});

function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted.push(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return { container, root };
}

async function waitForUi(assertion: () => void) {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await Promise.resolve();
      });
      assertion();
    },
    { timeout: 2_000, interval: 10 },
  );
}

describe("GlbViewerSurface", () => {
  it("downloads and renders using WebGPU when available", async () => {
    const glb = buildMinimalValidGlb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(glb.slice().buffer, { status: 200 })),
    );
    const gpuRenderer = makeFakeRenderer("webgpu");
    createWebGpuMock.mockResolvedValue(gpuRenderer);

    const { container, root } = mount();
    await act(async () => {
      root.render(
        <GlbViewerSurface
          assetUrl="https://remote.example/api/assets/t/cube.glb"
          fileName="cube.glb"
        />,
      );
    });
    await waitForUi(() => {
      const surface = container.querySelector('[data-testid="glb-viewer-surface"]');
      expect(surface?.getAttribute("data-glb-backend")).toBe("webgpu");
    });
    expect(container.textContent).toContain("WebGPU");
    expect(container.textContent).toContain("1 tris");
    expect(createWebGlMock).not.toHaveBeenCalled();
  });

  it("falls back to WebGL2 on a fresh canvas when WebGPU is unavailable", async () => {
    const glb = buildMinimalValidGlb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(glb.slice().buffer, { status: 200 })),
    );
    const seenCanvases: HTMLCanvasElement[] = [];
    createWebGpuMock.mockImplementation(async (input?: unknown) => {
      const canvas = (input as { canvas?: HTMLCanvasElement } | undefined)?.canvas;
      if (canvas) seenCanvases.push(canvas);
      return null;
    });
    const glRenderer = makeFakeRenderer("webgl2");
    createWebGlMock.mockImplementation((input?: unknown) => {
      const canvas = (input as { canvas?: HTMLCanvasElement } | undefined)?.canvas;
      if (canvas) seenCanvases.push(canvas);
      return glRenderer;
    });

    const { container, root } = mount();
    await act(async () => {
      root.render(
        <GlbViewerSurface
          assetUrl="https://remote.example/api/assets/t/fallback.glb"
          fileName="fallback.glb"
        />,
      );
    });
    await waitForUi(() => {
      const surface = container.querySelector('[data-testid="glb-viewer-surface"]');
      expect(surface?.getAttribute("data-glb-backend")).toBe("webgl2");
    });
    expect(container.textContent).toContain("WebGL2");
    expect(seenCanvases).toHaveLength(2);
    expect(seenCanvases[0]).not.toBe(seenCanvases[1]);
  });

  it("prompts before downloading oversized remote GLBs and allows confirming", async () => {
    const glb = buildMinimalValidGlb();
    let confirmedFetch = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (!confirmedFetch) {
          return new Response(new ReadableStream(), {
            status: 200,
            headers: { "Content-Length": String(150 * 1024 * 1024) },
          });
        }
        return new Response(glb.slice().buffer, { status: 200 });
      }),
    );
    createWebGpuMock.mockResolvedValue(makeFakeRenderer("webgpu"));

    const { container, root } = mount();
    await act(async () => {
      root.render(
        <GlbViewerSurface
          assetUrl="https://remote.example/api/assets/t/huge.glb"
          fileName="huge.glb"
        />,
      );
    });
    await waitForUi(() => {
      expect(container.querySelector('[data-testid="glb-viewer-confirm-large"]')).not.toBeNull();
    });
    expect(container.textContent).toContain("150.0 MB");

    confirmedFetch = true;
    const confirmBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Download & view"),
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn?.click();
    });
    await waitForUi(() => {
      expect(container.querySelector('[data-testid="glb-viewer-surface"]')).not.toBeNull();
    });
  });

  it("shows a helpful error state when a GLB file is corrupted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), { status: 200 }),
      ),
    );

    const { container, root } = mount();
    await act(async () => {
      root.render(
        <GlbViewerSurface
          assetUrl="https://remote.example/api/assets/t/bad.glb"
          fileName="bad.glb"
        />,
      );
    });
    await waitForUi(() => {
      expect(container.querySelector('[data-testid="glb-viewer-error"]')).not.toBeNull();
    });
    expect(container.textContent).toContain("Could not read GLB");
  });

  it("automatically falls back to WebGL2 on a fresh canvas if the WebGPU device is lost", async () => {
    const glb = buildMinimalValidGlb();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(glb.slice().buffer, { status: 200 })),
    );
    let triggerDeviceLost: ((reason: string) => void) | undefined;
    const seenCanvases: HTMLCanvasElement[] = [];
    createWebGpuMock.mockImplementation(async (input?: unknown) => {
      const opts = input as
        | { canvas?: HTMLCanvasElement; onDeviceLost?: (r: string) => void }
        | undefined;
      if (opts?.canvas) seenCanvases.push(opts.canvas);
      triggerDeviceLost = opts?.onDeviceLost;
      return makeFakeRenderer("webgpu");
    });
    createWebGlMock.mockImplementation((input?: unknown) => {
      const opts = input as { canvas?: HTMLCanvasElement } | undefined;
      if (opts?.canvas) seenCanvases.push(opts.canvas);
      return makeFakeRenderer("webgl2");
    });

    const { container, root } = mount();
    await act(async () => {
      root.render(
        <GlbViewerSurface
          assetUrl="https://remote.example/api/assets/t/lost.glb"
          fileName="lost.glb"
        />,
      );
    });
    await waitForUi(() => {
      expect(
        container
          .querySelector('[data-testid="glb-viewer-surface"]')
          ?.getAttribute("data-glb-backend"),
      ).toBe("webgpu");
    });

    await act(async () => {
      triggerDeviceLost?.("GPU reset");
    });
    await waitForUi(() => {
      expect(
        container
          .querySelector('[data-testid="glb-viewer-surface"]')
          ?.getAttribute("data-glb-backend"),
      ).toBe("webgl2");
    });
    expect(seenCanvases).toHaveLength(2);
    expect(seenCanvases[0]).not.toBe(seenCanvases[1]);
  });
});
