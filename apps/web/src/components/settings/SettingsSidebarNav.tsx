import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type MouseEvent,
} from "react";
import {
  ActivityIcon,
  ArchiveIcon,
  ArrowLeftIcon,
  HardDriveIcon,
  Volume2Icon,
  SearchIcon,
  XIcon,
  AudioLinesIcon,
  BotIcon,
  FoldersIcon,
  GitBranchIcon,
  KeyboardIcon,
  KeyRoundIcon,
  Link2Icon,
  MessageSquareTextIcon,
  MonitorSmartphoneIcon,
  PaletteIcon,
  ShieldCheckIcon,
  Settings2Icon,
  SmartphoneIcon,
  ZapIcon,
} from "lucide-react";
import { Link, useNavigate } from "@tanstack/react-router";

import { cn } from "../../lib/utils";
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../ui/sidebar";
import { navigateAfterMobileSidebarClose } from "../ui/sidebarState";
import { AccountsAccessConfirmDialog, grantAccountsPageAccess } from "./accountsAccessGate";
import { useCloseSettings } from "./closeSettings";
import { useMessagesHostIsMac } from "./messagesHost";
import { searchSettings, type SettingsSearchResult } from "./settingsSearchIndex";
import { useSettingsSearchNavigation } from "./useSettingsSearchNavigation";

export type SettingsSectionPath =
  | "/settings/general"
  | "/settings/permissions"
  | "/settings/projects"
  | "/settings/credentials"
  | "/settings/devices"
  | "/settings/appearance"
  | "/settings/sound"
  | "/settings/keybindings"
  | "/settings/providers"
  | "/settings/orchestrator"
  | "/settings/agents"
  | "/settings/messages"
  | "/settings/spark"
  | "/settings/source-control"
  | "/settings/connections"
  | "/settings/storage"
  | "/settings/diagnostics"
  | "/settings/beta"
  | "/settings/archived";

export interface SettingsNavItem {
  readonly label: string;
  readonly to: SettingsSectionPath;
  readonly icon: ComponentType<{ className?: string }>;
  /** What lives here, in the words someone would look for it by. */
  readonly description: string;
}

export interface SettingsNavGroup {
  readonly label: string;
  readonly items: ReadonlyArray<SettingsNavItem>;
}

const PERMISSIONS_NAV_ITEM: SettingsNavItem = {
  label: "Permissions",
  to: "/settings/permissions",
  icon: ShieldCheckIcon,
  description: "Microphone, screen and system access",
};

const MESSAGES_NAV_ITEM: SettingsNavItem = {
  label: "Messages (Mac)",
  to: "/settings/messages",
  icon: MessageSquareTextIcon,
  description: "Texts with your agents and contacts",
};

export const SETTINGS_NAV_GROUPS: ReadonlyArray<SettingsNavGroup> = [
  {
    label: "App",
    items: [
      {
        label: "General",
        to: "/settings/general",
        icon: Settings2Icon,
        description: "New threads, confirmations, updates",
      },
      {
        label: "Appearance",
        to: "/settings/appearance",
        icon: PaletteIcon,
        description: "Theme, text and the thread list",
      },
      {
        label: "Sound & voice",
        to: "/settings/sound",
        icon: Volume2Icon,
        description: "Sound cues, calls and dictation",
      },
      {
        label: "Keybindings",
        to: "/settings/keybindings",
        icon: KeyboardIcon,
        description: "Keyboard shortcuts",
      },
    ],
  },
  {
    label: "AI",
    items: [
      {
        label: "Providers",
        to: "/settings/providers",
        icon: BotIcon,
        description: "Accounts, models and usage",
      },
      {
        label: "Agents",
        to: "/settings/agents",
        icon: MonitorSmartphoneIcon,
        description: "Your always-on agents",
      },
      {
        label: "Orchestrator",
        to: "/settings/orchestrator",
        icon: AudioLinesIcon,
        description: "Voice mode and what it can do",
      },
      {
        label: "Spark",
        to: "/settings/spark",
        icon: ZapIcon,
        description: "Text and call your agents from your iPhone",
      },
    ],
  },
  {
    label: "Workspace",
    items: [
      {
        label: "Projects",
        to: "/settings/projects",
        icon: FoldersIcon,
        description: "Usage, storage, folders and scripts",
      },
      {
        label: "Source Control",
        to: "/settings/source-control",
        icon: GitBranchIcon,
        description: "Git, commits and pull requests",
      },
      {
        label: "Simulators",
        to: "/settings/devices",
        icon: SmartphoneIcon,
        description: "iOS simulators and Android emulators",
      },
      {
        label: "Archive",
        to: "/settings/archived",
        icon: ArchiveIcon,
        description: "Archived chats",
      },
    ],
  },
  {
    label: "Access",
    items: [
      {
        label: "Connections",
        to: "/settings/connections",
        icon: Link2Icon,
        description: "Other computers and remote access",
      },
      {
        label: "Accounts",
        to: "/settings/credentials",
        icon: KeyRoundIcon,
        description: "Sign-ins and saved logins",
      },
    ],
  },
  {
    label: "System",
    items: [
      {
        label: "Storage",
        to: "/settings/storage",
        icon: HardDriveIcon,
        description: "Background work and cleanup",
      },
      {
        label: "Diagnostics",
        to: "/settings/diagnostics",
        icon: ActivityIcon,
        description: "Resource use and traces",
      },
    ],
  },
];

export const SETTINGS_NAV_ITEMS: ReadonlyArray<SettingsNavItem> = [
  ...SETTINGS_NAV_GROUPS.flatMap((group) => group.items),
  MESSAGES_NAV_ITEM,
];

/**
 * The sections this build actually has, by category.
 *
 * Permissions only exists when the desktop bridge does, and Messages (Mac)
 * only when this window's host is a Mac (`messagesHost`, from
 * `useMessagesHostIsMac`), so both are added here rather than living in the
 * constant. Read during render by the sidebar and the phone home screen, so it
 * also has to survive a server or static render.
 */
export function visibleSettingsNavGroups(
  options: { readonly messagesHost?: boolean } = {},
): ReadonlyArray<SettingsNavGroup> {
  const permissions =
    typeof window !== "undefined" && window.desktopBridge?.permissions !== undefined;
  return SETTINGS_NAV_GROUPS.map((group) => {
    if (group.label === "AI" && options.messagesHost) {
      return { ...group, items: [...group.items, MESSAGES_NAV_ITEM] };
    }
    if (group.label === "Access" && permissions) {
      return { ...group, items: [...group.items, PERMISSIONS_NAV_ITEM] };
    }
    return group;
  });
}

/** A section stays selected on the pages beneath it, such as one project's details. */
export function isSettingsSectionActive(pathname: string, to: SettingsSectionPath): boolean {
  return pathname === to || pathname.startsWith(`${to}/`);
}

export function SettingsSidebarNav({ pathname }: { pathname: string }) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const [query, setQuery] = useState("");
  const [pendingAccountsNav, setPendingAccountsNav] = useState<{
    readonly hash?: string;
  } | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const sidebarContentRef = useRef<HTMLDivElement>(null);
  const messagesHost = useMessagesHostIsMac();
  const results = useMemo(
    () =>
      searchSettings(query, undefined, {
        includeDesktopOnly: window.desktopBridge?.permissions !== undefined,
        includeMacHostOnly: messagesHost,
      }),
    [messagesHost, query],
  );

  // Press `/` while browsing Settings to focus search immediately.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key !== "/") return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleResultClick = useCallback(
    (result: SettingsSearchResult) => {
      setQuery("");
      if (
        result.tab === "/settings/credentials" &&
        !isSettingsSectionActive(pathname, "/settings/credentials")
      ) {
        if (isMobile) {
          setOpenMobile(false);
        }
        setPendingAccountsNav({ hash: result.anchorId });
        return;
      }
      // The layout scrolls to and flashes the row named by the hash.
      navigateAfterMobileSidebarClose({
        isMobile,
        closeMobileSidebar: () => setOpenMobile(false),
        startTransition,
        navigate: () => {
          void navigate({ to: result.tab, hash: result.anchorId, replace: true });
        },
      });
    },
    [isMobile, navigate, pathname, setOpenMobile],
  );
  const searchNavigation = useSettingsSearchNavigation({
    query,
    results,
    onClear: () => setQuery(""),
    onSelect: handleResultClick,
  });
  const handleSectionLinkClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, to: SettingsSectionPath) => {
      const isModifiedClick =
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0;
      if (
        to === "/settings/credentials" &&
        !isSettingsSectionActive(pathname, "/settings/credentials")
      ) {
        event.preventDefault();
        if (isMobile) {
          setOpenMobile(false);
        }
        setPendingAccountsNav({});
        return;
      }
      if (isModifiedClick) {
        return;
      }
      if (isMobile) {
        event.preventDefault();
        navigateAfterMobileSidebarClose({
          isMobile,
          closeMobileSidebar: () => setOpenMobile(false),
          startTransition,
          navigate: () => {
            void navigate({ to, replace: true });
          },
        });
      }
    },
    [isMobile, navigate, pathname, setOpenMobile],
  );
  const handleConfirmAccountsNav = useCallback(() => {
    const target = pendingAccountsNav;
    setPendingAccountsNav(null);
    if (!target) return;
    grantAccountsPageAccess();
    void navigate({
      to: "/settings/credentials",
      ...(target.hash ? { hash: target.hash } : {}),
      replace: true,
    });
  }, [navigate, pendingAccountsNav]);
  const closeSettings = useCloseSettings();
  const handleBackClick = useCallback(() => {
    navigateAfterMobileSidebarClose({
      isMobile,
      closeMobileSidebar: () => setOpenMobile(false),
      startTransition,
      navigate: closeSettings,
    });
  }, [closeSettings, isMobile, setOpenMobile]);

  // Keep the active section item fully visible when deep-linking to lower
  // settings routes (e.g. /settings/diagnostics) on shorter desktop viewports,
  // including after dynamic nav items (like Messages) hydrate above it.
  useEffect(() => {
    if (query.trim().length > 0) return;
    const alignActiveItem = () => {
      const container = sidebarContentRef.current;
      const activeItem = container?.querySelector<HTMLElement>('[aria-current="page"]');
      if (!container || !activeItem) return;
      const viewport = container.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (viewport) {
        const viewportRect = viewport.getBoundingClientRect();
        const itemRect = activeItem.getBoundingClientRect();
        const bottomMarginPx = 24;
        if (itemRect.bottom > viewportRect.bottom - bottomMarginPx) {
          viewport.scrollTop += itemRect.bottom - (viewportRect.bottom - bottomMarginPx);
          return;
        }
        if (itemRect.top < viewportRect.top + 64) {
          viewport.scrollTop -= viewportRect.top + 64 - itemRect.top;
          return;
        }
      }
      if (typeof activeItem.scrollIntoView === "function") {
        activeItem.scrollIntoView({ block: "nearest" });
      }
    };
    alignActiveItem();
    const frameId = requestAnimationFrame(alignActiveItem);
    return () => cancelAnimationFrame(frameId);
  }, [messagesHost, pathname, query]);

  return (
    <>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          data-testid="settings-search-pinned-header"
          className="pointer-events-none absolute inset-x-0 top-0 z-20 px-2.5 pt-2.5 pb-1"
        >
          <label className="pointer-events-auto flex h-8 items-center gap-2 rounded-lg border border-zinc-500 bg-surface-row/90 px-2.5 text-[13px] text-foreground backdrop-blur-sm transition-colors focus-within:border-[var(--gold-line)] focus-within:bg-card">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              ref={searchInputRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              {...searchNavigation.inputProps}
              placeholder="Search settings"
              aria-label="Search settings"
              data-testid="settings-search-input"
              className="h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
            />
            {query.length > 0 ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery("")}
                className="relative flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <XIcon className="size-3" />
              </button>
            ) : (
              <kbd
                aria-hidden
                className="hidden rounded border border-border/80 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground sm:inline-block"
              >
                /
              </kbd>
            )}
          </label>
        </div>
        <div className="settings-search-scroll-fade flex min-h-0 flex-1 flex-col">
          <SidebarContent
            ref={sidebarContentRef}
            className="scroll-pt-[3.875rem] overflow-x-hidden pt-[3.875rem] pb-10"
          >
            {query.trim().length > 0 ? (
              <SidebarGroup
                className="px-2.5 py-1.5"
                data-testid="settings-search-results"
                id={searchNavigation.listId}
                role="listbox"
                aria-label="Settings search results"
              >
                {results.length === 0 ? (
                  <p className="px-2 py-3 text-[12px] text-muted-foreground">
                    No settings match “{query.trim()}”.
                  </p>
                ) : (
                  <SidebarMenu role="presentation" className="gap-0.5">
                    {results.map((result, index) => (
                      <SidebarMenuItem key={`${result.tab}#${result.anchorId}`} role="presentation">
                        <SidebarMenuButton
                          id={searchNavigation.optionId(index)}
                          role="option"
                          tabIndex={-1}
                          aria-selected={index === searchNavigation.activeIndex}
                          isActive={index === searchNavigation.activeIndex}
                          className="h-auto flex-col items-start gap-0.5 py-1.5"
                          onClick={() => handleResultClick(result)}
                        >
                          <span className="truncate text-[13px] text-foreground">
                            {result.title}
                          </span>
                          <span className="truncate text-[11px] text-muted-foreground">
                            {result.tabLabel} · {result.section}
                          </span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    ))}
                  </SidebarMenu>
                )}
              </SidebarGroup>
            ) : null}
            {visibleSettingsNavGroups({ messagesHost }).map((group) => (
              <SidebarGroup
                key={group.label}
                className={cn(query.trim().length > 0 ? "hidden" : "px-2.5 py-1.5")}
              >
                <SidebarGroupLabel className="h-6 px-2 text-[10.5px] font-semibold uppercase tracking-[0.07em] text-sidebar-muted-foreground">
                  {group.label}
                </SidebarGroupLabel>
                <SidebarMenu className="gap-0.5">
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    const active = isSettingsSectionActive(pathname, item.to);
                    return (
                      <SidebarMenuItem key={item.to}>
                        <SidebarMenuButton
                          isActive={active}
                          aria-current={active ? "page" : undefined}
                          className={cn(
                            "settings-nav-item h-8 scroll-mt-[4.5rem] scroll-mb-10 text-[13px]",
                            active && "font-medium",
                          )}
                          render={
                            <Link
                              to={item.to}
                              replace
                              onClick={(event) => handleSectionLinkClick(event, item.to)}
                            />
                          }
                        >
                          <Icon
                            className={cn(
                              "size-4 transition-colors",
                              active && "!text-gold-700 dark:!text-gold-400 !opacity-100",
                            )}
                          />
                          <span className="truncate">{item.label}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroup>
            ))}
          </SidebarContent>
        </div>
      </div>
      <SidebarFooter className="border-t border-sidebar-border/70 p-2.5">
        <div className="flex items-center gap-1">
          <SidebarMenu className="min-w-0 flex-1">
            <SidebarMenuItem>
              <SidebarMenuButton onClick={handleBackClick} className="h-8 text-[13px]">
                <ArrowLeftIcon />
                <span>Back</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </div>
      </SidebarFooter>
      <AccountsAccessConfirmDialog
        open={pendingAccountsNav !== null}
        onConfirm={handleConfirmAccountsNav}
        onCancel={() => setPendingAccountsNav(null)}
      />
    </>
  );
}
