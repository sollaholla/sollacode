import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { hasExecutableFileName } from "@t3tools/shared/fileView";
import { memo, type MouseEvent as ReactMouseEvent, useCallback } from "react";

import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
import { useRightPanelOwnerRef } from "../../rightPanelOwner";
import { useRightPanelStore } from "../../rightPanelStore";
import { CHAT_FILE_TAG_CHIP_CLASS_NAME, FileTagChipContent } from "../chat/FileTagChip";
import {
  canOpenFileViewerTab,
  resolveLinkedFilePrimaryAction,
  resolveLocalFileFallback,
} from "../chat/linkedFileBehavior";
import { revealInFileExplorerLabel } from "../preview/fileExplorerLabel";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { reportMarkdownActionFailure } from "./markdownPlugins";

const MARKDOWN_FILE_LINK_CLASS_NAME =
  "chat-markdown-file-link relative cursor-pointer transition-colors hover:bg-accent/70 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11";

export interface MarkdownFileLinkProps {
  href: string;
  targetPath: string;
  iconPath: string;
  displayPath: string;
  workspaceRelativePath: string | null;
  line?: number | undefined;
  label: string;
  copyMarkdown: string;
  theme: "light" | "dark";
  threadRef?: ScopedThreadRef | undefined;
  canRevealOnThisDevice: boolean;
  onOpen: (targetPath: string) => Promise<AtomCommandResult<unknown, unknown>>;
  inspectBeforeOpen: (path: string) => Promise<boolean>;
  onOpenImage?: (() => void) | undefined;
  onOpenInBrowser?:
    | ((panelThreadRef?: ScopedThreadRef) => Promise<AtomCommandResult<unknown, unknown>>)
    | undefined;
  /** Open a file or folder outside the workspace inside the in-app Preview tab. */
  onOpenHostInPreview?:
    | ((
        filePath: string,
        panelThreadRef?: ScopedThreadRef,
      ) => Promise<AtomCommandResult<unknown, unknown>>)
    | undefined;
  /** Open a file outside the workspace in an external browser tab via a signed host link. */
  onOpenFromHost?: ((filePath: string) => void) | undefined;
  className?: string | undefined;
}

function areMarkdownFileLinkPropsEqual(
  previous: Readonly<MarkdownFileLinkProps>,
  next: Readonly<MarkdownFileLinkProps>,
): boolean {
  return (
    previous.href === next.href &&
    previous.targetPath === next.targetPath &&
    previous.iconPath === next.iconPath &&
    previous.displayPath === next.displayPath &&
    previous.workspaceRelativePath === next.workspaceRelativePath &&
    previous.line === next.line &&
    previous.label === next.label &&
    previous.copyMarkdown === next.copyMarkdown &&
    previous.theme === next.theme &&
    previous.threadRef?.environmentId === next.threadRef?.environmentId &&
    previous.threadRef?.threadId === next.threadRef?.threadId &&
    previous.canRevealOnThisDevice === next.canRevealOnThisDevice &&
    previous.onOpen === next.onOpen &&
    previous.inspectBeforeOpen === next.inspectBeforeOpen &&
    previous.onOpenImage === next.onOpenImage &&
    previous.onOpenInBrowser === next.onOpenInBrowser &&
    previous.onOpenHostInPreview === next.onOpenHostInPreview &&
    previous.onOpenFromHost === next.onOpenFromHost &&
    previous.className === next.className
  );
}

export const MarkdownFileLink = memo(function MarkdownFileLink({
  href,
  targetPath,
  iconPath,
  displayPath,
  workspaceRelativePath,
  line,
  label,
  copyMarkdown,
  theme,
  threadRef,
  canRevealOnThisDevice,
  onOpen,
  inspectBeforeOpen,
  onOpenImage,
  onOpenInBrowser,
  onOpenHostInPreview,
  onOpenFromHost,
  className,
}: MarkdownFileLinkProps) {
  const panelThreadRef = useRightPanelOwnerRef(threadRef);
  const handleOpenInEditor = useCallback(() => {
    void (async () => {
      try {
        const result = await onOpen(targetPath);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-editor", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      }
    })();
  }, [onOpen, targetPath]);

  const handleOpenInFilePreview = useCallback(() => {
    if (!threadRef || !workspaceRelativePath) {
      handleOpenInEditor();
      return;
    }
    useRightPanelStore
      .getState()
      .openFile(panelThreadRef ?? threadRef, workspaceRelativePath, line);
  }, [handleOpenInEditor, line, panelThreadRef, threadRef, workspaceRelativePath]);

  /**
   * Open the file with the application the OS has registered for it.
   *
   * This is what a click on a .docx or a ProRes .mov should do: the user asked
   * for the file, and the panel cannot draw it. Falls through to revealing it
   * if the bridge refuses, so the click still ends somewhere.
   */
  const handleOpenInDefaultApp = useCallback(() => {
    const bridge = window.desktopBridge;
    if (!bridge?.openPath) {
      handleOpenInEditor();
      return;
    }
    void bridge.openPath(iconPath).then(
      (failure) => {
        if (failure === "") return;
        // Same trap as reveal: the bridge speaks for this computer's
        // filesystem, and the workspace may not be on it. Let the panel, which
        // reads through the owning environment, answer before we claim the
        // file is missing.
        if (
          resolveLocalFileFallback({
            hasThreadRef: threadRef !== undefined,
            workspaceRelativePath,
          }) === "preview" &&
          threadRef &&
          workspaceRelativePath
        ) {
          useRightPanelStore
            .getState()
            .openFile(panelThreadRef ?? threadRef, workspaceRelativePath, line);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file",
            description: failure,
          }),
        );
      },
      (cause) => {
        reportMarkdownActionFailure(
          { operation: "open-file-in-default-app", target: iconPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      },
    );
  }, [handleOpenInEditor, iconPath, line, panelThreadRef, threadRef, workspaceRelativePath]);

  const handleRevealInFileExplorer = useCallback(() => {
    const bridge = window.desktopBridge;
    if (!canRevealOnThisDevice || !bridge) {
      handleOpenInEditor();
      return;
    }
    void bridge.revealFile(iconPath).then(
      (revealed) => {
        if (revealed) return;
        // `revealFile` answers for THIS computer's filesystem, but the
        // workspace may live somewhere else - a remote environment, WSL, or a
        // worktree - where the file is perfectly present. Reporting "the file
        // no longer exists" for that case was simply wrong, and it dead-ended
        // a click that the server-backed panel can still satisfy. Try the panel
        // before saying anything: it reads the file through the environment
        // that actually owns it.
        if (
          resolveLocalFileFallback({
            hasThreadRef: threadRef !== undefined,
            workspaceRelativePath,
          }) === "preview" &&
          threadRef &&
          workspaceRelativePath
        ) {
          useRightPanelStore
            .getState()
            .openFile(panelThreadRef ?? threadRef, workspaceRelativePath, line);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to locate file",
            description: "This computer has no file at that path.",
          }),
        );
      },
      (cause) => {
        reportMarkdownActionFailure(
          { operation: "reveal-file-in-explorer", target: iconPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to locate file",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      },
    );
  }, [
    canRevealOnThisDevice,
    handleOpenInEditor,
    iconPath,
    line,
    panelThreadRef,
    threadRef,
    workspaceRelativePath,
  ]);

  const handleOpenInBrowser = useCallback(() => {
    if (!onOpenInBrowser) {
      return;
    }
    void (async () => {
      try {
        const result = await onOpenInBrowser(panelThreadRef ?? threadRef);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file in browser",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-file-in-browser", target: targetPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open file in browser",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      }
    })();
  }, [onOpenInBrowser, panelThreadRef, targetPath, threadRef]);

  const handleOpenHostInPreview = useCallback(() => {
    if (!onOpenHostInPreview) {
      return;
    }
    void (async () => {
      try {
        const result = await onOpenHostInPreview(iconPath, panelThreadRef ?? threadRef);
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
          return;
        }
        reportMarkdownActionFailure(
          { operation: "open-host-file-in-preview", target: iconPath },
          result.cause,
        );
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open in preview",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "open-host-file-in-preview", target: iconPath },
          cause,
        );
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Unable to open in preview",
            description: cause instanceof Error ? cause.message : "An error occurred.",
          }),
        );
      }
    })();
  }, [iconPath, onOpenHostInPreview, panelThreadRef, threadRef]);

  const handleCopy = useCallback(
    (value: string, title: string) => {
      if (typeof window === "undefined" || !navigator.clipboard?.writeText) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Failed to copy ${title.toLowerCase()}`,
            description: "Clipboard API unavailable.",
          }),
        );
        return;
      }

      void navigator.clipboard.writeText(value).then(
        () => {
          toastManager.add({
            type: "success",
            title: `${title} copied`,
            description: value,
          });
        },
        (error) => {
          reportMarkdownActionFailure(
            { operation: "copy-file-path", target: targetPath, copyTarget: title },
            error,
          );
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: `Failed to copy ${title.toLowerCase()}`,
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        },
      );
    },
    [targetPath],
  );

  const handleContextMenu = useCallback(
    async (event: ReactMouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      event.stopPropagation();

      const api = readLocalApi();
      if (!api) return;

      try {
        if (!(await inspectBeforeOpen(iconPath))) return;
        const clicked = await api.contextMenu.show(
          [
            ...(onOpenHostInPreview && workspaceRelativePath === null
              ? ([{ id: "open-host-in-preview", label: "Open in preview tab" }] as const)
              : []),
            { id: "open", label: "Open in editor" },
            ...(onOpenInBrowser
              ? ([{ id: "open-in-browser", label: "Open in integrated browser" }] as const)
              : []),
            ...(onOpenFromHost && workspaceRelativePath === null
              ? ([{ id: "open-from-host", label: "Open in external browser" }] as const)
              : []),
            ...(canRevealOnThisDevice && Boolean(window.desktopBridge?.openPath)
              ? ([{ id: "open-in-default-app", label: "Open in default app" }] as const)
              : []),
            ...(canRevealOnThisDevice
              ? ([
                  {
                    id: "reveal",
                    label: revealInFileExplorerLabel(navigator.platform),
                  },
                ] as const)
              : []),
            { id: "copy-relative", label: "Copy relative path" },
            { id: "copy-full", label: "Copy full path" },
          ] as const,
          { x: event.clientX, y: event.clientY },
        );

        if (clicked === "open-host-in-preview") {
          handleOpenHostInPreview();
          return;
        }
        if (clicked === "open-from-host") {
          onOpenFromHost?.(iconPath);
          return;
        }
        if (clicked === "open") {
          handleOpenInEditor();
          return;
        }
        if (clicked === "open-in-browser") {
          handleOpenInBrowser();
          return;
        }
        if (clicked === "open-in-default-app") {
          handleOpenInDefaultApp();
          return;
        }
        if (clicked === "reveal") {
          handleRevealInFileExplorer();
          return;
        }
        if (clicked === "copy-relative") {
          handleCopy(displayPath, "Relative path");
          return;
        }
        if (clicked === "copy-full") {
          handleCopy(targetPath, "Full path");
        }
      } catch (cause) {
        reportMarkdownActionFailure(
          { operation: "show-file-context-menu", target: targetPath },
          cause,
        );
      }
    },
    [
      displayPath,
      handleCopy,
      handleOpenHostInPreview,
      handleOpenInBrowser,
      handleOpenInDefaultApp,
      handleOpenInEditor,
      handleRevealInFileExplorer,
      canRevealOnThisDevice,
      iconPath,
      inspectBeforeOpen,
      onOpenFromHost,
      onOpenHostInPreview,
      onOpenInBrowser,
      targetPath,
      workspaceRelativePath,
    ],
  );

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={href}
            className={cn(CHAT_FILE_TAG_CHIP_CLASS_NAME, MARKDOWN_FILE_LINK_CLASS_NAME, className)}
            data-markdown-copy={copyMarkdown}
            onClick={async (event) => {
              event.preventDefault();
              event.stopPropagation();
              const action = resolveLinkedFilePrimaryAction({
                filePath: iconPath,
                workspaceRelativePath,
                hasImageAction: onOpenImage !== undefined,
                hasBrowserAction: onOpenInBrowser !== undefined,
                canRevealOnThisDevice,
                canOpenInDefaultApp:
                  canRevealOnThisDevice && Boolean(window.desktopBridge?.openPath),
                canOpenHostInPreview: onOpenHostInPreview !== undefined,
                canOpenViewerTab: canOpenFileViewerTab({
                  viewHref: href,
                  pageOrigin: window.location.origin,
                  isDesktopRuntime: window.desktopBridge !== undefined,
                }),
                canOpenHostLink: onOpenFromHost !== undefined,
              });
              // Reserve a browser tab while the tap still carries user activation.
              const viewerTab =
                action === "viewer" && !hasExecutableFileName(iconPath)
                  ? window.open("", "_blank")
                  : null;
              if (!(await inspectBeforeOpen(iconPath))) {
                viewerTab?.close();
                return;
              }
              switch (action) {
                case "image":
                  onOpenImage?.();
                  return;
                case "browser":
                  handleOpenInBrowser();
                  return;
                case "host-preview":
                  handleOpenHostInPreview();
                  return;
                case "reveal":
                  handleRevealInFileExplorer();
                  return;
                case "editor":
                  handleOpenInEditor();
                  return;
                case "default-app":
                  handleOpenInDefaultApp();
                  return;
                case "viewer":
                  if (viewerTab) {
                    viewerTab.opener = null;
                    viewerTab.location.href = href;
                  }
                  return;
                case "host-link":
                  onOpenFromHost?.(iconPath);
                  return;
                case "preview":
                  handleOpenInFilePreview();
              }
            }}
            onContextMenu={handleContextMenu}
          >
            <FileTagChipContent path={iconPath} label={label} theme={theme} selectable />
          </a>
        }
      />
      <TooltipPopup
        side="top"
        className="max-w-[min(40rem,calc(100vw-2rem))] font-mono text-[11px] leading-tight"
      >
        <div className="markdown-file-link-tooltip-scroll overflow-x-auto whitespace-nowrap">
          {displayPath}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}, areMarkdownFileLinkPropsEqual);
