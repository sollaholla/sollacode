import { SettingsIcon } from "lucide-react";
import { memo, startTransition, useCallback, type MouseEvent } from "react";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";

import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  stageBackdropBellClassName,
  stageBackdropBrandTextClassName,
  stageBackdropTriggerClassName,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { NotificationBell } from "../NotificationBell";
import { Badge } from "../ui/badge";
import {
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebar,
} from "../ui/sidebar";
import { navigateAfterMobileSidebarClose } from "../ui/sidebarState";
import { SidebarAppUpdatePill } from "../appUpdate/AppUpdateControls";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode === "artwork",
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <SidebarHeader
      className={cn(
        "@container/sidebar-header relative h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center px-3 py-0 md:px-0",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      <SidebarTrigger
        className={cn(
          "relative z-10 size-11 sm:size-11 md:hidden",
          stageBackdropTriggerClassName(backdropVariant),
        )}
      />
      <Link
        aria-label="Solla Code home"
        className={cn(
          "relative z-10 ml-1.5 flex h-8 max-md:min-h-11 min-w-0 shrink-0 items-center gap-2 rounded-md pr-1 outline-hidden ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:ring-2 md:hidden",
          stageBackdropBrandTextClassName(backdropVariant),
        )}
        to="/"
      >
        <img
          alt=""
          aria-hidden
          className="size-5 shrink-0 object-contain"
          src="/solla-code-mark-96.png"
        />
        <span className="truncate text-sm font-semibold tracking-tight">Solla Code</span>
      </Link>
      <SidebarBrand />
      <NotificationBell
        className={cn("max-md:ml-auto", stageBackdropBellClassName(backdropVariant))}
      />
      {pillLabel ? (
        <Badge
          className="relative z-10 ml-1 hidden rounded-full px-1.5 text-muted-foreground @[15rem]/sidebar-header:inline-flex"
          data-environment-identification="pill"
          size="sm"
          variant="secondary"
        >
          {pillLabel}
        </Badge>
      ) : null}
    </SidebarHeader>
  );
});

function SidebarBrand() {
  return (
    <Link
      aria-label="Solla Code home"
      className="sidebar-brand relative z-10 ml-[var(--workspace-titlebar-content-left)] h-8 min-w-0 shrink-0 items-center gap-2 rounded-md pr-1 outline-hidden ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:ring-2"
      to="/"
    >
      <img
        alt=""
        aria-hidden
        className="size-6 shrink-0 object-contain"
        src="/solla-code-mark-96.png"
      />
    </Link>
  );
}

export const SidebarChromeFooter = memo(function SidebarChromeFooter() {
  const navigate = useNavigate();
  const router = useRouter();
  const preloadSettings = useCallback(() => {
    void router.preloadRoute({ to: "/settings/general" }).catch(() => {});
  }, [router]);
  const { isMobile, setOpenMobile } = useSidebar();
  const handleSettingsClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      if (
        !isMobile ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      event.preventDefault();
      navigateAfterMobileSidebarClose({
        isMobile,
        closeMobileSidebar: () => setOpenMobile(false),
        startTransition,
        navigate: () => {
          void navigate({ to: "/settings/general" });
        },
      });
    },
    [isMobile, navigate, setOpenMobile],
  );

  return (
    <SidebarFooter className="p-2">
      <SidebarAppUpdatePill />
      <SidebarProviderUpdatePill />
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            render={
              <Link
                to="/settings/general"
                onClick={handleSettingsClick}
                onPointerEnter={preloadSettings}
                onPointerDown={preloadSettings}
                onFocus={preloadSettings}
              />
            }
          >
            <SettingsIcon />
            <span>Settings</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarFooter>
  );
});
