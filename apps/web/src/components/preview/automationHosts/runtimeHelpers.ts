import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  FILL_PREVIEW_VIEWPORT,
  type EnvironmentId,
  type PreviewAutomationRequest,
  type PreviewAutomationStatus,
  type PreviewCredentialVaultCommand,
  type PreviewRenderedViewportSize,
  type PreviewViewportSetting,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { useBrowserSurfaceStore } from "~/browser/browserSurfaceStore";
import { previewRuntimeTabId } from "~/browser/previewRuntimeTabId";
import { readThreadPreviewState } from "~/previewStateStore";

import {
  PreviewAutomationOverlayTimeoutError,
  PreviewAutomationRecordingNotActiveError,
  PreviewAutomationViewportTimeoutError,
} from "../previewAutomationErrors";
import { resolvePreviewAutomationTarget } from "../previewAutomationTarget";
import { previewAutomationThreadTabs } from "../previewAutomationThreadTarget";
import { previewBridge } from "../previewBridge";
import { readPreviewDiagnostic } from "../previewDiagnosticDeadline";
import { getPreviewHumanVerification } from "../previewHumanVerification";
import { assertPreviewRuntimeCurrent } from "../previewNavigationReadiness";
import { isPreviewViewportReady } from "../previewViewportReadiness";

export type DesktopPreviewBridge = NonNullable<typeof previewBridge>;

/** The server's remote-view capture (`PreviewRemoteViewSnapshotInput`) rather than an agent's snapshot. */
export const isRemoteViewSnapshotInput = (
  input: unknown,
): input is { readonly includeAgentPointer: true; readonly thumbnail?: true } =>
  typeof input === "object" &&
  input !== null &&
  (input as { readonly includeAgentPointer?: unknown }).includeAgentPointer === true;

export const renewPreviewAutomationForeground = (): Promise<void> => {
  const automation = previewBridge?.automation;
  if (!automation) {
    return Promise.reject(new Error("Desktop preview automation bridge is unavailable."));
  }
  return automation.renewForeground();
};

const PREVIEW_PRESENTATION_SETTLE_TIMEOUT_MS = 500;

export const waitForPreviewPresentation = async (runtimeTabId: string): Promise<void> => {
  const deadline = Date.now() + PREVIEW_PRESENTATION_SETTLE_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    if (useBrowserSurfaceStore.getState().byTabId[runtimeTabId]?.visible) return;
    await new Promise<void>((resolve) => window.setTimeout(resolve, 16));
  }
};

export const waitForDesktopOverlay = async (
  threadRef: ScopedThreadRef,
  requestId: string,
  tabId: string,
  runtimeTabId: string,
  operation: PreviewAutomationRequest["operation"],
  timeoutMs: number,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const state = assertPreviewRuntimeCurrent(threadRef, tabId, runtimeTabId, {
      operation,
      requestId,
    });
    if (state.desktopByTabId[tabId] && previewBridge) {
      const status = await previewBridge.automation.status(runtimeTabId);
      if (status.available) return;
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
  }
  throw new PreviewAutomationOverlayTimeoutError({
    requestId,
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    timeoutMs,
  });
};

interface ExecutablePreviewWebview extends Element {
  readonly executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
}

const findPreviewWebview = (tabId: string): ExecutablePreviewWebview | null =>
  Array.from(document.querySelectorAll<ExecutablePreviewWebview>("webview[data-preview-tab]")).find(
    (candidate) => candidate.getAttribute("data-preview-tab") === tabId,
  ) ?? null;

const readWebviewViewport = async (
  webview: ExecutablePreviewWebview,
): Promise<PreviewRenderedViewportSize | null> => {
  const value = await webview.executeJavaScript(
    "({ width: window.innerWidth, height: window.innerHeight })",
  );
  if (typeof value !== "object" || value === null) return null;
  const { width, height } = value as { readonly width?: unknown; readonly height?: unknown };
  return typeof width === "number" &&
    Number.isInteger(width) &&
    width > 0 &&
    typeof height === "number" &&
    Number.isInteger(height) &&
    height > 0
    ? { width, height }
    : null;
};

const readRenderedViewport = async (
  runtimeTabId: string,
): Promise<PreviewRenderedViewportSize | null> => {
  const webview = findPreviewWebview(runtimeTabId);
  if (!webview) return null;
  return await readWebviewViewport(webview);
};

const readDeclaredViewport = (
  webview: ExecutablePreviewWebview | null,
): PreviewRenderedViewportSize | null => {
  const width = Number(webview?.getAttribute("data-preview-css-width"));
  const height = Number(webview?.getAttribute("data-preview-css-height"));
  return Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0
    ? { width, height }
    : null;
};

export const waitForRenderedViewport = async (
  threadRef: ScopedThreadRef,
  tabId: string,
  runtimeTabId: string,
  setting: PreviewViewportSetting,
  timeoutMs: number,
  context: {
    readonly requestId: PreviewAutomationRequest["requestId"];
    readonly operation: PreviewAutomationRequest["operation"];
    readonly environmentId: EnvironmentId;
    readonly threadId: PreviewAutomationRequest["threadId"];
  },
): Promise<PreviewRenderedViewportSize> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    assertPreviewRuntimeCurrent(threadRef, tabId, runtimeTabId, context);
    try {
      const webview = findPreviewWebview(runtimeTabId);
      const appliedSettingKey = webview?.getAttribute("data-preview-viewport-key") ?? null;
      const declaredViewport = readDeclaredViewport(webview);
      // Reading through the webview DOM element is fast when the renderer owns
      // a live element, but Electron can transiently reject that call while it
      // reparents or backgrounds the guest. The main-process bridge addresses
      // the same WebContents directly and is the authoritative fallback. This
      // also covers real OAuth child windows, which intentionally have no
      // renderer-side <webview> element of their own.
      const renderedViewport =
        (webview ? await readWebviewViewport(webview).catch(() => null) : null) ??
        (previewBridge
          ? ((await previewBridge.automation.status(runtimeTabId)).viewport ?? null)
          : null);
      if (
        renderedViewport &&
        isPreviewViewportReady({
          setting,
          appliedSettingKey,
          declaredViewport,
          renderedViewport,
        })
      ) {
        return renderedViewport;
      }
    } catch {
      // Registration and navigation can transiently replace the guest while
      // React applies the server snapshot. Retry until the operation deadline.
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
  }
  throw new PreviewAutomationViewportTimeoutError({
    ...context,
    tabId,
    timeoutMs,
  });
};

export const currentStatus = async (
  threadRef: ScopedThreadRef,
  requestedTabId: string | null,
): Promise<PreviewAutomationStatus> => {
  const state = readThreadPreviewState(threadRef);
  const { snapshot, tabId } = resolvePreviewAutomationTarget(state, requestedTabId);
  const presentationsByRuntimeTabId = useBrowserSurfaceStore.getState().byTabId;
  const tabs = previewAutomationThreadTabs({ threadRef, state, presentationsByRuntimeTabId });
  const runtimeTabId = tabId ? previewRuntimeTabId(threadRef, state.serverEpoch, tabId) : null;
  const visible = runtimeTabId
    ? (presentationsByRuntimeTabId[runtimeTabId]?.visible ?? false)
    : false;
  const viewportSetting = snapshot ? (snapshot.viewport ?? FILL_PREVIEW_VIEWPORT) : undefined;
  const viewport = runtimeTabId
    ? await readPreviewDiagnostic(() => readRenderedViewport(runtimeTabId), null)
    : null;
  const viewportStatus = {
    ...(viewportSetting === undefined ? {} : { viewportSetting }),
    ...(viewport === null ? {} : { viewport }),
  };
  if (runtimeTabId && tabId && previewBridge && state.desktopByTabId[tabId]) {
    const status = await previewBridge.automation.status(runtimeTabId);
    const measuredViewport = status.viewport ?? viewport;
    return {
      ...status,
      tabId,
      visible,
      tabs,
      ...(viewportSetting === undefined ? {} : { viewportSetting }),
      ...(measuredViewport === null || measuredViewport === undefined
        ? {}
        : { viewport: measuredViewport }),
      humanVerification: getPreviewHumanVerification(runtimeTabId),
    };
  }
  const navStatus = snapshot?.navStatus;
  return {
    available: Boolean(previewBridge?.automation),
    visible,
    tabId,
    url: navStatus && navStatus._tag !== "Idle" ? navStatus.url : null,
    title: navStatus && navStatus._tag !== "Idle" ? navStatus.title : null,
    loading: navStatus?._tag === "Loading",
    tabs,
    humanVerification: runtimeTabId ? getPreviewHumanVerification(runtimeTabId) : null,
    ...viewportStatus,
  };
};

export const raiseAtomCommandFailure = (
  result: Parameters<typeof squashAtomCommandFailure>[0],
): never => {
  throw squashAtomCommandFailure(result);
};

export const raisePreviewAutomationHostError = (
  error: PreviewAutomationRecordingNotActiveError,
): never => {
  throw error;
};

// A settings screen on another device asked this desktop to change its saved
// passwords. The bridge answers with summaries only; the vault never returns a
// password.
export const applyCredentialVaultCommand = (
  command: PreviewCredentialVaultCommand,
): Promise<unknown> => {
  const credentials = previewBridge?.credentials;
  const accounts = previewBridge?.accounts;
  const passkeys = previewBridge?.passkeys;
  if (!credentials || !accounts || !passkeys) {
    return Promise.reject(new Error("Saved passwords are unavailable here."));
  }
  switch (command.action) {
    case "list":
      return credentials.list();
    case "save":
      return credentials.save(command.credential);
    case "remove":
      return credentials.remove(command.id);
    case "accountsSnapshot":
      return accounts.snapshot(command.refresh === undefined ? {} : { refresh: command.refresh });
    case "accountsSignOut":
      return accounts.signOut(command.signOut);
    case "accountsLink":
      return accounts.link(command.link);
    case "passkeysSnapshot":
      return passkeys.snapshot();
    case "passkeysSetSite":
      return passkeys.setSite(command.input);
    case "passkeysRemove":
      return passkeys.remove(command.input);
  }
};
