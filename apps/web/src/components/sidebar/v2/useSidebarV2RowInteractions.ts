import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { useOnScreenKeyboard } from "../../../hooks/useOnScreenKeyboard";
import {
  useScrollResilientRowPress,
  type RowPressActivationEvent,
} from "../../../hooks/useScrollResilientRowPress";
import { useTouchLongPress } from "../../../hooks/useTouchLongPress";
import { useOpenPrLink } from "../../../lib/openPullRequestLink";
import type { SidebarThreadSummary } from "../../../types";
import { cn } from "~/lib/utils";
import type { SnoozePreset } from "../../Sidebar.snooze";
import {
  swipeActionForDirection,
  type SidebarSwipeAction,
  type SidebarSwipeDirection,
} from "../../sidebarRowSwipe";
import { useSidebarRowSwipe } from "../../useSidebarRowSwipe";

export interface UseSidebarV2RowInteractionsInput {
  readonly thread: SidebarThreadSummary;
  readonly threadRef: ScopedThreadRef;
  readonly variantAction: "settle" | "unsettle" | "unsnooze";
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly hasCompletedCheckmark: boolean;
  readonly prUrl: string | undefined;
  readonly isRenaming: boolean;
  readonly renamingTitle: string;
  readonly onThreadClick: (event: RowPressActivationEvent, threadRef: ScopedThreadRef) => void;
  readonly onThreadActivate: (threadRef: ScopedThreadRef) => void;
  readonly onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  readonly onCommitRename: (
    threadRef: ScopedThreadRef,
    title: string,
    originalTitle: string,
  ) => void;
  readonly onCancelRename: () => void;
  readonly onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    hasCompletedCheckmark: boolean,
  ) => void;
  readonly onSettle: (threadRef: ScopedThreadRef) => void;
  readonly onUnsettle: (threadRef: ScopedThreadRef) => void;
  readonly onSnooze: (threadRef: ScopedThreadRef, preset: SnoozePreset) => void;
  readonly onUnsnooze: (threadRef: ScopedThreadRef) => void;
}

export function useSidebarV2RowInteractions(input: UseSidebarV2RowInteractionsInput) {
  const {
    hasCompletedCheckmark,
    isRenaming,
    onCancelRename,
    onCommitRename,
    onContextMenu,
    onSettle,
    onSnooze,
    onStartRename,
    onThreadActivate,
    onThreadClick,
    onUnsettle,
    onUnsnooze,
    prUrl,
    renamingTitle,
    settlementSupported,
    snoozeSupported,
    thread,
    threadRef,
    variantAction,
  } = input;

  const openPrLink = useOpenPrLink();

  const handleClick = useCallback(
    (event: RowPressActivationEvent) => {
      onThreadClick(event, threadRef);
    },
    [onThreadClick, threadRef],
  );
  const openContextMenuAt = useCallback(
    (position: { x: number; y: number }) => {
      onContextMenu(threadRef, position, hasCompletedCheckmark);
    },
    [hasCompletedCheckmark, onContextMenu, threadRef],
  );
  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      if (event.target !== event.currentTarget) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onThreadActivate(threadRef);
    },
    [onThreadActivate, threadRef],
  );
  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent) => {
      if (isRenaming || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      if (
        (event.target as HTMLElement).closest(
          "button:not([data-sidebar-row-trigger]), a:not([data-sidebar-row-trigger]), input",
        )
      ) {
        return;
      }
      event.preventDefault();
      onStartRename(threadRef, thread.title);
    },
    [isRenaming, onStartRename, thread.title, threadRef],
  );
  const renameCommittedRef = useRef(false);
  useEffect(() => {
    if (isRenaming) renameCommittedRef.current = false;
  }, [isRenaming]);
  const handleRenameKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        renameCommittedRef.current = true;
        onCommitRename(threadRef, renamingTitle, thread.title);
      } else if (event.key === "Escape") {
        event.preventDefault();
        renameCommittedRef.current = true;
        onCancelRename();
      }
    },
    [onCancelRename, onCommitRename, renamingTitle, thread.title, threadRef],
  );
  const handleRenameBlur = useCallback(() => {
    if (!renameCommittedRef.current) {
      onCommitRename(threadRef, renamingTitle, thread.title);
    }
  }, [onCommitRename, renamingTitle, thread.title, threadRef]);
  const handleSettleClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onSettle(threadRef);
    },
    [onSettle, threadRef],
  );
  const handleUnsettleClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onUnsettle(threadRef);
    },
    [onUnsettle, threadRef],
  );
  const handleUnsnoozeClick = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onUnsnooze(threadRef);
    },
    [onUnsnooze, threadRef],
  );
  const handleSnoozePreset = useCallback(
    (preset: SnoozePreset) => {
      onSnooze(threadRef, preset);
    },
    [onSnooze, threadRef],
  );

  // While the snooze popover is open the pointer leaves the row, which
  // would fade the hover actions out from under the open menu; pin them.
  const [snoozeMenuOpenRaw, setSnoozeMenuOpen] = useState(false);
  // Snooze is offered only where it can succeed: capability-gated and never
  // on blocked-on-you work or queued turns (the server rejects both).
  const showSnoozeButton = snoozeSupported && canSnooze(thread, { now: new Date().toISOString() });
  // If the thread becomes blocked while the popover is open, the button
  // unmounts without firing onOpenChange(false). Deriving the flag keeps a
  // stale true from permanently hiding the status label / pinning the
  // hover actions, and the effect clears the raw state so the popover
  // doesn't resurrect if the button later remounts.
  const snoozeMenuOpen = snoozeMenuOpenRaw && showSnoozeButton;
  useEffect(() => {
    if (!showSnoozeButton) setSnoozeMenuOpen(false);
  }, [showSnoozeButton]);
  const handlePrClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (prUrl) openPrLink(event, prUrl);
    },
    [openPrLink, prUrl],
  );

  // Slide-to-act replaces the hover-revealed row buttons where there is no
  // hover to reveal them with. The buttons stay for pointer devices, where
  // they are precise and already discoverable.
  const swipeEnabled = useOnScreenKeyboard();
  const swipeCapabilities = useMemo(
    () => ({
      variantAction,
      settlementSupported,
      snoozeSupported,
      canSnoozeNow: showSnoozeButton,
    }),
    [settlementSupported, showSnoozeButton, snoozeSupported, variantAction],
  );
  const handleSwipeCommit = useCallback(
    (action: SidebarSwipeAction) => {
      if (action === "settle") onSettle(threadRef);
      else if (action === "unsettle") onUnsettle(threadRef);
      else if (action === "unsnooze") onUnsnooze(threadRef);
      // Snoozing needs a duration. Committing a fixed one would quietly drop
      // the four presets, and on touch there is no other route to them now the
      // button is gone, so the swipe opens the same menu the button did.
      else setSnoozeMenuOpen(true);
    },
    [onSettle, onUnsettle, onUnsnooze, threadRef],
  );
  const resolveSwipeAction = useCallback(
    (direction: SidebarSwipeDirection) => swipeActionForDirection(direction, swipeCapabilities),
    [swipeCapabilities],
  );
  const swipe = useSidebarRowSwipe<SidebarSwipeAction>({
    enabled: swipeEnabled,
    resolveAction: resolveSwipeAction,
    onCommit: handleSwipeCommit,
  });
  const { consumeSuppressedClick } = swipe;
  const scrollResilientPress = useScrollResilientRowPress({
    disabled: isRenaming,
    shouldSuppressFallback: () => consumeSuppressedClick(),
    onFallbackActivate: handleClick,
  });
  const longPress = useTouchLongPress((point) => {
    swipe.cancel();
    scrollResilientPress.cancel();
    openContextMenuAt(point);
  });
  const handleContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      scrollResilientPress.cancel();
      if (longPress.claimContextMenu()) return;
      openContextMenuAt({ x: event.clientX, y: event.clientY });
    },
    [longPress, openContextMenuAt, scrollResilientPress],
  );
  const handleRowPointerDown = useCallback(
    (event: ReactPointerEvent) => {
      swipe.handlers.onPointerDown(event);
      if (
        isRenaming ||
        (event.target instanceof Element && event.target.closest("input, textarea"))
      ) {
        return;
      }
      scrollResilientPress.onPointerDown(event);
      longPress.onPointerDown(event);
    },
    [isRenaming, longPress, scrollResilientPress, swipe.handlers],
  );
  const handleRowPointerMove = useCallback(
    (event: ReactPointerEvent) => {
      longPress.onPointerMove(event);
      swipe.handlers.onPointerMove(event);
    },
    [longPress, swipe.handlers],
  );
  const handleRowPointerUp = useCallback(
    (event: ReactPointerEvent) => {
      longPress.onPointerUp();
      swipe.handlers.onPointerUp(event);
    },
    [longPress, swipe.handlers],
  );
  const handleRowPointerCancel = useCallback(
    (event: ReactPointerEvent) => {
      longPress.onPointerCancel();
      swipe.handlers.onPointerCancel(event);
    },
    [longPress, swipe.handlers],
  );
  const handleRowClick = useCallback(
    (event: ReactMouseEvent) => {
      if (event.button !== 0 || event.altKey) {
        return;
      }
      if (scrollResilientPress.consumeNativeClick(event)) {
        event.preventDefault();
        return;
      }
      // A row that slid must not also open the thread it slid.
      if (consumeSuppressedClick()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      handleClick(event);
    },
    [consumeSuppressedClick, handleClick, scrollResilientPress],
  );
  const swipeStyle =
    swipe.state.offset === 0
      ? undefined
      : {
          transform: `translateX(${swipe.state.offset}px)`,
        };
  const swipeRowClassName = swipeEnabled
    ? cn(
        // Vertical scrolling stays the browser's; only the horizontal axis is
        // ours to claim.
        "touch-pan-y",
        // Springs back when released, but follows the finger exactly while it
        // is down — a transition mid-drag reads as lag.
        !swipe.state.dragging && "transition-transform duration-200",
      )
    : undefined;

  return {
    handleKeyDown,
    handleDoubleClick,
    handleRenameKeyDown,
    handleRenameBlur,
    handleSettleClick,
    handleUnsettleClick,
    handleUnsnoozeClick,
    handleSnoozePreset,
    snoozeMenuOpen,
    setSnoozeMenuOpen,
    showSnoozeButton,
    handlePrClick,
    swipeEnabled,
    swipeState: swipe.state,
    onClickCapture: longPress.onClickCapture,
    handleContextMenu,
    handleRowPointerDown,
    handleRowPointerMove,
    handleRowPointerUp,
    handleRowPointerCancel,
    handleRowClick,
    swipeStyle,
    swipeRowClassName,
  };
}
