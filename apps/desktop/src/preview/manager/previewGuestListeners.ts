import { isPersonOnlySignInOrigin } from "@t3tools/shared/credentialRequest";
import { type BrowserWindow, webContents } from "electron";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { HUMAN_INPUT_CHANNEL, VIDEO_SOURCE_CHANGED_CHANNEL } from "../GuestProtocol.ts";
import { previewPopupWebPreferences } from "../WebviewPreferences.ts";
import {
  APP_FOCUS_MARKER_ATTRIBUTE,
  guestWindowOpenTarget,
  type PreviewNavStatus,
  type PreviewTabState,
} from "../previewManagerHelpers.ts";
import { shouldReclaimGuestKeyForApp } from "../userInputDeferral.ts";
import type { PreviewControlContext } from "./previewControlContext.ts";
import type { PreviewForegroundAndPasskeyOperations } from "./previewForegroundAndPasskeys.ts";
import {
  isPreviewInputSignal,
  inputSignalsMatch,
  parseWebContentsConsoleMessage,
  type PreviewInputSignal,
} from "./previewHelpers.ts";
import {
  attachPopupSecurityGuards,
  forceDestroyPopupWindow,
  isAllowedGuestFrameNavigationUrl,
  isAllowedPopupNavigationUrl,
  type PreviewInputAndPopupOperations,
} from "./previewInputAndPopups.ts";

export function makePreviewGuestListenerOperations(
  ctx: PreviewControlContext,
  foregroundOps: Pick<
    PreviewForegroundAndPasskeyOperations,
    "syncPasskeysForGuest" | "releaseGuestForPersonSignIn"
  >,
  inputAndPopupOps: Pick<
    PreviewInputAndPopupOperations,
    | "attachPopupWindow"
    | "consumeExpectedAgentInput"
    | "isAgentOriginatedKey"
    | "matchAppForwardedShortcut"
    | "returnFileChoosersToPerson"
    | "shouldForwardAppShortcut"
    | "showGuestContextMenu"
  >,
) {
  const {
    parentScope,
    runFork,
    mainWindowRef,
    tabsRef,
    attachedRef,
    claimGuestForUserClick,
    expectedAgentInputsRef,
    pendingFileChoosers,
    guestEditorFocusedTabs,
    remoteContextMenuWaiters,
    controlEpochRef,
    navigationAttemptsByTab,
    noteUserInput,
    attempt,
    attemptPromise,
    currentIso,
    inputClock,
    currentMillis,
    replaceMap,
    invalidatePlaywrightExecutionContext,
    emitVideoSourceChanged,
    emit,
    emitNewTabRequest,
    raisePopupWindow,
    isCurrentWebContentsForTab,
    installSelectMenus,
    recheckSignInPage,
    installSignInListeners,
    appendLiveConsoleEntry,
    handleWebContentsDestroyed,
    mutable,
  } = ctx;

  const { syncPasskeysForGuest, releaseGuestForPersonSignIn } = foregroundOps;
  const {
    attachPopupWindow,
    consumeExpectedAgentInput,
    isAgentOriginatedKey,
    matchAppForwardedShortcut,
    returnFileChoosersToPerson,
    shouldForwardAppShortcut,
    showGuestContextMenu,
  } = inputAndPopupOps;

  const computeNavStatus = (wc: Electron.WebContents): PreviewNavStatus => {
    const url = wc.getURL();
    const title = wc.getTitle();
    if (url === "" || url === "about:blank") return { kind: "Idle" };
    if (wc.isLoading()) return { kind: "Loading", url, title };
    return { kind: "Success", url, title };
  };

  const attachListeners = Effect.fn("PreviewManager.attachListeners")(function* (
    tabId: string,
    wc: Electron.WebContents,
  ) {
    const scope = yield* Scope.fork(parentScope, "sequential");
    const unavailable = yield* Deferred.make<void>();
    const webContentsId = wc.id;
    let listenersActive = true;
    const videoSourceChanged = (event?: Electron.IpcMainEvent) => {
      if (!listenersActive || (event !== undefined && event.senderFrame !== wc.mainFrame)) return;
      const current = SynchronizedRef.getUnsafe(tabsRef).get(tabId);
      if (current && isCurrentWebContentsForTab(current, wc.id))
        runFork(emitVideoSourceChanged(tabId));
    };
    const videoZoomChanged = () => videoSourceChanged();
    let humanInputGeneration = 0;
    let directNewTabIntent: string | null = null;
    let directNewTabIntentGeneration = 0;
    const updateCurrentWebContents = Effect.fn("PreviewManager.updateCurrentWebContents")(
      function* (
        patch: Partial<PreviewTabState>,
        predicate: (state: PreviewTabState) => boolean = () => true,
      ) {
        const updatedAt = yield* currentIso;
        const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
          const current = tabs.get(tabId);
          if (current?.webContentsId !== webContentsId || !predicate(current)) {
            return [Option.none<PreviewTabState>(), tabs] as const;
          }
          const state: PreviewTabState = { ...current, ...patch, updatedAt };
          return [
            Option.some(state),
            replaceMap(tabs, (copy) => {
              copy.set(tabId, state);
            }),
          ] as const;
        });
        if (Option.isSome(next)) yield* emit(tabId, next.value);
        return next;
      },
    );
    const syncState = Effect.fn("PreviewManager.syncWebContentsState")(function* (
      preserveLoadFailure: boolean,
    ) {
      if (wc.isDestroyed()) return;
      const zoomFactor = yield* attempt(
        { operation: "syncWebContentsState.getZoomFactor", tabId, webContentsId: wc.id },
        () => wc.getZoomFactor(),
      ).pipe(Effect.option);
      if (wc.isDestroyed()) return;
      const computedNavStatus = computeNavStatus(wc);
      const canGoBack = wc.navigationHistory.canGoBack();
      const canGoForward = wc.navigationHistory.canGoForward();
      const updatedAt = yield* currentIso;
      const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
        const current = tabs.get(tabId);
        if (!current || current.webContentsId !== webContentsId) {
          return [Option.none<PreviewTabState>(), tabs] as const;
        }
        const candidateNavigation =
          current.navStatus.kind === "Loading" ? navigationAttemptsByTab.get(tabId) : undefined;
        const pendingNavigation =
          candidateNavigation?.webContentsId === webContentsId ? candidateNavigation : undefined;
        // Gmail and similar apps keep `isLoading()` true after the main frame
        // commits (inbox sync, long poll). Requiring Success here froze the
        // chrome and agent on the pre-redirect URL (accounts.google.com)
        // while the guest was already showing the committed page.
        const lifecycleCanSettlePendingNavigation = pendingNavigation?.mainFrameCommitted === true;
        // Electron emits did-stop-loading after did-fail-load. At that point the
        // failed guest is no longer "loading", but it has not successfully
        // navigated anywhere. Keep the failure until a new load actually starts.
        // A title/stop event from the previous page may also already be queued
        // when loadURL is dispatched. It is not a receipt for the requested
        // page and must not replace the optimistic Loading target.
        const navStatus = pendingNavigation
          ? lifecycleCanSettlePendingNavigation
            ? computedNavStatus
            : current.navStatus
          : preserveLoadFailure &&
              current.navStatus.kind === "LoadFailed" &&
              computedNavStatus.kind === "Success"
            ? current.navStatus
            : computedNavStatus;
        const state: PreviewTabState = {
          ...current,
          navStatus,
          canGoBack,
          canGoForward,
          ...(Option.isSome(zoomFactor) ? { zoomFactor: zoomFactor.value } : {}),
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
        if (next.value.navStatus.kind !== "Loading") navigationAttemptsByTab.delete(tabId);
        yield* emit(tabId, next.value);
      }
    });
    const sync = () => {
      if (listenersActive) runFork(syncState(true));
    };
    // Remote listeners hear a tab only while it makes sound, so the renderer
    // that captures it needs to know the moment that starts and stops.
    const audioStateChanged = (event: { readonly audible: boolean }): void => {
      if (!listenersActive) return;
      runFork(
        Effect.gen(function* () {
          const updatedAt = yield* currentIso;
          const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const current = tabs.get(tabId);
            if (
              !current ||
              current.webContentsId !== webContentsId ||
              (current.audible ?? false) === event.audible
            ) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            const state: PreviewTabState = { ...current, audible: event.audible, updatedAt };
            return [
              Option.some(state),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, state);
              }),
            ] as const;
          });
          if (Option.isSome(next)) yield* emit(tabId, next.value);
        }),
      );
    };
    const navigationCommitted = (_event: Electron.Event, url: string): void => {
      if (!listenersActive) return;
      // A new document has no authenticator, and any sooner the old one is still there.
      runFork(syncPasskeysForGuest(tabId, wc, url));
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      const attempt = navigationAttemptsByTab.get(tabId);
      if (attempt?.webContentsId === webContentsId && attempt.mainFrameStarted) {
        navigationAttemptsByTab.set(tabId, { ...attempt, mainFrameCommitted: true });
      }
      recheckSignInPage(wc);
      runFork(syncState(false));
      videoSourceChanged();
    };
    const inPageNavigationCommitted = (
      _event: Electron.Event,
      _url: string,
      isMainFrame: boolean,
    ): void => {
      if (!listenersActive || !isMainFrame) return;
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      const attempt = navigationAttemptsByTab.get(tabId);
      if (attempt?.webContentsId === webContentsId && attempt.mainFrameStarted) {
        navigationAttemptsByTab.set(tabId, { ...attempt, mainFrameCommitted: true });
      }
      recheckSignInPage(wc);
      runFork(syncState(false));
    };
    const navigationStarted = (
      _event: Electron.Event,
      url: string,
      _isInPlace: boolean,
      isMainFrame: boolean,
    ): void => {
      if (!listenersActive || !isMainFrame) return;
      if (isPersonOnlySignInOrigin(url)) {
        runFork(releaseGuestForPersonSignIn(tabId, wc).pipe(Effect.ignore));
      }
      invalidatePlaywrightExecutionContext(tabId, webContentsId);
      const attempt = navigationAttemptsByTab.get(tabId);
      if (attempt?.webContentsId === webContentsId && attempt.url === url) {
        navigationAttemptsByTab.set(tabId, { ...attempt, mainFrameStarted: true });
      }
    };
    const failed = (
      _event: Electron.Event,
      code: number,
      description: string,
      validatedUrl: string,
      isMainFrame: boolean,
    ): void => {
      if (!listenersActive || code === -3 || !isMainFrame || wc.isDestroyed()) return;
      runFork(
        Effect.gen(function* () {
          const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          if (current?.webContentsId !== webContentsId) return;
          const pendingNavigation = navigationAttemptsByTab.get(tabId);
          const matchedNavigationStarted =
            current?.navStatus.kind === "Loading" &&
            pendingNavigation?.webContentsId === webContentsId &&
            pendingNavigation?.url === current.navStatus.url &&
            pendingNavigation.mainFrameStarted;
          if (
            current?.navStatus.kind === "Loading" &&
            validatedUrl.length > 0 &&
            current.navStatus.url !== validatedUrl &&
            !matchedNavigationStarted
          ) {
            return;
          }
          const updatedAt = yield* currentIso;
          const next = yield* SynchronizedRef.modify(tabsRef, (tabs) => {
            const latest = tabs.get(tabId);
            if (latest?.webContentsId !== webContentsId) {
              return [Option.none<PreviewTabState>(), tabs] as const;
            }
            const state: PreviewTabState = {
              ...latest,
              navStatus: {
                kind: "LoadFailed",
                url: validatedUrl || wc.getURL(),
                title: wc.getTitle(),
                code,
                description,
              },
              updatedAt,
            };
            return [
              Option.some(state),
              replaceMap(tabs, (copy) => {
                copy.set(tabId, state);
              }),
            ] as const;
          });
          if (Option.isSome(next)) yield* emit(tabId, next.value);
          if (Option.isSome(next) && navigationAttemptsByTab.get(tabId) === pendingNavigation) {
            navigationAttemptsByTab.delete(tabId);
          }
        }),
      );
    };
    let lastPassiveInputStampMs = 0;
    const handleHumanInput = Effect.fn("PreviewManager.handleHumanInput")(function* (
      rawSignal?: unknown,
    ) {
      if (!listenersActive) return;
      const current = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (current?.webContentsId !== webContentsId) return;
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "editor-focus") {
        // Focus moving into the guest's own editor is the user choosing to
        // type there; it hands the keyboard to this tab like a click would.
        if (rawSignal.focused) {
          guestEditorFocusedTabs.add(tabId);
          mutable.userFocusIntent = { kind: "guest", tabId };
        } else {
          guestEditorFocusedTabs.delete(tabId);
        }
        return;
      }
      if (isPreviewInputSignal(rawSignal) && (yield* consumeExpectedAgentInput(tabId, rawSignal))) {
        return;
      }
      const marked = yield* updateCurrentWebContents({
        controller: "human",
        lastInteractionAt: yield* currentIso,
      });
      if (Option.isNone(marked)) return;
      const generation = ++humanInputGeneration;
      // Anything reaching here is the human, typing or clicking inside a guest.
      // The main window's `before-input-event` cannot see that, so without this
      // the deferral gate goes blind exactly when it matters most: once an agent
      // click has moved their focus into the page, every further keystroke of
      // theirs is invisible and the next automation call steals focus again.
      const inputAtMs = yield* currentMillis;
      noteUserInput(
        `guest-${isPreviewInputSignal(rawSignal) ? rawSignal.kind : "signal"}:${tabId}`,
        inputAtMs,
        isPreviewInputSignal(rawSignal) && rawSignal.kind === "key" && rawSignal.repeat === true,
      );
      // Only their own clicks hand the keyboard to a page. Typing does not:
      // a keystroke that arrives because an agent moved the caret here is the
      // thing being corrected, not a choice to work in this tab.
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "pointer") {
        claimGuestForUserClick(tabId, inputAtMs);
      }
      yield* Ref.update(controlEpochRef, (epochs) =>
        replaceMap(epochs, (copy) => {
          copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
        }),
      );
      yield* Effect.sleep(750);
      if (!listenersActive || humanInputGeneration !== generation) return;
      yield* updateCurrentWebContents(
        { controller: "none" },
        (state) => state.controller === "human",
      );
    });
    const beforeMouse = (_event: Electron.Event, mouse: Electron.MouseInputEvent): void => {
      if (!listenersActive) return;
      if (mouse.type === "mouseWheel" || mouse.type === "mouseMove") {
        // Scrolling or moving over the page is the person using it, which
        // keeps a takeover's hold alive. It is only an activity stamp, at most
        // once a second: unlike a click it says nothing about where they mean
        // to type, so it must not arm the typing hold or interrupt an agent.
        const now = inputClock.currentTimeMillisUnsafe();
        if (now - lastPassiveInputStampMs >= 1_000) {
          lastPassiveInputStampMs = now;
          runFork(
            Effect.gen(function* () {
              yield* updateCurrentWebContents({ lastInteractionAt: yield* currentIso });
            }),
          );
        }
        return;
      }
      if (mouse.type !== "mouseDown" && mouse.type !== "contextMenu") return;
      let zoomFactor: number;
      try {
        zoomFactor = wc.getZoomFactor();
      } catch {
        return;
      }
      if (!Number.isFinite(zoomFactor) || zoomFactor <= 0) return;
      // Electron reports widget coordinates after page zoom; CDP and the
      // preload report CSS pixels. Compare in CSS space so our own mouse-down
      // cannot invalidate its control session on a zoomed page.
      const signal: PreviewInputSignal = {
        kind: "pointer",
        x: mouse.x / zoomFactor,
        y: mouse.y / zoomFactor,
        button: mouse.button === "middle" ? 1 : mouse.button === "right" ? 2 : 0,
      };
      const now = inputClock.currentTimeMillisUnsafe();
      const expected = Ref.getUnsafe(expectedAgentInputsRef).get(tabId) ?? [];
      if (
        expected.some((entry) => entry.expiresAt > now && inputSignalsMatch(entry.signal, signal))
      )
        return;
      // DOM pointer events in child frames do not reach the top-frame preload.
      // Claim the guest synchronously, before before-input-event can redirect
      // the user's first key. Agent clicks keep their exact-input exemption.
      claimGuestForUserClick(tabId, now);
      returnFileChoosersToPerson(wc);
      noteUserInput(`guest-mouse:${tabId}`, now);
      runFork(handleHumanInput(signal));
    };
    const humanInput = (_event: unknown, rawSignal?: unknown): void => {
      if (!listenersActive) return;
      if (
        isPreviewInputSignal(rawSignal) &&
        (rawSignal.kind === "pointer" || rawSignal.kind === "key")
      ) {
        const generation = ++directNewTabIntentGeneration;
        directNewTabIntent = rawSignal.directNewTabUrl ?? null;
        if (directNewTabIntent !== null) {
          runFork(
            Effect.sleep("2 seconds").pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (directNewTabIntentGeneration === generation) directNewTabIntent = null;
                }),
              ),
            ),
          );
        }
      }
      runFork(handleHumanInput(rawSignal));
    };
    const forwardShortcut = Effect.fn("PreviewManager.forwardShortcut")(function* (
      input: Electron.Input,
    ) {
      const mainWindow = yield* Ref.get(mainWindowRef);
      if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) {
        return;
      }
      const matched = matchAppForwardedShortcut(input);
      mainWindow.value.webContents.sendInputEvent({
        type: input.type === "keyUp" ? "keyUp" : "keyDown",
        keyCode: matched ? matched.key : input.key,
        modifiers: [
          ...(input.meta ? (["meta"] as const) : []),
          ...(input.shift ? (["shift"] as const) : []),
          ...(input.control ? (["control"] as const) : []),
          ...(input.alt ? (["alt"] as const) : []),
        ],
      });
    });
    /**
     * Hands a keystroke back to the app window and types it there.
     *
     * The guest never sees the character — it is prevented before delivery —
     * so nothing leaks into the page the user was not choosing to type in.
     * `char` is what actually inserts text; the surrounding keyDown/keyUp keep
     * the composer's own key handling (Enter to send, shortcuts) intact.
     */
    const reclaimKeyForUserFocus = Effect.fn("PreviewManager.reclaimKeyForUserFocus")(function* (
      input: Electron.Input,
    ) {
      const focusIntent = mutable.userFocusIntent;
      let target: Electron.WebContents | null = null;
      if (focusIntent.kind === "app") {
        const mainWindow = yield* Ref.get(mainWindowRef);
        if (Option.isNone(mainWindow) || mainWindow.value.isDestroyed()) return;
        target = mainWindow.value.webContents;
        yield* attempt(
          { operation: "reclaimKeyForUserFocus.focusApp", tabId, webContentsId: target.id },
          () => {
            mainWindow.value.focus();
            target?.focus();
          },
        ).pipe(Effect.ignore);
        // An agent can leave Chromium's native focus on the <webview> even
        // after the app WebContents is restored. Focus the last editable app
        // element, falling back to the newly mounted thread composer.
        yield* attemptPromise(
          { operation: "reclaimKeyForUserFocus.restoreElement", tabId, webContentsId: target.id },
          () =>
            // Visibility is the whole point of these queries: the app keeps
            // several threads mounted at once, so `querySelector` returns
            // whichever composer is first in the DOM rather than the one on
            // screen — switching threads then yanked the caret into a thread
            // the user had left (reported 2026-09-01). A retained-but-hidden
            // thread has no offsetParent, which separates them.
            target!.executeJavaScript(`(() => {
              const onScreen = (el) => el instanceof HTMLElement && el.isConnected &&
                el.offsetParent !== null;
              const marked = [...document.querySelectorAll('[${APP_FOCUS_MARKER_ATTRIBUTE}]')]
                .find(onScreen) ?? null;
              const composer =
                [...document.querySelectorAll('[data-testid="composer-editor"][contenteditable="true"]')]
                  .find(onScreen) ?? null;
              const markedUsable = marked instanceof HTMLElement && marked.isConnected &&
                (marked.isContentEditable || marked.matches('input, textarea'));
              const candidate = markedUsable
                ? marked
                : composer instanceof HTMLElement
                  ? composer
                  : null;
              if (!candidate) return false;
              candidate.focus({ preventScroll: true });
              return document.activeElement === candidate;
            })()`),
        ).pipe(Effect.ignore);
      } else {
        const tabs = yield* SynchronizedRef.get(tabsRef);
        const targetState = tabs.get(focusIntent.tabId);
        target =
          targetState?.webContentsId == null
            ? null
            : (webContents.fromId(targetState.webContentsId) ?? null);
        if (!target || target.isDestroyed()) return;
        yield* attempt(
          {
            operation: "reclaimKeyForUserFocus.focusGuest",
            tabId: focusIntent.tabId,
            webContentsId: target.id,
          },
          () => target?.focus(),
        ).pipe(Effect.ignore);
      }
      noteUserInput(`reclaimed-key:${tabId}`, yield* currentMillis);
      const modifiers = [
        ...(input.meta ? (["meta"] as const) : []),
        ...(input.shift ? (["shift"] as const) : []),
        ...(input.control ? (["control"] as const) : []),
        ...(input.alt ? (["alt"] as const) : []),
      ];
      yield* attempt(
        { operation: "reclaimKeyForUserFocus.send", tabId, webContentsId: target.id },
        () => {
          target!.sendInputEvent({ type: "keyDown", keyCode: input.key, modifiers });
          // Only a lone printable character should insert; a chord is a command.
          if (input.key.length === 1 && !input.meta && !input.control && !input.alt) {
            target!.sendInputEvent({ type: "char", keyCode: input.key, modifiers });
          }
          target!.sendInputEvent({ type: "keyUp", keyCode: input.key, modifiers });
        },
      ).pipe(Effect.ignore);
      yield* Effect.logInfo("Returned a keystroke to the user's last focused surface.", {
        tabId,
        focusKind: focusIntent.kind,
        key: input.key.length === 1 ? "<character>" : input.key,
      });
    });
    const beforeInput = (event: Electron.Event, input: Electron.Input): void => {
      if (!listenersActive) return;
      if (!isAgentOriginatedKey(tabId, input) && input.type === "keyDown") {
        returnFileChoosersToPerson(wc);
        // Known automation is excluded by the dispatch-origin check above.
        // Repeats and event rate cannot establish whether input is human.
        if (
          // Labelled apart from the preload's report of the same keystroke:
          // the storm rate is per label, and one key seen twice under one
          // label would read as double speed.
          noteUserInput(
            `guest-key-native:${tabId}`,
            inputClock.currentTimeMillisUnsafe(),
            input.isAutoRepeat === true,
          )
        ) {
          mutable.userInputGeneration++;
        }
      }
      // Never forward a chord the AGENT dispatched. This gate had no agent
      // check at all, while its sibling below took `expectedAgentInput` — so an
      // automated Cmd+V inside a guest was classified as an app shortcut and
      // replayed into the main window with sendInputEvent, pasting the agent's
      // clipboard into whatever the user had focused, typically the composer
      // (reported 2026-08-31). Preview automation must never produce input
      // outside its own guest.
      if (!isAgentOriginatedKey(tabId, input) && shouldForwardAppShortcut(input)) {
        event.preventDefault();
        runFork(forwardShortcut(input));
        return;
      }
      if (
        shouldReclaimGuestKeyForApp({
          focusIntent: mutable.userFocusIntent,
          currentTabId: tabId,
          // Same predicate as the shortcut gate above. The per-event list
          // alone under-reports: a paste or a typed sequence emits more key
          // events than are individually registered, so the extras looked
          // human here and were replayed into the app window.
          expectedAgentInput: isAgentOriginatedKey(tabId, input),
          inputType: input.type,
          key: input.key,
          guestEditorFocused: guestEditorFocusedTabs.has(tabId),
        })
      ) {
        event.preventDefault();
        runFork(reclaimKeyForUserFocus(input));
        return;
      }
      // The page keeps the key-up of a chord it already received the key-down
      // for; only the reclaimed key-down is suppressed above.
    };
    const consoleMessage = (
      event: Electron.Event<Electron.WebContentsConsoleMessageEventParams>,
    ): void => {
      if (!listenersActive) return;
      const parsed = parseWebContentsConsoleMessage(event);
      if (!parsed) return;
      runFork(appendLiveConsoleEntry(tabId, webContentsId, parsed).pipe(Effect.ignore));
    };
    const devToolsOpened = (): void => {
      if (!listenersActive) return;
      runFork(updateCurrentWebContents({ devToolsOpen: true }).pipe(Effect.ignore));
    };
    const devToolsClosed = (): void => {
      if (!listenersActive) return;
      runFork(updateCurrentWebContents({ devToolsOpen: false }).pipe(Effect.ignore));
    };
    const destroyed = (): void => {
      if (listenersActive) runFork(handleWebContentsDestroyed(tabId, webContentsId));
    };
    const contextMenu = (_event: Electron.Event, params: Electron.ContextMenuParams): void => {
      if (!listenersActive) return;
      const remoteWaiter = remoteContextMenuWaiters.get(tabId);
      if (remoteWaiter !== undefined) {
        remoteContextMenuWaiters.delete(tabId);
        remoteWaiter(params);
        return;
      }
      runFork(showGuestContextMenu(tabId, wc, params));
    };
    const onGuestWillNavigate = (
      event: Electron.Event<Electron.WebContentsWillNavigateEventParams>,
      url?: string,
    ): void => {
      const targetUrl = typeof url === "string" ? url : (event.url ?? "");
      if (!isAllowedPopupNavigationUrl(targetUrl)) {
        event.preventDefault();
      }
    };
    const onGuestWillRedirect = (
      event: Electron.Event<Electron.WebContentsWillRedirectEventParams>,
      url?: string,
    ): void => {
      const targetUrl = typeof url === "string" ? url : (event.url ?? "");
      if (!isAllowedPopupNavigationUrl(targetUrl)) {
        event.preventDefault();
      }
    };
    const onGuestWillFrameNavigate = (
      details: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>,
    ): void => {
      const allowed = details.isMainFrame
        ? isAllowedPopupNavigationUrl(details.url)
        : isAllowedGuestFrameNavigationUrl(details.url);
      if (!allowed) {
        details.preventDefault();
      }
    };
    const didCreateWindow = (
      window: BrowserWindow,
      details?: { readonly options?: Electron.BrowserWindowConstructorOptions },
    ): void => {
      // Attach popup security guards synchronously before handing the child
      // window to async Effect fibers so there is zero unguarded window after
      // `did-create-window`. If the guest has already detached, lock down and
      // close the orphaned child window immediately.
      if (!listenersActive) {
        try {
          if (!window.webContents.isDestroyed()) {
            attachPopupSecurityGuards(window.webContents);
          }
          if (!window.isDestroyed()) {
            forceDestroyPopupWindow(window);
          }
        } catch {
          // Best-effort orphan lockdown.
        }
        return;
      }
      let detachPopupGuards: (() => void) | undefined;
      try {
        if (!window.webContents.isDestroyed()) {
          detachPopupGuards = attachPopupSecurityGuards(window.webContents, {
            onSafeNewTab: (url, background) => {
              if (!listenersActive) return;
              runFork(
                emitNewTabRequest({
                  sourceTabId: tabId,
                  url,
                  ...(background ? { background: true } : {}),
                }),
              );
            },
          });
        }
      } catch {
        // Minimal mock windows without popup webContents hooks fall back to attachPopupWindow.
      }
      const blankHandoff = details?.options?.show === false;
      if (!blankHandoff) raisePopupWindow(window);
      runFork(attachPopupWindow(tabId, wc.id, window, blankHandoff, detachPopupGuards));
    };
    let detachSignInListeners: (() => void) | null = null;
    yield* Scope.addFinalizer(scope, Deferred.succeed(unavailable, undefined).pipe(Effect.asVoid));
    yield* Scope.addFinalizer(
      scope,
      attempt({ operation: "detachListeners", tabId, webContentsId }, () => {
        listenersActive = false;
        detachSignInListeners?.();
        detachSignInListeners = null;
        if (pendingFileChoosers.get(tabId)?.webContentsId === webContentsId) {
          pendingFileChoosers.delete(tabId);
        }
        if (wc.isDestroyed()) return;
        wc.off("did-navigate", navigationCommitted);
        wc.off("did-navigate-in-page", inPageNavigationCommitted);
        wc.off("did-start-navigation", navigationStarted);
        wc.off("will-navigate", onGuestWillNavigate);
        wc.off("will-redirect", onGuestWillRedirect);
        wc.off("will-frame-navigate", onGuestWillFrameNavigate);
        wc.off("page-title-updated", sync);
        wc.off("audio-state-changed", audioStateChanged);
        wc.off("did-start-loading", sync);
        wc.off("did-stop-loading", sync);
        wc.off("did-fail-load", failed);
        wc.off("before-input-event", beforeInput);
        wc.off("before-mouse-event", beforeMouse);
        wc.off("context-menu", contextMenu);
        wc.off("did-create-window", didCreateWindow);
        wc.off("console-message", consoleMessage);
        wc.off("devtools-opened", devToolsOpened);
        wc.off("devtools-closed", devToolsClosed);
        wc.off("destroyed", destroyed);
        wc.ipc.off(HUMAN_INPUT_CHANNEL, humanInput);
        wc.ipc.off(VIDEO_SOURCE_CHANGED_CHANNEL, videoSourceChanged);
        wc.off("zoom-changed", videoZoomChanged);
        guestEditorFocusedTabs.delete(tabId);
      }).pipe(Effect.ignore),
    );
    const install = Effect.fn("PreviewManager.installWebContentsListeners")(function* () {
      yield* attempt({ operation: "attachListeners", tabId, webContentsId: wc.id }, () => {
        wc.on("before-mouse-event", beforeMouse);
        wc.on("will-navigate", onGuestWillNavigate);
        wc.on("will-redirect", onGuestWillRedirect);
        wc.on("will-frame-navigate", onGuestWillFrameNavigate);
        wc.on("did-navigate", navigationCommitted);
        wc.on("did-navigate-in-page", inPageNavigationCommitted);
        wc.on("did-start-navigation", navigationStarted);
        wc.on("page-title-updated", sync);
        wc.on("audio-state-changed", audioStateChanged);
        wc.on("did-start-loading", sync);
        wc.on("did-stop-loading", sync);
        wc.on("did-fail-load", failed);
        wc.on("destroyed", destroyed);
        wc.on("console-message", consoleMessage);
        wc.on("devtools-opened", devToolsOpened);
        wc.on("devtools-closed", devToolsClosed);
        wc.on("did-create-window", didCreateWindow);
        wc.ipc.on(HUMAN_INPUT_CHANNEL, humanInput);
        wc.ipc.on(VIDEO_SOURCE_CHANGED_CHANNEL, videoSourceChanged);
        detachSignInListeners = installSignInListeners(tabId, wc);
        installSelectMenus(wc);
        wc.on("zoom-changed", videoZoomChanged);
        wc.setWindowOpenHandler(({ url, disposition, features, frameName, postBody }) => {
          if (!listenersActive || !isAllowedPopupNavigationUrl(url)) return { action: "deny" };
          // OAuth SDKs retain the child's WindowProxy so the provider can
          // message the opener and close the child, and some submit POST data
          // to it. Denying such a request returns null, which reads as a popup
          // blocker and turns the sign-in button into an apparent no-op. Every
          // other request becomes a sibling preview tab so the page stays in
          // the panel; see guestWindowOpenTarget.
          //
          // Chromium reports a direct `<a target="_blank">` click exactly like
          // a featureless `window.open(url, "_blank")`. The preload records the
          // direct-link URL before this synchronous callback.
          const requestedDirectTab = directNewTabIntent === url;
          directNewTabIntent = null;
          directNewTabIntentGeneration += 1;
          const hasWindowFeatures = features.trim().length > 0;
          const target = guestWindowOpenTarget({
            url,
            openerUrl: wc.getURL(),
            disposition,
            features,
            frameName,
            hasPostBody: postBody !== undefined,
            requestedDirectTab,
          });
          const isChildWindow = target !== "preview-tab";
          runFork(
            Effect.logInfo("Desktop preview handled a guest window-open request.", {
              tabId,
              webContentsId: wc.id,
              disposition,
              decision: target,
              requestedDirectTab,
              hasPostBody: postBody !== undefined,
              hasFeatures: hasWindowFeatures,
              frameTarget:
                frameName.trim().length === 0
                  ? "unnamed"
                  : frameName.toLowerCase() === "_blank"
                    ? "blank"
                    : "named",
            }),
          );
          if (isChildWindow) {
            // A child window is only ever as visible as its parent: macOS
            // hides it with a minimized Solla window and buries it under
            // whatever covers one. Parent it only to a window on screen.
            const parent =
              mutable.mainWindowForPopups &&
              !mutable.mainWindowForPopups.isDestroyed() &&
              mutable.mainWindowForPopups.isVisible() &&
              !mutable.mainWindowForPopups.isMinimized()
                ? mutable.mainWindowForPopups
                : undefined;
            return {
              action: "allow",
              // Centred on the app rather than wherever the OS would drop it.
              // The window itself has to stay real — the OAuth WindowProxy
              // contract above depends on it — but an unparented sign-in
              // window opening off to one side is easy to miss entirely.
              // `did-create-window` raises it; see raisePopupWindow.
              overrideBrowserWindowOptions: {
                autoHideMenuBar: true,
                center: true,
                // A blank window opens hidden until its page says where it
                // goes; `did-create-window` reads this to hand it off.
                ...(target === "blank-handoff" ? { show: false } : {}),
                ...(parent ? { parent, modal: false } : {}),
                webPreferences: previewPopupWebPreferences(url),
              },
            };
          }
          // Browser-style new-tab requests become durable sibling preview
          // sessions in the renderer. Never navigate the source tab as a
          // fallback: that makes target=_blank indistinguishable from a normal
          // link and destroys the page the user intentionally kept open.
          runFork(
            emitNewTabRequest({
              sourceTabId: tabId,
              url,
              ...(disposition === "background-tab" ? { background: true } : {}),
            }),
          );
          return { action: "deny" };
        });
        wc.on("before-input-event", beforeInput);
        wc.on("context-menu", contextMenu);
      });
      yield* Ref.update(attachedRef, (attached) =>
        replaceMap(attached, (copy) => {
          copy.set(webContentsId, { scope, unavailable });
        }),
      );
    });
    yield* install().pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
  });

  return {
    computeNavStatus,
    attachListeners,
  };
}

export type PreviewGuestListenerOperations = ReturnType<typeof makePreviewGuestListenerOperations>;
