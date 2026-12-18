import {
  DesktopPreviewAccountPromptAnswerInputSchema,
  DesktopPreviewAccountsSnapshotInputSchema,
  DesktopPreviewCredentialFillInputSchema,
  DesktopPreviewCredentialListForTabInputSchema,
  DesktopPreviewCredentialRemoveInputSchema,
  DesktopPreviewCredentialSaveInputSchema,
  DesktopPreviewPasskeyRemoveInputSchema,
  DesktopPreviewPasskeySiteInputSchema,
  PreviewAccountLinkInput,
  PreviewAccountSignOutInput,
  PreviewAccountsSnapshot,
  PreviewAutomationCredentialFillResult,
  PreviewBrowserProfileInventory,
  PreviewCredentialId,
  PreviewCredentialSummary,
  PreviewPasskeysSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../../electron/ElectronWindow.ts";
import * as BrowserCredentialVault from "../../../preview/BrowserCredentialVault.ts";
import * as BrowserPasskeyVault from "../../../preview/BrowserPasskeyVault.ts";
import { previewBrowserProfileScope } from "../../../preview/browserProfileScope.ts";
import {
  BrowserSignInPrompts,
  isPersonOnlySignInOrigin,
  newSignInPromptId,
  signInPromptNowMs,
} from "../../../preview/browserSignInPrompts.ts";
import * as PreviewManager from "../../../preview/Manager.ts";
import * as IpcChannels from "../../channels.ts";
import * as DesktopIpc from "../../DesktopIpc.ts";
import { runAutomationInputBeforeExpiry } from "./helpers.ts";

let signInPrompts: BrowserSignInPrompts | null = null;

/** Sign-in signals become questions on a tab; account events reach every window. */
export const installAccountForwarding = Effect.fn("desktop.ipc.preview.installAccountForwarding")(
  function* () {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const manager = yield* PreviewManager.PreviewManager;
    const vault = yield* BrowserCredentialVault.BrowserCredentialVault;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const accounts = manager.browserAccounts;
    const prompts = new BrowserSignInPrompts({
      listCredentials: () => runPromise(vault.list),
      listCredentialsForOrigin: (origin) => runPromise(vault.listForUrl(origin)),
      readSecret: (id, origin) =>
        runPromise(
          vault.resolveForUrl(id as PreviewCredentialId, origin).pipe(
            Effect.map((resolved) => resolved.secret),
            Effect.orElseSucceed(() => null),
          ),
        ),
      saveCredential: (input) => runPromise(vault.save(input)),
      setPrompts: (tabId, next) => {
        manager.setAccountPrompts(tabId, next);
        // Kinds only: a prompt's fields name the account it is asking about.
        void runPromise(
          Effect.logInfo("Sign-in questions on a tab changed.", {
            kinds: next.map((prompt) => prompt.kind),
          }).pipe(Effect.withSpan("desktop.preview.accountPrompts")),
        );
      },
      fillForPerson: (tabId, origin, secret, username) =>
        runPromise(manager.fillPasswordForPerson(tabId, origin, secret, username)),
      profileKindOf: manager.browserProfileKind,
      findLiveElsewhere: accounts.findLiveElsewhere,
      linkAccount: accounts.link,
      newestLiveIdentity: (directory, provider) =>
        accounts
          .sessions()
          .find(
            (session) =>
              session.directory === directory && session.provider === provider && session.live,
          )?.identity ?? null,
      neverListPath: environment.path.join(environment.stateDir, "browser-never-remember.json"),
      newId: newSignInPromptId,
      nowMs: signInPromptNowMs,
      onFailure: (operation, cause) => {
        void runPromise(Effect.logWarning("A sign-in prompt failed.", { operation, cause }));
      },
    });
    signInPrompts = prompts;
    const unsubscribeSignInSignals = manager.subscribeSignInSignals((signal) => {
      switch (signal.kind) {
        case "username":
          prompts.noteUsername(signal.webContentsId, signal.origin, signal.username, signal.tabId);
          return;
        case "attempt":
          prompts.noteAttempt(signal);
          return;
        case "page":
          void prompts.notePage(signal).catch((cause: unknown) => {
            void runPromise(Effect.logWarning("A sign-in check failed.", { cause }));
          });
          return;
        case "guest-closed":
          prompts.forgetGuest(signal.webContentsId);
          return;
        case "tab-closed":
          prompts.forgetTab(signal.tabId);
      }
    });
    const unsubscribeAccountEvents = manager.subscribeAccountEvents((event) => {
      void runPromise(
        electronWindow
          .sendAll(IpcChannels.PREVIEW_ACCOUNTS_EVENT_CHANNEL, event)
          .pipe(Effect.ignore),
      );
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unsubscribeSignInSignals();
        unsubscribeAccountEvents();
        if (signInPrompts === prompts) {
          signInPrompts = null;
        }
      }),
    );
  },
);

export const accountsSnapshot = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_ACCOUNTS_SNAPSHOT_CHANNEL,
  payload: DesktopPreviewAccountsSnapshotInputSchema,
  result: PreviewAccountsSnapshot,
  handler: Effect.fn("desktop.ipc.preview.accountsSnapshot")(function* ({ refresh }) {
    const manager = yield* PreviewManager.PreviewManager;
    if (refresh) {
      yield* Effect.tryPromise(() => manager.browserAccounts.refreshAll()).pipe(Effect.ignore);
    }
    const counts = yield* manager.browserProfileCounts();
    return {
      sessions: manager.browserAccounts.sessions(),
      recentEvents: manager.browserAccounts.recentEvents().slice(0, 20),
      profileCount: counts.profiles,
      retiredProfileCount: counts.retired,
      encryptedProfileCount: counts.encrypted,
    };
  }),
});

export const accountsSignOut = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_ACCOUNTS_SIGN_OUT_CHANNEL,
  payload: PreviewAccountSignOutInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.accountsSignOut")(function* ({ provider, directory }) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* Effect.tryPromise(() => manager.browserAccounts.signOut(provider, directory)).pipe(
      Effect.orDie,
    );
  }),
});

export const accountsLink = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_ACCOUNTS_LINK_CHANNEL,
  payload: PreviewAccountLinkInput,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.accountsLink")(function* (input) {
    const manager = yield* PreviewManager.PreviewManager;
    const scope = previewBrowserProfileScope(input.environmentId, input.to);
    // Opening it records its owner, so a project with no tabs yet can be given one.
    yield* manager.getBrowserSession(scope);
    const toDirectory = yield* manager.browserProfileDirectory(scope);
    yield* Effect.tryPromise(() =>
      manager.browserAccounts.link(input.provider, input.fromDirectory, toDirectory),
    ).pipe(Effect.orDie);
  }),
});

export const accountsAnswerPrompt = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_ACCOUNTS_ANSWER_PROMPT_CHANNEL,
  payload: DesktopPreviewAccountPromptAnswerInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.accountsAnswerPrompt")(function* ({
    id,
    answer,
    fillForTab,
  }) {
    const prompts = signInPrompts;
    if (prompts === null) return;
    if (fillForTab !== undefined) {
      yield* Effect.tryPromise(() => prompts.answer(id, answer, fillForTab)).pipe(
        Effect.catch(() =>
          Effect.die(
            new Error(
              "The saved login could not be filled. Check that this tab is still on the password page.",
            ),
          ),
        ),
      );
      return;
    }
    yield* Effect.tryPromise(() => prompts.answer(id, answer)).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not act on a sign-in answer.", { cause }),
      ),
    );
  }),
});

export const reconcileBrowserProfiles = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_RECONCILE_PROFILES_CHANNEL,
  payload: PreviewBrowserProfileInventory,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.reconcileBrowserProfiles")(function* (inventory) {
    const manager = yield* PreviewManager.PreviewManager;
    yield* manager.reconcileBrowserProfiles(inventory);
  }),
});

export const listCredentials = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CREDENTIAL_LIST_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(PreviewCredentialSummary),
  handler: Effect.fn("desktop.ipc.preview.listCredentials")(function* () {
    return yield* (yield* BrowserCredentialVault.BrowserCredentialVault).list;
  }),
});

export const saveCredential = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CREDENTIAL_SAVE_CHANNEL,
  payload: DesktopPreviewCredentialSaveInputSchema,
  result: PreviewCredentialSummary,
  handler: Effect.fn("desktop.ipc.preview.saveCredential")(function* (input) {
    return yield* (yield* BrowserCredentialVault.BrowserCredentialVault).save(input);
  }),
});

export const passkeysSnapshot = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_PASSKEYS_SNAPSHOT_CHANNEL,
  payload: Schema.Void,
  result: PreviewPasskeysSnapshot,
  handler: Effect.fn("desktop.ipc.preview.passkeysSnapshot")(function* () {
    return yield* (yield* BrowserPasskeyVault.BrowserPasskeyVault).snapshot;
  }),
});

export const passkeysSetSite = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_PASSKEYS_SET_SITE_CHANNEL,
  payload: DesktopPreviewPasskeySiteInputSchema,
  result: PreviewPasskeysSnapshot,
  handler: Effect.fn("desktop.ipc.preview.passkeysSetSite")(function* (input) {
    const vault = yield* BrowserPasskeyVault.BrowserPasskeyVault;
    const snapshot = yield* vault.setSite(input);
    // Open tabs on that site follow at once, rather than at their next navigation.
    yield* (yield* PreviewManager.PreviewManager).refreshPasskeyGuests();
    return snapshot;
  }),
});

export const passkeysRemove = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_PASSKEYS_REMOVE_CHANNEL,
  payload: DesktopPreviewPasskeyRemoveInputSchema,
  result: PreviewPasskeysSnapshot,
  handler: Effect.fn("desktop.ipc.preview.passkeysRemove")(function* (input) {
    const vault = yield* BrowserPasskeyVault.BrowserPasskeyVault;
    const snapshot = yield* vault.remove(input.id);
    yield* (yield* PreviewManager.PreviewManager).refreshPasskeyGuests();
    return snapshot;
  }),
});

export const removeCredential = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CREDENTIAL_REMOVE_CHANNEL,
  payload: DesktopPreviewCredentialRemoveInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.preview.removeCredential")(function* ({ id }) {
    yield* (yield* BrowserCredentialVault.BrowserCredentialVault).remove(id);
  }),
});

export const listCredentialsForTab = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CREDENTIAL_LIST_FOR_TAB_CHANNEL,
  payload: DesktopPreviewCredentialListForTabInputSchema,
  result: Schema.Array(PreviewCredentialSummary),
  handler: Effect.fn("desktop.ipc.preview.listCredentialsForTab")(function* ({ tabId }) {
    const manager = yield* PreviewManager.PreviewManager;
    const status = yield* manager.automationStatus(tabId);
    if (status.url === null) {
      return yield* new BrowserCredentialVault.BrowserCredentialOriginError({
        reason: "The browser tab has no active website origin.",
      });
    }
    const saved = yield* (yield* BrowserCredentialVault.BrowserCredentialVault).listForUrl(
      status.url,
    );
    return saved.filter((credential) => !isPersonOnlySignInOrigin(credential.origin));
  }),
});

export const fillCredential = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PREVIEW_CREDENTIAL_FILL_CHANNEL,
  payload: DesktopPreviewCredentialFillInputSchema,
  result: PreviewAutomationCredentialFillResult,
  handler: Effect.fn("desktop.ipc.preview.fillCredential")(function* ({ tabId, input, expiresAt }) {
    const manager = yield* PreviewManager.PreviewManager;
    const vault = yield* BrowserCredentialVault.BrowserCredentialVault;
    const status = yield* manager.automationStatus(tabId);
    if (status.url === null) {
      return yield* new BrowserCredentialVault.BrowserCredentialOriginError({
        reason: "The browser tab has no active website origin.",
      });
    }
    const resolved = yield* vault.resolveForUrl(input.credentialId, status.url);
    if (isPersonOnlySignInOrigin(resolved.summary.origin)) {
      return yield* new BrowserCredentialVault.BrowserCredentialOriginError({
        reason:
          "Google sign-in is left to the person: ask them to sign in on this tab. An agent's Google password fill can be refused by Google and would expose the whole account.",
      });
    }
    yield* runAutomationInputBeforeExpiry({
      operation: "credentialFill",
      tabId,
      expiresAt,
      effect: manager.automationFillCredential(
        tabId,
        resolved.summary.kind ?? "password",
        {
          text: resolved.secret,
          ...(input.selector === undefined ? {} : { selector: input.selector }),
          ...(input.locator === undefined ? {} : { locator: input.locator }),
          ...(input.x === undefined ? {} : { x: input.x }),
          ...(input.y === undefined ? {} : { y: input.y }),
          clear: input.clear ?? true,
        },
        { expiresAt },
      ),
    });
    return {
      credentialId: resolved.summary.id,
      label: resolved.summary.label,
      origin: resolved.summary.origin,
    };
  }),
});
