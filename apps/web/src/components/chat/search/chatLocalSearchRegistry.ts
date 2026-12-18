import { type ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { resolveShortcutCommand } from "../../../keybindings";
import { isPreviewFocused } from "../../../lib/previewFocus";
import { isTerminalFocused } from "../../../lib/terminalFocus";
import { isMacPlatform } from "../../../lib/utils";

export interface ChatLocalSearchTarget {
  readonly id: string;
  readonly embeddedSideChat: boolean;
  readonly getPaneElement: () => HTMLElement | null;
  readonly getRootElement: () => HTMLElement | null;
  readonly isAvailable: () => boolean;
  readonly isOpen: () => boolean;
  readonly openFind: (initialQuery?: string) => void;
  readonly stepMatch: (delta: 1 | -1) => void;
}

const registeredTargets = new Map<string, ChatLocalSearchTarget>();
const availabilityListeners = new Set<() => void>();
let lastPointer: { x: number; y: number } | null = null;
let pointerTrackingInstalled = false;

export function notifyChatLocalSearchAvailabilityChanged(): void {
  for (const listener of availabilityListeners) {
    listener();
  }
}

export function subscribeChatLocalSearchAvailability(listener: () => void): () => void {
  availabilityListeners.add(listener);
  return () => {
    availabilityListeners.delete(listener);
  };
}

/** Returns true when at least one mounted chat pane is currently searchable. */
export function hasAvailableChatLocalSearchTarget(): boolean {
  return availableTargets().length > 0;
}

/** Reactive hook indicating whether any mounted chat pane can open local find. */
export function useHasAvailableChatLocalSearchTarget(): boolean {
  return useSyncExternalStore(
    subscribeChatLocalSearchAvailability,
    hasAvailableChatLocalSearchTarget,
    () => false,
  );
}

function handlePointerTrack(event: PointerEvent) {
  lastPointer = { x: event.clientX, y: event.clientY };
}

function handlePointerLeaveWindow() {
  lastPointer = null;
}

function syncPointerTracking() {
  if (typeof window === "undefined") return;
  if (registeredTargets.size > 0 && !pointerTrackingInstalled) {
    window.addEventListener("pointermove", handlePointerTrack, { passive: true });
    window.addEventListener("pointerdown", handlePointerTrack, { passive: true });
    document.addEventListener("mouseleave", handlePointerLeaveWindow);
    pointerTrackingInstalled = true;
  } else if (registeredTargets.size === 0 && pointerTrackingInstalled) {
    window.removeEventListener("pointermove", handlePointerTrack);
    window.removeEventListener("pointerdown", handlePointerTrack);
    document.removeEventListener("mouseleave", handlePointerLeaveWindow);
    pointerTrackingInstalled = false;
    lastPointer = null;
  }
}

export function registerChatLocalSearchTarget(target: ChatLocalSearchTarget): () => void {
  registeredTargets.set(target.id, target);
  syncPointerTracking();
  notifyChatLocalSearchAvailabilityChanged();
  return () => {
    if (registeredTargets.get(target.id) === target) {
      registeredTargets.delete(target.id);
    }
    syncPointerTracking();
    notifyChatLocalSearchAvailabilityChanged();
  };
}

/** Test-only helper to set the simulated pointer position. */
export function setChatLocalSearchPointerForTest(point: { x: number; y: number } | null): void {
  lastPointer = point;
}

const OCCLUDING_SURFACE_SELECTOR =
  '[role="dialog"], [aria-modal="true"], [data-command-palette="true"], [data-file-preview-panel], [data-file-find-replace-bar], .thread-terminal-drawer, .xterm';

const RIGHT_PANEL_CONTAINER_SELECTOR = "[data-right-panel-host], [data-preview-panel-mode]";

function isOccludingNonChatSurface(element: Element): boolean {
  return (
    element.matches(OCCLUDING_SURFACE_SELECTOR) ||
    element.closest(OCCLUDING_SURFACE_SELECTOR) !== null
  );
}

function isNativeEditableElement(element: Element): boolean {
  const tag = element.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return element instanceof HTMLElement && element.isContentEditable;
}

function isInsideNonChatRightPanel(
  element: Element,
  targets: ReadonlyArray<ChatLocalSearchTarget>,
): boolean {
  const rightHost = element.closest(RIGHT_PANEL_CONTAINER_SELECTOR);
  if (!rightHost) return false;
  const owning = findTargetOwningElement(element, targets);
  return owning === null || !owning.embeddedSideChat;
}

function availableTargets(): ChatLocalSearchTarget[] {
  const result: ChatLocalSearchTarget[] = [];
  for (const target of registeredTargets.values()) {
    if (!target.isAvailable()) continue;
    const pane = target.getPaneElement();
    if (!pane || !pane.isConnected) continue;
    result.push(target);
  }
  // Prefer embedded side chats before outer main chats when checking containment.
  result.sort((a, b) => Number(b.embeddedSideChat) - Number(a.embeddedSideChat));
  return result;
}

function findTargetOwningElement(
  element: Element | null,
  targets: ReadonlyArray<ChatLocalSearchTarget>,
): ChatLocalSearchTarget | null {
  if (!element) return null;
  // First check direct containment inside a chat main pane (strictly disjoint across panes).
  for (const target of targets) {
    const pane = target.getPaneElement();
    if (pane && pane.contains(element)) return target;
  }
  // Fall back to chat root (e.g. pointer or focus in the chat header) while excluding sibling right panel.
  for (const target of targets) {
    const root = target.getRootElement();
    if (!root || !root.contains(element)) continue;
    // Ignore elements inside a nested embedded side chat or sibling right panel when checking outer root.
    if (!target.embeddedSideChat) {
      const nearestSideChat = element.closest('[data-embedded-side-chat="true"]');
      if (nearestSideChat && root.contains(nearestSideChat)) continue;
      const inRightPanel = element.closest(RIGHT_PANEL_CONTAINER_SELECTOR);
      if (inRightPanel && root.contains(inRightPanel)) continue;
    }
    return target;
  }
  return null;
}

/**
 * Resolves which chat pane should handle local search (`Cmd+F` / `Ctrl+F`):
 * 1. The chat pane currently under the mouse pointer (when not occluded by a modal,
 *    file preview panel, or terminal).
 * 2. The chat pane containing `document.activeElement`.
 * 3. Fallback to the primary visible chat pane when `allowFallback` is true and
 *    focus isn't inside another find-owning surface.
 */
export function resolveChatLocalSearchTarget(options?: {
  readonly allowFallback?: boolean;
  readonly requireOpen?: boolean;
  readonly ignorePointerBlocking?: boolean;
}): {
  readonly target: ChatLocalSearchTarget;
  readonly reason: "hover" | "focus" | "fallback";
} | null {
  if (typeof document === "undefined") return null;
  const targets = availableTargets().filter((target) => !options?.requireOpen || target.isOpen());
  if (targets.length === 0) return null;

  const activeElement = document.activeElement instanceof Element ? document.activeElement : null;

  // 1. Pointer hover target (using geometric hit-testing to respect z-index & overlays).
  if (lastPointer !== null && typeof document.elementsFromPoint === "function") {
    const stack = document.elementsFromPoint(lastPointer.x, lastPointer.y);
    for (const el of stack) {
      if (isOccludingNonChatSurface(el)) {
        if (
          options?.ignorePointerBlocking ||
          (options?.requireOpen && activeElement?.closest("[data-chat-local-search-bar]"))
        ) {
          break;
        }
        return null;
      }
      const hovered = findTargetOwningElement(el, targets);
      if (hovered !== null) {
        return { target: hovered, reason: "hover" };
      }
      // Do not walk past an open non-chat right panel (Diff, Preview, Plan, Artifacts, Terminal)
      // or an unavailable embedded side chat onto the outer main chat root behind/around it.
      if (
        el.closest(RIGHT_PANEL_CONTAINER_SELECTOR) !== null ||
        el.closest('[data-embedded-side-chat="true"]') !== null
      ) {
        if (
          options?.ignorePointerBlocking ||
          (options?.requireOpen && activeElement?.closest("[data-chat-local-search-bar]"))
        ) {
          break;
        }
        return null;
      }
    }
  }

  // 2. Focused chat pane.
  if (activeElement && !isOccludingNonChatSurface(activeElement)) {
    const focused = findTargetOwningElement(activeElement, targets);
    if (focused !== null) {
      return { target: focused, reason: "focus" };
    }
  }

  // 3. Fallback when focus is outside overlays/terminals/file previews/right panels
  //    (or when explicitly invoked from Command Palette / menu).
  if (options?.allowFallback !== false) {
    if (!options?.ignorePointerBlocking) {
      if (
        activeElement &&
        (isOccludingNonChatSurface(activeElement) ||
          isInsideNonChatRightPanel(activeElement, targets) ||
          isNativeEditableElement(activeElement))
      ) {
        return null;
      }
      if (isTerminalFocused() || isPreviewFocused()) {
        return null;
      }
    }
    const primary = targets.find((target) => !target.embeddedSideChat) ?? targets[0] ?? null;
    if (primary !== null) {
      return { target: primary, reason: "fallback" };
    }
  }

  return null;
}

/** Reads a short single-line selection inside `pane` to seed VS Code–style Cmd+F. */
export function readSelectedQueryInPane(pane: HTMLElement | null): string | undefined {
  if (!pane || typeof window === "undefined") return undefined;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
  const anchorNode = selection.anchorNode;
  if (!anchorNode || !pane.contains(anchorNode)) return undefined;
  const anchorEl = anchorNode instanceof Element ? anchorNode : anchorNode.parentElement;
  if (anchorEl?.closest("[data-chat-local-search-bar]")) return undefined;
  const raw = selection.toString().trim();
  if (raw.length === 0 || raw.length > 120 || raw.includes("\n")) return undefined;
  return raw;
}

/** Opens local chat search on the hovered, focused, or primary chat pane. */
export function openActiveChatLocalSearch(): boolean {
  const resolved = resolveChatLocalSearchTarget({
    allowFallback: true,
    ignorePointerBlocking: true,
  });
  if (!resolved) return false;
  const selected = readSelectedQueryInPane(resolved.target.getPaneElement());
  resolved.target.openFind(selected);
  return true;
}

/**
 * Capture-phase shortcut handler that intercepts `chat.find` (`Cmd+F` / `Ctrl+F`)
 * when the mouse pointer is directly over a chat pane (even if focus sits in
 * another panel such as a side file preview or sibling chat).
 */
export function handleChatLocalSearchCaptureKeyDown(
  event: KeyboardEvent,
  keybindings: ResolvedKeybindingsConfig,
): boolean {
  if (event.defaultPrevented || event.isComposing) return false;
  const hovered = resolveChatLocalSearchTarget({ allowFallback: false });
  if (hovered?.reason !== "hover") return false;

  const command = resolveShortcutCommand(event, keybindings, {
    context: {
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
    },
  });
  if (command !== "chat.find") return false;

  event.preventDefault();
  event.stopPropagation();
  const selected = readSelectedQueryInPane(hovered.target.getPaneElement());
  hovered.target.openFind(selected);
  return true;
}

/**
 * Bubble-phase shortcut handler for `chat.find` (`Cmd+F` / `Ctrl+F`) and
 * `Cmd+G` / `Cmd+Shift+G` navigation when focus is inside a chat or neutral
 * app chrome (yielding to FilePreviewPanel, Terminal, Preview, and modals).
 */
export function handleChatLocalSearchKeyDown(
  event: KeyboardEvent,
  keybindings: ResolvedKeybindingsConfig,
): boolean {
  if (event.defaultPrevented || event.isComposing) return false;

  const macPlatform = isMacPlatform(typeof navigator !== "undefined" ? navigator.platform : "");
  const hasPlatformMod = macPlatform
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  const isFindNextShortcut =
    hasPlatformMod && !event.altKey && (event.key.toLowerCase() === "g" || event.code === "KeyG");

  if (isFindNextShortcut) {
    const activeElement = document.activeElement instanceof Element ? document.activeElement : null;
    const targets = availableTargets();
    if (
      activeElement &&
      (isOccludingNonChatSurface(activeElement) ||
        isInsideNonChatRightPanel(activeElement, targets) ||
        (isNativeEditableElement(activeElement) &&
          findTargetOwningElement(activeElement, targets) === null))
    ) {
      return false;
    }
    const resolved = resolveChatLocalSearchTarget({ allowFallback: true, requireOpen: true });
    if (!resolved) return false;
    event.preventDefault();
    event.stopPropagation();
    resolved.target.stepMatch(event.shiftKey ? -1 : 1);
    return true;
  }

  const activeElement = document.activeElement instanceof Element ? document.activeElement : null;
  const inEmbeddedSideChat = Boolean(activeElement?.closest('[data-embedded-side-chat="true"]'));

  const command = resolveShortcutCommand(event, keybindings, {
    context: {
      terminalFocus: isTerminalFocused(),
      terminalOpen: false,
      previewFocus: !inEmbeddedSideChat && isPreviewFocused(),
      previewOpen: false,
    },
  });
  if (command !== "chat.find") return false;

  const resolved = resolveChatLocalSearchTarget({ allowFallback: true });
  if (!resolved) return false;

  event.preventDefault();
  event.stopPropagation();
  const selected = readSelectedQueryInPane(resolved.target.getPaneElement());
  resolved.target.openFind(selected);
  return true;
}
