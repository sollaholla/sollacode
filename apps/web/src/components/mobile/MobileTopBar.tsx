import { NotificationBell } from "../NotificationBell";
import { Link, useLocation } from "@tanstack/react-router";
import { memo } from "react";
import { ArrowLeftIcon, ChevronLeftIcon, MenuIcon, XIcon } from "lucide-react";

import { APP_BASE_NAME } from "../../branding";
import { cn } from "../../lib/utils";
import { useCloseSettings } from "../settings/closeSettings";
import { useSettingsMobileTabs } from "../settings/SettingsMobileTabs";
import {
  SETTINGS_NAV_ITEMS,
  isSettingsSectionActive,
  type SettingsSectionPath,
} from "../settings/SettingsSidebarNav";
import { SidebarTrigger } from "../ui/sidebar";
import { HostVitalsChip } from "../chat/HostVitalsChip";
import { useMobileTopBarTrailingSlot } from "./mobileTopBarSlot";
import { useTopBarEnvironmentId } from "./topBarEnvironment";

function resolveMobileSettingsBackTarget(pathname: string): {
  readonly to: "/settings" | SettingsSectionPath;
  readonly label: string;
} {
  // Nested sub-pages (e.g. /settings/projects/:envId/:projectId) step up to
  // their parent section instead of discarding context back to Settings home.
  const activeSection = SETTINGS_NAV_ITEMS.find((item) =>
    isSettingsSectionActive(pathname, item.to),
  );
  if (
    activeSection &&
    pathname !== activeSection.to &&
    pathname.startsWith(`${activeSection.to}/`)
  ) {
    return { to: activeSection.to, label: activeSection.label };
  }
  return { to: "/settings", label: "Settings" };
}

/**
 * The phone shell's top bar keeps the brand and navigation sheet trigger on
 * screen. Settings is available in the sheet's footer. Hidden from `md` up,
 * where the docked sidebar carries navigation and branding.
 */
export const MobileTopBar = memo(function MobileTopBar({
  className,
}: {
  readonly className?: string | undefined;
}) {
  const location = useLocation();
  const closeSettings = useCloseSettings();
  const onSettings =
    location.pathname === "/settings" || location.pathname.startsWith("/settings/");
  const onVibe = location.pathname === "/vibe" || location.pathname.startsWith("/vibe/");
  const usesSettingsHome = useSettingsMobileTabs() && onSettings;
  const onSettingsHome = location.pathname === "/settings" || location.pathname === "/settings/";
  const showCloseSettings = onSettings && !onSettingsHome;
  const activeSettingsSection = onSettings
    ? SETTINGS_NAV_ITEMS.find((item) => isSettingsSectionActive(location.pathname, item.to))
    : undefined;
  const isNestedSettingsSubpage = Boolean(
    activeSettingsSection &&
    location.pathname !== activeSettingsSection.to &&
    location.pathname.startsWith(`${activeSettingsSection.to}/`),
  );
  const isUnknownSettingsRoute = onSettings && !onSettingsHome && !activeSettingsSection;
  const pageOwnsHeading = isNestedSettingsSubpage || isUnknownSettingsRoute;
  const settingsTitle = onSettingsHome
    ? "Settings"
    : isNestedSettingsSubpage
      ? activeSettingsSection?.to === "/settings/projects"
        ? "Project details"
        : (activeSettingsSection?.label ?? "Details")
      : isUnknownSettingsRoute
        ? "Not found"
        : (activeSettingsSection?.label ?? "Settings");
  const SettingsSectionIcon = activeSettingsSection?.icon;
  const backTarget = resolveMobileSettingsBackTarget(location.pathname);
  const setTrailingSlot = useMobileTopBarTrailingSlot((state) => state.setElement);
  const environmentId = useTopBarEnvironmentId();
  // Vibe routes own their own responsive header and render HostVitalsChip there.
  const showHostVitals = Boolean(environmentId) && !onSettings && !onVibe;

  return (
    <div
      data-mobile-top-bar=""
      className={cn(
        "flex h-12 shrink-0 items-center gap-2 border-b md:hidden border-[var(--line)] bg-[var(--surface-page)] pl-[calc(env(safe-area-inset-left)+0.5rem)] pr-[calc(env(safe-area-inset-right)+0.75rem)] pt-[env(safe-area-inset-top)]",
        className,
      )}
    >
      {usesSettingsHome ? (
        onSettingsHome ? (
          <button
            aria-label="Close settings"
            className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-md px-2 text-sm font-medium text-muted-foreground outline-hidden ring-ring transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 active:bg-surface-hover"
            onClick={closeSettings}
            type="button"
          >
            <ArrowLeftIcon className="size-4" aria-hidden />
            <span>Back</span>
          </button>
        ) : (
          <Link
            aria-label={`Back to ${backTarget.label}`}
            className="inline-flex min-h-11 shrink-0 items-center gap-0.5 rounded-md px-2 text-sm font-medium text-gold-700 outline-hidden ring-ring transition-colors hover:bg-surface-hover focus-visible:ring-2 active:bg-surface-hover dark:text-gold-400"
            replace
            to={backTarget.to}
          >
            <ChevronLeftIcon className="size-4" aria-hidden />
            <span>{backTarget.label}</span>
          </Link>
        )
      ) : (
        <SidebarTrigger
          aria-label="Open navigation"
          className="size-11 sm:size-11"
          {...(onSettings ? { closedIcon: <MenuIcon /> } : {})}
        />
      )}
      {onSettings ? (
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {!onSettingsHome && !isNestedSettingsSubpage && SettingsSectionIcon ? (
            <SettingsSectionIcon
              className="size-3.5 shrink-0 text-gold-700 dark:text-gold-400"
              aria-hidden
            />
          ) : null}
          {pageOwnsHeading ? (
            <span className="truncate text-sm font-semibold tracking-[-0.015em] text-foreground">
              {settingsTitle}
            </span>
          ) : (
            <h1 className="truncate text-sm font-semibold tracking-[-0.015em] text-foreground">
              {settingsTitle}
            </h1>
          )}
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-0.5">
          <Link
            aria-label={`${APP_BASE_NAME} home`}
            className="inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md outline-hidden ring-ring focus-visible:ring-2"
            to="/"
          >
            <img
              alt=""
              aria-hidden
              className="size-6 shrink-0 object-contain"
              src="/solla-code-mark-96.png"
            />
          </Link>
          <NotificationBell />
        </div>
      )}
      {/* The far right: the remote machine's battery and disk, then whatever a
          screen parks here (see mobileTopBarSlot) -- an agent's avatar lands
          to the right of the chip, never under it. */}
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {showCloseSettings ? (
          <button
            aria-label="Close settings"
            className={cn(
              "inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-hidden ring-ring transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 active:bg-surface-hover",
              !showHostVitals && "-mr-2.5",
            )}
            onClick={closeSettings}
            type="button"
          >
            <XIcon className="size-4" aria-hidden />
          </button>
        ) : null}
        {showHostVitals && environmentId ? <HostVitalsChip environmentId={environmentId} /> : null}
        {/* Never `hidden`: the agent fold gesture measures this element to
            steer the avatar, and display:none measures as a 0x0 rect in the
            top-left corner, which made the drag impossible to complete. While
            empty it is a zero-width box; the negative margin cancels the group
            gap so the trailing control stays flush right. */}
        <div
          ref={setTrailingSlot}
          data-mobile-top-bar-trailing=""
          className={cn(
            "flex shrink-0 items-center gap-2",
            (showHostVitals || showCloseSettings) && "empty:-ml-2",
          )}
        />
      </div>
    </div>
  );
});
