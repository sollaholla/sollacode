import * as Schema from "effect/Schema";
import * as React from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { getLocalStorageItem, setLocalStorageItem } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import {
  SidebarInstanceContext,
  useSidebar,
  type SidebarResolvedResizableOptions,
} from "./sidebarContext";

function clampSidebarWidth(width: number, options: SidebarResolvedResizableOptions): number {
  return Math.max(options.minWidth, Math.min(width, options.maxWidth));
}

export function SidebarRail({
  className,
  onClick,
  onKeyDown,
  onPointerCancel,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  ...props
}: React.HTMLAttributes<HTMLElement>) {
  const { open, toggleSidebar } = useSidebar();
  const sidebarInstance = React.use(SidebarInstanceContext);
  const railRef = React.useRef<HTMLElement | null>(null);
  const suppressClickRef = React.useRef(false);
  const resizeStateRef = React.useRef<{
    moved: boolean;
    pointerId: number;
    pendingWidth: number;
    rail: HTMLElement;
    rafId: number | null;
    sidebarRoot: HTMLElement;
    side: "left" | "right";
    startWidth: number;
    startX: number;
    transitionTargets: HTMLElement[];
    width: number;
    wrapper: HTMLElement;
  } | null>(null);
  const resolvedResizable = sidebarInstance?.resizable ?? null;
  const canResize = resolvedResizable !== null && open;
  const [ariaWidth, setAriaWidth] = React.useState<number>(() =>
    resolvedResizable ? Math.round(resolvedResizable.minWidth) : 0,
  );
  const railLabel = canResize ? "Resize Sidebar" : "Toggle Sidebar";
  const railTitle = canResize
    ? "Drag or use Left/Right arrows to resize sidebar"
    : "Toggle Sidebar";

  const applyWidth = React.useCallback(
    (nextRawWidth: number, rail: HTMLElement, options?: { readonly persist?: boolean }) => {
      if (!resolvedResizable) return;
      const wrapper = rail.closest<HTMLElement>("[data-slot='sidebar-wrapper']");
      const sidebarRoot = rail.closest<HTMLElement>("[data-slot='sidebar']");
      const sidebarContainer = sidebarRoot?.querySelector<HTMLElement>(
        "[data-slot='sidebar-container']",
      );
      if (!wrapper || !sidebarRoot || !sidebarContainer) return;
      const currentWidth = sidebarContainer.getBoundingClientRect().width;
      const nextWidth = clampSidebarWidth(nextRawWidth, resolvedResizable);
      const accepted =
        resolvedResizable.shouldAcceptWidth?.({
          currentWidth,
          nextWidth,
          rail,
          side: sidebarInstance?.side ?? "left",
          sidebarRoot,
          wrapper,
        }) ?? true;
      if (!accepted) return;
      wrapper.style.setProperty("--sidebar-width", `${nextWidth}px`);
      setAriaWidth(Math.round(nextWidth));
      if (options?.persist) {
        if (resolvedResizable.storageKey && typeof window !== "undefined") {
          setLocalStorageItem(resolvedResizable.storageKey, nextWidth, Schema.Finite);
        }
        resolvedResizable.onResize?.(nextWidth);
      }
    },
    [resolvedResizable, sidebarInstance?.side],
  );

  const stopResize = React.useCallback(
    (pointerId: number) => {
      const resizeState = resizeStateRef.current;
      if (!resizeState) {
        return;
      }
      if (resizeState.rafId !== null) {
        window.cancelAnimationFrame(resizeState.rafId);
      }
      resizeState.transitionTargets.forEach((element) => {
        element.style.removeProperty("transition-duration");
      });
      if (resolvedResizable?.storageKey && typeof window !== "undefined") {
        setLocalStorageItem(resolvedResizable.storageKey, resizeState.width, Schema.Finite);
      }
      resolvedResizable?.onResize?.(resizeState.width);
      setAriaWidth(Math.round(resizeState.width));
      resizeStateRef.current = null;
      if (resizeState.rail.hasPointerCapture(pointerId)) {
        resizeState.rail.releasePointerCapture(pointerId);
      }
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
    },
    [resolvedResizable],
  );

  const handlePointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      onPointerDown?.(event);
      if (event.defaultPrevented) return;
      if (!resolvedResizable || !open || event.button !== 0) return;

      const wrapper = event.currentTarget.closest<HTMLElement>("[data-slot='sidebar-wrapper']");
      const sidebarRoot = event.currentTarget.closest<HTMLElement>("[data-slot='sidebar']");
      if (!wrapper || !sidebarRoot) {
        return;
      }

      const sidebarContainer = sidebarRoot.querySelector<HTMLElement>(
        "[data-slot='sidebar-container']",
      );
      if (!sidebarContainer) {
        return;
      }

      const startWidth = sidebarContainer.getBoundingClientRect().width;
      const initialWidth = clampSidebarWidth(startWidth, resolvedResizable);
      const transitionTargets = [
        sidebarRoot.querySelector<HTMLElement>("[data-slot='sidebar-gap']"),
        sidebarRoot.querySelector<HTMLElement>("[data-slot='sidebar-container']"),
      ].filter((element): element is HTMLElement => element !== null);
      transitionTargets.forEach((element) => {
        element.style.setProperty("transition-duration", "0ms");
      });

      event.preventDefault();
      event.stopPropagation();
      resizeStateRef.current = {
        moved: false,
        pointerId: event.pointerId,
        pendingWidth: initialWidth,
        rail: event.currentTarget,
        rafId: null,
        sidebarRoot,
        side: sidebarInstance?.side ?? "left",
        startWidth: initialWidth,
        startX: event.clientX,
        transitionTargets,
        width: initialWidth,
        wrapper,
      };
      wrapper.style.setProperty("--sidebar-width", `${initialWidth}px`);
      event.currentTarget.setPointerCapture(event.pointerId);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    [onPointerDown, open, resolvedResizable, sidebarInstance?.side],
  );

  const handlePointerMove = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      onPointerMove?.(event);
      if (event.defaultPrevented) return;
      const resizeState = resizeStateRef.current;
      if (!resizeState || resizeState.pointerId !== event.pointerId || !resolvedResizable) return;

      event.preventDefault();
      const delta =
        resizeState.side === "right"
          ? resizeState.startX - event.clientX
          : event.clientX - resizeState.startX;
      if (Math.abs(delta) > 2) {
        resizeState.moved = true;
      }
      resizeState.pendingWidth = clampSidebarWidth(
        resizeState.startWidth + delta,
        resolvedResizable,
      );
      if (resizeState.rafId !== null) {
        return;
      }

      resizeState.rafId = window.requestAnimationFrame(() => {
        const activeResizeState = resizeStateRef.current;
        if (!activeResizeState || !resolvedResizable) return;

        activeResizeState.rafId = null;
        const nextWidth = activeResizeState.pendingWidth;
        const accepted =
          resolvedResizable.shouldAcceptWidth?.({
            currentWidth: activeResizeState.width,
            nextWidth,
            rail: activeResizeState.rail,
            side: activeResizeState.side,
            sidebarRoot: activeResizeState.sidebarRoot,
            wrapper: activeResizeState.wrapper,
          }) ?? true;
        if (!accepted) {
          return;
        }

        activeResizeState.wrapper.style.setProperty("--sidebar-width", `${nextWidth}px`);
        activeResizeState.width = nextWidth;
      });
    },
    [onPointerMove, resolvedResizable],
  );

  const endResizeInteraction = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      const resizeState = resizeStateRef.current;
      if (!resizeState || resizeState.pointerId !== event.pointerId) return;

      event.preventDefault();
      suppressClickRef.current = resizeState.moved;
      stopResize(event.pointerId);
    },
    [stopResize],
  );

  const handlePointerUp = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      onPointerUp?.(event);
      if (event.defaultPrevented) return;
      endResizeInteraction(event);
    },
    [endResizeInteraction, onPointerUp],
  );

  const handlePointerCancel = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      onPointerCancel?.(event);
      if (event.defaultPrevented) return;
      endResizeInteraction(event);
    },
    [endResizeInteraction, onPointerCancel],
  );

  const handleClick = React.useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      onClick?.(event);
      if (event.defaultPrevented) return;
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        event.preventDefault();
        return;
      }
      if (resolvedResizable && open) {
        event.preventDefault();
        return;
      }
      toggleSidebar();
    },
    [onClick, open, resolvedResizable, toggleSidebar],
  );

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      onKeyDown?.(event);
      if (event.defaultPrevented || !canResize || !resolvedResizable) return;
      const sidebarRoot = event.currentTarget.closest<HTMLElement>("[data-slot='sidebar']");
      const sidebarContainer = sidebarRoot?.querySelector<HTMLElement>(
        "[data-slot='sidebar-container']",
      );
      const currentWidth = sidebarContainer?.getBoundingClientRect().width ?? ariaWidth;
      const step = event.shiftKey ? 48 : 16;
      const isRight = (sidebarInstance?.side ?? "left") === "right";
      if (event.key === "ArrowRight") {
        event.preventDefault();
        applyWidth(currentWidth + (isRight ? -step : step), event.currentTarget, { persist: true });
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        applyWidth(currentWidth + (isRight ? step : -step), event.currentTarget, { persist: true });
      } else if (event.key === "Home") {
        event.preventDefault();
        applyWidth(resolvedResizable.minWidth, event.currentTarget, { persist: true });
      } else if (event.key === "End") {
        event.preventDefault();
        applyWidth(resolvedResizable.maxWidth, event.currentTarget, { persist: true });
      }
    },
    [applyWidth, ariaWidth, canResize, onKeyDown, resolvedResizable, sidebarInstance?.side],
  );

  React.useLayoutEffect(() => {
    if (!resolvedResizable || typeof window === "undefined") return;
    const rail = railRef.current;
    if (!rail) return;
    const wrapper = rail.closest<HTMLElement>("[data-slot='sidebar-wrapper']");
    if (!wrapper) return;

    if (resolvedResizable.storageKey) {
      let storedWidth: number | null;
      try {
        storedWidth = getLocalStorageItem(resolvedResizable.storageKey, Schema.Finite);
      } catch (error) {
        console.error("Could not restore persisted sidebar width.", error);
        return;
      }
      if (storedWidth !== null) {
        const clampedWidth = clampSidebarWidth(storedWidth, resolvedResizable);
        // Hydrate the CSS variable before the browser paints so a restored sidebar
        // never flashes at the default width first.
        wrapper.style.setProperty("--sidebar-width", `${clampedWidth}px`);
        setAriaWidth(Math.round(clampedWidth));
        resolvedResizable.onResize?.(clampedWidth);
        return;
      }
    }
    const sidebarContainer = rail
      .closest<HTMLElement>("[data-slot='sidebar']")
      ?.querySelector<HTMLElement>("[data-slot='sidebar-container']");
    if (sidebarContainer) {
      const measured = Math.round(sidebarContainer.getBoundingClientRect().width);
      if (measured > 0) setAriaWidth(measured);
    }
  }, [resolvedResizable]);

  React.useEffect(() => {
    return () => {
      const resizeState = resizeStateRef.current;
      if (resizeState?.rafId != null) {
        window.cancelAnimationFrame(resizeState.rafId);
      }
      resizeState?.transitionTargets.forEach((element) => {
        element.style.removeProperty("transition-duration");
      });
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
    };
  }, []);

  const sharedClassName = cn(
    /* disable pointer events only when offcanvas sidebar is collapsed, that's when the rail sits over the native scrollbar on windows and linux. icon mode stays fully clickable. */
    // Position the 24px rail in the outer corridor (left: 100% - 4px on
    // left sidebars) so it stays >=24px wide without overlapping
    // right-aligned sidebar buttons or left-aligned main controls.
    "absolute inset-y-0 z-20 hidden w-6 transition-[left,right] ease-linear after:absolute after:inset-y-0 after:w-[2px] hover:after:bg-sidebar-border focus-visible:outline-none focus-visible:after:w-[3px] focus-visible:after:bg-ring sm:flex [[data-collapsible=offcanvas][data-state=collapsed]_&]:pointer-events-none",
    "group-data-[side=left]:left-[calc(100%-4px)] group-data-[side=left]:after:left-[3px]",
    "group-data-[side=right]:right-[calc(100%-4px)] group-data-[side=right]:after:right-[3px]",
    "in-data-[side=left]:cursor-w-resize in-data-[side=right]:cursor-e-resize",
    "[[data-side=left][data-state=collapsed]_&]:cursor-e-resize [[data-side=right][data-state=collapsed]_&]:cursor-w-resize",
    className,
  );
  const setRailRef = React.useCallback((node: HTMLElement | null) => {
    railRef.current = node;
  }, []);

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          canResize ? (
            <div
              aria-label={railLabel}
              aria-orientation="vertical"
              aria-valuemax={resolvedResizable ? Math.round(resolvedResizable.maxWidth) : undefined}
              aria-valuemin={resolvedResizable ? Math.round(resolvedResizable.minWidth) : undefined}
              aria-valuenow={ariaWidth}
              role="separator"
              className={sharedClassName}
              data-sidebar="rail"
              data-slot="sidebar-rail"
              onClick={handleClick}
              onKeyDown={handleKeyDown}
              onPointerCancel={handlePointerCancel}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              ref={setRailRef}
              tabIndex={0}
              {...props}
            />
          ) : (
            <button
              aria-label={railLabel}
              className={sharedClassName}
              data-sidebar="rail"
              data-slot="sidebar-rail"
              onClick={handleClick}
              onKeyDown={handleKeyDown}
              onPointerCancel={handlePointerCancel}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              ref={setRailRef}
              tabIndex={-1}
              type="button"
              {...props}
            />
          )
        }
      />
      <TooltipPopup side="right">{railTitle}</TooltipPopup>
    </Tooltip>
  );
}
