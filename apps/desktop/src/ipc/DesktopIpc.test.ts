import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as DesktopIpc from "./DesktopIpc.ts";

const invokeMethod: DesktopIpc.DesktopIpcMethod<never, never> = {
  channel: "desktop.test.invoke",
  handler: () => Effect.void,
};

const syncMethod: DesktopIpc.DesktopSyncIpcMethod<never, never> = {
  channel: "desktop.test.sync",
  handler: () => Effect.void,
};

function makeIpcMain(
  overrides: Partial<DesktopIpc.DesktopIpcMain> = {},
): DesktopIpc.DesktopIpcMain {
  return {
    removeHandler: vi.fn(),
    handle: vi.fn(),
    removeAllListeners: vi.fn(),
    on: vi.fn(),
    ...overrides,
  };
}

describe("DesktopIpc", () => {
  it.effect("preserves the native sender when invoking a registered method", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let invoke: DesktopIpc.DesktopIpcHandleListener | undefined;
        const ipc = DesktopIpc.make(
          makeIpcMain({
            handle: (_channel, listener) => {
              invoke = listener;
            },
          }),
        );
        yield* ipc.handle({
          channel: "desktop.test.sender",
          handler: (_raw, event) => Effect.succeed(event?.sender?.id),
        });
        const result = yield* Effect.promise(
          async () => await invoke?.({ sender: { id: 41 } }, { senderId: 999 }),
        );
        assert.equal(result, 41);
      }),
    ),
  );

  it.effect("rejects unauthorized invoke and sync senders before running the handler", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let invoke: DesktopIpc.DesktopIpcHandleListener | undefined;
        let syncListener: DesktopIpc.DesktopIpcSyncListener | undefined;
        let invokedCount = 0;
        let syncCount = 0;
        const ipc = DesktopIpc.make(
          makeIpcMain({
            handle: (_channel, listener) => {
              invoke = listener;
            },
            on: (_channel, listener) => {
              syncListener = listener;
            },
          }),
          {
            authorizeSender: ({ channel, event }) =>
              DesktopIpc.isAuthorizedDesktopIpcSender({
                channel,
                event,
                allowedAppUrls: ["t3code://app/", "http://localhost:5173/"],
              }),
          },
        );
        yield* ipc.handle({
          channel: "desktop:get-local-environment-bearer-token",
          handler: () => {
            invokedCount += 1;
            return Effect.succeed("secret-token");
          },
        });
        yield* ipc.handleSync({
          channel: "desktop:get-local-environment-bootstraps",
          handler: () => {
            syncCount += 1;
            return Effect.succeed({ ok: true });
          },
        });

        const mainFrame = { url: "t3code://app/chat", top: undefined as unknown };
        mainFrame.top = mainFrame;
        const subFrame = { url: "t3code://app/embed", top: mainFrame };
        const evilFrame = { url: "https://evil.example/", top: undefined as unknown };
        evilFrame.top = evilFrame;
        const bubbleFrame = {
          url: "t3code://app/#/orchestrator-bubble",
          top: undefined as unknown,
        };
        bubbleFrame.top = bubbleFrame;

        const expectUnauthorized = (event: DesktopIpc.DesktopIpcInvokeEvent) =>
          Effect.promise(async () => {
            try {
              await invoke?.(event, undefined);
              return null;
            } catch (cause) {
              return cause;
            }
          });

        // 1. Preview <webview> sender must be rejected on both invoke and sync.
        const webviewEvent: DesktopIpc.DesktopIpcInvokeEvent = {
          sender: { id: 9, mainFrame, getType: () => "webview", getURL: () => "t3code://app/" },
          senderFrame: mainFrame,
        };
        const webviewErr = yield* expectUnauthorized(webviewEvent);
        assert.instanceOf(webviewErr, DesktopIpc.DesktopIpcUnauthorizedSenderError);
        const webviewSync: DesktopIpc.DesktopIpcSyncEvent = {
          ...webviewEvent,
          returnValue: "sentinel",
        };
        syncListener?.(webviewSync);
        assert.isUndefined(webviewSync.returnValue);

        // 2. Non-main subframe must be rejected.
        const subFrameErr = yield* expectUnauthorized({
          sender: { id: 1, mainFrame, getType: () => "window", getURL: () => "t3code://app/" },
          senderFrame: subFrame,
        });
        assert.instanceOf(subFrameErr, DesktopIpc.DesktopIpcUnauthorizedSenderError);

        // 3. Untrusted origin must be rejected.
        const evilOriginErr = yield* expectUnauthorized({
          sender: {
            id: 2,
            mainFrame: evilFrame,
            getType: () => "window",
            getURL: () => "https://evil.example/",
          },
          senderFrame: evilFrame,
        });
        assert.instanceOf(evilOriginErr, DesktopIpc.DesktopIpcUnauthorizedSenderError);

        // 4. Auxiliary orchestrator bubble window cannot call privileged main-window channels.
        const bubbleErr = yield* expectUnauthorized({
          sender: {
            id: 3,
            mainFrame: bubbleFrame,
            getType: () => "window",
            getURL: () => "t3code://app/#/orchestrator-bubble",
          },
          senderFrame: bubbleFrame,
        });
        assert.instanceOf(bubbleErr, DesktopIpc.DesktopIpcUnauthorizedSenderError);

        assert.equal(invokedCount, 0);
        assert.equal(syncCount, 0);

        // 5. Trusted main-app window succeeds seamlessly on both invoke and sync.
        const trustedEvent: DesktopIpc.DesktopIpcInvokeEvent = {
          sender: { id: 1, mainFrame, getType: () => "window", getURL: () => "t3code://app/" },
          senderFrame: mainFrame,
        };
        const token = yield* Effect.promise(async () => await invoke?.(trustedEvent, undefined));
        assert.equal(token, "secret-token");
        const trustedSync: DesktopIpc.DesktopIpcSyncEvent = {
          ...trustedEvent,
          returnValue: undefined,
        };
        syncListener?.(trustedSync);
        assert.deepEqual(trustedSync.returnValue, { ok: true });
        assert.equal(invokedCount, 1);
        assert.equal(syncCount, 1);
      }),
    ),
  );

  it.effect("allows the orchestrator bubble window only on its allowlisted channels", () =>
    Effect.sync(() => {
      const bubbleFrame = { url: "t3code://app/#/orchestrator-bubble", top: undefined as unknown };
      bubbleFrame.top = bubbleFrame;
      const event: DesktopIpc.DesktopIpcInvokeEvent = {
        sender: {
          id: 5,
          mainFrame: bubbleFrame,
          getType: () => "window",
          getURL: () => "t3code://app/#/orchestrator-bubble",
        },
        senderFrame: bubbleFrame,
      };
      assert.isTrue(
        DesktopIpc.isAuthorizedDesktopIpcSender({
          channel: "desktop:orchestrator-bubble-move",
          event,
          allowedAppUrls: ["t3code://app/"],
        }),
      );
      assert.isFalse(
        DesktopIpc.isAuthorizedDesktopIpcSender({
          channel: "desktop:open-path",
          event,
          allowedAppUrls: ["t3code://app/"],
        }),
      );

      // Even if an auxiliary window mutates its URL hash away from #/orchestrator-bubble,
      // window-identity binding still restricts it to the auxiliary allowlist.
      const mutatedFrame = { url: "t3code://app/chat", top: undefined as unknown };
      mutatedFrame.top = mutatedFrame;
      const mutatedEvent: DesktopIpc.DesktopIpcInvokeEvent = {
        sender: {
          id: 77,
          mainFrame: mutatedFrame,
          getType: () => "window",
          getURL: () => "t3code://app/chat",
        },
        senderFrame: mutatedFrame,
      };
      assert.isTrue(
        DesktopIpc.isAuthorizedDesktopIpcSender({
          channel: "desktop:orchestrator-bubble-move",
          event: mutatedEvent,
          allowedAppUrls: ["t3code://app/"],
          isAuxiliarySender: (sender) => sender.id === 77,
        }),
      );
      assert.isFalse(
        DesktopIpc.isAuthorizedDesktopIpcSender({
          channel: "desktop:open-path",
          event: mutatedEvent,
          allowedAppUrls: ["t3code://app/"],
          isAuxiliarySender: (sender) => sender.id === 77,
        }),
      );

      // Same-origin untrusted workspace file and artifact proxy URLs must never
      // be authorized to invoke Electron desktop IPC.
      for (const untrustedUrl of [
        "t3code://app/api/assets/tok/index.html",
        "t3code://app/api/view/report.html",
        "t3code://app/api/relay/env-1/api/assets/tok/index.html",
        "t3code://app/api/relay/env-1/api/view/doc.html",
        "t3code://app/__solla/remote-asset?url=http%3A%2F%2F192.0.2.10%3A3773%2Fapi%2Fassets%2Fa",
        "t3code://app/__solla/remote-artifact/abc/index.html",
        "t3code://app/%61pi/assets/tok/index.html",
      ]) {
        const untrustedFrame = { url: untrustedUrl, top: undefined as unknown };
        untrustedFrame.top = untrustedFrame;
        assert.isFalse(
          DesktopIpc.isAuthorizedDesktopIpcSender({
            channel: "desktop:open-path",
            event: {
              sender: {
                id: 88,
                mainFrame: untrustedFrame,
                getType: () => "window",
                getURL: () => untrustedUrl,
              },
              senderFrame: untrustedFrame,
            },
            allowedAppUrls: ["t3code://app/"],
          }),
          `expected untrusted IPC sender URL to be rejected: ${untrustedUrl}`,
        );
      }
    }),
  );

  it.effect("preserves invoke registration context and cause", () =>
    Effect.gen(function* () {
      const cause = new Error("invoke registration failed");
      const ipcMain = makeIpcMain({
        handle: () => {
          throw cause;
        },
      });
      const ipc = DesktopIpc.make(ipcMain);

      const error = yield* Effect.flip(Effect.scoped(ipc.handle(invokeMethod)));

      assert.instanceOf(error, DesktopIpc.DesktopIpcRegistrationError);
      assert.isTrue(DesktopIpc.isDesktopIpcError(error));
      assert.strictEqual(error.handlerKind, "invoke");
      assert.strictEqual(error.channel, invokeMethod.channel);
      assert.strictEqual(error.cause, cause);
      assert.include(error.message, "invoke");
      assert.include(error.message, invokeMethod.channel);
      assert.notInclude(error.message, cause.message);
    }),
  );

  it.effect("preserves sync unregistration context and cause in the finalizer defect", () =>
    Effect.gen(function* () {
      const cause = new Error("sync unregistration failed");
      let removeCount = 0;
      const ipcMain = makeIpcMain({
        removeAllListeners: () => {
          removeCount += 1;
          if (removeCount === 2) throw cause;
        },
      });
      const ipc = DesktopIpc.make(ipcMain);

      const exit = yield* Effect.exit(Effect.scoped(ipc.handleSync(syncMethod)));

      assert.isTrue(exit._tag === "Failure");
      if (exit._tag === "Success") return;
      const error = Cause.squash(exit.cause);
      assert.instanceOf(error, DesktopIpc.DesktopIpcUnregistrationError);
      assert.isTrue(DesktopIpc.isDesktopIpcError(error));
      assert.strictEqual(error.handlerKind, "sync");
      assert.strictEqual(error.channel, syncMethod.channel);
      assert.strictEqual(error.cause, cause);
      assert.notInclude(error.message, cause.message);
    }),
  );
});
