import * as React from "react";
import { cn } from "~/lib/utils";
import { useIsMobile } from "~/hooks/useMediaQuery";
import {
  resolveSidebarState,
  shouldIgnoreSheetDismiss,
  type ResponsiveSidebarState,
} from "./sidebarState";

export const SIDEBAR_COOKIE_NAME = "sidebar_state";
export const SIDEBAR_COOKIE_MAX_AGE = 60 * 60 * 24 * 7;
export const SIDEBAR_WIDTH = "16rem";
export const SIDEBAR_WIDTH_MOBILE = "min(calc(100vw - var(--spacing(3))), 26rem)";
export const SIDEBAR_WIDTH_ICON = "3rem";
export const SIDEBAR_RESIZE_DEFAULT_MIN_WIDTH = 16 * 16;

export type SidebarContextProps = {
  state: ResponsiveSidebarState;
  open: boolean;
  setOpen: (open: boolean) => void;
  openMobile: boolean;
  setOpenMobile: (open: boolean) => void;
  onMobileSheetOpenChange?: (open: boolean) => void;
  isMobile: boolean;
  toggleSidebar: () => void;
};

export type SidebarResizableOptions = {
  maxWidth?: number;
  minWidth?: number;
  onResize?: (width: number) => void;
  shouldAcceptWidth?: (context: {
    currentWidth: number;
    nextWidth: number;
    rail: HTMLElement;
    side: "left" | "right";
    sidebarRoot: HTMLElement;
    wrapper: HTMLElement;
  }) => boolean;
  storageKey?: string;
};

export type SidebarResolvedResizableOptions = {
  maxWidth: number;
  minWidth: number;
  onResize?: (width: number) => void;
  shouldAcceptWidth?: (context: {
    currentWidth: number;
    nextWidth: number;
    rail: HTMLElement;
    side: "left" | "right";
    sidebarRoot: HTMLElement;
    wrapper: HTMLElement;
  }) => boolean;
  storageKey: string | null;
};

export type SidebarInstanceContextProps = {
  resizable: SidebarResolvedResizableOptions | null;
  side: "left" | "right";
};

export const SidebarContext = React.createContext<SidebarContextProps | null>(null);
export const SidebarInstanceContext = React.createContext<SidebarInstanceContextProps | null>(null);
export const SidebarInsetOverlayContext = React.createContext<React.ReactNode>(null);

export function SidebarInsetOverlayProvider({
  children,
  overlay,
}: {
  children: React.ReactNode;
  overlay: React.ReactNode;
}) {
  return <SidebarInsetOverlayContext value={overlay}>{children}</SidebarInsetOverlayContext>;
}

/**
 * Chrome every inset carries on a phone: a bar above the route's content and
 * one below it. The app shell supplies them once; the inset is what knows
 * where the route's content starts and ends, so it is what places them.
 */
export interface SidebarInsetChrome {
  readonly top: React.ReactNode;
  /** Optional: the phone shell has no bottom chrome. */
  readonly bottom?: React.ReactNode;
}

export const SidebarInsetChromeContext = React.createContext<SidebarInsetChrome>({
  top: null,
  bottom: null,
});

export function SidebarInsetChromeProvider({
  children,
  top,
  bottom,
}: SidebarInsetChrome & { children: React.ReactNode }) {
  const value = React.useMemo(() => ({ top, bottom }), [top, bottom]);
  return <SidebarInsetChromeContext value={value}>{children}</SidebarInsetChromeContext>;
}

export function useSidebar() {
  const context = React.use(SidebarContext);
  if (!context) {
    throw new Error("useSidebar must be used within a SidebarProvider.");
  }

  return context;
}

export function useOptionalSidebar() {
  return React.useContext(SidebarContext);
}

export function useSidebarVisibility() {
  const { isMobile, open, openMobile } = useSidebar();
  return isMobile ? openMobile : open;
}

export function SidebarProvider({
  defaultOpen = true,
  open: openProp,
  onOpenChange: setOpenProp,
  className,
  style,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const isMobile = useIsMobile();
  const [openMobile, setOpenMobileState] = React.useState(false);
  // When the sheet last opened, so a dismissal belonging to the opening tap can
  // be told apart from a real one. See `shouldIgnoreSheetDismiss`.
  const mobileOpenedAtRef = React.useRef(0);
  React.useEffect(() => {
    if (openMobile) mobileOpenedAtRef.current = Date.now();
  }, [openMobile]);
  // Programmatic closes (e.g. picking a chat from the sidebar) must always
  // take effect right away, even within 250ms of opening the drawer.
  const setOpenMobile = React.useCallback((value: boolean | ((current: boolean) => boolean)) => {
    setOpenMobileState(value);
  }, []);
  // Base UI's Sheet onOpenChange carries outside-press dismissals; guard only
  // that path so a trailing touch event from the opening trigger does not
  // bounce the drawer shut before the user sees it.
  const onMobileSheetOpenChange = React.useCallback((next: boolean) => {
    setOpenMobileState((current) => {
      if (
        current &&
        !next &&
        shouldIgnoreSheetDismiss({
          openedAtMs: mobileOpenedAtRef.current,
          nowMs: Date.now(),
        })
      ) {
        return current;
      }
      return next;
    });
  }, []);

  // This is the internal state of the sidebar.
  // We use openProp and setOpenProp for control from outside the component.
  const [_open, _setOpen] = React.useState(defaultOpen);
  const open = openProp ?? _open;
  const setOpen = React.useCallback(
    async (value: boolean | ((value: boolean) => boolean)) => {
      const openState = typeof value === "function" ? value(open) : value;
      if (setOpenProp) {
        setOpenProp(openState);
      } else {
        _setOpen(openState);
      }

      // This sets the cookie to keep the sidebar state.
      await cookieStore.set({
        expires: Date.now() + SIDEBAR_COOKIE_MAX_AGE * 1000,
        name: SIDEBAR_COOKIE_NAME,
        path: "/",
        value: String(openState),
      });
    },
    [setOpenProp, open],
  );

  // Helper to toggle the sidebar.
  const toggleSidebar = React.useCallback(() => {
    return isMobile ? setOpenMobile((open) => !open) : setOpen((open) => !open);
  }, [isMobile, setOpen, setOpenMobile]);

  // We add a state so that we can do data-state="expanded" or "collapsed".
  // This makes it easier to style the sidebar with Tailwind classes.
  const state = resolveSidebarState({ isMobile, open, openMobile });

  const contextValue = React.useMemo<SidebarContextProps>(
    () => ({
      isMobile,
      open,
      openMobile,
      onMobileSheetOpenChange,
      setOpen,
      setOpenMobile,
      state,
      toggleSidebar,
    }),
    [
      state,
      open,
      setOpen,
      isMobile,
      openMobile,
      onMobileSheetOpenChange,
      setOpenMobile,
      toggleSidebar,
    ],
  );

  return (
    <SidebarContext value={contextValue}>
      <div
        // Inset layouts opt into bg-sidebar through className.
        className={cn("group/sidebar-wrapper flex min-h-svh w-full", className)}
        data-sidebar-state={state}
        data-slot="sidebar-wrapper"
        style={
          {
            "--sidebar-width": SIDEBAR_WIDTH,
            "--sidebar-width-icon": SIDEBAR_WIDTH_ICON,
            ...style,
          } as React.CSSProperties
        }
        {...props}
      >
        {children}
      </div>
    </SidebarContext>
  );
}
