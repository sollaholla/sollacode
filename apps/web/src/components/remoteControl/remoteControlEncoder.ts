/**
 * Host-side screen encoder for remote control.
 *
 * Replaces per-frame JPEG capture with a live `MediaStream` fed through
 * `MediaRecorder`, which hands off encoding to the platform's video codec
 * instead of re-encoding a full still image per frame.
 *
 * Every tuning choice here favours latency over image quality:
 *  - VP8 before VP9/H.264 — it encodes with the least delay, and inter-frame
 *    prediction matters more than compression ratio for a screen that is mostly
 *    static between frames.
 *  - A short timeslice, because a chunk cannot be sent until its slice closes,
 *    so the slice length is a latency floor.
 *  - A modest bitrate and 1080p cap, because bytes on the wire are latency.
 */

export const REMOTE_CONTROL_TIMESLICE_MS = 60;
export const REMOTE_CONTROL_TARGET_FPS = 30;
// 1440p-class ceiling: a 1080p cap on a Retina/HiDPI desktop threw away half
// the pixels and made remote text unreadably soft. Bytes are still latency,
// but the links this runs over (tailnet/LAN) carry this bitrate comfortably —
// and VP8 only spends it when the screen actually changes.
export const REMOTE_CONTROL_MAX_WIDTH = 2_560;
export const REMOTE_CONTROL_MAX_HEIGHT = 1_600;
export const REMOTE_CONTROL_VIDEO_BITS_PER_SECOND = 8_000_000;

/** Ordered by encode latency, cheapest first. */
const CANDIDATE_MIME_TYPES = [
  "video/webm;codecs=vp8",
  "video/webm;codecs=vp9",
  "video/webm",
  "video/mp4;codecs=avc1",
] as const;

export function selectRemoteControlMimeType(
  isSupported: (mimeType: string) => boolean = (mimeType) =>
    typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mimeType),
): string | null {
  for (const candidate of CANDIDATE_MIME_TYPES) {
    if (isSupported(candidate)) return candidate;
  }
  return null;
}

/**
 * True when this runtime can encode video at all. The JPEG path stays as the
 * fallback, so an environment without `MediaRecorder` still shares its screen.
 */
export function supportsRemoteControlVideo(): boolean {
  return (
    typeof MediaRecorder !== "undefined" &&
    typeof navigator !== "undefined" &&
    navigator.mediaDevices !== undefined &&
    selectRemoteControlMimeType() !== null
  );
}

export function encodeBlobToBase64(blob: Blob): Promise<string> {
  return blob.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    // Chunked so a large slice cannot blow the argument limit of `apply`.
    const STRIDE = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += STRIDE) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + STRIDE));
    }
    return btoa(binary);
  });
}

/**
 * Opens a capture stream for one monitor via Chromium's desktop capture
 * constraints. These live under `mandatory`, which is not in the standard
 * `MediaTrackConstraints` type, hence the cast.
 */
export function openDisplayStream(
  sourceId: string,
  limits: { readonly maxWidth: number; readonly maxHeight: number } = {
    maxWidth: REMOTE_CONTROL_MAX_WIDTH,
    maxHeight: REMOTE_CONTROL_MAX_HEIGHT,
  },
): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: "desktop",
        chromeMediaSourceId: sourceId,
        maxWidth: limits.maxWidth,
        maxHeight: limits.maxHeight,
        maxFrameRate: REMOTE_CONTROL_TARGET_FPS,
      },
    } as unknown as MediaTrackConstraints,
  });
}

/**
 * The display's physical size when it is larger than the normal capture limit,
 * else null: nothing sharper exists to ask for.
 */
export function higherCaptureLimits(
  display: {
    readonly width: number;
    readonly height: number;
    readonly scaleFactor?: number | undefined;
  } | null,
): { readonly maxWidth: number; readonly maxHeight: number } | null {
  if (!display) return null;
  const maxWidth = Math.round(display.width * (display.scaleFactor ?? 1));
  const maxHeight = Math.round(display.height * (display.scaleFactor ?? 1));
  return maxWidth > REMOTE_CONTROL_MAX_WIDTH || maxHeight > REMOTE_CONTROL_MAX_HEIGHT
    ? { maxWidth, maxHeight }
    : null;
}

export function stopStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}

export interface SecureDesktopCapturedFrame {
  readonly width: number;
  readonly height: number;
  readonly mimeType: "image/jpeg";
  readonly data: string;
  readonly displayId: string;
  readonly displays: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly width: number;
    readonly height: number;
    readonly isPrimary: boolean;
    readonly scaleFactor?: number | undefined;
  }>;
}

const SECURE_DESKTOP_FRAME_INTERVAL_MS = 100;

async function decodeJpegFrame(base64: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.addEventListener("load", () => resolve(img), { once: true });
    img.addEventListener(
      "error",
      () => reject(new Error("Could not decode secure-desktop frame.")),
      {
        once: true,
      },
    );
    img.src = `data:image/jpeg;base64,${base64}`;
  });
}

/**
 * Opens a live MediaStream backed by `SollaElevationService` JPEG captures of
 * `WinSta0\Winlogon`. Feeding those frames into a `<canvas>` lets WebCodecs,
 * MediaRecorder, and every viewer client (desktop, web, mobile) render UAC and
 * secure-desktop prompts seamlessly with zero viewer protocol changes.
 */
export async function openSecureDesktopStream(
  captureFrame: () => Promise<SecureDesktopCapturedFrame>,
): Promise<{
  readonly stream: MediaStream;
  readonly displayId: string;
  readonly displays: SecureDesktopCapturedFrame["displays"];
  readonly close: () => void;
}> {
  const first = await captureFrame();
  const firstImage = await decodeJpegFrame(first.data);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, first.width);
  canvas.height = Math.max(1, first.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not initialize secure-desktop capture canvas.");
  }
  ctx.drawImage(firstImage, 0, 0, canvas.width, canvas.height);

  const stream = canvas.captureStream(15);
  const track = stream.getVideoTracks()[0] as
    | (MediaStreamTrack & { readonly requestFrame?: () => void })
    | undefined;
  track?.requestFrame?.();

  const state = { closed: false };
  let timer: number | null = null;
  let consecutiveFailures = 0;

  const pump = async () => {
    while (!state.closed) {
      const startedAt = performance.now();
      try {
        const next = await captureFrame();
        if (state.closed) return;
        const img = await decodeJpegFrame(next.data);
        if (state.closed) return;
        if (canvas.width !== next.width || canvas.height !== next.height) {
          canvas.width = Math.max(1, next.width);
          canvas.height = Math.max(1, next.height);
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        track?.requestFrame?.();
        consecutiveFailures = 0;
      } catch {
        consecutiveFailures += 1;
        if (consecutiveFailures >= 5) {
          stopStream(stream);
          return;
        }
      }
      const waitMs = Math.max(
        16,
        SECURE_DESKTOP_FRAME_INTERVAL_MS - (performance.now() - startedAt),
      );
      await new Promise<void>((resolve) => {
        timer = window.setTimeout(() => {
          timer = null;
          resolve();
        }, waitMs);
      });
    }
  };
  void pump();

  return {
    stream,
    displayId: first.displayId,
    displays: first.displays,
    close: () => {
      state.closed = true;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      stopStream(stream);
    },
  };
}
