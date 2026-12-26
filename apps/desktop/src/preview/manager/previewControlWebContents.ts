import { BrowserWindow, webContents } from "electron";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import type * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { recordWindowsDesktopShutdown } from "../../app/DesktopShutdownDiagnostics.ts";
import {
  PreviewManagerError,
  PreviewTabNotFoundError,
  PreviewWebContentsNotFoundError,
  PreviewWebviewNotInitializedError,
} from "../PreviewErrors.ts";
import { type PreviewTabState } from "../previewManagerHelpers.ts";
import { attempt, replaceMap } from "./previewControlPrimitives.ts";
import {
  type ManagedListeners,
  type PickSession,
  type PopupWindowSession,
  type PreviewMutableState,
} from "./previewHelpers.ts";

export interface PreviewControlWebContentsLookupDeps {
  readonly mutable: PreviewMutableState;
  readonly tabsRef: SynchronizedRef.SynchronizedRef<ReadonlyMap<string, PreviewTabState>>;
  readonly attachedRef: Ref.Ref<ReadonlyMap<number, ManagedListeners>>;
  readonly closingTabIdsRef: Ref.Ref<ReadonlySet<string>>;
  readonly popupWindowsByTab: Map<string, ReadonlyArray<PopupWindowSession>>;
  readonly popupTabByWebContentsId: Map<number, string>;
  readonly pendingBlankPopupIds: Set<number>;
}

export function makePreviewControlWebContentsLookup(deps: PreviewControlWebContentsLookupDeps) {
  const {
    mutable,
    tabsRef,
    attachedRef,
    closingTabIdsRef,
    popupWindowsByTab,
    popupTabByWebContentsId,
    pendingBlankPopupIds,
  } = deps;

  const currentPopupForTab = (tabId: string): PopupWindowSession | null => {
    const sessions = popupWindowsByTab.get(tabId);
    if (!sessions) return null;
    for (let index = sessions.length - 1; index >= 0; index -= 1) {
      const session = sessions[index];
      if (
        session &&
        !session.window.isDestroyed() &&
        !session.webContents.isDestroyed() &&
        !pendingBlankPopupIds.has(session.webContents.id)
      ) {
        return session;
      }
    }
    return null;
  };

  /**
   * Puts a preview page's new sign-in window in front. macOS gives a covered
   * window no frames, so its page stalls on its next animation frame and paints
   * nothing: the window stays white and a phone driving it sees no change.
   * Electron shows a new window by bringing Solla forward, which macOS refuses
   * while someone works in another app; order it to the front without focus.
   */
  const raisePopupWindow = (window: BrowserWindow): void => {
    if (window.isDestroyed() || mutable.mainWindowFocused) return;
    window.showInactive();
  };

  /**
   * Uncovers a sign-in window that something buried after it opened, before a
   * phone or agent reads it. A child window cannot rise above its parent, so a
   * covered one is detached first. A minimized one was put away on purpose.
   */
  const uncoverPopupWindow = (popup: PopupWindowSession): void => {
    const { window } = popup;
    if (window.isDestroyed() || window.isMinimized() || window.isVisible()) return;
    if (window.getParentWindow() !== null) window.setParentWindow(null);
    window.showInactive();
  };

  const currentWebContentsForTab = (tab: PreviewTabState): Electron.WebContents | null => {
    const popup = currentPopupForTab(tab.tabId);
    if (popup) return popup.webContents;
    if (tab.webContentsId === null) return null;
    const wc = webContents.fromId(tab.webContentsId);
    return wc && !wc.isDestroyed() ? wc : null;
  };

  const isCurrentWebContentsForTab = (tab: PreviewTabState, webContentsId: number): boolean =>
    currentWebContentsForTab(tab)?.id === webContentsId;

  const isCurrentOrPopupOpenerWebContentsForTab = (
    tab: PreviewTabState,
    webContentsId: number,
  ): boolean => {
    if (isCurrentWebContentsForTab(tab, webContentsId)) return true;
    // window.open() can synchronously promote the new child before the input
    // command that opened it resolves. The command already landed on the live
    // opener; treating that successful handoff as a vanished target makes an
    // OAuth click report failure and invites an unsafe retry.
    return currentPopupForTab(tab.tabId)?.sourceWebContentsId === webContentsId;
  };

  const requireWebContents = Effect.fn("PreviewManager.requireWebContents")(function* (
    tabId: string,
  ) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    const tab = tabs.get(tabId);
    if (!tab) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (tab.webContentsId == null) {
      return yield* new PreviewWebviewNotInitializedError({ tabId });
    }
    const wc = currentWebContentsForTab(tab);
    if (!wc) {
      return yield* new PreviewWebContentsNotFoundError({
        tabId,
        webContentsId: tab.webContentsId,
      });
    }
    return wc;
  });

  const ensureCurrentWebContents = Effect.fn("PreviewManager.ensureCurrentWebContents")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const webContentsId = wc.id;
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab || (yield* Ref.get(closingTabIdsRef)).has(tabId)) {
      return yield* new PreviewTabNotFoundError({ tabId });
    }
    if (!isCurrentOrPopupOpenerWebContentsForTab(tab, webContentsId) || wc.isDestroyed()) {
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    }
  });

  /**
   * The waiting side of `whileWebContentsAvailable`. Untraced because every
   * action that succeeds interrupts it, which would log an interruption each time.
   */
  const failWhenWebContentsUnavailable = Effect.fnUntraced(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const managed = (yield* Ref.get(attachedRef)).get(webContentsId);
    if (!managed) {
      return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
    }
    yield* Deferred.await(managed.unavailable);
    return yield* new PreviewWebContentsNotFoundError({ tabId, webContentsId });
  });

  const whileWebContentsAvailable = <A, E, R>(
    tabId: string,
    wc: Electron.WebContents,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | PreviewManagerError, R> =>
    Effect.gen(function* () {
      yield* ensureCurrentWebContents(tabId, wc);
      return yield* Effect.raceFirst(effect, failWhenWebContentsUnavailable(tabId, wc.id));
    });

  const markWebContentsUnavailable = Effect.fn("PreviewManager.markWebContentsUnavailable")(
    function* (webContentsId: number) {
      const managed = (yield* Ref.get(attachedRef)).get(webContentsId);
      if (managed) yield* Deferred.succeed(managed.unavailable, undefined);
    },
  );

  const tabIdForWebContents = Effect.fnUntraced(function* (webContentsId: number) {
    const popupTabId = popupTabByWebContentsId.get(webContentsId);
    if (popupTabId) return popupTabId;
    const tabs = yield* SynchronizedRef.get(tabsRef);
    return (
      Array.from(tabs.entries()).find(([, tab]) => tab.webContentsId === webContentsId)?.[0] ?? null
    );
  });

  const mainTabIdForWebContents = Effect.fnUntraced(function* (webContentsId: number) {
    const tabs = yield* SynchronizedRef.get(tabsRef);
    return (
      Array.from(tabs.entries()).find(([, tab]) => tab.webContentsId === webContentsId)?.[0] ?? null
    );
  });

  return {
    currentPopupForTab,
    raisePopupWindow,
    uncoverPopupWindow,
    currentWebContentsForTab,
    isCurrentWebContentsForTab,
    isCurrentOrPopupOpenerWebContentsForTab,
    requireWebContents,
    ensureCurrentWebContents,
    failWhenWebContentsUnavailable,
    whileWebContentsAvailable,
    markWebContentsUnavailable,
    tabIdForWebContents,
    mainTabIdForWebContents,
  };
}

export interface PreviewControlTeardownDeps {
  readonly environment: Effect.Success<typeof DesktopEnvironment.DesktopEnvironment>;
  readonly tabsRef: SynchronizedRef.SynchronizedRef<ReadonlyMap<string, PreviewTabState>>;
  readonly attachedRef: Ref.Ref<ReadonlyMap<number, ManagedListeners>>;
  readonly pickSessionsRef: Ref.Ref<ReadonlyMap<string, PickSession>>;
  readonly controlEpochRef: Ref.Ref<ReadonlyMap<string, number>>;
  readonly popupWindowsByTab: Map<string, ReadonlyArray<PopupWindowSession>>;
  readonly popupTabByWebContentsId: Map<number, string>;
  readonly automationForegroundWebContentsIds: Set<number>;
  readonly currentIso: Effect.Effect<string>;
  readonly invalidatePlaywrightExecutionContext: (tabId: string, webContentsId?: number) => void;
  readonly markWebContentsUnavailable: (webContentsId: number) => Effect.Effect<void>;
  readonly detachControlSession: (webContentsId: number) => Effect.Effect<void>;
  readonly cancelTabDiagnosticsPublish: (tabId: string) => Effect.Effect<void>;
  readonly clearWebContentsDiagnostics: (webContentsId: number) => Effect.Effect<void>;
  readonly emit: (tabId: string, state: PreviewTabState) => Effect.Effect<void>;
  readonly update: (tabId: string, patch: Partial<PreviewTabState>) => Effect.Effect<void>;
}

export function makePreviewControlTeardown(deps: PreviewControlTeardownDeps) {
  const {
    environment,
    tabsRef,
    attachedRef,
    pickSessionsRef,
    controlEpochRef,
    popupWindowsByTab,
    popupTabByWebContentsId,
    automationForegroundWebContentsIds,
    currentIso,
    invalidatePlaywrightExecutionContext,
    markWebContentsUnavailable,
    detachControlSession,
    cancelTabDiagnosticsPublish,
    clearWebContentsDiagnostics,
    emit,
    update,
  } = deps;

  const cancelPickElement = Effect.fn("PreviewManager.cancelPickElement")(function* (
    tabId: string,
  ) {
    const session = (yield* Ref.get(pickSessionsRef)).get(tabId);
    if (session) yield* session.cancel;
  });

  const detachListeners = Effect.fn("PreviewManager.detachListeners")(function* (
    webContentsId: number,
  ) {
    const managed = yield* Ref.modify(attachedRef, (attached) => [
      attached.get(webContentsId),
      replaceMap(attached, (copy) => {
        copy.delete(webContentsId);
      }),
    ]);
    if (managed) {
      yield* Deferred.succeed(managed.unavailable, undefined);
      yield* Scope.close(managed.scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const detachPopupWindow = Effect.fn("PreviewManager.detachPopupWindow")(function* (
    tabId: string,
    webContentsId: number,
  ) {
    const sessions = popupWindowsByTab.get(tabId) ?? [];
    const session = sessions.find((candidate) => candidate.webContents.id === webContentsId);
    if (!session) return;

    const remaining = sessions.filter((candidate) => candidate.webContents.id !== webContentsId);
    if (remaining.length > 0) popupWindowsByTab.set(tabId, remaining);
    else popupWindowsByTab.delete(tabId);
    popupTabByWebContentsId.delete(webContentsId);
    invalidatePlaywrightExecutionContext(tabId, webContentsId);
    automationForegroundWebContentsIds.delete(webContentsId);
    yield* markWebContentsUnavailable(webContentsId);
    yield* Effect.all(
      [
        detachControlSession(webContentsId),
        detachListeners(webContentsId),
        clearWebContentsDiagnostics(webContentsId),
      ],
      { concurrency: 3, discard: true },
    );
    if ((yield* SynchronizedRef.get(tabsRef)).has(tabId)) {
      // The remote frame switches back to the opener as soon as the child
      // closes. Emit even though the persisted tab fields did not change so
      // every client refreshes that surface promptly.
      yield* update(tabId, {});
    }
  });

  const closePopupWindowsForTab = Effect.fn("PreviewManager.closePopupWindowsForTab")(function* (
    tabId: string,
  ) {
    const sessions = [...(popupWindowsByTab.get(tabId) ?? [])];
    for (const session of sessions) {
      yield* detachPopupWindow(tabId, session.webContents.id);
      yield* attempt(
        {
          operation: "closePopupWindow",
          tabId,
          webContentsId: session.webContents.id,
        },
        () => {
          if (session.window.isDestroyed()) return;
          recordWindowsDesktopShutdown(environment, {
            event: "preview-popup-close-requested",
            windowId: session.window.id,
            source: "tab-cleanup",
          });
          session.window.close();
        },
      ).pipe(Effect.ignore);
    }
  });

  const handleWebContentsDestroyed = Effect.fn("PreviewManager.handleWebContentsDestroyed")(
    function* (tabId: string, webContentsId: number) {
      const currentTab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (currentTab?.webContentsId === webContentsId) {
        yield* closePopupWindowsForTab(tabId);
        yield* cancelTabDiagnosticsPublish(tabId);
      }
      // Wake any action blocked on Chromium before closing its debugger/listener
      // scopes. This prevents teardown from leaving an in-flight Promise holding
      // the dead Electron wrapper until a command timeout fires.
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      automationForegroundWebContentsIds.delete(webContentsId);
      yield* markWebContentsUnavailable(webContentsId);
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (current?.webContentsId !== webContentsId) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const state: PreviewTabState = {
          ...current,
          webContentsId: null,
          snapshotStageId: null,
          controller: "none",
          devToolsOpen: false,
          consoleEntries: [],
          networkEntries: [],
          updatedAt,
        };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      });
      if (Option.isSome(next)) {
        yield* Ref.update(controlEpochRef, (epochs) =>
          replaceMap(epochs, (copy) => {
            copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
          }),
        );
      }
      yield* Effect.all(
        [
          detachControlSession(webContentsId),
          detachListeners(webContentsId),
          clearWebContentsDiagnostics(webContentsId),
        ],
        { concurrency: 3, discard: true },
      );
      if (Option.isSome(next)) yield* emit(tabId, next.value);
    },
  );

  return {
    cancelPickElement,
    detachListeners,
    handleWebContentsDestroyed,
    detachPopupWindow,
    closePopupWindowsForTab,
  };
}
