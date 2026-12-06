"use client";

import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type DesktopPreviewColorScheme,
  FILL_PREVIEW_VIEWPORT,
  PreviewTabId,
  type PreviewViewportSetting,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLinkIcon, LoaderCircleIcon, ShieldAlertIcon } from "lucide-react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useComposerHandleContext } from "~/composerHandleContext";
import { shortcutLabelForCommand } from "~/keybindings";
import { previewAnnotationScreenshotFile } from "~/lib/previewAnnotation";
import { ensureLocalApi } from "~/localApi";
import {
  rememberPreviewUrl,
  updatePreviewServerSnapshot,
  useThreadPreviewState,
} from "~/previewStateStore";
import { resolveDiscoveredServerUrl } from "~/browser/browserTargetResolver";
import { useEnvironment, useEnvironmentHttpBaseUrl } from "~/state/environments";
import { previewEnvironment } from "~/state/preview";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { selectThreadPreviewMiniPlayer, usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { useRightPanelStore } from "~/rightPanelStore";

import { previewBridge } from "./previewBridge";
import { subscribePreviewAction } from "./previewActionBus";
import { openPreviewSession } from "./openPreviewSession";
import { PreviewChromeRow } from "./PreviewChromeRow";
import { PreviewDiagnosticsDrawer } from "./PreviewDiagnosticsDrawer";
import { countPreviewDiagnosticIssues } from "./previewDiagnosticsFormat";
import { formatPreviewUrl } from "./previewUrlPresentation";
import { PreviewEmptyState } from "./PreviewEmptyState";
import { PreviewMoreMenu } from "./PreviewMoreMenu";
import {
  commitBrowserViewportChange,
  subscribeBrowserViewportChange,
} from "~/browser/browserViewportActions";
import { resolveResponsiveBrowserViewportSize } from "~/browser/browserViewportLayout";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { PreviewUnreachable } from "./PreviewUnreachable";
import { revealInFileExplorerLabel } from "./fileExplorerLabel";
import { shouldShowPreviewEmptyState } from "./previewEmptyStateLogic";
import { BrowserSurfaceSlot } from "~/browser/BrowserSurfaceSlot";
import { isElectron } from "~/env";
import { isDesktopOwnedConnectionTarget } from "~/connection/desktopLocal";
import { RemoteBrowserFrame } from "./RemoteBrowserFrame";
import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import { useLoadingProgress } from "./useLoadingProgress";
import { usePreviewSession } from "./usePreviewSession";
import { ZoomIndicator } from "./ZoomIndicator";
import { AgentBrowserCursor } from "./AgentBrowserCursor";
import { previewControllerFromAgentControl } from "./previewTabAgentIndicator";
import {
  PreviewAgentControlCover,
  PreviewControlChip,
  PreviewControlOwner,
  previewControlChipState,
  usePreviewTabControl,
} from "./PreviewTabControl";
import { PreviewAccountPrompts } from "./PreviewAccountPrompts";
import { PreviewDownloadApprovalPrompt } from "./PreviewDownloadApprovalPrompt";
import { PreviewDownloadNotice } from "./PreviewDownloadNotice";
import {
  findActiveBrowserRecordingRuntimeTabId,
  startBrowserRecording,
  stopBrowserRecording,
  useActiveBrowserRecordingTabIds,
} from "~/browser/browserRecording";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Button } from "~/components/ui/button";
import {
  inspectPreviewHumanVerification,
  usePreviewHumanVerification,
} from "./previewHumanVerification";

interface Props {
  threadRef: ScopedThreadRef;
  tabId?: string | null;
  configuredUrls?: ReadonlyArray<string> | undefined;
  visible: boolean;
  /** When two browser tabs are docked side-by-side, only the focused or primary pane handles global preview shortcuts. */
  isPrimaryActionTarget?: boolean;
}

const localApi = typeof window === "undefined" ? null : ensureLocalApi();
const mountedVisiblePreviewRoots = new Map<string, HTMLElement | null>();
let lastInteractedPreviewInstanceId: string | null = null;
let previewInstanceSeq = 0;

const NEXT_COLOR_SCHEME: Record<DesktopPreviewColorScheme, DesktopPreviewColorScheme> = {
  system: "light",
  light: "dark",
  dark: "system",
};
const EMPTY_CONSOLE_ENTRIES = Object.freeze([]);
const EMPTY_NETWORK_ENTRIES = Object.freeze([]);
const PREVIEW_SHORTCUT_CONTEXT = { context: { previewFocus: true } } as const;

/**
 * Single-tab preview surface: chrome row on top, one webview below, empty
 * state when no session exists for the thread.
 */
export function PreviewView({
  threadRef,
  tabId: requestedTabId,
  configuredUrls,
  visible,
  isPrimaryActionTarget = true,
}: Props) {
  const [instanceId] = useState(() => `preview-view:${++previewInstanceSeq}`);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [focusUrlNonce, setFocusUrlNonce] = useState<number | undefined>(undefined);
  const [pickActive, setPickActive] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [checkingVerification, setCheckingVerification] = useState(false);
  const activeRecordingTabIds = useActiveBrowserRecordingTabIds();
  const pickActiveRef = useRef(false);
  const isMountedRef = useRef(true);
  const composerHandleRef = useComposerHandleContext();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const previewState = useThreadPreviewState(threadRef);
  const miniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, threadRef),
  );
  const addPreviewAnnotation = useComposerDraftStore((store) => store.addPreviewAnnotation);
  const addImage = useComposerDraftStore((store) => store.addImage);
  const environment = useEnvironment(threadRef.environmentId);
  const locallyHosted =
    isElectron && environment !== null && isDesktopOwnedConnectionTarget(environment.entry.target);
  const localPreviewBridge = locallyHosted ? previewBridge : undefined;
  const environmentHttpBaseUrl = useEnvironmentHttpBaseUrl(threadRef.environmentId);
  const open = useAtomCommand(previewEnvironment.open);
  const resize = useAtomCommand(previewEnvironment.resize, "preview viewport resize");

  usePreviewSession(threadRef);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const tabId = requestedTabId ?? previewState.activeTabId;
  const runtimeTabId = tabId
    ? previewRuntimeTabId(threadRef, previewState.serverEpoch, tabId)
    : null;
  const humanVerification = usePreviewHumanVerification(locallyHosted ? runtimeTabId : null);
  const recordingRuntimeTabId =
    tabId && runtimeTabId
      ? activeRecordingTabIds.has(runtimeTabId)
        ? runtimeTabId
        : findActiveBrowserRecordingRuntimeTabId(threadRef, tabId)
      : null;
  const snapshot = tabId ? (previewState.sessions[tabId] ?? null) : null;
  const desktopOverlay =
    locallyHosted && tabId ? (previewState.desktopByTabId[tabId] ?? null) : null;
  const navStatus = snapshot?.navStatus ?? { _tag: "Idle" as const };
  const url = navStatus._tag === "Idle" ? "" : navStatus.url;
  const loading = desktopOverlay?.loading ?? navStatus._tag === "Loading";
  const canGoBack = desktopOverlay?.canGoBack ?? snapshot?.canGoBack ?? false;
  const canGoForward = desktopOverlay?.canGoForward ?? snapshot?.canGoForward ?? false;
  const refreshDisabled = navStatus._tag === "Idle";
  const isUnreachable = navStatus._tag === "LoadFailed";
  const showEmptyState = shouldShowPreviewEmptyState(snapshot);
  // Off the desktop there is no overlay; the rendering desktop reports who is
  // driving on the tab itself, so a phone can still say an agent has it.
  const controller =
    desktopOverlay?.controller ??
    previewControllerFromAgentControl(snapshot?.agentControl).controller;
  // Who may act on the page: the server's explicit controller, not the
  // desktop's per-command `controller` above (which also reads "agent" while
  // a phone's taps run, since those execute as automation).
  const tabControl = usePreviewTabControl({ threadRef, tabId, snapshot });
  const takeOverTab = tabControl.takeOver;
  const coverShown = Boolean(
    tabControl.view === "agent" && runtimeTabId && snapshot && !showEmptyState && !isUnreachable,
  );
  // Matches the branch below that shows the desktop's tab through RemoteBrowserFrame.
  const remoteFrameShown = Boolean(
    runtimeTabId && snapshot && !showEmptyState && !isUnreachable && !locallyHosted && tabId,
  );
  const controlChipState = previewControlChipState({
    view: tabControl.view,
    driver: controller,
    covered: coverShown,
  });
  const controlOwner =
    controlChipState?.kind === "agent" && snapshot?.controllerThreadId ? (
      <PreviewControlOwner
        browserThread={threadRef}
        controllingThreadId={snapshot.controllerThreadId}
        startedAt={snapshot.agentControlStartedAt}
      />
    ) : null;
  const controlChip =
    controlChipState === null ? null : (
      <PreviewControlChip
        state={controlChipState}
        onGiveBack={tabControl.giveBack}
        owner={controlOwner}
      />
    );
  const unavailableControls =
    controlChipState === null ? null : (
      <PreviewControlChip
        key={tabId}
        state={controlChipState}
        placement="bar"
        onTakeOver={tabControl.takeOver}
        onGiveBack={tabControl.giveBack}
        owner={controlOwner}
      />
    );
  const controlCover = coverShown ? (
    <PreviewAgentControlCover key={tabId} onTakeOver={tabControl.takeOver} />
  ) : null;
  const loadProgress = useLoadingProgress(loading);
  const displayUrl =
    url && environment && environmentHttpBaseUrl
      ? (formatPreviewUrl({
          url,
          environmentLabel: environment.label,
          environmentHttpBaseUrl,
        }) ?? undefined)
      : undefined;
  const viewport = snapshot?.viewport ?? FILL_PREVIEW_VIEWPORT;
  const panelRect = useBrowserSurfaceStore((state) =>
    runtimeTabId ? (state.byTabId[runtimeTabId]?.rect ?? null) : null,
  );
  const reportActivity = useAtomCommand(previewEnvironment.reportActivity, {
    reportFailure: false,
  });
  useEffect(() => {
    if (visible && tabId) {
      void reportActivity({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, tabId, interacted: true },
      });
    }
  }, [visible, tabId, reportActivity, threadRef.environmentId, threadRef.threadId]);
  const lastChromeActivityMs = useRef(0);
  const reportChromeActivity = useCallback(() => {
    if (!tabId || Date.now() - lastChromeActivityMs.current < 1_000) return;
    lastChromeActivityMs.current = Date.now();
    void reportActivity({
      environmentId: threadRef.environmentId,
      // Using the browser's own controls keeps a takeover's hold alive too.
      input: { threadId: threadRef.threadId, tabId, interacted: true, pageInput: true },
    });
  }, [reportActivity, tabId, threadRef.environmentId, threadRef.threadId]);
  const remoteInput = useAtomCommand(previewEnvironment.remoteInput, { reportFailure: false });

  const navigateToResolvedUrl = useCallback(
    async (resolvedUrl: string) => {
      // Navigating from the browser's own controls is taking the tab: the
      // desktop path never passes through the server, so say so first.
      takeOverTab();
      if (runtimeTabId && localPreviewBridge) {
        // Drive the webview imperatively; `usePreviewBridge` mirrors the
        // resolved URL back to the server so other clients stay in sync.
        await localPreviewBridge.navigate(runtimeTabId, resolvedUrl);
        rememberPreviewUrl(threadRef, resolvedUrl);
      } else if (tabId) {
        const result = await remoteInput({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            tabId: PreviewTabId.make(tabId),
            action: { kind: "navigate", url: resolvedUrl },
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        rememberPreviewUrl(threadRef, resolvedUrl);
      } else {
        await openPreviewSession({
          openPreview: open,
          threadRef,
          url: resolvedUrl,
        });
      }
    },
    [localPreviewBridge, open, remoteInput, runtimeTabId, tabId, takeOverTab, threadRef],
  );

  const handleSubmitUrl = useCallback(
    async (next: string) => {
      try {
        await navigateToResolvedUrl(normalizePreviewUrl(next));
      } catch {
        // Server-side `failed` event renders the unreachable view.
      }
    },
    [navigateToResolvedUrl],
  );

  const handleOpenServerUrl = useCallback(
    async (next: string) => {
      try {
        await navigateToResolvedUrl(resolveDiscoveredServerUrl(threadRef.environmentId, next));
      } catch {
        // Server-side `failed` event renders the unreachable view.
      }
    },
    [navigateToResolvedUrl, threadRef.environmentId],
  );

  // Clients without the environment's local guest send browser commands to
  // the owning desktop through the same path as taps in the mirrored frame.
  const dispatchRemoteHistory = useCallback(
    (action: "back" | "forward" | "reload") => {
      if (!tabId) return;
      void remoteInput({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          tabId: PreviewTabId.make(tabId),
          action: { kind: "history", action },
        },
      });
    },
    [remoteInput, tabId, threadRef.environmentId, threadRef.threadId],
  );

  const handleRefresh = useCallback(() => {
    if (humanVerification) return;
    takeOverTab();
    if (localPreviewBridge && runtimeTabId) {
      void localPreviewBridge.refresh(runtimeTabId);
      return;
    }
    dispatchRemoteHistory("reload");
  }, [dispatchRemoteHistory, humanVerification, localPreviewBridge, runtimeTabId, takeOverTab]);

  const handleCheckHumanVerification = useCallback(async () => {
    const bridge = localPreviewBridge;
    if (!bridge || !runtimeTabId) return;
    setCheckingVerification(true);
    try {
      const result = await inspectPreviewHumanVerification({
        runtimeTabId,
        force: true,
        evaluate: (expression) =>
          bridge.automation.evaluate(runtimeTabId, {
            expression,
            awaitPromise: true,
            returnByValue: true,
          }),
      });
      toastManager.add(
        result
          ? {
              type: "warning",
              title: "Verification is still active",
              description: "Finish the challenge manually in this tab, then check again.",
            }
          : {
              type: "success",
              title: "Browser automation resumed",
              description: "The verification gate is no longer visible in this tab.",
            },
      );
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "Could not check the verification page",
        description: error instanceof Error ? error.message : "The browser tab is unavailable.",
      });
    } finally {
      setCheckingVerification(false);
    }
  }, [localPreviewBridge, runtimeTabId]);

  const handleOpenRemoteInNewTab = useCallback(
    async (url: string) => {
      const result = await openPreviewSession({ openPreview: open, threadRef, url });
      if (result._tag === "Failure") {
        toastManager.add({
          type: "error",
          title: "Could not open a new tab",
          description: "The desktop browser did not open the link.",
        });
      }
    },
    [open, threadRef],
  );

  const handleOpenVerificationResource = useCallback(
    async (resourceUrl: string) => {
      const result = await openPreviewSession({
        openPreview: open,
        threadRef,
        url: resourceUrl,
      });
      if (result._tag === "Failure") {
        toastManager.add({
          type: "error",
          title: "Could not open the Cloudflare resource",
          description: "The original verification tab was left unchanged.",
        });
      }
    },
    [open, threadRef],
  );

  const handleZoomIn = useCallback(() => {
    if (localPreviewBridge && runtimeTabId) void localPreviewBridge.zoomIn(runtimeTabId);
  }, [localPreviewBridge, runtimeTabId]);

  const handleZoomOut = useCallback(() => {
    if (localPreviewBridge && runtimeTabId) void localPreviewBridge.zoomOut(runtimeTabId);
  }, [localPreviewBridge, runtimeTabId]);

  const handleResetZoom = useCallback(() => {
    if (localPreviewBridge && runtimeTabId) void localPreviewBridge.resetZoom(runtimeTabId);
  }, [localPreviewBridge, runtimeTabId]);

  const handleViewportChange = useCallback(
    async (nextViewport: PreviewViewportSetting) => {
      if (!tabId) return;
      const result = await resize({
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          tabId,
          viewport: nextViewport,
        },
      });
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: "Unable to resize browser viewport",
          description: error instanceof Error ? error.message : "An error occurred.",
        });
        throw error;
      }
      updatePreviewServerSnapshot(threadRef, result.value);
    },
    [resize, tabId, threadRef],
  );

  const consoleEntries = desktopOverlay?.consoleEntries ?? EMPTY_CONSOLE_ENTRIES;
  const networkEntries = desktopOverlay?.networkEntries ?? EMPTY_NETWORK_ENTRIES;
  const diagnosticCounts = useMemo(
    () => countPreviewDiagnosticIssues(consoleEntries, networkEntries),
    [consoleEntries, networkEntries],
  );
  const shortcutPlatform = typeof navigator !== "undefined" ? navigator.platform : "";
  const pickShortcutLabel = shortcutLabelForCommand(keybindings, "preview.pickElement", {
    ...PREVIEW_SHORTCUT_CONTEXT,
    platform: shortcutPlatform,
  });
  const deviceToolbarShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "preview.toggleDeviceToolbar",
    { ...PREVIEW_SHORTCUT_CONTEXT, platform: shortcutPlatform },
  );
  const diagnosticsShortcutLabel = shortcutLabelForCommand(keybindings, "preview.toggleConsole", {
    ...PREVIEW_SHORTCUT_CONTEXT,
    platform: shortcutPlatform,
  });
  const devToolsShortcutLabel = shortcutLabelForCommand(keybindings, "preview.toggleDevTools", {
    ...PREVIEW_SHORTCUT_CONTEXT,
    platform: shortcutPlatform,
  });

  const handleToggleDeviceToolbar = useCallback(() => {
    if (!runtimeTabId) return;
    if (viewport._tag !== "fill") {
      void commitBrowserViewportChange(runtimeTabId, FILL_PREVIEW_VIEWPORT).catch(() => undefined);
      return;
    }

    const responsiveSize = panelRect
      ? resolveResponsiveBrowserViewportSize(panelRect, desktopOverlay?.zoomFactor)
      : { width: 1024, height: 768 };
    void commitBrowserViewportChange(runtimeTabId, { _tag: "freeform", ...responsiveSize }).catch(
      () => undefined,
    );
  }, [desktopOverlay?.zoomFactor, panelRect, runtimeTabId, viewport._tag]);

  const handleCycleColorScheme = useCallback(() => {
    if (!localPreviewBridge || !runtimeTabId) return;
    takeOverTab();
    const current = desktopOverlay?.colorScheme ?? "system";
    const next = NEXT_COLOR_SCHEME[current];
    void localPreviewBridge.setColorScheme(runtimeTabId, next).catch(() => undefined);
  }, [desktopOverlay?.colorScheme, localPreviewBridge, runtimeTabId, takeOverTab]);

  const handleToggleDevTools = useCallback(() => {
    if (!localPreviewBridge || !runtimeTabId) return;
    const operation = localPreviewBridge.toggleDevTools ?? localPreviewBridge.openDevTools;
    void operation(runtimeTabId).catch(() => undefined);
  }, [localPreviewBridge, runtimeTabId]);

  const handleToggleDiagnostics = useCallback(() => {
    setDiagnosticsOpen((open) => !open);
  }, []);

  const handleClearDiagnostics = useCallback(() => {
    if (!localPreviewBridge || !runtimeTabId) return;
    void localPreviewBridge.clearDiagnostics?.(runtimeTabId).catch(() => undefined);
  }, [localPreviewBridge, runtimeTabId]);

  const handleSendDiagnosticsToAgent = useCallback(
    (markdown: string) => {
      const store =
        typeof useComposerDraftStore.getState === "function"
          ? useComposerDraftStore.getState()
          : null;
      const existing =
        composerHandleRef?.current?.readSnapshot().value ??
        store?.getComposerDraft(threadRef)?.prompt ??
        "";
      const leadingSeparator =
        existing.length === 0
          ? ""
          : existing.endsWith("\n\n")
            ? ""
            : existing.endsWith("\n")
              ? "\n"
              : "\n\n";
      const inserted =
        composerHandleRef?.current?.insertTextAtEnd(`${leadingSeparator}${markdown}\n`) ?? false;
      if (!inserted && store) {
        store.setPrompt(threadRef, `${existing}${leadingSeparator}${markdown}\n`);
      }
      toastManager.add({
        type: "success",
        title: "Added browser diagnostics to composer",
      });
    },
    [composerHandleRef, threadRef],
  );

  useEffect(() => {
    if (!runtimeTabId) return;
    return subscribeBrowserViewportChange(runtimeTabId, handleViewportChange);
  }, [handleViewportChange, runtimeTabId]);

  const handleBack = useCallback(() => {
    takeOverTab();
    if (localPreviewBridge && runtimeTabId) {
      void localPreviewBridge.goBack(runtimeTabId);
      return;
    }
    dispatchRemoteHistory("back");
  }, [dispatchRemoteHistory, localPreviewBridge, runtimeTabId, takeOverTab]);

  const handleForward = useCallback(() => {
    takeOverTab();
    if (localPreviewBridge && runtimeTabId) {
      void localPreviewBridge.goForward(runtimeTabId);
      return;
    }
    dispatchRemoteHistory("forward");
  }, [dispatchRemoteHistory, localPreviewBridge, runtimeTabId, takeOverTab]);

  const handleOpenInBrowser = useCallback(() => {
    if (!localApi || !url) return;
    void localApi.shell.openExternal(url).catch(() => undefined);
  }, [url]);

  const handlePictureInPicture = useCallback(() => {
    if (!tabId) return;
    if (miniPlayer?.tabId === tabId) {
      usePreviewMiniPlayerStore.getState().close(threadRef);
      return;
    }
    usePreviewMiniPlayerStore.getState().open(threadRef, tabId);
    useRightPanelStore.getState().close(threadRef);
  }, [miniPlayer?.tabId, tabId, threadRef]);

  const handleNativePictureInPicture = useCallback(() => {
    if (!localPreviewBridge || !runtimeTabId) return;
    const operation = desktopOverlay?.pictureInPicture
      ? localPreviewBridge.pictureInPicture.close
      : localPreviewBridge.pictureInPicture.open;
    void operation(runtimeTabId).catch((error) => {
      toastManager.add({
        type: "error",
        title: "Unable to update popped-out preview",
        description: error instanceof Error ? error.message : "An error occurred.",
      });
    });
  }, [desktopOverlay?.pictureInPicture, localPreviewBridge, runtimeTabId]);

  const handleCapture = useCallback(
    (record: boolean) => {
      if (!localPreviewBridge || !runtimeTabId || !tabId) return;
      const bridge = localPreviewBridge;
      if (record && recordingRuntimeTabId) {
        void stopBrowserRecording(recordingRuntimeTabId).then(
          (artifact) => {
            if (!artifact) return;
            let pathCopied = false;
            let toastId: ReturnType<typeof toastManager.add>;

            const copyPath = () => {
              if (!navigator.clipboard?.writeText) {
                toastManager.update(
                  toastId,
                  stackedThreadToast({
                    type: "error",
                    title: "Unable to copy recording path",
                    description: "Clipboard API unavailable.",
                    actionProps: revealAction,
                  }),
                );
                return;
              }

              void navigator.clipboard.writeText(artifact.path).then(
                () => {
                  pathCopied = true;
                  updateRecordingToast();
                  window.setTimeout(() => {
                    pathCopied = false;
                    updateRecordingToast();
                  }, 2_000);
                },
                (error) => {
                  toastManager.update(
                    toastId,
                    stackedThreadToast({
                      type: "error",
                      title: "Unable to copy recording path",
                      description: error instanceof Error ? error.message : "An error occurred.",
                      actionProps: revealAction,
                    }),
                  );
                },
              );
            };

            const revealAction = {
              children: revealInFileExplorerLabel(navigator.platform),
              onClick: () => void bridge.revealArtifact(artifact.path),
            };
            const updateRecordingToast = () => {
              toastManager.update(
                toastId,
                stackedThreadToast({
                  type: "success",
                  title: "Recording saved",
                  actionProps: revealAction,
                  data: {
                    secondaryActionProps: {
                      children: pathCopied ? "Copied!" : "Copy path",
                      disabled: pathCopied,
                      onClick: copyPath,
                    },
                    secondaryActionVariant: "outline",
                  },
                }),
              );
            };

            toastId = toastManager.add(
              stackedThreadToast({
                type: "success",
                title: "Recording saved",
                actionProps: revealAction,
                data: {
                  secondaryActionProps: {
                    children: "Copy path",
                    onClick: copyPath,
                  },
                  secondaryActionVariant: "outline",
                },
              }),
            );
          },
          (error) => {
            toastManager.add({
              type: "error",
              title: "Unable to stop recording",
              description: error instanceof Error ? error.message : "An error occurred.",
            });
          },
        );
        return;
      }
      if (record) {
        void startBrowserRecording(runtimeTabId, threadRef, tabId).catch((error) => {
          toastManager.add({
            type: "error",
            title: "Unable to start recording",
            description: error instanceof Error ? error.message : "An error occurred.",
          });
        });
        return;
      }
      void bridge.captureScreenshot(runtimeTabId).then(
        (artifact) => {
          const revealAction = {
            children: revealInFileExplorerLabel(navigator.platform),
            onClick: () => void bridge.revealArtifact(artifact.path),
          };
          let pathCopied = false;
          let imageCopied = false;
          let toastId: ReturnType<typeof toastManager.add>;

          const updateScreenshotToast = (
            type: "success" | "error" = "success",
            title = "Screenshot saved",
            description?: string,
          ) => {
            toastManager.update(
              toastId,
              stackedThreadToast({
                type,
                title,
                description,
                actionProps: {
                  children: imageCopied ? "Copied!" : "Copy image",
                  disabled: imageCopied,
                  onClick: copyImage,
                },
                data: {
                  additionalActions: [
                    {
                      id: "copy-path",
                      props: {
                        children: pathCopied ? "Copied!" : "Copy path",
                        disabled: pathCopied,
                        onClick: copyPath,
                      },
                    },
                  ],
                  secondaryActionProps: {
                    ...revealAction,
                  },
                  secondaryActionVariant: "outline",
                },
              }),
            );
          };

          const copyPath = () => {
            if (!navigator.clipboard?.writeText) {
              updateScreenshotToast(
                "error",
                "Unable to copy screenshot path",
                "Clipboard API unavailable.",
              );
              return;
            }

            void navigator.clipboard.writeText(artifact.path).then(
              () => {
                pathCopied = true;
                updateScreenshotToast();
                window.setTimeout(() => {
                  pathCopied = false;
                  updateScreenshotToast();
                }, 2_000);
              },
              (error) => {
                updateScreenshotToast(
                  "error",
                  "Unable to copy screenshot path",
                  error instanceof Error ? error.message : "An error occurred.",
                );
              },
            );
          };

          const copyImage = () => {
            void bridge.copyArtifactToClipboard(artifact.path).then(
              () => {
                imageCopied = true;
                updateScreenshotToast();
                window.setTimeout(() => {
                  imageCopied = false;
                  updateScreenshotToast();
                }, 2_000);
              },
              (error) => {
                updateScreenshotToast(
                  "error",
                  "Unable to copy screenshot",
                  error instanceof Error ? error.message : "An error occurred.",
                );
              },
            );
          };

          toastId = toastManager.add(
            stackedThreadToast({
              type: "success",
              title: "Screenshot saved",
              actionProps: {
                children: "Copy image",
                onClick: copyImage,
              },
              data: {
                additionalActions: [
                  {
                    id: "copy-path",
                    props: {
                      children: "Copy path",
                      onClick: copyPath,
                    },
                  },
                ],
                secondaryActionProps: {
                  ...revealAction,
                },
                secondaryActionVariant: "outline",
              },
            }),
          );
        },
        (error) => {
          toastManager.add({
            type: "error",
            title: "Unable to capture screenshot",
            description: error instanceof Error ? error.message : "An error occurred.",
          });
        },
      );
    },
    [localPreviewBridge, recordingRuntimeTabId, runtimeTabId, tabId, threadRef],
  );

  const handleRecord = useCallback(() => {
    handleCapture(true);
  }, [handleCapture]);

  const handlePickElement = useCallback(() => {
    if (!localPreviewBridge || !runtimeTabId) return;
    if (pickActiveRef.current) {
      void localPreviewBridge.cancelPickElement(runtimeTabId).catch(() => undefined);
      return;
    }
    // Snapshot whatever the user was focused on (typically the chat
    // composer textarea or the chrome-row pick button) BEFORE main steals
    // focus into the guest webContents. We restore it when the pick
    // resolves so the user's typing context isn't lost — otherwise after
    // every pick they'd have to click back into the textarea.
    const previouslyFocused =
      typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
    pickActiveRef.current = true;
    setPickActive(true);
    void (async () => {
      try {
        const annotation = await localPreviewBridge.pickElement(runtimeTabId);
        if (!annotation) return;
        addPreviewAnnotation(threadRef, annotation);
        const screenshotFile = await previewAnnotationScreenshotFile(annotation);
        if (screenshotFile && annotation.screenshot) {
          addImage(threadRef, {
            type: "image",
            id: annotation.id,
            name: screenshotFile.name,
            mimeType: screenshotFile.type,
            sizeBytes: screenshotFile.size,
            previewUrl: annotation.screenshot.dataUrl,
            file: screenshotFile,
          });
        }
      } catch {
        // Picker failed (e.g. webview navigated). Treat as silent cancel.
      } finally {
        pickActiveRef.current = false;
        // Avoid `setState on unmounted component` if the panel/thread closed
        // while the pick was in flight.
        if (isMountedRef.current) setPickActive(false);
        // Best-effort: restore focus to whatever the user had before the
        // pick stole it into the guest webContents. Skip if the previously-
        // focused element was unmounted or is no longer focusable.
        if (
          previouslyFocused &&
          previouslyFocused.isConnected &&
          typeof previouslyFocused.focus === "function"
        ) {
          try {
            previouslyFocused.focus({ preventScroll: true });
          } catch {
            // Some elements throw on .focus() (detached iframes, etc.).
          }
        }
      }
    })();
  }, [addImage, addPreviewAnnotation, localPreviewBridge, runtimeTabId, threadRef]);

  // If the active tab changes mid-pick (close, thread switch, hot restart),
  // tell main to tear down the in-flight session AND reset our local toggle
  // state so the button doesn't get stuck pressed against a stale tab id.
  useEffect(() => {
    return () => {
      if (!pickActiveRef.current) return;
      pickActiveRef.current = false;
      if (localPreviewBridge && runtimeTabId) {
        void localPreviewBridge.cancelPickElement(runtimeTabId).catch(() => undefined);
      }
      if (isMountedRef.current) setPickActive(false);
    };
  }, [localPreviewBridge, runtimeTabId]);

  useEffect(() => {
    if (!visible) return;
    mountedVisiblePreviewRoots.set(instanceId, rootRef.current);
    return () => {
      mountedVisiblePreviewRoots.delete(instanceId);
      if (lastInteractedPreviewInstanceId === instanceId) {
        lastInteractedPreviewInstanceId = null;
      }
    };
  }, [instanceId, visible]);

  const canUseDiagnostics = Boolean(localPreviewBridge && tabId && !showEmptyState);

  // Subscribe only while visible; `toggle-panel` is owned by ChatView's
  // URL-aware handler regardless of whether the panel is currently mounted.
  useEffect(() => {
    if (!visible) return;
    return subscribePreviewAction((action) => {
      let isTarget = true;
      if (mountedVisiblePreviewRoots.size > 1) {
        const activeElement = typeof document !== "undefined" ? document.activeElement : null;
        const focusedWebviewTabId =
          activeElement instanceof Element
            ? (activeElement.closest("[data-preview-tab]")?.getAttribute("data-preview-tab") ??
              null)
            : null;
        if (focusedWebviewTabId !== null) {
          isTarget = runtimeTabId === focusedWebviewTabId;
        } else {
          let focusedInstanceId: string | null = null;
          if (activeElement !== null) {
            for (const [candidateId, candidateRoot] of mountedVisiblePreviewRoots) {
              if (candidateRoot?.contains(activeElement)) {
                focusedInstanceId = candidateId;
                break;
              }
            }
          }
          if (focusedInstanceId !== null) {
            isTarget = focusedInstanceId === instanceId;
          } else if (
            lastInteractedPreviewInstanceId !== null &&
            mountedVisiblePreviewRoots.has(lastInteractedPreviewInstanceId)
          ) {
            isTarget = lastInteractedPreviewInstanceId === instanceId;
          } else {
            isTarget = isPrimaryActionTarget;
          }
        }
      }
      if (!isTarget) return;
      switch (action) {
        case "refresh":
          handleRefresh();
          return;
        case "focus-url":
          setFocusUrlNonce((value) => (value ?? 0) + 1);
          return;
        case "zoom-in":
          handleZoomIn();
          return;
        case "zoom-out":
          handleZoomOut();
          return;
        case "reset-zoom":
          handleResetZoom();
          return;
        case "pick-element":
          if (localPreviewBridge && tabId && !isUnreachable) handlePickElement();
          return;
        case "toggle-device-toolbar":
          if (localPreviewBridge && tabId && desktopOverlay?.hasWebContents) {
            handleToggleDeviceToolbar();
          }
          return;
        case "toggle-devtools":
          if (localPreviewBridge && tabId && desktopOverlay?.hasWebContents) {
            handleToggleDevTools();
          }
          return;
        case "toggle-console":
          if (canUseDiagnostics || diagnosticsOpen) {
            handleToggleDiagnostics();
          }
          return;
        case "toggle-panel":
          return;
      }
    });
  }, [
    canUseDiagnostics,
    desktopOverlay?.hasWebContents,
    diagnosticsOpen,
    handlePickElement,
    handleRefresh,
    handleResetZoom,
    handleToggleDeviceToolbar,
    handleToggleDevTools,
    handleToggleDiagnostics,
    handleZoomIn,
    handleZoomOut,
    instanceId,
    isPrimaryActionTarget,
    isUnreachable,
    localPreviewBridge,
    runtimeTabId,
    tabId,
    visible,
  ]);

  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-thread-key={scopedThreadKey(threadRef)}
      onPointerDownCapture={() => {
        lastInteractedPreviewInstanceId = instanceId;
        reportChromeActivity();
      }}
      onFocusCapture={() => {
        lastInteractedPreviewInstanceId = instanceId;
      }}
      onKeyDownCapture={() => {
        lastInteractedPreviewInstanceId = instanceId;
        reportChromeActivity();
      }}
    >
      <PreviewChromeRow
        url={url}
        displayUrl={displayUrl}
        loading={loading}
        loadProgress={loadProgress}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        refreshDisabled={refreshDisabled || humanVerification !== null}
        focusUrlNonce={focusUrlNonce}
        onBack={handleBack}
        onForward={handleForward}
        onRefresh={handleRefresh}
        onSubmit={(next) => void handleSubmitUrl(next)}
        onOpenInBrowser={tabId ? handleOpenInBrowser : undefined}
        onCapture={localPreviewBridge && tabId ? handleCapture : undefined}
        onRecord={localPreviewBridge && tabId ? handleRecord : undefined}
        captureDisabled={!desktopOverlay || isUnreachable}
        recording={recordingRuntimeTabId !== null}
        onPictureInPicture={localPreviewBridge && tabId ? handlePictureInPicture : undefined}
        pictureInPicture={miniPlayer?.tabId === tabId}
        pictureInPictureDisabled={!desktopOverlay?.hasWebContents || isUnreachable}
        onPickElement={localPreviewBridge && tabId ? handlePickElement : undefined}
        pickActive={pickActive}
        // Disable when there's no tab (nothing to pick on) OR the page
        // failed to load (a React overlay covers the webview, so the
        // user wouldn't be able to actually click anything underneath).
        pickDisabled={!tabId || isUnreachable}
        pickDisabledReason={
          isUnreachable ? "Page didn't load — pick unavailable until the page renders" : undefined
        }
        pickShortcutLabel={pickShortcutLabel}
        onToggleDeviceToolbar={localPreviewBridge && tabId ? handleToggleDeviceToolbar : undefined}
        deviceToolbarActive={viewport._tag !== "fill"}
        deviceToolbarDisabled={!desktopOverlay?.hasWebContents}
        deviceToolbarShortcutLabel={deviceToolbarShortcutLabel}
        colorScheme={desktopOverlay?.colorScheme ?? "system"}
        onCycleColorScheme={localPreviewBridge && tabId ? handleCycleColorScheme : undefined}
        colorSchemeDisabled={!desktopOverlay?.hasWebContents}
        onToggleDiagnostics={localPreviewBridge && tabId ? handleToggleDiagnostics : undefined}
        diagnosticsOpen={diagnosticsOpen}
        diagnosticsErrorCount={diagnosticCounts.totalErrorCount}
        diagnosticsDisabled={!diagnosticsOpen && !canUseDiagnostics}
        diagnosticsShortcutLabel={diagnosticsShortcutLabel}
        onToggleDevTools={localPreviewBridge && tabId ? handleToggleDevTools : undefined}
        devToolsOpen={desktopOverlay?.devToolsOpen ?? false}
        devToolsDisabled={!desktopOverlay?.hasWebContents}
        devToolsShortcutLabel={devToolsShortcutLabel}
        trailingActions={
          localPreviewBridge ? (
            <PreviewMoreMenu
              tabId={runtimeTabId}
              url={url || null}
              hasWebContents={desktopOverlay?.hasWebContents ?? false}
              zoomFactor={desktopOverlay?.zoomFactor ?? 1}
              colorScheme={desktopOverlay?.colorScheme ?? "system"}
              deviceToolbarVisible={viewport._tag !== "fill"}
              onToggleDeviceToolbar={handleToggleDeviceToolbar}
              devToolsOpen={desktopOverlay?.devToolsOpen ?? false}
              onToggleDevTools={handleToggleDevTools}
              nativePictureInPicture={desktopOverlay?.pictureInPicture ?? false}
              onNativePictureInPicture={handleNativePictureInPicture}
              onPageAction={takeOverTab}
            />
          ) : null
        }
      />

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {runtimeTabId && snapshot && !showEmptyState ? (
          locallyHosted ? (
            <BrowserSurfaceSlot
              key={runtimeTabId}
              tabId={runtimeTabId}
              visible={visible && !isUnreachable}
              audible={visible && !isUnreachable}
              className="absolute inset-0 h-full w-full"
            />
          ) : tabId && !isUnreachable ? (
            // Non-Electron clients (phone Safari over Tailscale, plain
            // browsers) have no local guest to present; show the desktop
            // host's rendered tab and forward touches to it instead.
            <RemoteBrowserFrame
              key={tabId}
              threadRef={threadRef}
              tabId={tabId}
              agentControl={snapshot.agentControl ?? "none"}
              inputBlocked={tabControl.view === "agent"}
              pageOverlay={
                <>
                  {controlCover}
                  {controlChip}
                </>
              }
              unavailableControls={unavailableControls}
              visible={visible && !isUnreachable}
              className="absolute inset-0 h-full w-full"
              onOpenInNewTab={(url) => void handleOpenRemoteInNewTab(url)}
            />
          ) : null
        ) : null}
        {showEmptyState ? (
          <PreviewEmptyState
            environmentId={threadRef.environmentId}
            configuredUrls={configuredUrls}
            recentlySeenUrls={previewState.recentlySeenUrls}
            onOpenUrl={(next) => void handleOpenServerUrl(next)}
          />
        ) : null}
        {snapshot && desktopOverlay ? (
          <ZoomIndicator zoomFactor={desktopOverlay.zoomFactor} />
        ) : null}
        {desktopOverlay && !showEmptyState && !isUnreachable ? (
          <PreviewDownloadNotice downloads={desktopOverlay.downloads} />
        ) : null}
        {desktopOverlay && !showEmptyState && !isUnreachable ? (
          <PreviewDownloadApprovalPrompt approvals={desktopOverlay.pendingDownloadApprovals} />
        ) : null}
        {desktopOverlay && !showEmptyState && !isUnreachable ? (
          <PreviewAccountPrompts prompts={desktopOverlay.accountPrompts} />
        ) : null}
        {runtimeTabId && desktopOverlay && !showEmptyState && !isUnreachable ? (
          <AgentBrowserCursor
            tabId={runtimeTabId}
            zoomFactor={desktopOverlay.zoomFactor}
            // While automation is holding off for the user, no agent is driving,
            // so the agent cursor stays hidden.
            controller={controller === "waiting-for-user" ? "none" : controller}
          />
        ) : null}
        {!remoteFrameShown && !showEmptyState && !isUnreachable ? (
          <>
            {controlCover}
            {controlChip}
          </>
        ) : null}
        {humanVerification ? (
          <div className="absolute inset-x-3 top-3 z-50 mx-auto max-w-2xl rounded-xl border border-amber-500/40 bg-background/95 p-3 shadow-xl backdrop-blur">
            <div className="flex items-start gap-2.5">
              <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full bg-amber-500/12 text-amber-700 dark:text-amber-400">
                <ShieldAlertIcon className="size-4" aria-hidden />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <p className="text-sm font-semibold">Human verification needed</p>
                  {humanVerification.code ? (
                    <span className="rounded bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 dark:text-amber-400">
                      {humanVerification.code}
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  Automation is paused for this tab. Complete the challenge manually here, keeping
                  this page and network connection in place. Because this is an embedded browser
                  with automation attached, manual completion is best-effort.
                </p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Button
                    size="xs"
                    type="button"
                    disabled={checkingVerification}
                    onClick={() => void handleCheckHumanVerification()}
                  >
                    {checkingVerification ? (
                      <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" />
                    ) : null}
                    Check again
                  </Button>
                  <Button
                    size="xs"
                    type="button"
                    variant="outline"
                    onClick={() =>
                      void handleOpenVerificationResource(humanVerification.compatibilityCheckUrl)
                    }
                  >
                    Compatibility check <ExternalLinkIcon />
                  </Button>
                  <Button
                    size="xs"
                    type="button"
                    variant="ghost"
                    onClick={() =>
                      void handleOpenVerificationResource(humanVerification.feedbackUrl)
                    }
                  >
                    Report issue <ExternalLinkIcon />
                  </Button>
                </div>
              </div>
            </div>
          </div>
        ) : null}
        {navStatus._tag === "LoadFailed" ? (
          <div className="absolute inset-0 z-10 bg-background">
            <PreviewUnreachable
              url={navStatus.url}
              code={navStatus.code}
              description={navStatus.description}
              onReload={handleRefresh}
            />
          </div>
        ) : null}
      </div>
      {showEmptyState || isUnreachable ? unavailableControls : null}
      {diagnosticsOpen && canUseDiagnostics ? (
        <PreviewDiagnosticsDrawer
          pageUrl={url}
          consoleEntries={consoleEntries}
          networkEntries={networkEntries}
          onClear={handleClearDiagnostics}
          onSendToAgent={handleSendDiagnosticsToAgent}
          onClose={() => setDiagnosticsOpen(false)}
        />
      ) : null}
    </div>
  );
}
