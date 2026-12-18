import { webFrameMain } from "electron";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SynchronizedRef from "effect/SynchronizedRef";

import type * as BrowserPasskeyVault from "../BrowserPasskeyVault.ts";
import type * as BrowserSession from "../BrowserSession.ts";
import {
  SIGN_IN_ATTEMPT_CHANNEL,
  SIGN_IN_PAGE_CHANNEL,
  SIGN_IN_RECHECK_CHANNEL,
  SIGN_IN_USERNAME_CHANNEL,
} from "../GuestProtocol.ts";
import { GUEST_SELECT_MENU_SOURCE } from "../GuestSelectMenu.ts";
import { passkeyCredentialFromEvent } from "../passkeyAuthenticator.ts";
import { PreviewManagerError, PreviewOperationError } from "../PreviewErrors.ts";
import { type PreviewTabState } from "../previewManagerHelpers.ts";
import {
  parseSignInAttemptPayload,
  parseSignInPagePayload,
  parseSignInUsernamePayload,
  resolveTrustedSignInOrigin,
} from "../signInSignalValidation.ts";
import { type SignInSignal } from "./previewHelpers.ts";

/** Newest-first, and short: this is a notice, not a download history. */
export const TAB_DOWNLOAD_LIMIT = 5;
/** Short enough to feel immediate once the user answers. */
export const WAIT_FOR_DOWNLOAD_POLL_MS = 250;

export interface PreviewControlSignInAndDownloadsDeps {
  readonly browserSession: Effect.Success<typeof BrowserSession.BrowserSession>;
  readonly passkeyVault: Effect.Success<typeof BrowserPasskeyVault.BrowserPasskeyVault>;
  readonly tabsRef: SynchronizedRef.SynchronizedRef<ReadonlyMap<string, PreviewTabState>>;
  readonly popupTabByWebContentsId: Map<number, string>;
  readonly filledSecretsByTab: Map<string, Set<string>>;
  readonly signInListeners: Set<(signal: SignInSignal) => void>;
  readonly guestsWithSelectMenus: WeakSet<Electron.WebContents>;
  readonly tabControllers: Map<string, "agent" | "user">;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E>) => Fiber.Fiber<A, E>;
  readonly update: (tabId: string, patch: Partial<PreviewTabState>) => Effect.Effect<void>;
  readonly requireWebContents: (
    tabId: string,
  ) => Effect.Effect<Electron.WebContents, PreviewManagerError>;
}

export function makePreviewControlSignInAndDownloads(deps: PreviewControlSignInAndDownloadsDeps) {
  const {
    browserSession,
    passkeyVault,
    tabsRef,
    popupTabByWebContentsId,
    filledSecretsByTab,
    signInListeners,
    guestsWithSelectMenus,
    tabControllers,
    runFork,
    update,
    requireWebContents,
  } = deps;

  const unsubscribeDownload = browserSession.onDownload((webContentsId, download) => {
    runFork(
      Effect.gen(function* () {
        const tabs = yield* SynchronizedRef.get(tabsRef);
        // The guest that started it owns the notice, so it appears on the tab
        // that fetched the file rather than wherever the user happens to be.
        const popupTabId = popupTabByWebContentsId.get(webContentsId);
        const entry = popupTabId
          ? ([popupTabId, tabs.get(popupTabId)] as const)
          : [...tabs.entries()].find(([, tab]) => tab.webContentsId === webContentsId);
        if (!entry?.[1]) return;
        const [tabId, tab] = entry;
        yield* update(tabId, {
          downloads: [download, ...tab.downloads].slice(0, TAB_DOWNLOAD_LIMIT),
        });
      }),
    );
  });

  const unsubscribeDownloadApproval = browserSession.onDownloadApproval((webContentsId, event) => {
    runFork(
      Effect.gen(function* () {
        const tabs = yield* SynchronizedRef.get(tabsRef);
        if (event.kind === "pending") {
          // The guest that asked for the file owns the question, so the card
          // appears on that tab rather than wherever the user happens to be.
          const popupTabId = popupTabByWebContentsId.get(webContentsId);
          const entry = popupTabId
            ? ([popupTabId, tabs.get(popupTabId)] as const)
            : [...tabs.entries()].find(([, tab]) => tab.webContentsId === webContentsId);
          if (!entry?.[1]) return;
          const [tabId, tab] = entry;
          yield* update(tabId, {
            pendingDownloadApprovals: [...tab.pendingDownloadApprovals, event.approval],
          });
          return;
        }
        // Settling searches every tab: the guest may already be gone by the
        // time an answer lands, and a card that outlives its download would
        // never clear.
        for (const [tabId, tab] of tabs) {
          if (!tab.pendingDownloadApprovals.some((held) => held.id === event.id)) continue;
          yield* update(tabId, {
            pendingDownloadApprovals: tab.pendingDownloadApprovals.filter(
              (held) => held.id !== event.id,
            ),
          });
        }
      }),
    );
  });

  /** Stores what the authenticator made or used, since it forgets with its document. */
  const keepPasskeyFromEvent = (method: string, params: Record<string, unknown>): void => {
    if (
      method !== "WebAuthn.credentialAdded" &&
      method !== "WebAuthn.credentialAsserted" &&
      method !== "WebAuthn.credentialUpdated"
    ) {
      return;
    }
    const credential = passkeyCredentialFromEvent(params);
    if (!credential) return;
    runFork(
      passkeyVault.capture(credential).pipe(
        Effect.catchCause(() =>
          // Says only that it failed: the cause could quote the credential.
          Effect.logWarning("Could not keep a passkey the browser reported."),
        ),
      ),
    );
  };

  /** Keeps every dropdown's list inside the page, in every frame. See `GuestSelectMenu.ts`. */
  const installSelectMenus = (wc: Electron.WebContents): void => {
    if (guestsWithSelectMenus.has(wc)) return;
    guestsWithSelectMenus.add(wc);
    wc.on("did-frame-navigate", (_event, _url, _code, _text, _isMain, processId, routingId) => {
      void webFrameMain
        .fromId(processId, routingId)
        ?.executeJavaScript(GUEST_SELECT_MENU_SOURCE)
        // The frame went away, or the page was replaced before it could run.
        .catch(() => undefined);
    });
  };

  const recheckSignInPage = (wc: Electron.WebContents): void => {
    if (!wc.isDestroyed() && typeof wc.send === "function") {
      wc.send(SIGN_IN_RECHECK_CHANNEL);
    }
  };

  /**
   * Passes a guest's sign-in signals along, except while an agent is driving the
   * tab: an agent typing a password is not a person who might want it remembered.
   * Removed with the guest, which takes its `ipc` listeners with it.
   */
  const installSignInListeners = (tabId: string, wc: Electron.WebContents): (() => void) => {
    const webContentsId = wc.id;
    const directoryOf = () => (wc.session.storagePath ?? "").split(/[\\/]/).pop() ?? "";
    const forward = (signal: SignInSignal) => {
      if (signInListeners.size === 0) return;
      runFork(
        Effect.gen(function* () {
          const tab = (yield* SynchronizedRef.get(tabsRef)).get(tabId);
          // Suppress only while an agent CDP command is actively running on this
          // tab. `agentActive` stays true once an agent ever opens or touches a
          // tab, so checking it blocked human sign-in capture and saved-login
          // prompts on every agent-opened tab even after the person took over.
          if (!tab || tab.controller === "agent") return;
          for (const listener of signInListeners) listener(signal);
        }),
      );
    };
    const trustedOriginOf = (event: Electron.IpcMainEvent): string | null => {
      if (wc.isDestroyed()) return null;
      return resolveTrustedSignInOrigin({
        senderFrame: event.senderFrame,
        mainFrame: wc.mainFrame,
        webContentsUrl: wc.getURL(),
      });
    };
    const onUsername = (event: Electron.IpcMainEvent, raw: unknown) => {
      const origin = trustedOriginOf(event);
      const payload = parseSignInUsernamePayload(raw);
      if (origin === null || payload === null) return;
      forward({
        kind: "username",
        webContentsId,
        tabId,
        directory: directoryOf(),
        origin,
        username: payload.username,
      });
    };
    const onAttempt = (event: Electron.IpcMainEvent, raw: unknown) => {
      const origin = trustedOriginOf(event);
      const payload = parseSignInAttemptPayload(raw);
      if (origin === null || payload === null) return;
      forward({
        kind: "attempt",
        webContentsId,
        tabId,
        directory: directoryOf(),
        origin,
        username: payload.username,
        password: payload.password,
      });
    };
    const onPage = (event: Electron.IpcMainEvent, raw: unknown) => {
      const origin = trustedOriginOf(event);
      const payload = parseSignInPagePayload(raw);
      if (origin === null || payload === null) return;
      forward({
        kind: "page",
        webContentsId,
        tabId,
        directory: directoryOf(),
        origin,
        hasPasswordField: payload.hasPasswordField,
      });
    };
    wc.ipc.on(SIGN_IN_USERNAME_CHANNEL, onUsername);
    wc.ipc.on(SIGN_IN_ATTEMPT_CHANNEL, onAttempt);
    wc.ipc.on(SIGN_IN_PAGE_CHANNEL, onPage);
    // Re-check once attached in case the guest finished loading before attach.
    recheckSignInPage(wc);
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      for (const listener of signInListeners) {
        listener({ kind: "guest-closed", webContentsId });
      }
      if (wc.isDestroyed()) return;
      wc.ipc.off(SIGN_IN_USERNAME_CHANNEL, onUsername);
      wc.ipc.off(SIGN_IN_ATTEMPT_CHANNEL, onAttempt);
      wc.ipc.off(SIGN_IN_PAGE_CHANNEL, onPage);
    };
  };

  /** Types a saved login into the page's own fields, with no debugger involved. */
  const fillPasswordForPerson = Effect.fn("PreviewManager.fillPasswordForPerson")(function* (
    tabId: string,
    origin: string,
    secret: string,
    username?: string,
  ) {
    const wc = yield* requireWebContents(tabId);
    const secrets = filledSecretsByTab.get(tabId) ?? new Set<string>();
    secrets.add(secret);
    filledSecretsByTab.set(tabId, secrets);
    yield* Effect.tryPromise({
      try: async () => {
        const assertCurrentOrigin = () => {
          if (wc.isDestroyed() || URL.parse(wc.getURL())?.origin !== origin) {
            throw new Error("The browser left the site for this saved login.");
          }
          if (tabControllers.get(tabId) === "agent") {
            throw new Error("Take over the tab before filling a saved login.");
          }
        };
        assertCurrentOrigin();
        if (username && username.trim().length > 0) {
          const focusedUsername = (await wc.executeJavaScript(
            `(() => {
              const visible = (el) => el.getClientRects().length > 0 || el.offsetParent !== null;
              const pass = [...document.querySelectorAll("input[type=password]")].find(visible);
              const scope = pass?.form ?? document;
              const types = new Set(["email", "text", "tel", ""]);
              const hint = /user|email|login|account|identifier|handle|phone/i;
              const candidates = [...scope.querySelectorAll("input")].filter(
                (input) => input !== pass && types.has(input.type) && visible(input) && input.value.trim().length === 0,
              );
              const field =
                candidates.find(
                  (input) =>
                    input.type === "email" ||
                    input.autocomplete.toLowerCase().includes("username") ||
                    hint.test(input.name + " " + input.id + " " + input.placeholder),
                ) ?? candidates[0];
              if (!field) return false;
              field.focus();
              field.select();
              return true;
            })()`,
          )) as boolean;
          assertCurrentOrigin();
          if (focusedUsername) wc.insertText(username);
        }
        const focused = (await wc.executeJavaScript(
          `(() => {
            const field = [...document.querySelectorAll("input[type=password]")]
              .find((input) => !input.disabled && !input.readOnly &&
                (input.getClientRects().length > 0 || input.offsetParent !== null));
            if (!field) return false;
            field.focus();
            field.select();
            return document.activeElement === field && field.isConnected && field.type === "password";
          })()`,
        )) as boolean;
        assertCurrentOrigin();
        if (!focused) throw new Error("The page no longer has a password field.");
        wc.insertText(secret);
      },
      catch: (cause) => new PreviewOperationError({ operation: "fillPasswordForPerson", cause }),
    });
  });

  /**
   * Answers a download held for the user's approval.
   *
   * The tab card is cleared by the session's settled event rather than here,
   * so an answer arriving from anywhere — a second window, a reload — clears
   * every copy of the card rather than only the one that was clicked.
   */
  const answerDownloadApproval = Effect.fn("PreviewManager.answerDownloadApproval")(function* (
    id: string,
    decision: "allow-domain" | "allow-once" | "deny",
  ) {
    yield* browserSession.answerDownloadApproval(id, decision);
  });

  return {
    TAB_DOWNLOAD_LIMIT,
    WAIT_FOR_DOWNLOAD_POLL_MS,
    keepPasskeyFromEvent,
    installSelectMenus,
    recheckSignInPage,
    installSignInListeners,
    fillPasswordForPerson,
    answerDownloadApproval,
    dispose: () => {
      unsubscribeDownload();
      unsubscribeDownloadApproval();
    },
  };
}
