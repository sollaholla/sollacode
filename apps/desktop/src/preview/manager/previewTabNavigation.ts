import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { webContents } from "electron";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SynchronizedRef from "effect/SynchronizedRef";

import {
  DEFAULT_ZOOM_FACTOR,
  ZOOM_EPSILON,
  describeNavigationLoadFailure,
  type PreviewNavStatus,
  type PreviewTabState,
} from "../previewManagerHelpers.ts";
import type { PreviewControlContext } from "./previewControlContext.ts";
import type { PreviewGuestListenerOperations } from "./previewGuestListeners.ts";

export function makePreviewTabNavigationOperations(
  ctx: PreviewControlContext,
  guestListeners: Pick<PreviewGuestListenerOperations, "computeNavStatus">,
) {
  const {
    runFork,
    tabsRef,
    navigationSequenceRef,
    navigationAttemptsByTab,
    attempt,
    attemptPromise,
    currentIso,
    nextCounter,
    replaceMap,
    emit,
    update,
    requireWebContents,
    whileWebContentsAvailable,
  } = ctx;

  const { computeNavStatus } = guestListeners;

  const settleDispatchedNavigation = Effect.fn("PreviewManager.settleDispatchedNavigation")(
    function* (
      tabId: string,
      wc: Electron.WebContents,
      url: string,
      sequence: number,
      failure?: unknown,
    ) {
      const activeAttempt = navigationAttemptsByTab.get(tabId);
      if (
        wc.isDestroyed() ||
        activeAttempt?.sequence !== sequence ||
        activeAttempt.webContentsId !== wc.id
      ) {
        return;
      }
      const attemptState = activeAttempt;
      const navStatus =
        failure === undefined
          ? computeNavStatus(wc)
          : (() => {
              const described = describeNavigationLoadFailure(failure);
              if (
                described.code === -3 &&
                attemptState.mainFrameStarted &&
                !attemptState.mainFrameCommitted
              ) {
                return null;
              }
              return described.code === -3 && attemptState.mainFrameCommitted
                ? computeNavStatus(wc)
                : ({
                    kind: "LoadFailed",
                    url,
                    title: wc.getTitle(),
                    ...described,
                  } satisfies PreviewNavStatus);
            })();
      // Redirects often reject the original loadURL Promise with ERR_ABORTED
      // after the requested main frame has started. That rejection is not a
      // receipt for either success or failure; keep the optimistic target
      // until the redirect chain commits or emits a main-frame load failure.
      if (navStatus === null) return;
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (
          !current ||
          current.webContentsId !== wc.id ||
          current.navStatus.kind !== "Loading" ||
          current.navStatus.url !== url ||
          navigationAttemptsByTab.get(tabId)?.sequence !== sequence ||
          navigationAttemptsByTab.get(tabId)?.webContentsId !== wc.id
        ) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const state: PreviewTabState = { ...current, navStatus, updatedAt };
        return [
          Option.some(state),
          replaceMap(tabs, (copy) => {
            copy.set(tabId, state);
          }),
        ] as const;
      });
      if (Option.isNone(next)) {
        const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
        if (
          navigationAttemptsByTab.get(tabId)?.sequence === sequence &&
          navigationAttemptsByTab.get(tabId)?.webContentsId === wc.id &&
          (!current ||
            (current.webContentsId === wc.id &&
              (current.navStatus.kind !== "Loading" || current.navStatus.url !== url)))
        ) {
          navigationAttemptsByTab.delete(tabId);
        }
        return;
      }
      navigationAttemptsByTab.delete(tabId);
      yield* emit(tabId, next.value);
      if (failure !== undefined) {
        yield* Effect.logWarning("Desktop preview navigation did not complete.", {
          tabId,
          webContentsId: wc.id,
          url,
          cause: failure,
        });
      }
    },
  );

  const dispatchNavigation = Effect.fn("PreviewManager.dispatchNavigation")(function* (
    tabId: string,
    wc: Electron.WebContents,
    url: string,
    sequence: number,
  ) {
    const dispatched = yield* Effect.exit(
      attempt({ operation: "navigate.dispatchLoadURL", tabId, webContentsId: wc.id }, () =>
        wc.loadURL(url),
      ),
    );
    if (Exit.isFailure(dispatched)) {
      const failure = Option.getOrThrow(Cause.findErrorOption(dispatched.cause));
      yield* settleDispatchedNavigation(tabId, wc, url, sequence, failure);
      return;
    }
    const load = dispatched.value;
    runFork(
      whileWebContentsAvailable(
        tabId,
        wc,
        attemptPromise({ operation: "navigate.loadURL", tabId, webContentsId: wc.id }, () => load),
      ).pipe(
        Effect.matchEffect({
          onFailure: (failure) =>
            failure._tag === "PreviewOperationError"
              ? settleDispatchedNavigation(tabId, wc, url, sequence, failure)
              : Effect.void,
          onSuccess: () => settleDispatchedNavigation(tabId, wc, url, sequence),
        }),
        Effect.catchCause((cause) =>
          Effect.logError("Desktop preview navigation watcher failed.", {
            tabId,
            webContentsId: wc.id,
            url,
            cause,
          }),
        ),
      ),
    );
  });

  const navigate = Effect.fn("PreviewManager.navigate")(function* (tabId: string, rawUrl: string) {
    const url = yield* attempt({ operation: "navigate.normalizeUrl", tabId }, () =>
      normalizePreviewUrl(rawUrl),
    );
    const sequence = yield* nextCounter(navigationSequenceRef);
    const updatedAt = yield* currentIso;
    const pending = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
      const current = tabs.get(tabId);
      const next: PreviewTabState = {
        tabId,
        webContentsId: current?.webContentsId ?? null,
        snapshotStageId: current?.snapshotStageId ?? null,
        navStatus: {
          kind: "Loading",
          url,
          title: current?.navStatus.kind === "Idle" || !current ? "" : current.navStatus.title,
        },
        canGoBack: current?.canGoBack ?? false,
        canGoForward: current?.canGoForward ?? false,
        zoomFactor: current?.zoomFactor ?? DEFAULT_ZOOM_FACTOR,
        pictureInPicture: current?.pictureInPicture ?? false,
        colorScheme: current?.colorScheme ?? "system",
        controller: current?.controller ?? "none",
        agentActive: current?.agentActive ?? false,
        downloads: current?.downloads ?? [],
        pendingDownloadApprovals: current?.pendingDownloadApprovals ?? [],
        accountPrompts: current?.accountPrompts ?? [],
        updatedAt,
      };
      return [
        next,
        replaceMap(tabs, (copy) => {
          copy.set(tabId, next);
        }),
      ] as const;
    });
    navigationAttemptsByTab.set(tabId, {
      sequence,
      url,
      webContentsId: pending.webContentsId,
      mainFrameStarted: false,
      mainFrameCommitted: false,
    });
    yield* emit(tabId, pending);
    if (pending.webContentsId == null) return;
    const wc = webContents.fromId(pending.webContentsId);
    if (!wc) {
      const detached = { ...pending, webContentsId: null };
      yield* SynchronizedRef.update(tabsRef, (tabs) =>
        tabs.get(tabId)?.webContentsId !== pending.webContentsId
          ? tabs
          : replaceMap(tabs, (copy) => {
              copy.set(tabId, detached);
            }),
      );
      yield* emit(tabId, detached);
      return;
    }
    if (wc.getURL() === url) {
      const reload = yield* Effect.exit(
        attempt({ operation: "navigate.reload", tabId, webContentsId: wc.id }, () => wc.reload()),
      );
      if (Exit.isFailure(reload)) {
        yield* settleDispatchedNavigation(
          tabId,
          wc,
          url,
          sequence,
          Option.getOrThrow(Cause.findErrorOption(reload.cause)),
        );
      }
      return;
    }
    yield* dispatchNavigation(tabId, wc, url, sequence);
  });

  const withWebContents = Effect.fn("PreviewManager.withWebContents")(function* (
    operation: string,
    tabId: string,
    use: (wc: Electron.WebContents) => void,
  ) {
    const wc = yield* requireWebContents(tabId);
    yield* attempt({ operation, tabId, webContentsId: wc.id }, () => use(wc));
  });

  const goBack = (tabId: string) =>
    withWebContents("goBack", tabId, (wc) => {
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    });
  const goForward = (tabId: string) =>
    withWebContents("goForward", tabId, (wc) => {
      if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    });
  const refresh = (tabId: string) => withWebContents("refresh", tabId, (wc) => wc.reload());
  const hardReload = (tabId: string) =>
    withWebContents("hardReload", tabId, (wc) => wc.reloadIgnoringCache());

  const applyZoom = Effect.fn("PreviewManager.applyZoom")(function* (
    tabId: string,
    transform: (current: number) => number,
  ) {
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (!tab) return;
    const next = transform(tab.zoomFactor);
    if (Math.abs(next - tab.zoomFactor) < ZOOM_EPSILON) return;
    if (tab.webContentsId != null) {
      const wc = webContents.fromId(tab.webContentsId);
      if (wc && !wc.isDestroyed()) {
        yield* attempt({ operation: "applyZoom", tabId, webContentsId: wc.id }, () =>
          wc.setZoomFactor(next),
        );
      }
    }
    yield* update(tabId, { zoomFactor: next });
  });

  return {
    settleDispatchedNavigation,
    dispatchNavigation,
    navigate,
    goBack,
    goForward,
    refresh,
    hardReload,
    applyZoom,
  };
}
