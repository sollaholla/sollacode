import { splitTextRuns } from "@t3tools/client-runtime/preview/text-runs";
import { isPublicWebPreviewUrl } from "@t3tools/shared/preview";
import type { FramePoint } from "@t3tools/shared/remoteFrameGestures";
import { useCallback, useState, type RefObject } from "react";

import { toastManager } from "~/components/ui/toast";
import type { TouchPoint } from "../../remoteControl/touchActionMenu";
import {
  announceArrivingCopy,
  announceClipboardRead,
  copyArrivingText,
  copyTextNow,
  readThisDeviceClipboard,
} from "../../remoteView/remoteClipboard";
import { remoteSearchUrl, type RemoteContextMenuItemId } from "../remoteBrowserInput";
import {
  PASTE_MAX_CHARS,
  type RemoteBrowserContextMenuState,
  type RemoteBrowserDispatchInput,
} from "./remoteBrowserTypes";

export interface UseRemoteBrowserClipboardAndMenuInput {
  readonly dispatchInputRef: RefObject<RemoteBrowserDispatchInput>;
  readonly pagePoint: (
    client: TouchPoint,
    options: { readonly clamp: boolean },
  ) => FramePoint | null;
  readonly pushText: (text: string) => void;
  readonly onOpenInNewTab: ((url: string) => void) | undefined;
}

export interface RemoteBrowserClipboardAndMenuController {
  readonly contextMenu: RemoteBrowserContextMenuState | null;
  readonly openContextMenu: (client: TouchPoint) => Promise<void>;
  readonly closeContextMenu: () => void;
  readonly clearContextMenu: () => void;
  readonly pasteText: (text: string) => void;
  readonly pasteFromThisDevice: () => Promise<void>;
  readonly copySelection: () => void;
  readonly handleContextMenuChoice: (item: RemoteContextMenuItemId) => void;
}

/**
 * Owns clipboard copy/paste helpers and context-menu state + item dispatch for
 * the remote browser mirror.
 */
export function useRemoteBrowserClipboardAndMenu(
  input: UseRemoteBrowserClipboardAndMenuInput,
): RemoteBrowserClipboardAndMenuController {
  const { dispatchInputRef, pagePoint, pushText, onOpenInNewTab } = input;
  const [contextMenu, setContextMenu] = useState<RemoteBrowserContextMenuState | null>(null);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  const openContextMenu = useCallback(
    async (client: TouchPoint) => {
      const position = pagePoint(client, { clamp: true });
      if (position === null) return;
      const result = await dispatchInputRef.current({ kind: "contextMenu", position });
      // A null menu means the page drew its own, which the next frame shows.
      if (result?.contextMenu) setContextMenu({ target: result.contextMenu, at: client });
    },
    [dispatchInputRef, pagePoint],
  );

  const pasteText = useCallback(
    (text: string) => {
      const [head = ""] = splitTextRuns(text, PASTE_MAX_CHARS);
      pushText(head);
    },
    [pushText],
  );

  const copyWithNotice = useCallback(async (value: string, what: string): Promise<boolean> => {
    const copied = await copyTextNow(value);
    toastManager.add(
      copied
        ? { type: "success", title: `${what} copied` }
        : { type: "error", title: `Could not copy the ${what.toLowerCase()}` },
    );
    return copied;
  }, []);

  const pasteFromThisDevice = useCallback(async () => {
    const read = await readThisDeviceClipboard();
    if (read._tag === "Text") pasteText(read.text);
    else announceClipboardRead(read);
  }, [pasteText]);

  /** The strip's Copy: synchronous inside the tap, for Safari's sake. */
  const copySelection = useCallback(() => {
    const selection = dispatchInputRef
      .current({ kind: "readSelection" })
      .then((result) => (result === null ? null : (result.selectionText ?? "")));
    void copyArrivingText(selection).then((outcome) =>
      announceArrivingCopy(outcome, "in the desktop tab"),
    );
  }, [dispatchInputRef]);

  const handleContextMenuChoice = useCallback(
    (item: RemoteContextMenuItemId) => {
      const menu = contextMenu;
      setContextMenu(null);
      if (menu === null) return;
      const { target } = menu;
      switch (item) {
        case "open-link-host":
          onOpenInNewTab?.(target.linkUrl);
          return;
        case "open-link-here":
          if (isPublicWebPreviewUrl(target.linkUrl))
            window.open(target.linkUrl, "_blank", "noopener,noreferrer");
          return;
        case "copy-link":
          void copyWithNotice(target.linkUrl, "Link address");
          return;
        case "open-media-host":
          onOpenInNewTab?.(target.srcUrl);
          return;
        case "copy-media":
          void copyWithNotice(target.srcUrl, "Address");
          return;
        case "undo":
        case "redo":
          void dispatchInputRef.current({ kind: "editCommand", command: item });
          return;
        case "select-all":
          void dispatchInputRef.current({ kind: "editCommand", command: "selectAll" });
          return;
        case "cut":
          void copyWithNotice(target.selectionText, "Text").then((copied) => {
            if (copied) void dispatchInputRef.current({ kind: "editCommand", command: "delete" });
          });
          return;
        case "copy":
          void copyWithNotice(target.selectionText, "Text");
          return;
        case "paste":
          void pasteFromThisDevice();
          return;
        case "search":
          onOpenInNewTab?.(remoteSearchUrl(target.selectionText));
          return;
        case "back":
        case "forward":
        case "reload":
          void dispatchInputRef.current({ kind: "history", action: item });
          return;
        case "copy-page":
          void copyWithNotice(target.pageUrl, "Page address");
          return;
      }
    },
    [contextMenu, copyWithNotice, dispatchInputRef, onOpenInNewTab, pasteFromThisDevice],
  );

  return {
    contextMenu,
    openContextMenu,
    closeContextMenu,
    clearContextMenu: closeContextMenu,
    pasteText,
    pasteFromThisDevice,
    copySelection,
    handleContextMenuChoice,
  };
}
