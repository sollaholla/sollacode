"use client";

import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  FILL_PREVIEW_VIEWPORT,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";

import { openRequestedPreviewTab } from "~/components/preview/openRequestedPreviewTab";
import { isElectron } from "~/env";
import { useTheme } from "~/hooks/useTheme";
import { useActivePreviewSessions } from "~/previewStateStore";
import { useThreadShells } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { previewEnvironment } from "~/state/preview";

import { readPreviewAnnotationTheme } from "./annotationTheme";
import { useBrowserPointerStore } from "./browserPointerStore";
import {
  browserProfileThreadsByKey,
  resolveHostedBrowserProfileBinding,
  type BrowserProfileThread,
} from "./hostedBrowserProfileBinding";
import { BrowserAccountNotices } from "./BrowserAccountNotices";
import { BrowserProfileReconcilers, useBrowserProfilesReady } from "./browserProfileReconcile";
import { HostedBrowserWebview } from "./HostedBrowserWebview";
import { previewRuntimeTabId } from "./previewRuntimeTabId";
import { isDesktopOwnedConnectionTarget } from "~/connection/desktopLocal";

function BoundHostedBrowserWebview(props: {
  readonly threadRef: ScopedThreadRef;
  readonly profileShell: BrowserProfileThread | undefined;
  readonly snapshot: PreviewSessionSnapshot;
  readonly runtimeTabId: string;
  readonly syncGeneration: number;
  readonly zoomFactor: number;
  readonly hostSize: { readonly width: number; readonly height: number };
}) {
  const { hostSize, profileShell, runtimeTabId, snapshot, syncGeneration, threadRef, zoomFactor } =
    props;
  // The desktop acts on control changes it cannot see from the page: a
  // takeover (from this window, a phone or a browser) cancels agent actions
  // already queued for the tab, and agent control returns the keyboard to the
  // app. Mount reports it once too, after a reload or reconnect.
  const controller = snapshot.controller ?? null;
  useEffect(() => {
    void window.desktopBridge?.preview
      ?.setTabController?.(runtimeTabId, controller)
      .catch(() => undefined);
  }, [controller, runtimeTabId]);
  // Forget the tab only when its guest goes away. Clearing on every change
  // could land after the next value over IPC and erase a takeover.
  useEffect(
    () => () => {
      void window.desktopBridge?.preview
        ?.setTabController?.(runtimeTabId, null)
        .catch(() => undefined);
    },
    [runtimeTabId],
  );
  const [latchedProfileBinding, setLatchedProfileBinding] = useState(() =>
    resolveHostedBrowserProfileBinding(null, profileShell),
  );
  // A late thread shell may reveal an inherited browser profile. Waiting here
  // prevents the guest from first attaching to the wrong partition; once
  // attached, the binding is immutable across shell/reconnect churn.
  const profileBinding = resolveHostedBrowserProfileBinding(latchedProfileBinding, profileShell);
  if (profileBinding !== latchedProfileBinding) {
    setLatchedProfileBinding(profileBinding);
  }
  if (!profileBinding) return null;
  const url = snapshot.navStatus._tag === "Idle" ? null : snapshot.navStatus.url;
  return (
    <HostedBrowserWebview
      threadRef={threadRef}
      browserProfile={profileBinding.profile}
      tabId={snapshot.tabId}
      runtimeTabId={runtimeTabId}
      syncGeneration={syncGeneration}
      initialUrl={url}
      viewport={snapshot.viewport ?? FILL_PREVIEW_VIEWPORT}
      zoomFactor={zoomFactor}
      hostSize={hostSize}
    />
  );
}

export function ElectronBrowserHost() {
  const { resolvedTheme } = useTheme();
  const previewByThreadKey = useActivePreviewSessions();
  const threadShells = useThreadShells();
  const { environments } = useEnvironments();
  const openPreview = useAtomCommand(previewEnvironment.open);
  const [hostSize, setHostSize] = useState(() => ({
    width: typeof window === "undefined" ? 1280 : window.innerWidth,
    height: typeof window === "undefined" ? 800 : window.innerHeight,
  }));
  useEffect(() => {
    const update = () => setHostSize({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  const profileShellByThreadKey = useMemo(
    () =>
      browserProfileThreadsByKey(
        threadShells,
        (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        (thread, rootId) => scopedThreadKey(scopeThreadRef(thread.environmentId, rootId)),
      ),
    [threadShells],
  );
  const profilesReady = useBrowserProfilesReady();
  const sessions = useMemo(
    () =>
      Object.entries(previewByThreadKey).flatMap(([threadKey, previewState]) => {
        const threadRef = parseScopedThreadKey(threadKey);
        const environment = threadRef
          ? environments.find((candidate) => candidate.environmentId === threadRef.environmentId)
          : undefined;
        return threadRef &&
          environment &&
          isDesktopOwnedConnectionTarget(environment.entry.target) &&
          // A guest attaches to its partition once; it has to wait for the fold.
          profilesReady.has(threadRef.environmentId)
          ? Object.values(previewState.hostedSessions).map((snapshot) => ({
              threadRef,
              profileShell: profileShellByThreadKey.get(threadKey),
              snapshot,
              tabId: snapshot.tabId,
              runtimeTabId: previewRuntimeTabId(
                threadRef,
                previewState.serverEpoch,
                snapshot.tabId,
              ),
              syncGeneration: previewState.hostSyncGeneration,
              zoomFactor: previewState.desktopByTabId[snapshot.tabId]?.zoomFactor ?? 1,
            }))
          : [];
      }),
    [environments, previewByThreadKey, profileShellByThreadKey, profilesReady],
  );

  useEffect(() => {
    const preview = window.desktopBridge?.preview;
    if (!preview) return;

    let lastSerializedTheme = "";
    const syncTheme = () => {
      const theme = readPreviewAnnotationTheme();
      const serializedTheme = JSON.stringify(theme);
      if (serializedTheme === lastSerializedTheme) return;
      lastSerializedTheme = serializedTheme;
      void preview.setAnnotationTheme(theme).catch(() => {
        lastSerializedTheme = "";
      });
    };
    const frameId = window.requestAnimationFrame(syncTheme);
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-color-theme"],
    });
    const headObserver = new MutationObserver(syncTheme);
    headObserver.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      window.cancelAnimationFrame(frameId);
      observer.disconnect();
      headObserver.disconnect();
    };
  }, [resolvedTheme]);

  useEffect(() => {
    const preview = window.desktopBridge?.preview;
    if (!preview) return;
    return preview.onPointerEvent((event) => {
      useBrowserPointerStore.getState().apply(event);
    });
  }, []);

  useEffect(() => {
    const preview = window.desktopBridge?.preview;
    if (!preview) return;
    return preview.onNewTabRequested((request) => {
      void openRequestedPreviewTab({
        sourceRuntimeTabId: request.sourceTabId,
        url: request.url,
        ...(request.background ? { background: true } : {}),
        sessions,
        openPreview,
      });
    });
  }, [openPreview, sessions]);

  if (!isElectron) return null;
  return (
    <div className="contents" data-electron-browser-host>
      <BrowserProfileReconcilers />
      <BrowserAccountNotices />
      {sessions.map(
        ({ threadRef, profileShell, snapshot, runtimeTabId, syncGeneration, zoomFactor }) => (
          <BoundHostedBrowserWebview
            key={runtimeTabId}
            threadRef={threadRef}
            profileShell={profileShell}
            snapshot={snapshot}
            runtimeTabId={runtimeTabId}
            syncGeneration={syncGeneration}
            zoomFactor={zoomFactor}
            hostSize={hostSize}
          />
        ),
      )}
    </div>
  );
}
