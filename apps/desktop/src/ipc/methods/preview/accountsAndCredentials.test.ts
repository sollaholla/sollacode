import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

import * as DesktopEnvironment from "../../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../../electron/ElectronWindow.ts";
import * as BrowserCredentialVault from "../../../preview/BrowserCredentialVault.ts";
import * as PreviewManager from "../../../preview/Manager.ts";
import * as IpcChannels from "../../channels.ts";
import { accountsAnswerPrompt, installAccountForwarding } from "./accountsAndCredentials.ts";

describe("installAccountForwarding", () => {
  it.effect(
    "forwards account events and unsubscribes sign-in signals and account events when its Scope closes",
    () =>
      Effect.gen(function* () {
        const sentEvents: Array<{ channel: string; payload: unknown }> = [];
        const listeners: {
          signIn: ((signal: unknown) => void) | null;
          account: ((event: unknown) => void) | null;
        } = {
          signIn: null,
          account: null,
        };
        const unsubscribeSignIn = vi.fn(() => {
          listeners.signIn = null;
        });
        const unsubscribeAccounts = vi.fn(() => {
          listeners.account = null;
        });

        const setAccountPrompts = vi.fn();
        const fillPasswordForPerson = vi.fn(() => Effect.void);

        const testLayer = Layer.mergeAll(
          Layer.succeed(ElectronWindow.ElectronWindow, {
            sendAll: (channel: string, payload: unknown) =>
              Effect.sync(() => {
                sentEvents.push({ channel, payload });
              }),
          } as unknown as ElectronWindow.ElectronWindow["Service"]),
          Layer.succeed(PreviewManager.PreviewManager, {
            browserAccounts: {
              sessions: () => [],
              findLiveElsewhere: () => null,
              link: () => Promise.resolve(),
            },
            setAccountPrompts,
            fillPasswordForPerson,
            browserProfileKind: () => null,
            subscribeSignInSignals: (listener: (signal: unknown) => void) => {
              listeners.signIn = listener;
              return unsubscribeSignIn;
            },
            subscribeAccountEvents: (listener: (event: unknown) => void) => {
              listeners.account = listener;
              return unsubscribeAccounts;
            },
          } as unknown as PreviewManager.PreviewManager["Service"]),
          Layer.succeed(BrowserCredentialVault.BrowserCredentialVault, {
            list: Effect.succeed([]),
            listForUrl: () => Effect.succeed([]),
            resolveForUrl: () => Effect.succeed({ secret: "" }),
            save: () => Effect.void,
          } as unknown as BrowserCredentialVault.BrowserCredentialVault["Service"]),
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            stateDir: "/tmp/t3-test",
            path: {
              join: (...parts: Array<string>) => parts.join("/"),
            },
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        );

        const scope = yield* Scope.make();
        yield* installAccountForwarding().pipe(Effect.provide(testLayer), Scope.provide(scope));

        assert.isNotNull(listeners.signIn);
        assert.isNotNull(listeners.account);

        listeners.signIn?.({
          kind: "username",
          webContentsId: 42,
          origin: "https://acme.example",
          username: "user@example.com",
          tabId: "tab-1",
        });
        listeners.account?.({ kind: "signed-in", provider: "acme" });
        yield* Effect.promise(() => Promise.resolve());
        assert.equal(sentEvents.length, 1);
        assert.equal(sentEvents[0]?.channel, IpcChannels.PREVIEW_ACCOUNTS_EVENT_CHANNEL);

        yield* Scope.close(scope, Exit.void);

        assert.equal(unsubscribeSignIn.mock.calls.length, 1);
        assert.equal(unsubscribeAccounts.mock.calls.length, 1);
        assert.isNull(listeners.signIn);
        assert.isNull(listeners.account);

        // Post-teardown prompt answer must safely no-op because signInPrompts was cleared.
        const callsBefore = setAccountPrompts.mock.calls.length;
        yield* accountsAnswerPrompt
          .handler({ id: "prompt-after-close", answer: "dismiss" })
          .pipe(Effect.provide(testLayer));
        assert.equal(setAccountPrompts.mock.calls.length, callsBefore);
        assert.equal(fillPasswordForPerson.mock.calls.length, 0);
      }),
  );
});
