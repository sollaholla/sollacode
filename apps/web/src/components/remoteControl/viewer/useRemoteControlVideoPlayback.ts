"use client";

import { detectDecodableCodecs } from "@t3tools/client-runtime/media/video-codecs";
import type { RemoteControlVideoChunk } from "@t3tools/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";
import {
  createRemoteControlVideoSink,
  describeUnsupportedCodec,
  formatVideoStats,
  VIDEO_MAX_QUEUED_BYTES,
  VIDEO_MAX_QUEUED_CHUNKS,
  type RemoteControlVideoSink,
} from "../remoteControlPlayer";
import type { RemoteFrameSize } from "./remoteControlViewerHelpers";

export interface UseRemoteControlVideoPlaybackOptions {
  readonly mediaChannelSupported: boolean;
}

/**
 * Manages media-channel codec detection, the MSE fallback video sink and its
 * decode watchdog, and frame-render dimensions for the remote-control surface.
 */
export function useRemoteControlVideoPlayback(options: UseRemoteControlVideoPlaybackOptions) {
  const { mediaChannelSupported } = options;
  const [mediaCodecs, setMediaCodecs] = useState<ReadonlyArray<string>>([]);
  const [mediaDisabled, setMediaDisabled] = useState(false);
  const mediaEnabled = !mediaDisabled && mediaCodecs.length > 0 && mediaChannelSupported;

  useEffect(() => {
    let cancelled = false;
    void detectDecodableCodecs().then((codecs) => {
      if (!cancelled) setMediaCodecs(codecs);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const frameVideoRef = useRef<HTMLVideoElement>(null);
  const [videoMimeType, setVideoMimeType] = useState<string | null>(null);
  // Bumped per init segment: each container needs a fresh MediaSource even
  // when the codec string is identical across encoder restarts.
  const [videoEpoch, setVideoEpoch] = useState(0);
  const videoSinkRef = useRef<RemoteControlVideoSink | null>(null);
  const videoMimeTypeRef = useRef<string | null>(null);
  const pendingChunksRef = useRef<RemoteControlVideoChunk[]>([]);
  const pendingChunkBytesRef = useRef(0);
  // Set once video is confirmed undecodable here, which permanently hands the
  // session back to the JPEG frames the host also understands.
  //
  // Deliberately not shown to the user. Falling back is the session working as
  // designed — the picture arrives either way — so the string is a diagnostic,
  // surfaced on the surface element as a data attribute for debugging and
  // nowhere else. It used to render as an amber banner over the desktop and as
  // a headline explaining itself, which read as a failure at the exact moment
  // the viewer was successfully recovering.
  const [videoUnavailable, setVideoUnavailable] = useState<string | null>(null);
  const videoUnavailableRef = useRef<string | null>(null);
  useIsomorphicLayoutEffect(() => {
    videoUnavailableRef.current = videoUnavailable;
  });

  // Whether anything has actually been painted yet, by either path. Until this
  // flips, the surface is a black rectangle that looks broken.
  const [hasRenderedFrame, setHasRenderedFrame] = useState(false);
  const [clickFrameSize, setClickFrameSize] = useState<RemoteFrameSize | null>(null);

  const updateClickFrameSize = useCallback((width: number, height: number) => {
    setClickFrameSize((current) =>
      current?.width === width && current.height === height ? current : { width, height },
    );
  }, []);

  const resetPlayback = useCallback(() => {
    setMediaDisabled(false);
    setHasRenderedFrame(false);
  }, []);

  const disposeVideoSink = useCallback(() => {
    videoSinkRef.current?.dispose();
    videoSinkRef.current = null;
    pendingChunksRef.current = [];
    pendingChunkBytesRef.current = 0;
  }, []);

  /**
   * Buffers chunks until the <video> element exists, then hands them to the
   * sink. The codec is only known from the first chunk, so the element cannot
   * be rendered any earlier — and a chunk that arrives in between must not be
   * lost, or decoding starts mid-container and never recovers.
   */
  const appendVideoChunk = useCallback((chunk: RemoteControlVideoChunk) => {
    if (videoUnavailableRef.current) return;
    if (Math.ceil((chunk.data.length * 3) / 4) > VIDEO_MAX_QUEUED_BYTES) {
      pendingChunksRef.current = [];
      pendingChunkBytesRef.current = 0;
      setVideoUnavailable(
        "A video chunk exceeded the playback budget. Falling back to image frames.",
      );
      return;
    }
    // EVERY init segment supersedes the current container, same codec or not:
    // a host encoder restart (watcher joined, monitor switch, capture
    // recovery) restarts timestamps at zero, and appending a second WebM
    // header into a live SourceBuffer is exactly the "stream parsing failed"
    // demuxer error that used to kill video. A fresh MediaSource per
    // container is the only shape Chromium accepts.
    if (chunk.isInit) {
      videoSinkRef.current?.dispose();
      videoSinkRef.current = null;
      videoMimeTypeRef.current = chunk.mimeType;
      pendingChunksRef.current = [chunk];
      pendingChunkBytesRef.current = Math.ceil((chunk.data.length * 3) / 4);
      setVideoMimeType(chunk.mimeType);
      // The mime is often unchanged across restarts, so a separate nonce is
      // what actually re-runs the sink-attach effect.
      setVideoEpoch((epoch) => epoch + 1);
      return;
    }
    if (videoSinkRef.current) {
      videoSinkRef.current.append(chunk);
      return;
    }
    // The element may not mount promptly in a throttled/background renderer.
    if (pendingChunksRef.current.length > 0) {
      const bytes = Math.ceil((chunk.data.length * 3) / 4);
      if (
        pendingChunksRef.current.length >= VIDEO_MAX_QUEUED_CHUNKS ||
        pendingChunkBytesRef.current + bytes > VIDEO_MAX_QUEUED_BYTES
      ) {
        pendingChunksRef.current = [];
        pendingChunkBytesRef.current = 0;
        setVideoUnavailable("The video surface fell behind. Falling back to image frames.");
        return;
      }
      pendingChunksRef.current.push(chunk);
      pendingChunkBytesRef.current += bytes;
    }
  }, []);

  // Attaches the sink once the element for this codec has mounted; re-runs per
  // init segment (videoEpoch) because each container needs its own MediaSource.
  useEffect(() => {
    if (!videoMimeType || videoSinkRef.current) return;
    const unsupported = describeUnsupportedCodec(videoMimeType);
    if (unsupported) {
      setVideoUnavailable(unsupported);
      return;
    }
    const video = frameVideoRef.current;
    if (!video) return;
    const sink = createRemoteControlVideoSink(videoMimeType, video, (detail) => {
      // A failed sink cannot resume without a new container. The image path
      // keeps control usable even when a decoder stalls after its first frame.
      setVideoUnavailable(detail);
    });
    if (!sink) {
      setVideoUnavailable(`This client could not start video playback (${videoMimeType}).`);
      return;
    }
    videoSinkRef.current = sink;
    video.src = sink.url;
    for (const pending of pendingChunksRef.current) sink.append(pending);
    pendingChunksRef.current = [];
    pendingChunkBytesRef.current = 0;
  }, [videoEpoch, videoMimeType]);

  /**
   * Watchdog. Chunks can arrive and append cleanly yet still decode to nothing,
   * which renders as an unexplained black rectangle. If no frame has decoded a
   * few seconds in, say so and fall back to JPEG rather than sit on black.
   */
  useEffect(() => {
    if (!videoMimeType || videoUnavailable) return;
    const timer = window.setTimeout(() => {
      const video = frameVideoRef.current;
      if (video && video.videoWidth > 0) {
        return;
      }
      const stats = videoSinkRef.current?.stats();
      setVideoUnavailable(
        `No video decoded from the host after 5s (${videoMimeType}). Falling back to image frames.` +
          (stats ? ` [${formatVideoStats(stats)}]` : " [no video sink was created]"),
      );
    }, 5_000);
    return () => window.clearTimeout(timer);
    // videoEpoch re-arms the window per container: an encoder restart replaces
    // the element's media, so the previous container's verdict is stale.
  }, [videoEpoch, videoMimeType, videoUnavailable]);

  useEffect(
    () => () => {
      videoSinkRef.current?.dispose();
      videoSinkRef.current = null;
    },
    [],
  );

  return {
    mediaCodecs,
    mediaEnabled,
    setMediaDisabled,
    frameVideoRef,
    videoMimeType,
    videoUnavailable,
    hasRenderedFrame,
    setHasRenderedFrame,
    clickFrameSize,
    setClickFrameSize,
    updateClickFrameSize,
    appendVideoChunk,
    disposeVideoSink,
    resetPlayback,
  };
}
