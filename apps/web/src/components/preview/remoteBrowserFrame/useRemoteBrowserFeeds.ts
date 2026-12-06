import { RegistryContext } from "@effect/atom-react";
import { mediaChannelUrl } from "@t3tools/client-runtime/media/media-channel-socket";
import type { RemoteClickFeedback } from "@t3tools/client-runtime/preview/click-feedback";
import { RemotePreviewCommandCoordinator } from "@t3tools/client-runtime/preview/remote-command-coordinator";
import {
  mergeRemoteSnapshot,
  remoteSnapshotRequest,
} from "@t3tools/client-runtime/preview/remote-frame";
import {
  REMOTE_FRAME_STREAM_GRACE_MS,
  planRemoteFrameEvents,
  remoteFrameRequestSize,
  remoteFrameShouldPoll,
  type HeldRemoteFrame,
} from "@t3tools/client-runtime/preview/remote-frame-feed";
import {
  PreviewTabId,
  type MediaViewport,
  type PreviewAgentControl,
  type PreviewRemoteFramePageState,
  type PreviewRemoteInputAction,
  type PreviewRemoteInputResult,
  type PreviewRemoteSnapshotResult,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { FrameSize } from "@t3tools/shared/remoteFrameGestures";
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type RefObject,
} from "react";

import { useIsomorphicLayoutEffect, useLatestRef } from "~/hooks/useLatestRef";
import { useServerConfigs } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { readPreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import type { RemoteViewTransform } from "../../remoteView/remoteViewTransform";
import { createRemoteFramePainter, listenToRemoteFrames } from "../remoteFrames/remoteFrameCanvas";
import { createRemotePreviewMedia, listenToPreviewMedia } from "../remoteMedia/remotePreviewMedia";
import {
  AGENT_FRAME_INTERVAL_MS,
  LIVE_FRAME_INTERVAL_MS,
  commandError,
  resolveRemoteFrameView,
  type RemoteBrowserDispatchInput,
  type RemoteFrameView,
} from "./remoteBrowserTypes";

export interface UseRemoteBrowserFeedsInput {
  readonly threadRef: ScopedThreadRef;
  readonly tabId: string;
  readonly visible: boolean;
  readonly pageVisible: boolean;
  readonly agentControl: PreviewAgentControl;
  readonly inputBlockedRef: RefObject<boolean>;
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly clickFeedback: RemoteClickFeedback;
  readonly zoomPinching: boolean;
  readonly zoomView: RemoteViewTransform;
  readonly readMediaCanvases: () => {
    readonly canvas: HTMLCanvasElement | null;
    readonly regionCanvas: HTMLCanvasElement | null;
  };
  readonly readMediaViewport: (picture: FrameSize | null) => MediaViewport;
}

export interface RemoteBrowserFeedsState {
  readonly frame: PreviewRemoteSnapshotResult | null;
  readonly frameError: string | null;
  readonly mediaSupported: boolean;
  readonly streamSupported: boolean;
  readonly mediaPicture: FrameSize | null;
  readonly streamPicture: FrameSize | null;
  readonly paneSize: FrameSize | null;
  readonly view: RemoteFrameView | null;
  readonly viewRef: RefObject<RemoteFrameView | null>;
  readonly painterAttach: (canvas: HTMLCanvasElement | null) => void;
  readonly capture: (reportError?: boolean) => Promise<boolean>;
  readonly dispatchInput: RemoteBrowserDispatchInput;
  readonly dispatchInputRef: RefObject<RemoteBrowserDispatchInput>;
}

/**
 * Owns the three remote browser feeds (video media channel, pushed JPEG
 * frames/patches, and fallback snapshot polling) together with coordinated
 * snapshot/input commands.
 */
export function useRemoteBrowserFeeds(input: UseRemoteBrowserFeedsInput): RemoteBrowserFeedsState {
  const {
    threadRef,
    tabId,
    visible,
    pageVisible,
    agentControl,
    inputBlockedRef,
    containerRef,
    clickFeedback,
    zoomPinching,
    zoomView,
    readMediaCanvases,
    readMediaViewport,
  } = input;

  const frameIntervalRef = useRef(LIVE_FRAME_INTERVAL_MS);
  useIsomorphicLayoutEffect(() => {
    frameIntervalRef.current =
      agentControl === "agent" ? AGENT_FRAME_INTERVAL_MS : LIVE_FRAME_INTERVAL_MS;
  });

  const [frame, setFrame] = useState<PreviewRemoteSnapshotResult | null>(null);
  const [frameError, setFrameError] = useState<string | null>(null);
  const coordinatorRef = useRef(new RemotePreviewCommandCoordinator());

  // The pushed feed. Painting happens straight on the canvas; React only
  // hears of a new picture size and new page state.
  const registry = useContext(RegistryContext);
  const serverConfigs = useServerConfigs();
  const streamSupported =
    typeof ResizeObserver !== "undefined" &&
    serverConfigs.get(threadRef.environmentId)?.environment.capabilities.remotePreviewFrames ===
      true;
  const mediaSupported =
    typeof ResizeObserver !== "undefined" &&
    serverConfigs.get(threadRef.environmentId)?.environment.capabilities
      .remotePreviewMediaChannel === true;
  const mediaViewerRef = useRef<ReturnType<typeof createRemotePreviewMedia> | null>(null);
  const [mediaPicture, setMediaPicture] = useState<FrameSize | null>(null);
  const mediaPictureRef = useLatestRef(mediaPicture);
  const [mediaActive, setMediaActive] = useState(false);
  const mediaActiveRef = useRef(false);
  const [streamPicture, setStreamPicture] = useState<FrameSize | null>(null);
  const [streamState, setStreamState] = useState<PreviewRemoteFramePageState | null>(null);
  const [paneSize, setPaneSize] = useState<FrameSize | null>(null);
  const [streamGeneration, setStreamGeneration] = useState(0);
  const [pollNeeded, setPollNeeded] = useState(!streamSupported);
  const pollNeededRef = useLatestRef(pollNeeded);
  const heldStreamFrameRef = useRef<HeldRemoteFrame | null>(null);
  const streamTimesRef = useRef<{
    subscribedAt: number | null;
    lastPictureAt: number | null;
    unavailableAt: number | null;
  }>({ subscribedAt: null, lastPictureAt: null, unavailableAt: null });

  const reconsiderPolling = useCallback(() => {
    if (mediaActiveRef.current) {
      pollNeededRef.current = false;
      setPollNeeded(false);
      return;
    }
    // Wait for the measured pane to subscribe before starting its grace period.
    // A bootstrap snapshot here would duplicate the stream's first picture.
    if (streamSupported && streamTimesRef.current.subscribedAt === null) {
      pollNeededRef.current = false;
      setPollNeeded(false);
      return;
    }
    const needed = remoteFrameShouldPoll({
      streamSupported,
      ...streamTimesRef.current,
      now: Date.now(),
    });
    pollNeededRef.current = needed;
    setPollNeeded(needed);
  }, [streamSupported]);
  const reconsiderPollingRef = useLatestRef(reconsiderPolling);

  const [painter] = useState(() =>
    createRemoteFramePainter({
      onError: () => {
        heldStreamFrameRef.current = null;
        streamTimesRef.current.unavailableAt = Date.now();
        reconsiderPollingRef.current();
        setStreamGeneration((value) => value + 1);
      },
      onPicture: (picture) => {
        if (mediaActiveRef.current) return;
        setMediaPicture(null);
        const first = streamTimesRef.current.lastPictureAt === null;
        streamTimesRef.current.lastPictureAt = Date.now();
        streamTimesRef.current.unavailableAt = null;
        setFrameError(null);
        setStreamPicture((held) =>
          held?.width === picture.width && held.height === picture.height ? held : picture,
        );
        if (first || pollNeededRef.current) reconsiderPollingRef.current();
      },
    }),
  );

  // A pushed picture, once there is one, wins over a polled one.
  const view = resolveRemoteFrameView({ mediaPicture, streamPicture, streamState, frame });
  const viewRef = useLatestRef<RemoteFrameView | null>(view);
  const frameRef = useRef<PreviewRemoteSnapshotResult | null>(null);
  useIsomorphicLayoutEffect(() => {
    frameRef.current = frame;
  });

  const captureRemoteSnapshot = useAtomCommand(previewEnvironment.remoteSnapshot, {
    reportFailure: false,
  });
  const sendRemoteInput = useAtomCommand(previewEnvironment.remoteInput, {
    reportFailure: false,
  });
  const getMediaTicket = useAtomCommand(previewEnvironment.mediaTicket, { reportFailure: false });
  const resolveMediaUrl = useEffectEvent(async (watchId: string) => {
    const result = await getMediaTicket({
      environmentId: threadRef.environmentId,
      input: { watchId },
    });
    if (result._tag === "Failure") {
      throw new Error(commandError(result.cause, "The browser media ticket was unavailable."));
    }
    const connection = readPreparedConnection(threadRef.environmentId);
    if (!connection) throw new Error("The environment is disconnected.");
    return mediaChannelUrl(connection.socketUrl, result.value.ticket);
  });
  const getMediaCanvases = useEffectEvent(readMediaCanvases);
  const getMediaViewport = useEffectEvent(() => readMediaViewport(mediaPictureRef.current));

  const capture = useCallback(
    async (reportError = true): Promise<boolean> => {
      const coordinated = await coordinatorRef.current.latestCapture(() =>
        captureRemoteSnapshot({
          environmentId: threadRef.environmentId,
          // Names the frame already on screen, so a page that has not moved is
          // answered without downloading the same JPEG again.
          input: remoteSnapshotRequest(
            { threadId: threadRef.threadId, tabId: PreviewTabId.make(tabId) },
            frameRef.current,
          ),
        }),
      );
      if (coordinated.status === "stale") return false;
      const result = coordinated.value;
      if (result._tag === "Failure") {
        if (reportError) {
          setFrameError(
            commandError(result.cause, "The desktop browser host did not return a rendered frame."),
          );
        }
        return false;
      }
      if (!result.value.loading && pollNeededRef.current) {
        const next = mergeRemoteSnapshot(frameRef.current, result.value);
        setFrame(next);
        // Keep the last canvas visible through capture loss until polling has
        // a valid replacement. A recovered stream claims it again on paint.
        if (next !== null) {
          setStreamPicture(null);
          setMediaPicture(null);
        }
      }
      setFrameError(null);
      return true;
    },
    [captureRemoteSnapshot, threadRef.environmentId, threadRef.threadId, tabId],
  );

  const dispatchInput = useCallback(
    async (action: PreviewRemoteInputAction): Promise<PreviewRemoteInputResult | null> => {
      if (inputBlockedRef.current && action.kind !== "answerDownloadApproval") return null;
      const clickId = action.kind === "click" ? clickFeedback.submit(action.position) : null;
      const coordinated = await coordinatorRef.current.queueInput(() =>
        sendRemoteInput({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, tabId: PreviewTabId.make(tabId), action },
        }),
      );
      if (coordinated.status === "stale") return null;
      const result = coordinated.value;
      if (clickId !== null) clickFeedback.settle(clickId, result._tag === "Success");
      if (result._tag === "Failure") {
        setFrameError(commandError(result.cause, "The desktop browser did not accept the input."));
        return null;
      }
      setFrameError(null);
      // Show the gesture's effect right away instead of waiting for the poll.
      // A streaming viewer needs nothing: the desktop pushes the change.
      if (pollNeededRef.current) await capture(false);
      return result.value;
    },
    [
      capture,
      clickFeedback,
      inputBlockedRef,
      sendRemoteInput,
      threadRef.environmentId,
      threadRef.threadId,
      tabId,
    ],
  );
  const dispatchInputRef = useLatestRef(dispatchInput);

  useEffect(() => {
    coordinatorRef.current.reset();
    setFrame(null);
    setFrameError(null);
    painter.reset();
    heldStreamFrameRef.current = null;
    streamTimesRef.current = { subscribedAt: null, lastPictureAt: null, unavailableAt: null };
    setStreamPicture(null);
    setMediaPicture(null);
    mediaActiveRef.current = false;
    setMediaActive(false);
    setStreamState(null);
  }, [painter, tabId, threadRef.environmentId, threadRef.threadId]);

  // The picture box, so the desktop sends pictures no larger than this screen shows.
  useEffect(() => {
    const element = containerRef.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setPaneSize((held) =>
        held?.width === width && held.height === height ? held : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [containerRef]);

  // Zooming in past 1.5x asks for twice the pixels, once the pinch settles.
  const requestZoom = !zoomPinching && zoomView.zoom >= 1.5 ? 2 : 1;
  const request =
    paneSize === null || paneSize.width === 0 || paneSize.height === 0
      ? null
      : remoteFrameRequestSize({
          boxWidth: paneSize.width,
          boxHeight: paneSize.height,
          devicePixelRatio: typeof window === "undefined" ? 1 : window.devicePixelRatio,
          zoom: requestZoom,
        });
  const requestWidth = request?.maxWidth ?? null;
  const requestHeight = request?.maxHeight ?? null;

  useEffect(() => {
    const { canvas, regionCanvas } = getMediaCanvases();
    if (!mediaSupported || !visible || !pageVisible || canvas === null) return;
    const viewer = createRemotePreviewMedia({
      canvas,
      regionCanvas,
      watch: (handlers) =>
        listenToPreviewMedia(
          registry,
          previewEnvironment.mediaWatch({
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId, tabId: PreviewTabId.make(tabId) },
          }),
          handlers,
        ),
      resolveUrl: resolveMediaUrl,
      viewport: getMediaViewport,
      onPicture: (picture) => {
        mediaActiveRef.current = true;
        setMediaActive(true);
        setMediaPicture((held) =>
          held?.width === picture.width && held.height === picture.height ? held : picture,
        );
        painter.reset();
        reconsiderPolling();
        setFrameError(null);
      },
      onState: setStreamState,
      onFallback: () => {
        // Retain the last video picture until the image feed has a replacement.
        mediaActiveRef.current = false;
        setMediaActive(false);
        reconsiderPolling();
      },
    });
    mediaViewerRef.current = viewer;
    return () => {
      viewer.stop();
      mediaViewerRef.current = null;
      mediaActiveRef.current = false;
      setMediaActive(false);
    };
  }, [
    mediaSupported,
    pageVisible,
    painter,
    reconsiderPolling,
    registry,
    tabId,
    threadRef.environmentId,
    threadRef.threadId,
    visible,
  ]);

  useEffect(() => {
    if (!zoomPinching) mediaViewerRef.current?.updateViewport();
  }, [paneSize?.width, paneSize?.height, zoomPinching, zoomView]);

  useEffect(() => {
    if (
      !streamSupported ||
      mediaActive ||
      !visible ||
      !pageVisible ||
      requestWidth === null ||
      requestHeight === null
    ) {
      return;
    }
    const tabIdValue = PreviewTabId.make(tabId);
    const atom = previewEnvironment.remoteFrames({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        tabId: tabIdValue,
        maxWidth: requestWidth,
        maxHeight: requestHeight,
        patches: true,
        resync: streamGeneration,
      },
    });
    streamTimesRef.current = { subscribedAt: Date.now(), lastPictureAt: null, unavailableAt: null };
    heldStreamFrameRef.current = null;
    painter.reset();
    reconsiderPolling();
    // No picture within the grace period: poll until one arrives.
    const graceTimer = setTimeout(() => {
      reconsiderPolling();
    }, REMOTE_FRAME_STREAM_GRACE_MS + 50);
    let resyncTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = listenToRemoteFrames(registry, atom, {
      onEvents: (events) => {
        if (mediaActiveRef.current) return;
        const batch = planRemoteFrameEvents(heldStreamFrameRef.current, events);
        heldStreamFrameRef.current = batch.held;
        if (batch.state !== null) setStreamState(batch.state);
        if (batch.unavailable !== null) {
          painter.reset();
          streamTimesRef.current.unavailableAt = Date.now();
          reconsiderPolling();
        }
        painter.paint(batch.draws);
        if (batch.resync && resyncTimer === null) {
          // A patch for a picture this viewer does not hold. Subscribe again,
          // once the old subscription is gone, for a fresh keyframe.
          heldStreamFrameRef.current = null;
          resyncTimer = setTimeout(() => setStreamGeneration((value) => value + 1), 100);
        }
      },
      onFailure: () => {
        if (mediaActiveRef.current) return;
        painter.reset();
        streamTimesRef.current.unavailableAt = Date.now();
        reconsiderPolling();
      },
    });
    return () => {
      clearTimeout(graceTimer);
      if (resyncTimer !== null) clearTimeout(resyncTimer);
      unsubscribe();
      painter.reset();
      streamTimesRef.current.subscribedAt = null;
    };
  }, [
    painter,
    mediaActive,
    pageVisible,
    reconsiderPolling,
    registry,
    requestHeight,
    requestWidth,
    streamGeneration,
    streamSupported,
    tabId,
    threadRef.environmentId,
    threadRef.threadId,
    visible,
  ]);

  useEffect(() => {
    reconsiderPolling();
  }, [reconsiderPolling]);

  useEffect(
    () => () => {
      coordinatorRef.current.reset();
    },
    [],
  );

  useEffect(() => {
    if (!visible || !pageVisible || !pollNeeded) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      await capture();
      if (active) timer = setTimeout(() => void tick(), frameIntervalRef.current);
    };
    void tick();
    return () => {
      active = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [capture, pageVisible, pollNeeded, visible]);

  return {
    frame,
    frameError,
    mediaSupported,
    streamSupported,
    mediaPicture,
    streamPicture,
    paneSize,
    view,
    viewRef,
    painterAttach: painter.attach,
    capture,
    dispatchInput,
    dispatchInputRef,
  };
}
