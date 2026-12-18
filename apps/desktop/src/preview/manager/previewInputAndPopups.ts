import { isPersonOnlySignInOrigin } from "@t3tools/shared/credentialRequest";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import { BrowserWindow, Menu, clipboard, shell, webContents } from "electron";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { recordWindowsDesktopShutdown } from "../../app/DesktopShutdownDiagnostics.ts";
import { PREVIEW_USER_INPUT_CHANNEL } from "../../ipc/channels.ts";
import { PreviewActivityConsumer } from "../ActivityLeases.ts";
import { buildPreviewContextMenuTemplate, webSearchUrl } from "../contextMenu.ts";
import { HUMAN_INPUT_CHANNEL } from "../GuestProtocol.ts";
import {
  AGENT_INPUT_WINDOW_MS,
  BLANK_POPUP_REVEAL_MS,
  blankPopupDestination,
  isPopupOauthCallbackNavigation,
} from "../previewManagerHelpers.ts";
import { describeRendererUserInput, isDeliberateUserInputEvent } from "../userInputDeferral.ts";
import type { PreviewControlContext } from "./previewControlContext.ts";
import type { PreviewForegroundAndPasskeyOperations } from "./previewForegroundAndPasskeys.ts";
import {
  APP_FORWARDED_SHORTCUTS,
  isPreviewInputSignal,
  inputSignalsMatch,
  type AppForwardedShortcut,
  type PreviewInputSignal,
  type SendCommand,
} from "./previewHelpers.ts";
import type { makePreviewMediaOperations } from "./previewMediaAndPip.ts";

type PreviewMediaOperations = ReturnType<typeof makePreviewMediaOperations>;

/**
 * Navigation schemes allowed inside a preview child popup window. Blocks
 * `file:`, `javascript:`, `data:`, and app-privileged `sollacode:`/`t3code-dev:`
 * schemes while preserving OAuth `https:`/`http:` flows and `about:blank`.
 */
export function isAllowedPopupNavigationUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "about:blank") return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Navigation schemes allowed inside a preview guest or popup subframe
 * (`<iframe>`). Preserves standard web embeds (`https:`, `http:`, `about:blank`,
 * `about:srcdoc`, web/opaque `blob:`, and `data:`) while blocking `file:`,
 * `javascript:`, app-privileged `sollacode:`/`t3code-dev:`, and external custom
 * protocols.
 */
export function isAllowedGuestFrameNavigationUrl(url: string): boolean {
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed === "" || lower === "about:blank" || lower === "about:srcdoc") return true;
  if (lower.startsWith("data:")) return true;
  if (lower.startsWith("blob:")) {
    const inner = trimmed.slice("blob:".length).trim().toLowerCase();
    return inner.startsWith("https://") || inner.startsWith("http://") || inner.startsWith("null/");
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Attaches security guards to a guest preview child popup `WebContents` so it
 * can never spawn untracked nested `BrowserWindow`s, attach nested `<webview>`s,
 * or navigate/redirect (top-level or subframe) to disallowed schemes.
 */
export function attachPopupSecurityGuards(
  popupWebContents: Pick<Electron.WebContents, "setWindowOpenHandler" | "on" | "off"> & {
    readonly isDestroyed?: () => boolean;
  },
  options: {
    readonly onSafeNewTab?: ((url: string, background: boolean) => void) | undefined;
  } = {},
): () => void {
  popupWebContents.setWindowOpenHandler(({ url, disposition }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        options.onSafeNewTab?.(url, disposition === "background-tab");
      }
    } catch {
      // Ignore non-URL window.open targets.
    }
    return { action: "deny" };
  });
  const onWillAttachWebview = (event: Electron.Event) => {
    event.preventDefault();
  };
  const onWillNavigate = (
    event: Electron.Event<Electron.WebContentsWillNavigateEventParams>,
    url?: string,
  ) => {
    const targetUrl = typeof url === "string" ? url : (event.url ?? "");
    if (!isAllowedPopupNavigationUrl(targetUrl)) {
      event.preventDefault();
    }
  };
  const onWillRedirect = (
    event: Electron.Event<Electron.WebContentsWillRedirectEventParams>,
    url?: string,
  ) => {
    const targetUrl = typeof url === "string" ? url : (event.url ?? "");
    if (!isAllowedPopupNavigationUrl(targetUrl)) {
      event.preventDefault();
    }
  };
  const onWillFrameNavigate = (
    details: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>,
  ) => {
    const allowed = details.isMainFrame
      ? isAllowedPopupNavigationUrl(details.url)
      : isAllowedGuestFrameNavigationUrl(details.url);
    if (!allowed) {
      details.preventDefault();
    }
  };
  popupWebContents.on("will-attach-webview", onWillAttachWebview);
  popupWebContents.on("will-navigate", onWillNavigate);
  popupWebContents.on("will-redirect", onWillRedirect);
  popupWebContents.on("will-frame-navigate", onWillFrameNavigate);
  return () => {
    if (popupWebContents.isDestroyed?.()) return;
    popupWebContents.off("will-attach-webview", onWillAttachWebview);
    popupWebContents.off("will-navigate", onWillNavigate);
    popupWebContents.off("will-redirect", onWillRedirect);
    popupWebContents.off("will-frame-navigate", onWillFrameNavigate);
  };
}

/**
 * Force-closes an orphaned or failed popup window via `destroy()` so an
 * adversarial `beforeunload` handler cannot keep the window alive, falling
 * back to `close()` when a minimal test mock omits `destroy`.
 */
export function forceDestroyPopupWindow(
  window: Pick<BrowserWindow, "isDestroyed" | "close"> & { readonly destroy?: () => void },
): void {
  if (window.isDestroyed()) return;
  if (typeof window.destroy === "function") {
    window.destroy();
  } else {
    window.close();
  }
}

export function makePreviewInputAndPopupOperations(
  ctx: PreviewControlContext,
  foregroundOps: Pick<
    PreviewForegroundAndPasskeyOperations,
    | "syncPasskeysForGuest"
    | "activateAutomationForegroundIfActiveForTab"
    | "releaseGuestForPersonSignIn"
  >,
  mediaOps: Pick<PreviewMediaOperations, "closeAllPictureInPicture">,
) {
  const {
    environment,
    hostPlatform,
    parentScope,
    runFork,
    mainWindowRef,
    tabsRef,
    attachedRef,
    popupWindowsByTab,
    popupTabByWebContentsId,
    pendingBlankPopupIds,
    expectedAgentInputsRef,
    synchronousAgentKeyInputs,
    agentInputWindows,
    agentFileChooserWebContentsIds,
    guestEditorFocusedTabs,
    controlEpochRef,
    activityLeases,
    noteUserInput,
    closingTabIdsRef,
    attempt,
    attemptPromise,
    attemptPromiseWithin,
    currentIso,
    inputClock,
    currentMillis,
    replaceMap,
    invalidatePlaywrightExecutionContext,
    emitVideoSourceChanged,
    emitNewTabRequest,
    update,
    currentPopupForTab,
    installSelectMenus,
    installSignInListeners,
    detachPopupWindow,
    mutable,
  } = ctx;

  const {
    syncPasskeysForGuest,
    activateAutomationForegroundIfActiveForTab,
    releaseGuestForPersonSignIn,
  } = foregroundOps;

  const consumeExpectedAgentInput = Effect.fn("PreviewManager.consumeExpectedAgentInput")(
    function* (tabId: string, signal: PreviewInputSignal) {
      const now = yield* currentMillis;
      const windowUntil = agentInputWindows.get(tabId);
      const windowOpen = windowUntil !== undefined && windowUntil > now;
      if (windowUntil !== undefined && !windowOpen) {
        agentInputWindows.delete(tabId);
      }
      return yield* Ref.modify(expectedAgentInputsRef, (allExpected) => {
        const pending = (allExpected.get(tabId) ?? []).filter(
          (expected) => expected.expiresAt > now,
        );
        const index = pending.findIndex((expected) => inputSignalsMatch(expected.signal, signal));
        if (index >= 0) {
          // One action emits several events against a single registration
          // (a click is mouseMoved + mousePressed + mouseReleased). While its
          // window is open the same expectation covers the whole burst, so
          // match without consuming; outside it, consume as before.
          const nextPending = windowOpen
            ? pending
            : pending.filter((_, pendingIndex) => pendingIndex !== index);
          return [
            true,
            replaceMap(allExpected, (copy) => {
              if (nextPending.length === 0) copy.delete(tabId);
              else copy.set(tabId, nextPending);
            }),
          ] as const;
        }
        return [
          false,
          replaceMap(allExpected, (copy) => {
            if (pending.length === 0) copy.delete(tabId);
            else copy.set(tabId, pending);
          }),
        ] as const;
      });
    },
  );

  const expectAgentInput = Effect.fn("PreviewManager.expectAgentInput")(function* (
    tabId: string,
    signal: PreviewInputSignal,
  ) {
    const now = yield* currentMillis;
    agentInputWindows.set(tabId, now + AGENT_INPUT_WINDOW_MS);
    yield* Ref.update(expectedAgentInputsRef, (allExpected) =>
      replaceMap(allExpected, (copy) => {
        const pending = (allExpected.get(tabId) ?? []).filter(
          (expected) => expected.expiresAt > now,
        );
        copy.set(tabId, [...pending, { signal, expiresAt: now + 1_000 }]);
      }),
    );
  });

  const registerSynchronousAgentKey = (tabId: string, signal: PreviewInputSignal): void => {
    if (signal.kind !== "key") return;
    synchronousAgentKeyInputs.set(tabId, [...(synchronousAgentKeyInputs.get(tabId) ?? []), signal]);
  };

  const unregisterSynchronousAgentKey = (tabId: string, signal: PreviewInputSignal): void => {
    if (signal.kind !== "key") return;
    const pending = synchronousAgentKeyInputs.get(tabId) ?? [];
    const index = pending.findIndex((expected) => inputSignalsMatch(expected, signal));
    if (index < 0) return;
    const next = pending.filter((_, pendingIndex) => pendingIndex !== index);
    if (next.length === 0) synchronousAgentKeyInputs.delete(tabId);
    else synchronousAgentKeyInputs.set(tabId, next);
  };

  const isSynchronousAgentKey = (tabId: string, input: Electron.Input): boolean =>
    (synchronousAgentKeyInputs.get(tabId) ?? []).some((expected) =>
      inputSignalsMatch(expected, { kind: "key", key: input.key, code: input.code }),
    );

  /**
   * Tabs being handed an agent's key with `sendInputEvent` right now. The call
   * runs `before-input-event` before it returns, so every packet it sends,
   * whatever key and code Electron derives for it, is the agent's.
   */
  const directAgentKeyTabs = new Set<string>();

  /** Only the exact key currently being dispatched is agent input. */
  const isAgentOriginatedKey = (tabId: string, input: Electron.Input): boolean =>
    directAgentKeyTabs.has(tabId) || isSynchronousAgentKey(tabId, input);

  /**
   * The person pressed or clicked in this guest, so its next file picker is
   * theirs to see. Synchronous on purpose: the debugger applies the change
   * before the press that may open a picker reaches the page.
   */
  const returnFileChoosersToPerson = (wc: Electron.WebContents): void => {
    if (!agentFileChooserWebContentsIds.delete(wc.id)) return;
    try {
      wc.debugger
        .sendCommand("Page.setInterceptFileChooserDialog", { enabled: false })
        .catch(() => undefined);
    } catch {
      // The debugger already detached, and nothing intercepts without it.
    }
  };

  /** An agent is about to press or click: a picker the page opens is held for it. */
  const holdFileChoosersForAgent = Effect.fn("PreviewManager.holdFileChoosersForAgent")(function* (
    tabId: string,
    wc: Electron.WebContents,
    send: SendCommand,
  ) {
    if (agentFileChooserWebContentsIds.has(wc.id)) return;
    // Chromium only reports a held picker on a session with Page enabled;
    // without it the picker opens natively even while interception is on.
    yield* send("Page.enable");
    yield* attemptPromise(
      { operation: "holdFileChoosersForAgent", tabId, webContentsId: wc.id },
      () => {
        // Marked in the same turn as the dispatch, so a person's press that
        // lands after it always sees the mark and turns interception back off.
        agentFileChooserWebContentsIds.add(wc.id);
        return wc.debugger.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true });
      },
    ).pipe(Effect.tapError(() => Effect.sync(() => agentFileChooserWebContentsIds.delete(wc.id))));
  });

  const matchAppForwardedShortcut = (input: Electron.Input): AppForwardedShortcut | null => {
    if (input.type !== "keyDown") return null;
    const modPressed =
      hostPlatform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    const normalizedKey = input.key.toLowerCase();
    const byKey =
      APP_FORWARDED_SHORTCUTS.find(
        (shortcut) =>
          shortcut.key.toLowerCase() === normalizedKey &&
          shortcut.mod === modPressed &&
          shortcut.shift === input.shift &&
          shortcut.alt === input.alt,
      ) ?? null;
    if (byKey) return byKey;
    // Only fall back to physical `code` when Alt/Option or a dead/non-printable key
    // mangled `input.key` (e.g. macOS Option+Cmd+I -> "Dead" or Option+Cmd+J -> "∆"),
    // preserving logical key positions on non-QWERTY layouts like Dvorak/Colemak.
    if (!input.alt && input.key !== "Dead" && input.key.length === 1) return null;
    return (
      APP_FORWARDED_SHORTCUTS.find(
        (shortcut) =>
          shortcut.code !== undefined &&
          shortcut.code === input.code &&
          shortcut.mod === modPressed &&
          shortcut.shift === input.shift &&
          shortcut.alt === input.alt,
      ) ?? null
    );
  };

  const isAppShortcutPress = (input: Electron.Input): boolean =>
    matchAppForwardedShortcut(input) !== null;

  const isPushToTalkKey = (input: Electron.Input): boolean =>
    input.code === "KeyD" || input.key.toLowerCase() === "d";

  const isPushToTalkPress = (input: Electron.Input): boolean =>
    input.type === "keyDown" &&
    isPushToTalkKey(input) &&
    !input.shift &&
    !input.alt &&
    (hostPlatform === "darwin" ? input.meta && !input.control : input.control && !input.meta);

  const isPushToTalkRelease = (
    input: Electron.Input,
    active = mutable.forwardedPushToTalkActive,
  ): boolean => {
    if (input.type !== "keyUp" || !active) return false;
    const key = input.key.toLowerCase();
    return (
      isPushToTalkKey(input) ||
      (hostPlatform === "darwin"
        ? key === "meta" || input.code === "MetaLeft" || input.code === "MetaRight"
        : key === "control" || input.code === "ControlLeft" || input.code === "ControlRight")
    );
  };

  const beginPushToTalkInput = (): void => {
    // Every physical press owns a generation, including one that arrives while
    // an older release is still recording its timestamp asynchronously.
    mutable.pushToTalkInputGeneration += 1;
    mutable.pushToTalkInputActive = true;
    mutable.forwardedPushToTalkActive = true;
  };

  /** Records the release before reopening the automation gate. */
  const finishPushToTalkInput = (): void => {
    mutable.forwardedPushToTalkActive = false;
    if (!mutable.pushToTalkInputActive) return;
    const generation = mutable.pushToTalkInputGeneration;
    runFork(
      Effect.gen(function* () {
        noteUserInput("push-to-talk-release", yield* currentMillis);
        // A rapid new press owns a new generation. Its hold must not be cleared
        // by an older release whose clock read happened to resume afterwards.
        if (mutable.pushToTalkInputGeneration === generation) mutable.pushToTalkInputActive = false;
      }),
    );
  };

  const shouldForwardAppShortcut = (input: Electron.Input): boolean => {
    if (isPushToTalkPress(input)) {
      beginPushToTalkInput();
      return true;
    }
    if (isPushToTalkRelease(input)) {
      finishPushToTalkInput();
      return true;
    }
    return isAppShortcutPress(input);
  };

  // Chrome's right-click menu, rebuilt for the embedded browser. The guest is a
  // <webview> living inside the main window, so the menu pops against that
  // window; and every item drives this WebContents by hand rather than using
  // Electron's menu roles, because a role targets whichever WebContents the app
  // considers focused, which is not reliably the guest the user clicked in.
  const showGuestContextMenu = Effect.fn("PreviewManager.showGuestContextMenu")(function* (
    tabId: string,
    wc: Electron.WebContents,
    params: Electron.ContextMenuParams,
  ) {
    if (wc.isDestroyed()) return;
    const mainWindow = yield* Ref.get(mainWindowRef);
    const window = Option.getOrElse(mainWindow, () => BrowserWindow.fromWebContents(wc));
    if (window === null || window.isDestroyed()) return;
    // Fire-and-forget so a click handler never leaves a native menu on screen
    // waiting for an Effect: the menu is already gone by the time these run.
    const guest = (act: (contents: Electron.WebContents) => void) => (): void => {
      if (wc.isDestroyed()) return;
      runFork(
        attempt({ operation: "contextMenuAction", tabId, webContentsId: wc.id }, () =>
          act(wc),
        ).pipe(Effect.ignore),
      );
    };
    const openTab = (url: string): void => {
      runFork(emitNewTabRequest({ sourceTabId: tabId, url }));
    };
    const template = buildPreviewContextMenuTemplate(
      {
        pageURL: params.pageURL,
        linkURL: params.linkURL,
        linkText: params.linkText,
        srcURL: params.srcURL,
        mediaType: params.mediaType,
        isEditable: params.isEditable,
        selectionText: params.selectionText,
        misspelledWord: params.misspelledWord,
        dictionarySuggestions: params.dictionarySuggestions,
        editFlags: params.editFlags,
      },
      {
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      },
      {
        goBack: guest((contents) => {
          if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
        }),
        goForward: guest((contents) => {
          if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
        }),
        reload: guest((contents) => contents.reload()),
        openInNewTab: (url) => openTab(url),
        // Anything leaving for the user's real browser goes through the same
        // normalizer as an address-bar entry, so a javascript: or file: target
        // in a page cannot become a shell.openExternal argument.
        openExternally: (url) => {
          runFork(
            attempt({ operation: "contextMenuOpenExternal", tabId }, () =>
              normalizePreviewUrl(url),
            ).pipe(
              Effect.flatMap((normalized) =>
                attemptPromise({ operation: "contextMenuOpenExternal", tabId }, () =>
                  shell.openExternal(normalized),
                ),
              ),
              Effect.ignore,
            ),
          );
        },
        downloadUrl: guest((contents) => contents.downloadURL(params.srcURL)),
        copyText: (text) => {
          runFork(
            attempt({ operation: "contextMenuCopyText", tabId }, () =>
              clipboard.writeText(text),
            ).pipe(Effect.ignore),
          );
        },
        copyImage: guest((contents) => contents.copyImageAt(params.x, params.y)),
        searchWeb: (query) => openTab(webSearchUrl(query)),
        replaceMisspelling: (word) => guest((contents) => contents.replaceMisspelling(word))(),
        addToDictionary: (word) =>
          guest((contents) => contents.session.addWordToSpellCheckerDictionary(word))(),
        undo: guest((contents) => contents.undo()),
        redo: guest((contents) => contents.redo()),
        cut: guest((contents) => contents.cut()),
        copy: guest((contents) => contents.copy()),
        paste: guest((contents) => contents.paste()),
        pasteAndMatchStyle: guest((contents) => contents.pasteAndMatchStyle()),
        selectAll: guest((contents) => contents.selectAll()),
        print: guest((contents) => contents.print()),
        inspect: guest((contents) => contents.inspectElement(params.x, params.y)),
      },
    );
    yield* attempt({ operation: "contextMenu", tabId, webContentsId: wc.id }, () =>
      Menu.buildFromTemplate(template).popup({ window }),
    ).pipe(Effect.ignore);
  });

  const attachPopupWindow = Effect.fn("PreviewManager.attachPopupWindow")(function* (
    tabId: string,
    sourceWebContentsId: number,
    window: BrowserWindow,
    blankHandoff = false,
    preAttachedSecurityGuardsDetach?: () => void,
  ) {
    const popupWebContents = window.webContents;
    if (window.isDestroyed() || popupWebContents.isDestroyed()) return;
    const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
    if (
      !tab ||
      (yield* Ref.get(closingTabIdsRef)).has(tabId) ||
      (currentPopupForTab(tabId)?.webContents.id !== sourceWebContentsId &&
        tab.webContentsId !== sourceWebContentsId)
    ) {
      yield* attempt({ operation: "closeOrphanedPopupWindow", tabId }, () => {
        if (window.isDestroyed()) return;
        recordWindowsDesktopShutdown(environment, {
          event: "preview-popup-close-requested",
          windowId: window.id,
          source: "orphan-cleanup",
        });
        forceDestroyPopupWindow(window);
      }).pipe(Effect.ignore);
      return;
    }
    if (popupTabByWebContentsId.has(popupWebContents.id)) return;

    const scope = yield* Scope.fork(parentScope, "sequential");
    const unavailable = yield* Deferred.make<void>();
    let active = true;
    let humanInputGeneration = 0;
    let oauthCallbackPrepared = false;
    // A blank window opens hidden (see guestWindowOpenTarget) and its page's
    // first navigation decides what it becomes. A web page turns into a
    // preview tab, and the hidden window closes before its request goes out,
    // so a one-use signed link is only ever loaded once. A sign-in page,
    // content written straight into the window, or a long wait shows it.
    let blankHandoffPending = blankHandoff;
    const settleBlankHandoff = (): void => {
      blankHandoffPending = false;
      pendingBlankPopupIds.delete(popupWebContents.id);
    };
    const revealBlankPopup = (): void => {
      if (!blankHandoffPending) return;
      settleBlankHandoff();
      if (!active || window.isDestroyed()) return;
      if (mutable.mainWindowFocused) window.show();
      else window.showInactive();
      runFork(update(tabId, {}));
    };
    // A real timer tick (sleep(0) only yields), so the navigation callback
    // that asked for it has returned to Chromium first.
    const afterNavigationCallback = (action: () => void) =>
      runFork(Effect.sleep("1 millis").pipe(Effect.andThen(Effect.sync(action))));
    const handOffBlankPopup = (url: string, cancel: () => void): boolean => {
      if (!blankHandoffPending || !active) return false;
      if (blankPopupDestination(url) === "window") {
        revealBlankPopup();
        return false;
      }
      settleBlankHandoff();
      cancel();
      runFork(emitNewTabRequest({ sourceTabId: tabId, url }));
      // Never destroy the window from inside its own navigation callback:
      // Chromium keeps using it after the listener returns, and closing it
      // there crashed the app (0.1.775). Close it on a later task instead.
      afterNavigationCallback(() => {
        if (!window.isDestroyed()) window.close();
      });
      return true;
    };
    const blankNavigationStarted = (
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ): void => {
      if (!blankHandoffPending || details.isSameDocument) return;
      // A frame loading inside the blank window means the page wrote content
      // into it (an iframe preview); that window is the content, so show it.
      if (!details.isMainFrame) {
        revealBlankPopup();
        return;
      }
      // `will-navigate` normally takes this first; stop a navigation it missed.
      if (/^https?:/iu.test(details.url)) {
        handOffBlankPopup(details.url, () =>
          afterNavigationCallback(() => {
            if (!popupWebContents.isDestroyed()) popupWebContents.stop();
          }),
        );
      }
    };
    const blankTitleUpdated = (): void => revealBlankPopup();
    const closed = (): void => {
      if (active) {
        runFork(detachPopupWindow(tabId, popupWebContents.id));
      }
    };
    const videoSourceChanged = () => {
      if (active && currentPopupForTab(tabId)?.webContents.id === popupWebContents.id)
        runFork(emitVideoSourceChanged(tabId));
    };
    const handleHumanInput = Effect.fn("PreviewManager.handlePopupHumanInput")(function* (
      rawSignal?: unknown,
    ) {
      if (!active || currentPopupForTab(tabId)?.webContents.id !== popupWebContents.id) return;
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "editor-focus") {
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
      yield* update(tabId, { lastInteractionAt: yield* currentIso });
      noteUserInput(
        `popup-${isPreviewInputSignal(rawSignal) ? rawSignal.kind : "signal"}:${tabId}`,
        yield* currentMillis,
      );
      if (isPreviewInputSignal(rawSignal) && rawSignal.kind === "pointer") {
        mutable.userFocusIntent = { kind: "guest", tabId };
      }
      const generation = ++humanInputGeneration;
      yield* Ref.update(controlEpochRef, (epochs) =>
        replaceMap(epochs, (copy) => {
          copy.set(tabId, (epochs.get(tabId) ?? 0) + 1);
        }),
      );
      yield* update(tabId, { controller: "human" });
      yield* Effect.sleep(750);
      if (
        !active ||
        humanInputGeneration !== generation ||
        currentPopupForTab(tabId)?.webContents.id !== popupWebContents.id
      ) {
        return;
      }
      const latest = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
      if (latest?.controller === "human") yield* update(tabId, { controller: "none" });
    });
    const humanInput = (_event: unknown, rawSignal?: unknown): void => {
      if (active) runFork(handleHumanInput(rawSignal));
    };
    const willNavigate = (
      event: Electron.Event & { readonly isMainFrame: boolean; readonly url: string },
    ): void => {
      if (event.defaultPrevented || !isAllowedPopupNavigationUrl(event.url)) {
        event.preventDefault();
        return;
      }
      if (event.isMainFrame && handOffBlankPopup(event.url, () => event.preventDefault())) return;
      if (
        !active ||
        oauthCallbackPrepared ||
        !event.isMainFrame ||
        !isPopupOauthCallbackNavigation(popupWebContents.getURL(), event.url)
      ) {
        return;
      }

      // A stale V8 code-cache entry can leave a script-rendered callback as a
      // permanent white window. The URL carries a one-use authorization code,
      // so reloading after the failure is inherently unreliable. Hold the
      // original navigation, clear generated code only (cookies and site data
      // stay intact), then dispatch that exact URL for its first request.
      event.preventDefault();
      oauthCallbackPrepared = true;
      const callbackUrl = event.url;
      runFork(
        Effect.gen(function* () {
          const cleared = yield* Effect.exit(
            attemptPromiseWithin(
              {
                operation: "preparePopupOauthCallback.clearCodeCaches",
                tabId,
                webContentsId: popupWebContents.id,
              },
              () => popupWebContents.session.clearCodeCaches({ urls: [] }),
              2_000,
            ),
          );
          if (Exit.isFailure(cleared)) {
            yield* Effect.logWarning("Could not clear the preview OAuth callback code cache.", {
              tabId,
              webContentsId: popupWebContents.id,
            });
          }
          if (!active || popupWebContents.isDestroyed()) return;
          yield* attemptPromise(
            {
              operation: "preparePopupOauthCallback.loadURL",
              tabId,
              webContentsId: popupWebContents.id,
            },
            () => popupWebContents.loadURL(callbackUrl),
          );
        }).pipe(
          Effect.catchCause(() =>
            Effect.sync(() => {
              // The provider can retry from the page that stayed visible. Do
              // not log the callback error: Chromium commonly embeds the full
              // one-time URL, including its authorization code, in that text.
              oauthCallbackPrepared = false;
            }).pipe(
              Effect.andThen(
                Effect.logWarning("Could not continue the preview OAuth callback.", {
                  tabId,
                  webContentsId: popupWebContents.id,
                }),
              ),
            ),
          ),
        ),
      );
    };
    let detachSignInListeners = () => {};
    let detachPopupSecurityGuards = preAttachedSecurityGuardsDetach ?? (() => {});
    let failedDuringAttach = false;
    const onPopupDidNavigate = (_event: Electron.Event, url: string) => {
      if (!popupWebContents.isDestroyed()) {
        runFork(syncPasskeysForGuest(tabId, popupWebContents, url));
      }
    };
    // "Sign in with Google" usually opens here, not in the tab itself.
    const onPopupDidStartNavigation = (
      _event: Electron.Event,
      url: string,
      _isInPlace: boolean,
      isMainFrame: boolean,
    ) => {
      if (isMainFrame && isPersonOnlySignInOrigin(url)) {
        runFork(releaseGuestForPersonSignIn(tabId, popupWebContents).pipe(Effect.ignore));
      }
    };
    yield* Scope.addFinalizer(scope, Deferred.succeed(unavailable, undefined).pipe(Effect.asVoid));
    yield* Scope.addFinalizer(
      scope,
      attempt(
        { operation: "detachPopupWindowListeners", tabId, webContentsId: popupWebContents.id },
        () => {
          active = false;
          blankHandoffPending = false;
          pendingBlankPopupIds.delete(popupWebContents.id);
          detachSignInListeners();
          window.off("closed", closed);
          window.off("resize", videoSourceChanged);
          if (!popupWebContents.isDestroyed()) {
            // If attachment failed and we are closing the popup window, keep
            // security guards attached until Chromium destroys the WebContents
            // so the closing window can never navigate unguarded in flight.
            if (!failedDuringAttach) {
              detachPopupSecurityGuards();
            }
            popupWebContents.off("zoom-changed", videoSourceChanged);
            popupWebContents.off("did-navigate", videoSourceChanged);
            popupWebContents.off("destroyed", closed);
            popupWebContents.off("will-navigate", willNavigate);
            popupWebContents.off("did-navigate", onPopupDidNavigate);
            popupWebContents.off("did-start-navigation", onPopupDidStartNavigation);
            popupWebContents.off("did-start-navigation", blankNavigationStarted);
            popupWebContents.off("page-title-updated", blankTitleUpdated);
            popupWebContents.ipc.off(HUMAN_INPUT_CHANNEL, humanInput);
          }
        },
      ).pipe(Effect.ignore),
    );
    yield* attempt(
      { operation: "attachPopupWindowListeners", tabId, webContentsId: popupWebContents.id },
      () => {
        window.on("closed", closed);
        window.on("resize", videoSourceChanged);
        popupWebContents.on("zoom-changed", videoSourceChanged);
        popupWebContents.on("did-navigate", videoSourceChanged);
        popupWebContents.on("destroyed", closed);
        if (!preAttachedSecurityGuardsDetach) {
          detachPopupSecurityGuards = attachPopupSecurityGuards(popupWebContents, {
            onSafeNewTab: (url, background) => {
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
        popupWebContents.on("will-navigate", willNavigate);
        popupWebContents.ipc.on(HUMAN_INPUT_CHANNEL, humanInput);
        detachSignInListeners = installSignInListeners(tabId, popupWebContents);
        installSelectMenus(popupWebContents);
        popupWebContents.on("did-navigate", onPopupDidNavigate);
        popupWebContents.on("did-start-navigation", onPopupDidStartNavigation);
        if (blankHandoff) {
          pendingBlankPopupIds.add(popupWebContents.id);
          popupWebContents.on("did-start-navigation", blankNavigationStarted);
          popupWebContents.on("page-title-updated", blankTitleUpdated);
        }
      },
    ).pipe(
      Effect.onError(() => {
        failedDuringAttach = true;
        return attempt({ operation: "closeFailedPopupWindow", tabId }, () => {
          if (window.isDestroyed()) return;
          recordWindowsDesktopShutdown(environment, {
            event: "preview-popup-close-requested",
            windowId: window.id,
            source: "orphan-cleanup",
          });
          forceDestroyPopupWindow(window);
        }).pipe(Effect.ignore, Effect.andThen(Scope.close(scope, Exit.void).pipe(Effect.ignore)));
      }),
    );
    if (blankHandoff) {
      runFork(
        Effect.sleep(BLANK_POPUP_REVEAL_MS).pipe(Effect.andThen(Effect.sync(revealBlankPopup))),
      );
    }

    const sessions = popupWindowsByTab.get(tabId) ?? [];
    popupWindowsByTab.set(tabId, [
      ...sessions,
      { window, webContents: popupWebContents, sourceWebContentsId },
    ]);
    popupTabByWebContentsId.set(popupWebContents.id, tabId);
    yield* Ref.update(attachedRef, (attached) =>
      replaceMap(attached, (copy) => {
        copy.set(popupWebContents.id, { scope, unavailable });
      }),
    );
    invalidatePlaywrightExecutionContext(tabId);
    yield* update(tabId, {});
    // A popup can appear while an agent's one-minute foreground lease is
    // active. Bring the new target into that same lease immediately so the
    // very next snapshot or phone tap sees a ready auth page.
    yield* activateAutomationForegroundIfActiveForTab(tabId, popupWebContents).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not foreground a preview popup window.", {
          tabId,
          webContentsId: popupWebContents.id,
          cause,
        }),
      ),
    );
  });

  const setMainWindow = Effect.fn("PreviewManager.setMainWindow")(function* (
    window: BrowserWindow,
  ) {
    yield* Ref.set(mainWindowRef, Option.some(window));
    mutable.mainWindowForPopups = window;
    mutable.mainWindowFocused = typeof window.isFocused !== "function" || window.isFocused();
    const mainWebContents = window.webContents;
    const mainRendererIpc = mainWebContents.ipc;
    // Observe the chord in the main renderer as well as in guest webviews. A
    // live UI update can move focus from the composer into a guest between the
    // press and release; remembering the press here lets that guest forward
    // the release instead of leaving dictation latched on.
    const observePushToTalk = (_event: Electron.Event, input: Electron.Input): void => {
      const pushToTalkPressed = isPushToTalkPress(input);
      const pushToTalkReleased = isPushToTalkRelease(input, mutable.pushToTalkInputActive);
      if (pushToTalkPressed) beginPushToTalkInput();
      // Only a physical key-down starts or extends the cooldown. Counting the
      // matching key-up and char packets made a single keystroke look like
      // several independent activity windows, and synthetic redispatches could
      // keep the gate open for themselves.
      if (pushToTalkReleased) finishPushToTalkInput();
      else if (input.type === "keyDown") {
        mutable.userFocusIntent = { kind: "app" };
        if (
          noteUserInput(
            "app-key",
            inputClock.currentTimeMillisUnsafe(),
            input.isAutoRepeat === true,
          )
        ) {
          mutable.userInputGeneration++;
        }
      }
    };
    mainWebContents.on("before-input-event", observePushToTalk);
    const stopPushToTalkForWindowDeparture = (): void => {
      mutable.mainWindowFocused = false;
      if (!mutable.pushToTalkInputActive && !mutable.forwardedPushToTalkActive) return;
      finishPushToTalkInput();
    };
    window.on("blur", stopPushToTalkForWindowDeparture);
    const refreshPresentedGuests = (): void => {
      mutable.mainWindowFocused = true;
      runFork(
        Effect.gen(function* () {
          const tabs = yield* SynchronizedRef.get(tabsRef);
          yield* Effect.forEach(
            tabs.values(),
            (tab) => {
              if (
                tab.webContentsId === null ||
                !activityLeases.has(tab.tabId, PreviewActivityConsumer.Ui)
              ) {
                return Effect.void;
              }
              const wc = webContents.fromId(tab.webContentsId);
              if (!wc || wc.isDestroyed()) return Effect.void;
              return attempt(
                {
                  operation: "mainWindow.focus.invalidatePresentedGuest",
                  tabId: tab.tabId,
                  webContentsId: wc.id,
                },
                () => wc.invalidate(),
              ).pipe(Effect.ignore);
            },
            { discard: true },
          );
        }),
      );
    };
    window.on("focus", refreshPresentedGuests);
    // `before-input-event` is keyboard-only, so a click into the composer left
    // no trace and automation was free to take the caret from someone who had
    // just placed it. `input-event` carries the pointer too.
    const observeUserPointer = (_event: Electron.Event, input: Electron.InputEvent): void => {
      if (!isDeliberateUserInputEvent(input.type)) return;
      // A click in the app's own window is the user claiming the keyboard back
      // from whatever a preview tab was holding.
      mutable.userFocusIntent = { kind: "app" };
      mutable.userInputGeneration++;
      // Deliberately does NOT arm the deferral cooldown. This observer cannot
      // see WHAT was clicked, so arming here held automation for 5s after any
      // click anywhere — reading through threads parked every agent and the
      // hold re-armed faster than it expired. The renderer reports the clicks
      // that matter (PREVIEW_USER_INPUT_CHANNEL, gated on a real typing
      // surface), and guest input arms on the guest's own webContents.
    };
    mainWebContents.on("input-event", observeUserPointer);
    const observeRendererUserInput = (_event: unknown, rawReport?: unknown): void => {
      mutable.userFocusIntent = { kind: "app" };
      // The preload says what it saw (key or pointer, repeat or not, which
      // key or pointer type) so a runaway source can be named from the error
      // alone; an old preload sends no report and reads as plain typing.
      const report = describeRendererUserInput(rawReport);
      if (noteUserInput(report.source, inputClock.currentTimeMillisUnsafe(), report.repeat)) {
        mutable.userInputGeneration++;
      }
    };
    // The preload reports trusted pointer/key presses from the renderer. Keep
    // the native observers above as coverage for events Chromium handles
    // before DOM dispatch (shortcuts, wheel input, and platform gestures).
    mainRendererIpc?.on(PREVIEW_USER_INPUT_CHANNEL, observeRendererUserInput);
    window.once("closed", () => {
      // BrowserWindow.webContents can itself throw after the native window has
      // closed. Keep the captured wrapper and only detach while it is alive;
      // Chromium releases all listeners with a destroyed WebContents anyway.
      if (!mainWebContents.isDestroyed()) {
        mainWebContents.off("before-input-event", observePushToTalk);
        mainWebContents.off("input-event", observeUserPointer);
        mainRendererIpc?.off(PREVIEW_USER_INPUT_CHANNEL, observeRendererUserInput);
      }
      window.off("blur", stopPushToTalkForWindowDeparture);
      window.off("focus", refreshPresentedGuests);
      if (mutable.mainWindowForPopups === window) mutable.mainWindowForPopups = null;
      mutable.mainWindowFocused = false;
      mutable.forwardedPushToTalkActive = false;
      mutable.pushToTalkInputActive = false;
      mutable.pushToTalkInputGeneration += 1;
      runFork(mediaOps.closeAllPictureInPicture());
    });
  });

  return {
    attachPopupWindow,
    matchAppForwardedShortcut,
    shouldForwardAppShortcut,
    consumeExpectedAgentInput,
    expectAgentInput,
    registerSynchronousAgentKey,
    unregisterSynchronousAgentKey,
    directAgentKeyTabs,
    isAgentOriginatedKey,
    returnFileChoosersToPerson,
    holdFileChoosersForAgent,
    showGuestContextMenu,
    setMainWindow,
  };
}

export type PreviewInputAndPopupOperations = ReturnType<typeof makePreviewInputAndPopupOperations>;
