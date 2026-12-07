import { Outlet, useLocation } from "@tanstack/react-router";
import { ChevronRightIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import {
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
} from "../../workspaceTitlebar";
import { SidebarInset } from "../ui/sidebar";
import { useSettingsMobileTabs } from "./SettingsMobileTabs";
import { SETTINGS_NAV_ITEMS, isSettingsSectionActive } from "./SettingsSidebarNav";
import { useCloseSettings } from "./closeSettings";
import { highlightSettingsSearchResult } from "./settingsSearchHighlight";

// Preview webviews live outside the router so they survive navigation and are
// presented at z-index 30. Keep settings in a higher stacking context so a
// still-releasing agent preview cannot paint over the newly selected route.
export const SETTINGS_ROUTE_SURFACE_Z_INDEX = 40;

const RestoreDefaultsButton = lazy(() =>
  import("./SettingsRestoreDefaultsButton").then((module) => ({
    default: module.SettingsRestoreDefaultsButton,
  })),
);

export function SettingsPanelPending() {
  return (
    <div
      role="status"
      aria-busy="true"
      className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 sm:px-6"
    >
      <span className="sr-only">Loading settings…</span>
      <div className="space-y-2.5">
        <div className="h-3.5 w-24 rounded-md bg-muted/80" />
        <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-card/60">
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div className="space-y-2">
              <div className="h-3.5 w-36 rounded bg-muted" />
              <div className="h-3 w-56 rounded bg-muted/70" />
            </div>
            <div className="h-7 w-24 rounded-md bg-muted/80" />
          </div>
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div className="space-y-2">
              <div className="h-3.5 w-28 rounded bg-muted" />
              <div className="h-3 w-64 rounded bg-muted/70" />
            </div>
            <div className="h-6 w-11 rounded-full bg-muted/80" />
          </div>
        </div>
      </div>
    </div>
  );
}

export function SettingsRoutePending() {
  return <SettingsRouteLayout pending />;
}

export function SettingsRouteLayout({ pending = false }: { pending?: boolean }) {
  const location = useLocation();
  const [restoreSignal, setRestoreSignal] = useState(0);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const phoneLayout = useSettingsMobileTabs();
  const activeSection = SETTINGS_NAV_ITEMS.find((item) =>
    isSettingsSectionActive(location.pathname, item.to),
  );
  const sectionLabel = activeSection?.label;
  const SectionIcon = activeSection?.icon;
  const isNestedSettingsSubpage = Boolean(
    activeSection &&
    location.pathname !== activeSection.to &&
    location.pathname.startsWith(`${activeSection.to}/`),
  );
  const isUnknownSettingsRoute =
    location.pathname !== "/settings" && location.pathname !== "/settings/" && !activeSection;
  const pageOwnsHeading = isNestedSettingsSubpage || isUnknownSettingsRoute;
  const SectionHeadingTag = pageOwnsHeading ? "span" : "h1";
  const showRestoreDefaults = location.pathname === "/settings/general";
  const handleRestored = () => setRestoreSignal((value) => value + 1);
  const closeSettings = useCloseSettings();

  // A search result navigates with the row id as the hash: once the lazy
  // panel has rendered that row, bring it into view and flash it gold.
  const targetRowId = typeof location.hash === "string" ? location.hash.replace(/^#/, "") : "";
  useEffect(() => {
    if (targetRowId.length === 0 || !surfaceRef.current) return;
    return highlightSettingsSearchResult(surfaceRef.current, targetRowId);
  }, [location.pathname, targetRowId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();

        const activeElement = document.activeElement;
        if (activeElement instanceof HTMLElement) {
          activeElement.blur();
        }

        closeSettings();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [closeSettings]);

  return (
    <SidebarInset
      ref={surfaceRef}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground isolate"
      style={{ zIndex: SETTINGS_ROUTE_SURFACE_Z_INDEX }}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
        {!isElectron && (
          <>
            <header
              className={cn(
                "workspace-topbar hidden border-b border-border/70 px-3 transition-[padding-left] duration-200 ease-linear motion-reduce:transition-none md:flex sm:px-6",
                // Phones have no sidebar rail to clear, so the desktop inset only
                // applies from `md` up. Below it MobileTopBar owns the header.
                COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
              )}
            >
              <div className="flex w-full min-w-0 items-center gap-2">
                {phoneLayout ? (
                  <SectionHeadingTag className="flex min-w-0 items-center gap-1.5 truncate text-sm font-semibold tracking-[-0.015em] text-foreground">
                    {SectionIcon ? (
                      <SectionIcon className="size-4 shrink-0 text-gold-600 dark:text-gold-400" />
                    ) : null}
                    <span className="truncate">{sectionLabel ?? "Settings"}</span>
                  </SectionHeadingTag>
                ) : (
                  <div className="flex min-w-0 items-center gap-1.5 text-sm">
                    <span className="shrink-0 font-medium text-muted-foreground">Settings</span>
                    {sectionLabel ? (
                      <>
                        <ChevronRightIcon
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <SectionHeadingTag className="flex min-w-0 items-center gap-1.5 font-semibold tracking-[-0.015em] text-foreground">
                          {SectionIcon ? (
                            <SectionIcon className="size-3.5 shrink-0 text-gold-600 dark:text-gold-400" />
                          ) : null}
                          <span className="truncate">{sectionLabel}</span>
                        </SectionHeadingTag>
                        {activeSection?.description ? (
                          <span className="hidden truncate pl-2 text-xs text-muted-foreground lg:inline">
                            {activeSection.description}
                          </span>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                )}
                {showRestoreDefaults ? (
                  <div className="ms-auto flex items-center gap-2">
                    <Suspense fallback={null}>
                      <RestoreDefaultsButton onRestored={handleRestored} />
                    </Suspense>
                  </div>
                ) : null}
              </div>
            </header>
          </>
        )}

        {isElectron && (
          <div
            className={cn(
              "drag-region flex h-[52px] shrink-0 items-center border-b border-border/70 px-6 transition-[padding-left] duration-200 ease-linear motion-reduce:transition-none wco:h-[env(titlebar-area-height)] wco:pr-[calc(100vw-env(titlebar-area-width)-env(titlebar-area-x)+1em)]",
              COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
            )}
          >
            <div className="flex min-w-0 items-center gap-1.5 text-[13px]">
              <span className="shrink-0 font-medium text-muted-foreground">Settings</span>
              {sectionLabel ? (
                <>
                  <ChevronRightIcon
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <SectionHeadingTag className="flex min-w-0 items-center gap-1.5 font-semibold tracking-[-0.015em] text-foreground">
                    {SectionIcon ? (
                      <SectionIcon className="size-3.5 shrink-0 text-gold-600 dark:text-gold-400" />
                    ) : null}
                    <span className="truncate">{sectionLabel}</span>
                  </SectionHeadingTag>
                  {activeSection?.description ? (
                    <span className="hidden truncate pl-2 text-xs text-muted-foreground lg:inline">
                      {activeSection.description}
                    </span>
                  ) : null}
                </>
              ) : null}
            </div>
            {showRestoreDefaults ? (
              <div className="ms-auto flex items-center gap-2">
                <Suspense fallback={null}>
                  <RestoreDefaultsButton onRestored={handleRestored} />
                </Suspense>
              </div>
            ) : null}
          </div>
        )}

        <div key={restoreSignal} className="min-h-0 flex flex-1 flex-col">
          {pending ? <SettingsPanelPending /> : <Outlet />}
          {!isElectron && showRestoreDefaults ? (
            <div className="flex shrink-0 items-center justify-end border-t border-border/70 bg-background px-4 py-2.5 md:hidden">
              <Suspense fallback={null}>
                <RestoreDefaultsButton onRestored={handleRestored} />
              </Suspense>
            </div>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}
