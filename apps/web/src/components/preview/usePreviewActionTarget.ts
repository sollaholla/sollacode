"use client";

import { useCallback, useEffect, useState, type RefObject } from "react";

import { subscribePreviewAction, type PreviewAction } from "./previewActionBus";

const mountedVisiblePreviewRoots = new Map<string, HTMLElement | null>();
let lastInteractedPreviewInstanceId: string | null = null;
let previewInstanceSeq = 0;

/**
 * Registers a visible preview pane for multi-pane shortcut arbitration and
 * delivers `previewActionBus` commands only to the active/focused pane.
 */
export function usePreviewActionTarget({
  visible,
  rootRef,
  runtimeTabId,
  isPrimaryActionTarget,
  onAction,
}: {
  readonly visible: boolean;
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly runtimeTabId: string | null;
  readonly isPrimaryActionTarget: boolean;
  readonly onAction: (action: PreviewAction) => void;
}) {
  const [instanceId] = useState(() => `preview-view:${++previewInstanceSeq}`);

  const markInteracted = useCallback(() => {
    lastInteractedPreviewInstanceId = instanceId;
  }, [instanceId]);

  useEffect(() => {
    if (!visible) return;
    mountedVisiblePreviewRoots.set(instanceId, rootRef.current);
    return () => {
      mountedVisiblePreviewRoots.delete(instanceId);
      if (lastInteractedPreviewInstanceId === instanceId) {
        lastInteractedPreviewInstanceId = null;
      }
    };
  }, [instanceId, rootRef, visible]);

  // Subscribe only while visible; `toggle-panel` is owned by ChatView's
  // URL-aware handler regardless of whether the panel is currently mounted.
  useEffect(() => {
    if (!visible) return;
    return subscribePreviewAction((action) => {
      let isTarget = true;
      if (mountedVisiblePreviewRoots.size > 1) {
        const activeElement = typeof document !== "undefined" ? document.activeElement : null;
        const focusedWebviewTabId =
          activeElement instanceof Element
            ? (activeElement.closest("[data-preview-tab]")?.getAttribute("data-preview-tab") ??
              null)
            : null;
        if (focusedWebviewTabId !== null) {
          isTarget = runtimeTabId === focusedWebviewTabId;
        } else {
          let focusedInstanceId: string | null = null;
          if (activeElement !== null) {
            for (const [candidateId, candidateRoot] of mountedVisiblePreviewRoots) {
              if (candidateRoot?.contains(activeElement)) {
                focusedInstanceId = candidateId;
                break;
              }
            }
          }
          if (focusedInstanceId !== null) {
            isTarget = focusedInstanceId === instanceId;
          } else if (
            lastInteractedPreviewInstanceId !== null &&
            mountedVisiblePreviewRoots.has(lastInteractedPreviewInstanceId)
          ) {
            isTarget = lastInteractedPreviewInstanceId === instanceId;
          } else {
            isTarget = isPrimaryActionTarget;
          }
        }
      }
      if (!isTarget) return;
      onAction(action);
    });
  }, [instanceId, isPrimaryActionTarget, onAction, runtimeTabId, visible]);

  return { markInteracted };
}
