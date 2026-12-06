import type {
  PreviewAgentControl,
  PreviewContextMenuTarget,
  PreviewRemoteFramePageState,
  PreviewRemoteInputAction,
  PreviewRemoteInputResult,
  PreviewRemoteSnapshotResult,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  containedFrameRect,
  type FramePoint,
  type FrameSize,
} from "@t3tools/shared/remoteFrameGestures";
import * as Cause from "effect/Cause";
import type { ReactNode } from "react";

import type { TouchPoint } from "../../remoteControl/touchActionMenu";

/** How often the viewer polls for a snapshot when it cannot stream (older servers and desktops). */
export const LIVE_FRAME_INTERVAL_MS = 2_500;
/** Faster while an agent drives the tab, so its cursor visibly moves with it. */
export const AGENT_FRAME_INTERVAL_MS = 1_000;
export const WHEEL_FLUSH_MS = 140;
/** Longest paste forwarded in one go; the keyboard queue sends it in type-sized runs. */
export const PASTE_MAX_CHARS = 20_000;

/** Keys forwarded from a physical keyboard while the frame is focused. */
export const FORWARDED_PRESS_KEYS = new Set([
  "Enter",
  "Backspace",
  "Tab",
  "Escape",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

export interface ActiveGesture {
  readonly pointerId: number;
  readonly pointerType: string;
  /** Viewport-absolute origin of the letterboxed content rect. */
  readonly origin: FramePoint;
  readonly contentSize: FrameSize;
  readonly startedAt: number;
  readonly start: FramePoint;
  end: FramePoint;
  maxDistancePx: number;
  firstMovedAt: number | null;
}

/** What the viewer shows around the picture, from whichever feed drew it. */
export interface RemoteFrameView {
  readonly width: number;
  readonly height: number;
  readonly title: string;
  readonly url: string;
  readonly agentPointer: PreviewRemoteSnapshotResult["agentPointer"];
  readonly pendingDownloadApprovals: PreviewRemoteSnapshotResult["pendingDownloadApprovals"];
  readonly savedLogins: PreviewRemoteSnapshotResult["savedLogins"];
}

export interface RemoteBrowserContextMenuState {
  readonly target: PreviewContextMenuTarget;
  readonly at: TouchPoint;
}

export type RemoteBrowserDispatchInput = (
  action: PreviewRemoteInputAction,
) => Promise<PreviewRemoteInputResult | null>;

export interface RemoteBrowserFrameProps {
  readonly threadRef: ScopedThreadRef;
  readonly tabId: string;
  readonly visible: boolean;
  /** Who the rendering desktop reports is driving this tab. */
  readonly agentControl: PreviewAgentControl;
  /**
   * An agent controls the tab: the caller covers the frame, and this stops
   * the keyboard paths a cover cannot (a focused frame, an open keyboard).
   */
  readonly inputBlocked?: boolean;
  /**
   * Drawn over the page picture, inside its area: what sits at the bottom of
   * the page stays clear of the control strip below it.
   */
  readonly pageOverlay?: ReactNode;
  /** In-flow ownership controls while the renderer has no page picture. */
  readonly unavailableControls?: ReactNode;
  readonly className?: string;
  /** Opens a URL in a new tab of the desktop browser; the page menu's "in new tab" items. */
  readonly onOpenInNewTab?: (url: string) => void;
}

export function commandError(cause: Cause.Cause<unknown>, fallback: string): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback;
}

/** Letterbox the canvas exactly like the fallback image, preserving input geometry. */
export function canvasBox(pane: FrameSize | null, picture: FrameSize | null) {
  if (pane === null || picture === null) return undefined;
  return containedFrameRect(pane, picture) ?? undefined;
}

/** Resolves the active picture metadata; pushed feeds win over polled snapshots. */
export function resolveRemoteFrameView(input: {
  readonly mediaPicture: FrameSize | null;
  readonly streamPicture: FrameSize | null;
  readonly streamState: PreviewRemoteFramePageState | null;
  readonly frame: PreviewRemoteSnapshotResult | null;
}): RemoteFrameView | null {
  const { mediaPicture, streamPicture, streamState, frame } = input;
  if (mediaPicture !== null) {
    return {
      width: mediaPicture.width,
      height: mediaPicture.height,
      title: streamState?.title ?? frame?.title ?? "",
      url: streamState?.url ?? frame?.url ?? "",
      agentPointer: streamState?.agentPointer,
      pendingDownloadApprovals: streamState?.pendingDownloadApprovals,
      savedLogins: streamState?.savedLogins,
    };
  }
  if (streamPicture !== null) {
    return {
      width: streamPicture.width,
      height: streamPicture.height,
      title: streamState?.title ?? frame?.title ?? "",
      url: streamState?.url ?? frame?.url ?? "",
      agentPointer: streamState?.agentPointer,
      pendingDownloadApprovals: streamState?.pendingDownloadApprovals,
      savedLogins: streamState?.savedLogins,
    };
  }
  if (frame !== null) {
    return {
      width: frame.screenshot.width,
      height: frame.screenshot.height,
      title: frame.title,
      url: frame.url,
      agentPointer: frame.agentPointer,
      pendingDownloadApprovals: frame.pendingDownloadApprovals,
      savedLogins: frame.savedLogins,
    };
  }
  return null;
}
