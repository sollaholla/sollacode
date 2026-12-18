import { ArrowLeftRight, Columns2, Rows2, X } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  clampRightPanelSplitRatio,
  DEFAULT_RIGHT_PANEL_SPLIT_RATIO,
  MAX_RIGHT_PANEL_SPLIT_RATIO,
  MIN_RIGHT_PANEL_SPLIT_RATIO,
  type RightPanelSplitDirection,
} from "~/rightPanelStore";
import { cn } from "~/lib/utils";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";

export interface SplitSurfaceOption {
  readonly id: string;
  readonly title: string;
  readonly isPrimary: boolean;
}

interface RightPanelSplitLayoutProps {
  readonly isSplit: boolean;
  readonly direction: RightPanelSplitDirection;
  readonly ratio: number;
  readonly primaryContent: ReactNode;
  readonly secondaryContent: ReactNode;
  readonly secondarySurfaceId: string | null;
  readonly availableSurfaces: ReadonlyArray<SplitSurfaceOption>;
  readonly onRatioChange: (ratio: number) => void;
  readonly onSelectSecondarySurface: (surfaceId: string) => void;
  readonly onToggleDirection: () => void;
  readonly onSwapPanes: () => void;
  readonly onCloseSplit: () => void;
}

interface SplitDragState {
  pointerId: number;
  pendingRatio: number;
  rafId: number | null;
  target: HTMLDivElement;
}

const KEYBOARD_SPLIT_STEP = 0.05;

export function RightPanelSplitLayout({
  isSplit,
  direction,
  ratio,
  primaryContent,
  secondaryContent,
  secondarySurfaceId,
  availableSurfaces,
  onRatioChange,
  onSelectSecondarySurface,
  onToggleDirection,
  onSwapPanes,
  onCloseSplit,
}: RightPanelSplitLayoutProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<SplitDragState | null>(null);
  const [dragging, setDragging] = useState(false);
  const [draftRatio, setDraftRatio] = useState<number | null>(null);
  const committedRatio = clampRightPanelSplitRatio(ratio);
  const effectiveRatio = draftRatio ?? committedRatio;
  const isHorizontal = direction === "horizontal";

  const computeRatioFromPointer = useCallback(
    (clientX: number, clientY: number): number | null => {
      const container = containerRef.current;
      if (!container) return null;
      const rect = container.getBoundingClientRect();
      const span = isHorizontal ? rect.width : rect.height;
      if (span <= 0) return null;
      const offset = isHorizontal ? clientX - rect.left : clientY - rect.top;
      return clampRightPanelSplitRatio(offset / span);
    },
    [isHorizontal],
  );

  const releaseDrag = useCallback(
    (commit: boolean) => {
      const state = dragStateRef.current;
      if (!state) return;
      if (state.rafId !== null) {
        cancelAnimationFrame(state.rafId);
      }
      try {
        if (state.target.hasPointerCapture(state.pointerId)) {
          state.target.releasePointerCapture(state.pointerId);
        }
      } catch {
        // Pointer capture may already have been released.
      }
      dragStateRef.current = null;
      setDragging(false);
      setDraftRatio(null);
      if (commit) {
        onRatioChange(state.pendingRatio);
      }
    },
    [onRatioChange],
  );

  useEffect(() => {
    if (!isSplit || secondarySurfaceId === null) {
      releaseDrag(false);
    }
  }, [isSplit, releaseDrag, secondarySurfaceId]);

  useEffect(() => {
    if (!dragging) return;
    const handleWindowBlur = () => releaseDrag(false);
    const handleWindowPointerMove = (event: PointerEvent) => {
      const state = dragStateRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      event.preventDefault();
      const nextRatio = computeRatioFromPointer(event.clientX, event.clientY);
      if (nextRatio === null) return;
      state.pendingRatio = nextRatio;
      if (state.rafId !== null) return;
      state.rafId = requestAnimationFrame(() => {
        const active = dragStateRef.current;
        if (!active) return;
        active.rafId = null;
        setDraftRatio(active.pendingRatio);
      });
    };
    const handleWindowPointerUp = (event: PointerEvent) => {
      const state = dragStateRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      const nextRatio = computeRatioFromPointer(event.clientX, event.clientY);
      if (nextRatio !== null) {
        state.pendingRatio = nextRatio;
      }
      releaseDrag(true);
    };
    const handleWindowPointerCancel = (event: PointerEvent) => {
      const state = dragStateRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      releaseDrag(false);
    };
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("pointermove", handleWindowPointerMove);
    window.addEventListener("pointerup", handleWindowPointerUp);
    window.addEventListener("pointercancel", handleWindowPointerCancel);
    return () => {
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("pointermove", handleWindowPointerMove);
      window.removeEventListener("pointerup", handleWindowPointerUp);
      window.removeEventListener("pointercancel", handleWindowPointerCancel);
    };
  }, [computeRatioFromPointer, dragging, releaseDrag]);

  useEffect(() => {
    return () => {
      const state = dragStateRef.current;
      if (state?.rafId !== null && state?.rafId !== undefined) {
        cancelAnimationFrame(state.rafId);
      }
      dragStateRef.current = null;
    };
  }, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !isSplit) return;
      event.preventDefault();
      event.stopPropagation();
      const target = event.currentTarget;
      try {
        target.setPointerCapture(event.pointerId);
      } catch {
        // Proceed with drag shield even if synthetic/test pointer capture throws.
      }
      const initialRatio = computeRatioFromPointer(event.clientX, event.clientY) ?? committedRatio;
      dragStateRef.current = {
        pointerId: event.pointerId,
        pendingRatio: initialRatio,
        rafId: null,
        target,
      };
      setDragging(true);
      setDraftRatio(initialRatio);
    },
    [committedRatio, computeRatioFromPointer, isSplit],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      event.preventDefault();
      const nextRatio = computeRatioFromPointer(event.clientX, event.clientY);
      if (nextRatio === null) return;
      state.pendingRatio = nextRatio;
      if (state.rafId !== null) return;
      state.rafId = requestAnimationFrame(() => {
        const active = dragStateRef.current;
        if (!active) return;
        active.rafId = null;
        setDraftRatio(active.pendingRatio);
      });
    },
    [computeRatioFromPointer],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      const nextRatio = computeRatioFromPointer(event.clientX, event.clientY);
      if (nextRatio !== null) {
        state.pendingRatio = nextRatio;
      }
      releaseDrag(true);
    },
    [computeRatioFromPointer, releaseDrag],
  );

  const handlePointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      releaseDrag(false);
    },
    [releaseDrag],
  );

  const handleLostPointerCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || state.pointerId !== event.pointerId) return;
      releaseDrag(true);
    },
    [releaseDrag],
  );

  const handleDividerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const decreaseKey = isHorizontal ? "ArrowLeft" : "ArrowUp";
      const increaseKey = isHorizontal ? "ArrowRight" : "ArrowDown";
      if (event.key === decreaseKey) {
        event.preventDefault();
        onRatioChange(clampRightPanelSplitRatio(committedRatio - KEYBOARD_SPLIT_STEP));
      } else if (event.key === increaseKey) {
        event.preventDefault();
        onRatioChange(clampRightPanelSplitRatio(committedRatio + KEYBOARD_SPLIT_STEP));
      } else if (event.key === "Home") {
        event.preventDefault();
        onRatioChange(MIN_RIGHT_PANEL_SPLIT_RATIO);
      } else if (event.key === "End") {
        event.preventDefault();
        onRatioChange(MAX_RIGHT_PANEL_SPLIT_RATIO);
      } else if (event.key === "0") {
        event.preventDefault();
        onRatioChange(DEFAULT_RIGHT_PANEL_SPLIT_RATIO);
      }
    },
    [committedRatio, isHorizontal, onRatioChange],
  );

  const selectItems = availableSurfaces.map((option) => ({
    value: option.id,
    label: option.title,
  }));

  return (
    <div
      ref={containerRef}
      data-right-panel-split={isSplit ? direction : "single"}
      className={cn(
        "flex min-h-0 min-w-0 flex-1 overflow-hidden",
        isSplit && !isHorizontal ? "flex-col" : "flex-row",
      )}
    >
      {/* Fixed above Electron <webview> layers (z-30) so fast pointer drags
          never get swallowed by an embedded browser guest. */}
      {dragging && isSplit && secondarySurfaceId !== null ? (
        <div
          aria-hidden
          data-right-panel-split-shield
          className={cn(
            "fixed inset-0 z-50 select-none",
            isHorizontal ? "cursor-col-resize" : "cursor-row-resize",
          )}
        />
      ) : null}

      <div
        data-right-panel-pane="primary"
        style={isSplit ? { flexBasis: `${effectiveRatio * 100}%` } : undefined}
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-hidden",
          isSplit ? "shrink-0" : "flex-1",
          dragging && "pointer-events-none select-none",
        )}
      >
        {primaryContent}
      </div>

      {isSplit && secondarySurfaceId !== null ? (
        <>
          <div
            role="separator"
            tabIndex={0}
            aria-label={
              isHorizontal ? "Resize split panes horizontally" : "Resize split panes vertically"
            }
            aria-orientation={isHorizontal ? "vertical" : "horizontal"}
            aria-valuemin={Math.round(MIN_RIGHT_PANEL_SPLIT_RATIO * 100)}
            aria-valuemax={Math.round(MAX_RIGHT_PANEL_SPLIT_RATIO * 100)}
            aria-valuenow={Math.round(effectiveRatio * 100)}
            data-right-panel-split-divider
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onLostPointerCapture={handleLostPointerCapture}
            onDoubleClick={() => onRatioChange(DEFAULT_RIGHT_PANEL_SPLIT_RATIO)}
            onKeyDown={handleDividerKeyDown}
            className={cn(
              // Above hosted browser webviews (z-30) so the overhang hit area
              // stays grabbable even when a Browser surface sits next to it.
              "group relative z-40 shrink-0 select-none bg-[var(--line)] transition-colors hover:bg-primary/50 focus-visible:bg-primary/60 focus-visible:outline-none",
              isHorizontal ? "w-px cursor-col-resize" : "h-px cursor-row-resize",
              dragging && "bg-primary/70",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "absolute",
                isHorizontal ? "inset-y-0 -left-1 w-2.5" : "inset-x-0 -top-1 h-2.5",
              )}
            />
          </div>

          <div
            data-right-panel-pane="secondary"
            className={cn(
              "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background",
              dragging && "pointer-events-none select-none",
            )}
          >
            <div
              data-right-panel-split-header
              className="flex h-7 shrink-0 items-center justify-between gap-1 border-b border-[var(--line)] bg-background/95 px-2"
            >
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <Select
                  value={secondarySurfaceId}
                  items={selectItems}
                  onValueChange={(value) => {
                    if (value && value !== secondarySurfaceId) {
                      onSelectSecondarySurface(value);
                    }
                  }}
                >
                  <SelectTrigger
                    variant="ghost"
                    size="xs"
                    aria-label="Secondary split pane surface"
                    className="h-5 max-w-52 justify-between gap-1 px-1.5 text-xs font-medium text-foreground"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup align="start" className="min-w-48">
                    {availableSurfaces.map((option) => (
                      <SelectItem key={option.id} value={option.id}>
                        <span className="flex w-full items-center justify-between gap-3">
                          <span className="truncate">{option.title}</span>
                          {option.isPrimary ? (
                            <span className="text-[10px] text-muted-foreground">Primary</span>
                          ) : null}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="flex shrink-0 items-center gap-0.5 pointer-coarse:gap-4">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label={
                          isHorizontal
                            ? "Stack split panes vertically"
                            : "Arrange split panes side by side"
                        }
                        className="relative inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={onToggleDirection}
                      >
                        {isHorizontal ? (
                          <Rows2 className="size-3.5" aria-hidden />
                        ) : (
                          <Columns2 className="size-3.5" aria-hidden />
                        )}
                      </button>
                    }
                  />
                  <TooltipPopup side="bottom">
                    {isHorizontal ? "Stack vertically" : "Split side by side"}
                  </TooltipPopup>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label="Swap split panes"
                        className="relative inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={onSwapPanes}
                      >
                        <ArrowLeftRight className="size-3.5" aria-hidden />
                      </button>
                    }
                  />
                  <TooltipPopup side="bottom">Swap panes</TooltipPopup>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        aria-label="Close split pane"
                        className="relative inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-accent/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={onCloseSplit}
                      >
                        <X className="size-3.5" aria-hidden />
                      </button>
                    }
                  />
                  <TooltipPopup side="bottom">Close split</TooltipPopup>
                </Tooltip>
              </div>
            </div>

            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {secondaryContent}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
