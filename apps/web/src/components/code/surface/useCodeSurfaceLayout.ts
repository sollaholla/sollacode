import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { isMacPlatform } from "~/lib/utils";

import { resolveCodeSurfaceLayoutMode, type CodeSurfaceLayoutMode } from "../codeLayoutMode";
import { type CodeMobileDrawerTab, useMobileCodeViewportState } from "../CodeMobileChrome";
import type { CodeQuickOpenMode } from "../CodeQuickOpenDialog";

export interface CodeSurfaceViewportLayout {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly layoutMode: CodeSurfaceLayoutMode;
  readonly isMobilePortrait: boolean;
  readonly isNarrowViewport: boolean;
  readonly keyboardInset: number;
  readonly hasTouchKeyboardFocus: boolean;
  readonly mobileDrawerTab: CodeMobileDrawerTab | null;
  readonly setMobileDrawerTab: Dispatch<SetStateAction<CodeMobileDrawerTab | null>>;
}

export function useCodeSurfaceViewportLayout(): CodeSurfaceViewportLayout {
  const containerRef = useRef<HTMLDivElement>(null);
  const isNarrowViewport = useMediaQuery("(max-width: 639px)");
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const layoutMode = resolveCodeSurfaceLayoutMode({
    isNarrowViewport,
    containerWidth,
  });
  const isMobilePortrait = layoutMode === "mobile-portrait";
  const { keyboardInset, hasTouchKeyboardFocus } = useMobileCodeViewportState(
    isMobilePortrait,
    containerRef,
  );
  const [mobileDrawerTab, setMobileDrawerTab] = useState<CodeMobileDrawerTab | null>(null);

  // Close mobile-only overlay drawer if the user widens back into desktop IDE mode.
  useEffect(() => {
    if (!isMobilePortrait) {
      setMobileDrawerTab(null);
    }
  }, [isMobilePortrait]);

  useEffect(() => {
    const root = containerRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextWidth = Math.round(entry.contentRect.width);
      if (nextWidth > 0) {
        setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      }
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  return {
    containerRef,
    layoutMode,
    isMobilePortrait,
    isNarrowViewport,
    keyboardInset,
    hasTouchKeyboardFocus,
    mobileDrawerTab,
    setMobileDrawerTab,
  };
}

export interface UseCodeSurfaceKeyboardAndResizeOptions {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly threadRef: ScopedThreadRef;
  readonly isMobilePortrait: boolean;
  readonly sidebarOpen: boolean;
  readonly bottomPanelOpen: boolean;
  readonly bottomPanelHeight: number;
  readonly handleSaveNow: () => void;
  readonly setQuickOpenMode: Dispatch<SetStateAction<CodeQuickOpenMode | null>>;
  readonly setMobileDrawerTab: Dispatch<SetStateAction<CodeMobileDrawerTab | null>>;
  readonly setSidebarOpenAction: (threadRef: ScopedThreadRef, open: boolean) => void;
  readonly setBottomPanelOpenAction: (threadRef: ScopedThreadRef, open: boolean) => void;
  readonly setBottomPanelHeightAction: (threadRef: ScopedThreadRef, height: number) => void;
}

export function useCodeSurfaceKeyboardAndResize({
  containerRef,
  threadRef,
  isMobilePortrait,
  sidebarOpen,
  bottomPanelOpen,
  bottomPanelHeight,
  handleSaveNow,
  setQuickOpenMode,
  setMobileDrawerTab,
  setSidebarOpenAction,
  setBottomPanelOpenAction,
  setBottomPanelHeightAction,
}: UseCodeSurfaceKeyboardAndResizeOptions) {
  const bottomResizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => bottomResizeCleanupRef.current?.(), []);

  const startBottomPanelResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    bottomResizeCleanupRef.current?.();
    const startY = event.clientY;
    const startHeight = bottomPanelHeight;
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";

    const onMove = (moveEvent: PointerEvent) => {
      setBottomPanelHeightAction(threadRef, startHeight + (startY - moveEvent.clientY));
    };
    const cleanup = () => {
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      if (bottomResizeCleanupRef.current === cleanup) {
        bottomResizeCleanupRef.current = null;
      }
    };
    bottomResizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  // Global keyboard shortcuts scoped to when focus is inside the Code IDE surface
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const isMac = isMacPlatform(typeof navigator === "undefined" ? "" : navigator.platform);
    const handleKeyDown = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === "s" && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        handleSaveNow();
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key === "g") {
        event.preventDefault();
        event.stopPropagation();
        setQuickOpenMode("line");
        return;
      }
      if (mod && key === "p" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        setQuickOpenMode("files");
        return;
      }
      if (mod && event.shiftKey && key === "o") {
        event.preventDefault();
        event.stopPropagation();
        setQuickOpenMode("symbols");
        return;
      }
      if (mod && key === "b" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (isMobilePortrait) {
          setMobileDrawerTab((curr) => (curr === "files" ? null : "files"));
        } else {
          setSidebarOpenAction(threadRef, !sidebarOpen);
        }
        return;
      }
      if (mod && key === "j" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (isMobilePortrait) {
          setMobileDrawerTab((curr) => (curr === "problems" ? null : "problems"));
        } else {
          setBottomPanelOpenAction(threadRef, !bottomPanelOpen);
        }
      }
    };
    root.addEventListener("keydown", handleKeyDown);
    return () => root.removeEventListener("keydown", handleKeyDown);
  }, [
    bottomPanelOpen,
    containerRef,
    handleSaveNow,
    isMobilePortrait,
    setBottomPanelOpenAction,
    setMobileDrawerTab,
    setQuickOpenMode,
    setSidebarOpenAction,
    sidebarOpen,
    threadRef,
  ]);

  return { startBottomPanelResize };
}
