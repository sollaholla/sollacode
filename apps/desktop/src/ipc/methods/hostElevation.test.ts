import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const sentByWindowId = new Map<number, Array<{ channel: string; payload: unknown }>>();
let mockWindows: Array<{
  id: number;
  isDestroyed: () => boolean;
  webContents: { send: (channel: string, payload: unknown) => void };
}> = [];

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: () => mockWindows,
  },
}));

import { desktopPasskeyApprovalGate } from "../../app/PasskeyApprovalGate.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { installHostElevationEventForwarding } from "./hostElevation.ts";

describe("installHostElevationEventForwarding", () => {
  it.effect("forwards passkey verification prompts only to non-auxiliary live app windows", () => {
    sentByWindowId.clear();
    const makeWindow = (id: number, destroyed = false) => ({
      id,
      isDestroyed: () => destroyed,
      webContents: {
        send: (channel: string, payload: unknown) => {
          const entries = sentByWindowId.get(id) ?? [];
          entries.push({ channel, payload });
          sentByWindowId.set(id, entries);
        },
      },
    });
    mockWindows = [makeWindow(1), makeWindow(2), makeWindow(3, true), makeWindow(4)];

    const electronWindowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
      isAuxiliaryWindowId: (id: number) => id === 2,
      isMainWindowId: (id: number) => id === 1,
    } as unknown as ElectronWindow.ElectronWindow["Service"]);

    return Effect.scoped(
      Effect.gen(function* () {
        yield* installHostElevationEventForwarding();
        desktopPasskeyApprovalGate.setRequired(true);
        const approvalPromise = desktopPasskeyApprovalGate.requestApproval({
          rpId: "studio.example",
          operation: "get",
          origin: "https://studio.example",
        });

        const mainMessages = sentByWindowId.get(1) ?? [];
        assert.equal(mainMessages.length, 1);
        assert.equal(
          mainMessages[0]?.channel,
          IpcChannels.HOST_ELEVATION_PASSKEY_REQUESTED_CHANNEL,
        );
        assert.equal(sentByWindowId.get(2) ?? undefined, undefined);
        assert.equal(sentByWindowId.get(3) ?? undefined, undefined);
        // Unmarked non-main windows (e.g. PiP or preview popups) must not receive passkey prompts.
        assert.equal(sentByWindowId.get(4) ?? undefined, undefined);

        const requestId = (mainMessages[0]!.payload as { requestId: string }).requestId;
        desktopPasskeyApprovalGate.resolveApproval(requestId, false);
        assert.isFalse(yield* Effect.promise(() => approvalPromise));
        desktopPasskeyApprovalGate.setRequired(false);
      }),
    ).pipe(Effect.provide(electronWindowLayer));
  });
});
