"use client";

import type { DesktopPreviewColorScheme } from "@t3tools/contracts";
import { isPasskeySiteRefused, passkeySiteForUrl } from "@t3tools/shared/passkeySites";
import {
  Fingerprint,
  KeyRound,
  Minus,
  MoreVertical,
  Plus as PlusIcon,
  RotateCcw,
} from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

import { previewBridge } from "./previewBridge";
import { PreviewCredentialDialog } from "./PreviewCredentialDialog";

const COLOR_SCHEME_OPTIONS: ReadonlyArray<{
  value: DesktopPreviewColorScheme;
  label: string;
}> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

interface Props {
  /** Active preview tab id. Tab-targeting actions are disabled without it. */
  tabId: string | null;
  /** The address the active tab is on, which names the site for passkeys. */
  url: string | null;
  /**
   * True only after the desktop bridge has registered a `webContentsId` for
   * the active tab. Tab-targeting actions throw on the desktop side until
   * then; we disable those items so the menu doesn't fire silent no-ops.
   */
  hasWebContents: boolean;
  /** Current zoom factor as a number (1.0 = 100%). */
  zoomFactor: number;
  /** Emulated `prefers-color-scheme` for the guest page. */
  colorScheme: DesktopPreviewColorScheme;
  /** Fixed viewport modes expose the device toolbar and resize rails. */
  deviceToolbarVisible: boolean;
  /** Switches between fill-panel mode and a fixed responsive viewport. */
  onToggleDeviceToolbar: () => void;
  /** Whether DevTools is currently open for this tab. */
  devToolsOpen?: boolean | undefined;
  /** Toggles DevTools open/closed when supported by the desktop bridge. */
  onToggleDevTools?: (() => void) | undefined;
  /** Whether the separate native always-on-top preview window is open. */
  nativePictureInPicture: boolean;
  /** Toggles the optional native always-on-top preview window. */
  onNativePictureInPicture: () => void;
  /**
   * Runs before an item that changes the page (hard reload, appearance), so
   * using one on an agent's tab takes it over first.
   */
  onPageAction?: () => void;
}

/**
 * Three-dot menu in the chrome row. Wires Hard reload, DevTools, zoom
 * controls, and storage-clearing actions. Only mounted by `PreviewView`
 * when the desktop bridge is present, so we can call it unconditionally.
 */
export function PreviewMoreMenu({
  tabId,
  url,
  hasWebContents,
  zoomFactor,
  colorScheme,
  deviceToolbarVisible,
  onToggleDeviceToolbar,
  devToolsOpen,
  onToggleDevTools,
  nativePictureInPicture,
  onNativePictureInPicture,
  onPageAction,
}: Props) {
  const [credentialsOpen, setCredentialsOpen] = useState(false);
  const [passkeySites, setPasskeySites] = useState<readonly string[]>([]);
  if (!previewBridge) return null;
  const bridge = previewBridge;
  const passkeySite = url ? passkeySiteForUrl(url) : null;
  const passkeysOn = passkeySite !== null && passkeySites.includes(passkeySite);
  const togglePasskeys = () => {
    if (!tabId || !passkeySite) return;
    void bridge.passkeys
      .setSite({ site: passkeySite, enabled: !passkeysOn })
      .then(({ sites }) => {
        setPasskeySites(sites);
        toastManager.add({
          type: "success",
          title: passkeysOn ? `Passkeys off for ${passkeySite}` : `Passkeys on for ${passkeySite}`,
          description: passkeysOn
            ? "Any held here are kept for if you turn this back on."
            : "This page reloaded so it can see them. Add a passkey in the site's security settings.",
        });
        // A page checks for passkey support as it loads.
        return bridge.hardReload(tabId);
      })
      .catch((cause: unknown) => {
        toastManager.add({
          type: "error",
          title: "Could not change passkeys",
          description: cause instanceof Error ? cause.message : undefined,
        });
      });
  };
  const tabDisabled = !tabId || !hasWebContents;
  const callTab = (op: (tabId: string) => Promise<void>) => () => {
    if (!tabId) return;
    void op(tabId).catch(() => undefined);
  };

  const zoomLabel = `${Math.round(zoomFactor * 100)}%`;
  return (
    <>
      <Menu
        onOpenChange={(open) => {
          if (!open) return;
          void bridge.passkeys
            .snapshot()
            .then(({ sites }) => setPasskeySites(sites))
            .catch(() => undefined);
        }}
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <Button variant="ghost" size="icon-xs" type="button" aria-label="Preview menu" />
                }
              />
            }
          >
            <MoreVertical />
          </TooltipTrigger>
          <TooltipPopup>More</TooltipPopup>
        </Tooltip>
        <MenuPopup align="end" sideOffset={6} className="min-w-56">
          <MenuItem
            onClick={() => {
              onPageAction?.();
              callTab(bridge.hardReload)();
            }}
            disabled={tabDisabled}
          >
            Hard reload
          </MenuItem>
          <MenuItem
            onClick={onToggleDevTools ?? callTab(bridge.openDevTools)}
            disabled={tabDisabled}
          >
            {devToolsOpen ? "Close DevTools" : "Open DevTools"}
          </MenuItem>
          <MenuItem onClick={onNativePictureInPicture} disabled={tabDisabled}>
            {nativePictureInPicture
              ? "Close separate preview window"
              : "Open separate preview window"}
          </MenuItem>
          <MenuItem onClick={onToggleDeviceToolbar} disabled={tabDisabled}>
            {deviceToolbarVisible ? "Hide device toolbar" : "Show device toolbar"}
          </MenuItem>
          <MenuSub>
            <MenuSubTrigger disabled={tabDisabled}>Appearance</MenuSubTrigger>
            <MenuSubPopup className="min-w-32">
              <MenuRadioGroup
                value={colorScheme}
                onValueChange={(value) => {
                  if (!tabId) return;
                  onPageAction?.();
                  void bridge
                    .setColorScheme(tabId, value as DesktopPreviewColorScheme)
                    .catch(() => undefined);
                }}
              >
                {COLOR_SCHEME_OPTIONS.map((option) => (
                  <MenuRadioItem key={option.value} value={option.value}>
                    {option.label}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuSubPopup>
          </MenuSub>
          <MenuSeparator />
          {/*
          Zoom row: non-interactive container with sibling MenuItems so keyboard
          arrow navigation reaches Zoom out, Zoom in, and Reset zoom without
          nesting buttons inside role="menuitem".
        */}
          <div className="flex items-center justify-between gap-2 px-2 py-1 text-sm text-foreground">
            <span className={tabDisabled ? "text-muted-foreground opacity-64" : undefined}>
              Zoom
            </span>
            <span className="flex items-center gap-1">
              <MenuItem
                closeOnClick={false}
                onClick={callTab(bridge.zoomOut)}
                aria-label="Zoom out"
                title="Zoom out"
                disabled={tabDisabled}
                className="inline-flex size-7 min-h-7 max-md:min-h-7 pointer-coarse:min-h-7 sm:min-h-7 sm:pointer-coarse:min-h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-input bg-background p-0 text-foreground hover:bg-accent data-highlighted:bg-accent"
              >
                <Minus className="size-3.5" />
              </MenuItem>
              <span className="min-w-12 text-center text-xs tabular-nums text-muted-foreground">
                {zoomLabel}
              </span>
              <MenuItem
                closeOnClick={false}
                onClick={callTab(bridge.zoomIn)}
                aria-label="Zoom in"
                title="Zoom in"
                disabled={tabDisabled}
                className="inline-flex size-7 min-h-7 max-md:min-h-7 pointer-coarse:min-h-7 sm:min-h-7 sm:pointer-coarse:min-h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-input bg-background p-0 text-foreground hover:bg-accent data-highlighted:bg-accent"
              >
                <PlusIcon className="size-3.5" />
              </MenuItem>
              <MenuItem
                closeOnClick={false}
                onClick={callTab(bridge.resetZoom)}
                aria-label="Reset zoom"
                title="Reset zoom"
                disabled={tabDisabled}
                className="inline-flex size-7 min-h-7 max-md:min-h-7 pointer-coarse:min-h-7 sm:min-h-7 sm:pointer-coarse:min-h-7 shrink-0 cursor-pointer items-center justify-center rounded-md p-0 text-muted-foreground hover:bg-accent hover:text-foreground data-highlighted:bg-accent data-highlighted:text-foreground"
              >
                <RotateCcw className="size-3.5" />
              </MenuItem>
            </span>
          </div>
          <MenuSeparator />
          <MenuItem onClick={() => setCredentialsOpen(true)} disabled={tabDisabled}>
            <KeyRound />
            Save password or PIN…
          </MenuItem>
          {passkeySite !== null && !isPasskeySiteRefused(passkeySite) ? (
            <MenuItem onClick={togglePasskeys} disabled={tabDisabled}>
              <Fingerprint />
              {passkeysOn
                ? `Turn off passkeys for ${passkeySite}`
                : `Use passkeys on ${passkeySite}`}
            </MenuItem>
          ) : null}
          <MenuItem onClick={() => void bridge.clearCookies().catch(() => undefined)}>
            Clear cookies
          </MenuItem>
          <MenuItem onClick={() => void bridge.clearCache().catch(() => undefined)}>
            Clear cache
          </MenuItem>
          <MenuItem
            onClick={() =>
              void bridge
                .forgetDownloadDomains()
                .then(() =>
                  toastManager.add({
                    type: "success",
                    title: "Allowed download sites forgotten",
                    description: "Each site will ask again before its next download.",
                  }),
                )
                .catch(() => undefined)
            }
          >
            Forget allowed download sites
          </MenuItem>
        </MenuPopup>
      </Menu>
      <PreviewCredentialDialog
        open={credentialsOpen}
        onOpenChange={setCredentialsOpen}
        tabId={tabId}
      />
    </>
  );
}
