import {
  downloadGlbAsset,
  formatGlbByteSize,
  GlbDownloadError,
  type GlbDownloadProgress,
} from "@t3tools/client-runtime/state/glb-download";
import { GlbParseError, parseGlb, type ParsedGlbScene } from "@t3tools/shared/glbParser";
import {
  Box,
  Download,
  ExternalLink,
  Grid3X3,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import {
  computeCameraMatrices,
  createOrbitCamera,
  orbitCameraDrag,
  type OrbitCameraState,
  panCameraDrag,
  resetOrbitCamera,
  stepOrbitCameraDamping,
  zoomOrbitCamera,
} from "./glbMath";
import {
  decodeGlbImages,
  type DecodedGlbImage,
  type GlbGpuBackend,
  type GlbGpuRenderer,
} from "./glbRendererTypes";
import { createWebGlGlbRenderer } from "./webglRenderer";
import { createWebGpuGlbRenderer } from "./webgpuRenderer";
import { useLatestRef } from "~/hooks/useLatestRef";

export interface GlbViewerSurfaceProps {
  readonly assetUrl: string;
  readonly fileName: string;
  readonly relativePath?: string | undefined;
  readonly onOpenInDefaultApp?: (() => void) | undefined;
  readonly onRetryAssetUrl?: (() => void) | undefined;
  readonly onMissing?: (() => void) | undefined;
}

type LoadPhase =
  | { readonly kind: "downloading"; readonly progress: GlbDownloadProgress | null }
  | { readonly kind: "parsing"; readonly byteLength: number }
  | { readonly kind: "confirm-large"; readonly totalBytes: number }
  | {
      readonly kind: "error";
      readonly title: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly refreshUrlOnRetry?: boolean;
    }
  | {
      readonly kind: "ready";
      readonly bytes: Uint8Array;
      readonly scene: ParsedGlbScene;
      readonly decodedImages: ReadonlyArray<DecodedGlbImage | null>;
    };

function formatCompactCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}

function backendDisplayLabel(backend: GlbGpuBackend): string {
  if (backend === "webgpu") return "WebGPU";
  if (backend === "webgl2") return "WebGL2";
  return "WebGL";
}

function triggerFileDownload(url: string, fileName: string, bytes?: Uint8Array): void {
  const link = document.createElement("a");
  let blobUrl: string | null = null;
  if (bytes) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    blobUrl = URL.createObjectURL(new Blob([copy.buffer], { type: "model/gltf-binary" }));
    link.href = blobUrl;
  } else {
    link.href = url;
  }
  link.download = fileName;
  link.rel = "noopener noreferrer";
  document.body.append(link);
  link.click();
  link.remove();
  if (blobUrl) {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  }
}

export default function GlbViewerSurface({
  assetUrl,
  fileName,
  onOpenInDefaultApp,
  onRetryAssetUrl,
  onMissing,
}: GlbViewerSurfaceProps) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";

  const [phase, setPhase] = useState<LoadPhase>({ kind: "downloading", progress: null });
  const [attemptEpoch, setAttemptEpoch] = useState(0);
  const [allowedLargeUrl, setAllowedLargeUrl] = useState<string | null>(null);
  const allowLarge = allowedLargeUrl === assetUrl;

  // Separate backend preference & canvas key: a canvas that once tried WebGPU
  // cannot be re-queried for WebGL2, so falling back mounts a fresh canvas.
  const [preferWebGpu, setPreferWebGpu] = useState(true);
  const [canvasKey, setCanvasKey] = useState(0);
  const [activeBackend, setActiveBackend] = useState<GlbGpuBackend | null>(null);
  const [gpuError, setGpuError] = useState<string | null>(null);

  const [wireframe, setWireframe] = useState(false);
  const [showGrid, setShowGrid] = useState(true);

  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<GlbGpuRenderer | null>(null);
  const cameraRef = useRef<OrbitCameraState | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);
  const renderOptsRef = useLatestRef({ wireframe, showGrid, isDark });

  // Active pointers for smooth mouse orbit/pan and multi-touch pinch/pan.
  const pointersRef = useRef(
    new Map<number, { x: number; y: number; button: number; shiftKey: boolean }>(),
  );
  const pinchStateRef = useRef<{ distance: number; midX: number; midY: number } | null>(null);

  const scheduleFrame = useCallback(() => {
    if (rafRef.current !== null) return;
    lastFrameTimeRef.current = performance.now();
    const tick = (now: number) => {
      rafRef.current = null;
      const renderer = rendererRef.current;
      const camera = cameraRef.current;
      const canvas = canvasRef.current;
      if (!renderer || !camera || !canvas) return;

      const dt = Math.min((now - lastFrameTimeRef.current) / 1000, 0.1);
      lastFrameTimeRef.current = now;
      const stillMoving = stepOrbitCameraDamping(camera, dt);
      const aspect = Math.max(canvas.width, 1) / Math.max(canvas.height, 1);
      const { eye, viewProj } = computeCameraMatrices(camera, aspect, renderer.zeroToOneDepth);
      const { wireframe: wf, showGrid: grid, isDark: dark } = renderOptsRef.current;
      renderer.render({ viewProj, eye, wireframe: wf, showGrid: grid, isDark: dark });

      if (stillMoving) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  }, []);

  // Download + parse + decode embedded images whenever assetUrl / retry / allowLarge changes.
  useEffect(() => {
    const controller = new AbortController();
    let decodedToCleanup: ReadonlyArray<DecodedGlbImage | null> = [];
    setPhase({ kind: "downloading", progress: null });
    setGpuError(null);

    void (async () => {
      try {
        const downloaded = await downloadGlbAsset({
          url: assetUrl,
          signal: controller.signal,
          allowLarge,
          skipCache: attemptEpoch > 0,
          onProgress: (progress) => {
            if (!controller.signal.aborted) {
              setPhase({ kind: "downloading", progress });
            }
          },
        });
        if (controller.signal.aborted) return;

        setPhase({ kind: "parsing", byteLength: downloaded.byteLength });
        // Yield one frame so the "Parsing..." state paints cleanly before heavy decoding.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (controller.signal.aborted) return;

        const scene = parseGlb(downloaded.bytes);
        const decodedImages = await decodeGlbImages(scene.images, controller.signal);
        if (controller.signal.aborted) {
          for (const img of decodedImages) img?.dispose();
          return;
        }
        decodedToCleanup = decodedImages;
        cameraRef.current = createOrbitCamera(scene.center, scene.radius);
        setPhase({ kind: "ready", bytes: downloaded.bytes, scene, decodedImages });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof GlbDownloadError) {
          if (error.code === "aborted") return;
          if (error.code === "not_found") {
            onMissing?.();
          }
          if (error.code === "needs_confirmation" && error.totalBytes !== undefined) {
            setPhase({ kind: "confirm-large", totalBytes: error.totalBytes });
            return;
          }
          setPhase({
            kind: "error",
            title: error.code === "too_large" ? "Model too large" : "Unable to download GLB",
            message: error.message,
            retryable: error.retryable || error.code === "unauthorized",
            refreshUrlOnRetry: error.code === "unauthorized",
          });
          return;
        }
        if (error instanceof GlbParseError) {
          setPhase({
            kind: "error",
            title:
              error.code === "unsupported_extension"
                ? "Unsupported GLB extension"
                : "Could not read GLB",
            message: error.message,
            retryable: error.code === "truncated",
          });
          return;
        }
        setPhase({
          kind: "error",
          title: "Unable to load GLB",
          message: error instanceof Error ? error.message : "An unexpected error occurred.",
          retryable: true,
        });
      }
    })();

    return () => {
      controller.abort();
      for (const img of decodedToCleanup) img?.dispose();
    };
  }, [allowLarge, assetUrl, attemptEpoch, onMissing]);

  // Initialize GPU renderer (WebGPU primary -> WebGL2 -> WebGL1 fallback) when parsed scene is ready.
  useEffect(() => {
    if (phase.kind !== "ready") return;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    let cancelled = false;
    setGpuError(null);

    const syncCanvasSize = () => {
      const rect = container.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const nextWidth = Math.max(1, Math.round(rect.width * dpr));
      const nextHeight = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== nextWidth || canvas.height !== nextHeight) {
        canvas.width = nextWidth;
        canvas.height = nextHeight;
      }
      rendererRef.current?.resize(nextWidth, nextHeight);
      scheduleFrame();
    };

    syncCanvasSize();

    void (async () => {
      let renderer: GlbGpuRenderer | null = null;
      if (preferWebGpu) {
        try {
          renderer = await createWebGpuGlbRenderer({
            canvas,
            scene: phase.scene,
            decodedImages: phase.decodedImages,
            onDeviceLost: () => {
              if (!cancelled) {
                setPreferWebGpu(false);
                setCanvasKey((k) => k + 1);
              }
            },
          });
        } catch {
          renderer = null;
        }
        if (cancelled) {
          renderer?.dispose();
          return;
        }
        if (!renderer) {
          // WebGPU unavailable or failed after touching the canvas context; mount a fresh canvas for WebGL.
          setPreferWebGpu(false);
          setCanvasKey((k) => k + 1);
          return;
        }
      } else {
        renderer = createWebGlGlbRenderer({
          canvas,
          scene: phase.scene,
          decodedImages: phase.decodedImages,
          onContextLost: () => {
            if (!cancelled) {
              setGpuError("Graphics context was lost. Retry to reinitialize the 3D viewport.");
            }
          },
        });
      }

      if (cancelled) {
        renderer?.dispose();
        return;
      }
      if (!renderer) {
        setActiveBackend(null);
        setGpuError("This browser does not have WebGPU or WebGL available to display 3D models.");
        return;
      }

      rendererRef.current = renderer;
      setActiveBackend(renderer.backend);
      syncCanvasSize();
    })();

    const observer = new ResizeObserver(syncCanvasSize);
    observer.observe(container);

    return () => {
      cancelled = true;
      observer.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      rendererRef.current?.dispose();
      rendererRef.current = null;
    };
  }, [canvasKey, phase, preferWebGpu, scheduleFrame]);

  // Re-render one frame whenever theme, wireframe, or grid toggles change.
  useEffect(() => {
    if (phase.kind === "ready" && rendererRef.current) {
      scheduleFrame();
    }
  }, [isDark, phase.kind, scheduleFrame, showGrid, wireframe]);

  const handleResetCamera = useCallback(() => {
    if (phase.kind !== "ready" || !cameraRef.current) return;
    resetOrbitCamera(cameraRef.current, phase.scene.center, phase.scene.radius);
    scheduleFrame();
  }, [phase, scheduleFrame]);

  const handleRetry = useCallback(() => {
    setGpuError(null);
    if (phase.kind === "error" && phase.refreshUrlOnRetry) {
      onRetryAssetUrl?.();
    }
    setAttemptEpoch((n) => n + 1);
  }, [onRetryAssetUrl, phase]);

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    pointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
      button: event.button,
      shiftKey: event.shiftKey,
    });
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      if (a && b) {
        pinchStateRef.current = {
          distance: Math.max(Math.hypot(b.x - a.x, b.y - a.y), 1),
          midX: (a.x + b.x) * 0.5,
          midY: (a.y + b.y) * 0.5,
        };
      }
    }
  }, []);

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLCanvasElement>) => {
      const camera = cameraRef.current;
      const prev = pointersRef.current.get(event.pointerId);
      if (!camera || !prev) return;

      const dx = event.clientX - prev.x;
      const dy = event.clientY - prev.y;
      pointersRef.current.set(event.pointerId, {
        ...prev,
        x: event.clientX,
        y: event.clientY,
        shiftKey: event.shiftKey,
      });

      if (pointersRef.current.size === 2 && pinchStateRef.current) {
        const [a, b] = [...pointersRef.current.values()];
        if (a && b) {
          const nextDist = Math.max(Math.hypot(b.x - a.x, b.y - a.y), 1);
          const nextMidX = (a.x + b.x) * 0.5;
          const nextMidY = (a.y + b.y) * 0.5;
          zoomOrbitCamera(camera, pinchStateRef.current.distance / nextDist);
          panCameraDrag(
            camera,
            nextMidX - pinchStateRef.current.midX,
            nextMidY - pinchStateRef.current.midY,
            event.currentTarget.clientHeight || 600,
          );
          pinchStateRef.current = { distance: nextDist, midX: nextMidX, midY: nextMidY };
          scheduleFrame();
        }
        return;
      }

      if (prev.button === 2 || prev.button === 1 || event.shiftKey) {
        panCameraDrag(camera, dx, dy, event.currentTarget.clientHeight || 600);
      } else {
        orbitCameraDrag(camera, dx, dy);
      }
      scheduleFrame();
    },
    [scheduleFrame],
  );

  const handlePointerUp = useCallback((event: React.PointerEvent<HTMLCanvasElement>) => {
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) {
      pinchStateRef.current = null;
    }
  }, []);

  const handleWheel = useCallback(
    (event: React.WheelEvent<HTMLCanvasElement>) => {
      const camera = cameraRef.current;
      if (!camera) return;
      const factor = Math.exp(Math.max(-120, Math.min(120, event.deltaY)) * 0.0018);
      zoomOrbitCamera(camera, factor);
      scheduleFrame();
    },
    [scheduleFrame],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "r" || event.key === "R") {
        handleResetCamera();
      } else if (event.key === "w" || event.key === "W") {
        setWireframe((v) => !v);
      } else if (event.key === "g" || event.key === "G") {
        setShowGrid((v) => !v);
      }
    },
    [handleResetCamera],
  );

  const statsSummary = useMemo(() => {
    if (phase.kind !== "ready") return null;
    const { stats } = phase.scene;
    const parts = [
      `${formatCompactCount(stats.triangleCount)} tris`,
      `${stats.meshCount} ${stats.meshCount === 1 ? "mesh" : "meshes"}`,
      formatGlbByteSize(stats.byteLength),
    ];
    return parts.join(" · ");
  }, [phase]);

  if (phase.kind === "downloading" || phase.kind === "parsing") {
    const progress = phase.kind === "downloading" ? phase.progress : null;
    const pct =
      progress?.totalBytes && progress.totalBytes > 0
        ? Math.min(100, Math.round((progress.loadedBytes / progress.totalBytes) * 100))
        : null;
    return (
      <div
        data-testid="glb-viewer-loading"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
      >
        <LoaderCircle className="size-5 animate-spin text-gold-600 dark:text-gold-400" />
        <div className="space-y-1">
          <p className="text-xs font-medium text-foreground">
            {phase.kind === "parsing"
              ? `Preparing 3D scene (${formatGlbByteSize(phase.byteLength)})…`
              : progress && progress.attempt > 1
                ? `${progress.resumed ? "Resuming" : "Retrying"} download (${progress.attempt}/${progress.maxAttempts})…`
                : `Downloading ${fileName}…`}
          </p>
          {progress && progress.loadedBytes > 0 ? (
            <p className="text-caption text-muted-foreground tabular-nums">
              {formatGlbByteSize(progress.loadedBytes)}
              {progress.totalBytes ? ` / ${formatGlbByteSize(progress.totalBytes)}` : ""}
              {pct !== null ? ` (${pct}%)` : ""}
            </p>
          ) : null}
        </div>
        {pct !== null ? (
          <div className="h-1.5 w-48 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-gold-500 transition-[width] duration-150"
              style={{ width: `${pct}%` }}
            />
          </div>
        ) : null}
      </div>
    );
  }

  if (phase.kind === "confirm-large") {
    return (
      <div
        data-testid="glb-viewer-confirm-large"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
      >
        <Box className="size-7 text-gold-600 dark:text-gold-400" />
        <div className="max-w-sm space-y-1">
          <p className="text-sm font-medium text-foreground">Large 3D model</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            <span className="font-mono">{fileName}</span> is{" "}
            <span className="tabular-nums font-medium text-foreground">
              {formatGlbByteSize(phase.totalBytes)}
            </span>
            . Download it to inspect in the 3D viewport?
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button size="sm" onClick={() => setAllowedLargeUrl(assetUrl)}>
            Download &amp; view
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => triggerFileDownload(assetUrl, fileName)}
          >
            <Download className="size-3.5" />
            Download file
          </Button>
          {onOpenInDefaultApp ? (
            <Button size="sm" variant="outline" onClick={onOpenInDefaultApp}>
              <ExternalLink className="size-3.5" />
              Open in default app
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  if (phase.kind === "error" || gpuError !== null) {
    const title = gpuError
      ? "3D viewport unavailable"
      : phase.kind === "error"
        ? phase.title
        : "Unable to load GLB";
    const message = gpuError ?? (phase.kind === "error" ? phase.message : "");
    const retryable = gpuError !== null || (phase.kind === "error" && phase.retryable);
    return (
      <div
        data-testid="glb-viewer-error"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
      >
        <TriangleAlert className="size-6 text-muted-foreground" />
        <div className="max-w-md space-y-1">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">{message}</p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {retryable ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                if (gpuError) {
                  setGpuError(null);
                  setCanvasKey((k) => k + 1);
                } else {
                  handleRetry();
                }
              }}
            >
              <RefreshCw className="size-3.5" />
              Retry
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            onClick={() => triggerFileDownload(assetUrl, fileName)}
          >
            <Download className="size-3.5" />
            Download
          </Button>
          {onOpenInDefaultApp ? (
            <Button size="sm" variant="outline" onClick={onOpenInDefaultApp}>
              <ExternalLink className="size-3.5" />
              Open in default app
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      data-testid="glb-viewer-surface"
      data-glb-backend={activeBackend ?? "initializing"}
      className="relative flex min-h-0 flex-1 select-none overflow-hidden bg-background outline-none"
    >
      <canvas
        key={canvasKey}
        ref={canvasRef}
        className="block size-full cursor-grab touch-none active:cursor-grabbing"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onWheel={handleWheel}
        onDoubleClick={handleResetCamera}
        onContextMenu={(event) => event.preventDefault()}
      />

      {/* Top-left subtle GPU backend & geometry telemetry */}
      <div className="pointer-events-none absolute left-3 top-3 flex flex-wrap items-center gap-1.5">
        {activeBackend ? (
          <span className="rounded-md border border-border/70 bg-background/80 px-2 py-0.5 text-micro font-medium text-gold-700 backdrop-blur-xs dark:text-gold-400">
            {backendDisplayLabel(activeBackend)}
          </span>
        ) : null}
        {statsSummary ? (
          <span className="rounded-md border border-border/70 bg-background/80 px-2 py-0.5 text-caption text-muted-foreground tabular-nums backdrop-blur-xs">
            {statsSummary}
          </span>
        ) : null}
      </div>

      {/* Bottom-center compact viewer controls */}
      <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border/80 bg-background/85 px-1.5 py-1 shadow-sm backdrop-blur-xs">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="Reset camera"
                className="rounded-full"
                onClick={handleResetCamera}
              >
                <RotateCcw className="size-3.5" />
              </Button>
            }
          />
          <TooltipPopup side="top">Reset view (R)</TooltipPopup>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="Toggle wireframe"
                aria-pressed={wireframe}
                className={cn(
                  "rounded-full",
                  wireframe && "bg-gold-500/15 text-gold-700 dark:text-gold-400",
                )}
                onClick={() => setWireframe((v) => !v)}
              >
                <Box className="size-3.5" />
              </Button>
            }
          />
          <TooltipPopup side="top">Wireframe (W)</TooltipPopup>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="Toggle floor grid"
                aria-pressed={showGrid}
                className={cn(
                  "rounded-full",
                  showGrid && "bg-gold-500/15 text-gold-700 dark:text-gold-400",
                )}
                onClick={() => setShowGrid((v) => !v)}
              >
                <Grid3X3 className="size-3.5" />
              </Button>
            }
          />
          <TooltipPopup side="top">Floor grid (G)</TooltipPopup>
        </Tooltip>

        <div className="mx-0.5 h-4 w-px bg-border/70" />

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="Download GLB"
                className="rounded-full"
                onClick={() => triggerFileDownload(assetUrl, fileName, phase.bytes)}
              >
                <Download className="size-3.5" />
              </Button>
            }
          />
          <TooltipPopup side="top">Download GLB</TooltipPopup>
        </Tooltip>

        {onOpenInDefaultApp ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Open in default app"
                  className="rounded-full"
                  onClick={onOpenInDefaultApp}
                >
                  <ExternalLink className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup side="top">Open in default app</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
}
