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

        let resolveNextPrompt: ((promptId: string) => void) | null = null;
        const waitForNextPrompt = () =>
          new Promise<string>((resolve) => {
            resolveNextPrompt = resolve;
          });
        const setAccountPrompts = vi.fn(
          (_tabId: string, prompts: ReadonlyArray<{ readonly id: string }>) => {
            const firstId = prompts[0]?.id;
            if (firstId && resolveNextPrompt) {
              const resolve = resolveNextPrompt;
              resolveNextPrompt = null;
              resolve(firstId);
            }
          },
        );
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

        const firstPromptReady = waitForNextPrompt();
        listeners.signIn?.({
          kind: "attempt",
          webContentsId: 42,
          tabId: "tab-1",
          directory: "default",
          origin: "https://acme.example",
          username: "user@example.com",
          password: "fixture-password",
        });
        listeners.signIn?.({
          kind: "page",
          webContentsId: 42,
          tabId: "tab-1",
          directory: "default",
          origin: "https://acme.example",
          hasPasswordField: false,
        });
        listeners.account?.({ kind: "signed-in", provider: "acme" });
        const realPromptId = yield* Effect.promise(() => firstPromptReady);
        assert.equal(sentEvents.length, 1);
        assert.equal(sentEvents[0]?.channel, IpcChannels.PREVIEW_ACCOUNTS_EVENT_CHANNEL);

        // While the scope is active, answering a real prompt clears it via setAccountPrompts.
        const callsBeforeActiveAnswer = setAccountPrompts.mock.calls.length;
        yield* accountsAnswerPrompt
          .handler({ id: realPromptId, answer: "dismiss" })
          .pipe(Effect.provide(testLayer));
        assert.isAbove(setAccountPrompts.mock.calls.length, callsBeforeActiveAnswer);

        // Stage a second real prompt, then close the Scope before answering it.
        const secondPromptReady = waitForNextPrompt();
        listeners.signIn?.({
          kind: "attempt",
          webContentsId: 43,
          tabId: "tab-1",
          directory: "default",
          origin: "https://acme.example",
          username: "second@example.com",
          password: "fixture-password-2",
        });
        listeners.signIn?.({
          kind: "page",
          webContentsId: 43,
          tabId: "tab-1",
          directory: "default",
          origin: "https://acme.example",
          hasPasswordField: false,
        });
        const postClosePromptId = yield* Effect.promise(() => secondPromptReady);

        yield* Scope.close(scope, Exit.void);

        assert.equal(unsubscribeSignIn.mock.calls.length, 1);
        assert.equal(unsubscribeAccounts.mock.calls.length, 1);
        assert.isNull(listeners.signIn);
        assert.isNull(listeners.account);

        // Answering the STILL-REAL prompt ID after Scope.close must no-op because
        // teardown nulled `signInPrompts` (this would invoke setAccountPrompts if
        // `signInPrompts = null` were missing).
        const callsBeforePostCloseAnswer = setAccountPrompts.mock.calls.length;
        yield* accountsAnswerPrompt
          .handler({ id: postClosePromptId, answer: "dismiss" })
          .pipe(Effect.provide(testLayer));
        assert.equal(setAccountPrompts.mock.calls.length, callsBeforePostCloseAnswer);
        assert.equal(fillPasswordForPerson.mock.calls.length, 0);
      }),
  );
});
