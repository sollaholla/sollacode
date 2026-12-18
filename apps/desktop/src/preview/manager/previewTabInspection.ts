import type { DesktopPreviewAnnotationTheme, PreviewAnnotationPayload } from "@t3tools/contracts";
import { webContents } from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SynchronizedRef from "effect/SynchronizedRef";

import {
  ANNOTATION_CAPTURED_CHANNEL,
  ANNOTATION_THEME_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "../GuestProtocol.ts";
import { isPreviewAnnotationPayload } from "../PickedElementPayload.ts";
import type { PreviewManagerError } from "../PreviewErrors.ts";
import type { PreviewTabState } from "../previewManagerHelpers.ts";
import type { PreviewControlContext } from "./previewControlContext.ts";
import type { PreviewForegroundAndPasskeyOperations } from "./previewForegroundAndPasskeys.ts";
import { captureAnnotationScreenshot, normalizeCaptureRect } from "./previewHelpers.ts";

export function makePreviewTabInspectionOperations(
  ctx: PreviewControlContext,
  foregroundOps: Pick<
    PreviewForegroundAndPasskeyOperations,
    "activateAutomationForegroundIfActiveForTab" | "restoreControlSession" | "syncPasskeysForGuest"
  >,
) {
  const {
    runFork,
    annotationThemeRef,
    tabsRef,
    pickSessionsRef,
    diagnosticsRef,
    automationForegroundWebContentsIds,
    attempt,
    currentIso,
    replaceMap,
    emit,
    update,
    requireWebContents,
    cancelTabDiagnosticsPublish,
    detachControlSession,
    cancelPickElement,
  } = ctx;

  const {
    activateAutomationForegroundIfActiveForTab,
    restoreControlSession,
    syncPasskeysForGuest,
  } = foregroundOps;

  const openDevTools = Effect.fn("PreviewManager.openDevTools")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    if (wc.isDevToolsOpened()) {
      yield* attempt({ operation: "openDevTools.focus", tabId, webContentsId: wc.id }, () =>
        wc.devToolsWebContents?.focus(),
      );
      return;
    }
    automationForegroundWebContentsIds.delete(wc.id);
    yield* detachControlSession(wc.id);
    yield* attempt({ operation: "openDevTools", tabId, webContentsId: wc.id }, () => {
      wc.once("devtools-closed", () => {
        if (wc.isDestroyed()) return;
        runFork(
          activateAutomationForegroundIfActiveForTab(tabId, wc).pipe(
            Effect.andThen(restoreControlSession(tabId, wc)),
            Effect.andThen(syncPasskeysForGuest(tabId, wc, wc.getURL())),
            Effect.ignore,
          ),
        );
      });
      wc.openDevTools({ mode: "detach" });
    });
    yield* update(tabId, { devToolsOpen: true });
  });

  const toggleDevTools = Effect.fn("PreviewManager.toggleDevTools")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    const currentlyOpen = yield* attempt(
      { operation: "toggleDevTools.isOpen", tabId, webContentsId: wc.id },
      () => wc.isDevToolsOpened(),
    );
    if (currentlyOpen) {
      yield* attempt({ operation: "toggleDevTools.close", tabId, webContentsId: wc.id }, () =>
        wc.closeDevTools(),
      );
      yield* update(tabId, { devToolsOpen: false });
      return;
    }
    yield* openDevTools(tabId);
  });

  const clearDiagnostics = Effect.fn("PreviewManager.clearDiagnostics")(function* (tabId: string) {
    yield* cancelTabDiagnosticsPublish(tabId);
    const updatedAt = yield* currentIso;
    const next = yield* SynchronizedRef.modifyEffect(tabsRef, (tabs) =>
      Effect.gen(function* () {
        const current = tabs.get(tabId);
        if (!current) return [Option.none<PreviewTabState>(), tabs] as const;
        if (current.webContentsId !== null) {
          const targetWebContentsId = current.webContentsId;
          yield* Ref.update(diagnosticsRef, (diagnostics) => {
            const existing = diagnostics.get(targetWebContentsId);
            if (!existing) return diagnostics;
            return replaceMap(diagnostics, (copy) => {
              copy.set(targetWebContentsId, {
                ...existing,
                consoleEntries: [],
                networkEntries: [],
                liveNetworkEntries: [],
              });
            });
          });
        }
        const state: PreviewTabState = {
          ...current,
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
      }),
    );
    if (Option.isSome(next)) yield* emit(tabId, next.value);
  });

  const setAnnotationTheme = Effect.fn("PreviewManager.setAnnotationTheme")(function* (
    theme: DesktopPreviewAnnotationTheme,
  ) {
    yield* Ref.set(annotationThemeRef, theme);
    const tabs = yield* SynchronizedRef.get(tabsRef);
    yield* Effect.forEach(
      tabs.values(),
      (tab) => {
        if (tab.webContentsId == null) return Effect.void;
        const wc = webContents.fromId(tab.webContentsId);
        return !wc || wc.isDestroyed()
          ? Effect.void
          : attempt(
              {
                operation: "setAnnotationTheme",
                tabId: tab.tabId,
                webContentsId: tab.webContentsId,
              },
              () => wc.send(ANNOTATION_THEME_CHANNEL, theme),
            ).pipe(Effect.ignore);
      },
      { discard: true },
    );
  });

  const pickElement = Effect.fn("PreviewManager.pickElement")(function* (tabId: string) {
    const wc = yield* requireWebContents(tabId);
    yield* cancelPickElement(tabId);
    const annotationTheme = yield* Ref.get(annotationThemeRef);
    return yield* Effect.callback<PreviewAnnotationPayload | null, PreviewManagerError>(
      (resume) => {
        const cleanup = Effect.fn("PreviewManager.cleanupPickElement")(function* () {
          yield* attempt({ operation: "pickElement.cleanup", tabId, webContentsId: wc.id }, () => {
            wc.ipc.removeListener(ELEMENT_PICKED_CHANNEL, onMessage);
            wc.off("destroyed", onDestroyed);
            wc.off("did-start-navigation", onNavigated);
          }).pipe(Effect.ignore);
          yield* Ref.update(pickSessionsRef, (sessions) =>
            replaceMap(sessions, (copy) => {
              copy.delete(tabId);
            }),
          );
        });
        const settlePick = Effect.fn("PreviewManager.settlePickElement")(function* (
          payload: PreviewAnnotationPayload | null,
        ) {
          const active = (yield* Ref.get(pickSessionsRef)).get(tabId);
          if (!active || active.cancel !== cancel) return;
          yield* cleanup();
          resume(Effect.succeed(payload));
        });
        const settle = (payload: PreviewAnnotationPayload | null) => {
          runFork(settlePick(payload));
        };
        const cancelPickSession = Effect.fn("PreviewManager.cancelPickSession")(function* () {
          yield* cleanup();
          const tabs = yield* SynchronizedRef.get(tabsRef);
          const activeTab = tabs.get(tabId);
          if (activeTab?.webContentsId != null) {
            const activeWc = webContents.fromId(activeTab.webContentsId);
            if (activeWc && !activeWc.isDestroyed()) {
              yield* attempt(
                {
                  operation: "cancelPickElement",
                  tabId,
                  webContentsId: activeWc.id,
                },
                () => activeWc.send(CANCEL_PICK_CHANNEL),
              ).pipe(Effect.ignore);
            }
          }
          resume(Effect.succeed(null));
        });
        const cancel = cancelPickSession();
        const onMessage = (_event: Electron.IpcMainEvent, ...args: unknown[]): void => {
          const payload = args[0];
          if (!isPreviewAnnotationPayload(payload)) {
            settle(null);
            return;
          }
          const cropRect = normalizeCaptureRect(args[1]);
          runFork(
            captureAnnotationScreenshot(tabId, wc, cropRect).pipe(
              Effect.matchEffect({
                onFailure: () => Effect.sync(() => settle(payload)),
                onSuccess: (screenshot) => Effect.sync(() => settle({ ...payload, screenshot })),
              }),
              Effect.ensuring(
                attempt(
                  { operation: "pickElement.captureComplete", tabId, webContentsId: wc.id },
                  () => {
                    if (!wc.isDestroyed()) wc.send(ANNOTATION_CAPTURED_CHANNEL);
                  },
                ).pipe(Effect.ignore),
              ),
            ),
          );
        };
        const onDestroyed = () => settle(null);
        const onNavigated = (
          event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
        ) => {
          if (event.isMainFrame) settle(null);
        };
        const registerPickElement = Effect.fn("PreviewManager.registerPickElement")(function* () {
          yield* attempt({ operation: "pickElement.register", tabId, webContentsId: wc.id }, () => {
            wc.ipc.on(ELEMENT_PICKED_CHANNEL, onMessage);
            wc.once("destroyed", onDestroyed);
            wc.on("did-start-navigation", onNavigated);
            if (!wc.isFocused()) wc.focus();
            wc.send(START_PICK_CHANNEL, annotationTheme);
          });
          yield* Ref.update(pickSessionsRef, (sessions) =>
            replaceMap(sessions, (copy) => {
              copy.set(tabId, { cancel });
            }),
          );
        });
        runFork(
          registerPickElement().pipe(
            Effect.catch((error: PreviewManagerError) => {
              resume(Effect.fail(error));
              return cleanup();
            }),
          ),
        );
        return cancel;
      },
    );
  });

  return {
    openDevTools,
    toggleDevTools,
    clearDiagnostics,
    setAnnotationTheme,
    pickElement,
  };
}
