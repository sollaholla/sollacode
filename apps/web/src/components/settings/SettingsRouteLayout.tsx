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
    <div role="status" className="p-5 text-sm text-muted-foreground">
      Loading settings…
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
            {/* Mobile (< md) renders the unified Settings bar inside MobileTopBar,
                avoiding two stacked headers. Show a compact utility bar only when
                General has its Restore defaults action. */}
            {showRestoreDefaults ? (
              <div className="flex items-center justify-end border-b border-border/70 px-4 py-2 md:hidden">
                <Suspense fallback={null}>
                  <RestoreDefaultsButton onRestored={handleRestored} />
                </Suspense>
              </div>
            ) : null}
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
                  <span className="flex min-w-0 items-center gap-1.5 truncate text-sm font-semibold tracking-[-0.015em] text-foreground">
                    {SectionIcon ? (
                      <SectionIcon className="size-4 shrink-0 text-gold-600 dark:text-gold-400" />
                    ) : null}
                    <span className="truncate">{sectionLabel ?? "Settings"}</span>
                  </span>
                ) : (
                  <div className="flex min-w-0 items-center gap-1.5 text-sm">
                    <span className="shrink-0 font-medium text-muted-foreground">Settings</span>
                    {sectionLabel ? (
                      <>
                        <ChevronRightIcon
                          className="size-3.5 shrink-0 text-muted-foreground/50"
                          aria-hidden
                        />
                        <span className="flex min-w-0 items-center gap-1.5 font-semibold tracking-[-0.015em] text-foreground">
                          {SectionIcon ? (
                            <SectionIcon className="size-3.5 shrink-0 text-gold-600 dark:text-gold-400" />
                          ) : null}
                          <span className="truncate">{sectionLabel}</span>
                        </span>
                        {activeSection?.description ? (
                          <span className="hidden truncate pl-2 text-xs text-muted-foreground/75 lg:inline">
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
              <span className="shrink-0 font-medium text-muted-foreground/80">Settings</span>
              {sectionLabel ? (
                <>
                  <ChevronRightIcon
                    className="size-3.5 shrink-0 text-muted-foreground/45"
                    aria-hidden
                  />
                  <span className="flex min-w-0 items-center gap-1.5 font-semibold tracking-[-0.015em] text-foreground">
                    {SectionIcon ? (
                      <SectionIcon className="size-3.5 shrink-0 text-gold-600 dark:text-gold-400" />
                    ) : null}
                    <span className="truncate">{sectionLabel}</span>
                  </span>
                  {activeSection?.description ? (
                    <span className="hidden truncate pl-2 text-xs text-muted-foreground/70 lg:inline">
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
        </div>
      </div>
    </SidebarInset>
  );
}
