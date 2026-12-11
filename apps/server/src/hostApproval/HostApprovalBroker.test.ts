import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as HostApprovalBroker from "./HostApprovalBroker.ts";

function makeLayer(overrides?: {
  readonly remoteElevationApproval?: boolean;
  readonly passkeyApprovalRequired?: boolean;
}) {
  const settingsLayer = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.gen(function* () {
      const ref = yield* Ref.make<ServerSettingsType>({
        ...DEFAULT_SERVER_SETTINGS,
        remoteElevationApproval: overrides?.remoteElevationApproval ?? true,
        passkeyApprovalRequired: overrides?.passkeyApprovalRequired ?? true,
      });
      const changes = yield* PubSub.unbounded<ServerSettingsType>();
      return ServerSettings.ServerSettingsService.of({
        start: Effect.void,
        ready: Effect.void,
        getSettings: Ref.get(ref),
        getProviderApiKey: () => Effect.succeed(null),
        createClaudeAccount: Effect.die(new Error("unused in this test")),
        updateSettings: (patch) =>
          Effect.gen(function* () {
            const next = yield* Ref.updateAndGet(ref, (current) =>
              applyServerSettingsPatch(current, patch),
            );
            yield* PubSub.publish(changes, next);
            return next;
          }),
        streamChanges: Stream.fromPubSub(changes),
        subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
      });
    }),
  );
  return HostApprovalBroker.layer.pipe(
    Layer.provideMerge(settingsLayer),
    Layer.provide(NodeServices.layer),
  );
}

describe("HostApprovalBroker", () => {
  it.effect("rejects elevation requests when remoteElevationApproval is disabled", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const error = yield* Effect.flip(
        broker.request({
          kind: "windows-uac",
          inputMode: "confirm",
          title: "Windows UAC",
          message: "Allow installer to make changes?",
        }),
      );
      assert.strictEqual(error._tag, "HostApprovalDisabledError");
    }).pipe(Effect.provide(makeLayer({ remoteElevationApproval: false }))),
  );

  it.effect("rejects passkey prompts when passkeyApprovalRequired is disabled", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const error = yield* Effect.flip(
        broker.request({
          kind: "passkey-verification",
          inputMode: "confirm",
          title: "Passkey verification",
          message: "Approve passkey sign-in for example.com",
        }),
      );
      assert.strictEqual(error._tag, "HostApprovalDisabledError");
    }).pipe(Effect.provide(makeLayer({ passkeyApprovalRequired: false }))),
  );

  it.effect("delivers password/PIN responses once and never leaks secrets into snapshots", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "uac-1",
          kind: "windows-uac",
          inputMode: "pin",
          title: "Windows User Account Control",
          message: "Enter your Windows Hello PIN to elevate.",
          appName: "Acme Installer",
        }),
      );

      yield* Effect.yieldNow;
      const before = yield* broker.currentSnapshot;
      assert.strictEqual(before.prompts.length, 1);
      assert.strictEqual(before.prompts[0]?.requestId, "uac-1");
      assert.strictEqual(before.prompts[0]?.inputMode, "pin");

      // Approving a PIN prompt without a PIN is rejected while keeping the prompt open.
      const invalid = yield* Effect.flip(
        broker.respond({
          requestId: "uac-1",
          decision: "approve",
          secret: "",
        }),
      );
      assert.strictEqual(invalid._tag, "HostApprovalInvalidResponseError");
      assert.strictEqual((yield* broker.currentSnapshot).prompts.length, 1);

      yield* broker.respond({
        requestId: "uac-1",
        decision: "approve",
        secret: "246810",
      });

      const resolution = yield* Fiber.join(requestFiber);
      assert.strictEqual(resolution.decision, "approve");
      assert.strictEqual(resolution.secret, "246810");

      const after = yield* broker.currentSnapshot;
      assert.strictEqual(after.prompts.length, 0);

      // A second response fails cleanly.
      const duplicate = yield* Effect.flip(
        broker.respond({ requestId: "uac-1", decision: "deny" }),
      );
      assert.strictEqual(duplicate._tag, "HostApprovalNotFoundError");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("supports keychain fallback unlock on macOS local-only OS auth prompts", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "mac-auth-1",
          kind: "macos-os-auth",
          inputMode: "local-only",
          title: "macOS Keychain / Security prompt",
          message: "codesign wants to sign using a key in your keychain.",
          canUnlockKeychainFallback: true,
        }),
      );

      yield* Effect.yieldNow;
      const plainApproveError = yield* Effect.flip(
        broker.respond({ requestId: "mac-auth-1", decision: "approve" }),
      );
      assert.strictEqual(plainApproveError._tag, "HostApprovalInvalidResponseError");

      yield* broker.respond({
        requestId: "mac-auth-1",
        decision: "approve",
        action: "unlock-keychain",
        secret: "mac-login-pass",
      });

      const resolution = yield* Fiber.join(requestFiber);
      assert.strictEqual(resolution.decision, "approve");
      assert.strictEqual(resolution.action, "unlock-keychain");
      assert.strictEqual(resolution.secret, "mac-login-pass");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("forwards timed keychain preferences without including passwords in snapshots", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      for (const mode of ["dismiss", "remember"] as const) {
        const requestFiber = yield* Effect.forkChild(
          broker.request({
            requestId: mode,
            kind: "macos-keychain",
            inputMode: "local-only",
            title: "Login keychain",
            message: "Unlock the login keychain.",
            canUnlockKeychainFallback: true,
          }),
        );
        yield* Effect.yieldNow;
        const decision = mode === "dismiss" ? "deny" : "approve";
        const keychainPreference = { mode, minutes: 15 } as const;
        yield* broker.respond({
          requestId: mode,
          decision,
          keychainPreference,
          ...(mode === "remember"
            ? { action: "unlock-keychain" as const, secret: "fixture-password" }
            : {}),
        });
        const resolution = yield* Fiber.join(requestFiber);
        assert.deepStrictEqual(resolution.keychainPreference, keychainPreference);
        assert.strictEqual(resolution.secret, mode === "remember" ? "fixture-password" : undefined);
        assert.deepStrictEqual((yield* broker.currentSnapshot).prompts, []);
      }
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("requires the native decision on macOS privacy dialogs", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "system-privacy",
          kind: "macos-os-auth",
          macosPrivacyPrompt: true,
          inputMode: "local-only",
          title: "macOS permission request",
          message: "Choose Allow or Don't Allow on the Mac.",
        }),
      );
      yield* Effect.yieldNow;
      const invalid = yield* Effect.flip(
        broker.respond({
          requestId: "system-privacy",
          decision: "approve",
          action: "unlock-keychain",
          secret: "fixture-password",
          keychainPreference: { mode: "remember", minutes: 15 },
        }),
      );
      assert.strictEqual(invalid._tag, "HostApprovalInvalidResponseError");
      const localOnly = yield* Effect.flip(
        broker.respond({ requestId: "system-privacy", decision: "approve" }),
      );
      assert.strictEqual(localOnly._tag, "HostApprovalInvalidResponseError");
      yield* broker.respond({ requestId: "system-privacy", decision: "deny" });
      assert.strictEqual((yield* Fiber.join(requestFiber)).decision, "deny");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("expires unanswered prompts and broadcasts updates to subscribers", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const snapshotsFiber = yield* Effect.forkChild(
        broker.subscribe.pipe(Stream.take(3), Stream.runCollect),
      );
      yield* Effect.yieldNow;

      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "sudo-expire",
          kind: "macos-sudo",
          inputMode: "password",
          title: "Administrator password required",
          message: "sudo xcode-select -s /Applications/Xcode.app",
          ttlMs: 10_000,
        }),
      );
      yield* Effect.yieldNow;

      yield* TestClock.adjust(Duration.seconds(11));
      const resolution = yield* Fiber.join(requestFiber);
      assert.strictEqual(resolution.decision, "expired");

      const snapshots = [...(yield* Fiber.join(snapshotsFiber))];
      assert.strictEqual(snapshots[0]?.prompts.length, 0);
      assert.strictEqual(snapshots[1]?.prompts.length, 1);
      assert.strictEqual(snapshots[2]?.prompts.length, 0);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("moves an open native card to the inbox and still delivers the user's response", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const inboxFiber = yield* Effect.forkChild(
        broker.subscribe.pipe(
          Stream.filter((snapshot) => (snapshot.deferredPrompts?.length ?? 0) > 0),
          Stream.runHead,
        ),
      );
      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "native-keychain",
          kind: "macos-keychain",
          inputMode: "local-only",
          title: "Login keychain",
          message: "Unlock the Mac login keychain.",
          canUnlockKeychainFallback: true,
          deferWhileOpen: true,
          ttlMs: 5_000,
        }),
      );
      yield* Effect.yieldNow;
      const [prompt] = (yield* broker.currentSnapshot).prompts;
      assert.isDefined(prompt);

      yield* TestClock.adjust(Duration.minutes(10));
      const inbox = yield* Fiber.join(inboxFiber);
      assert.deepStrictEqual(inbox, Option.some({ prompts: [], deferredPrompts: [prompt] }));
      assert.deepStrictEqual(yield* broker.currentSnapshot, {
        prompts: [],
        deferredPrompts: [prompt],
      });
      assert.deepStrictEqual(yield* Stream.runHead(broker.subscribe), inbox);
      const stale = yield* Effect.flip(
        broker.respond({ requestId: "native-keychain", createdAt: "stale", decision: "deny" }),
      );
      assert.strictEqual(stale._tag, "HostApprovalNotFoundError");
      yield* broker.respond({
        requestId: "native-keychain",
        createdAt: prompt!.createdAt,
        decision: "approve",
        action: "unlock-keychain",
        secret: "fixture-password",
      });
      assert.strictEqual((yield* Fiber.join(requestFiber)).decision, "approve");
      assert.deepStrictEqual(yield* broker.currentSnapshot, { prompts: [] });
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("removes a deferred macOS Privacy card when its native dialog closes", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "native-privacy",
          kind: "macos-os-auth",
          inputMode: "local-only",
          title: "macOS permission request",
          message: "Choose in the system dialog.",
          macosPrivacyPrompt: true,
          deferWhileOpen: true,
          ttlMs: 5_000,
        }),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(6));
      assert.strictEqual((yield* broker.currentSnapshot).deferredPrompts?.length, 1);
      const approval = yield* Effect.flip(
        broker.respond({ requestId: "native-privacy", decision: "approve" }),
      );
      assert.strictEqual(approval._tag, "HostApprovalInvalidResponseError");
      yield* broker.cancel({ requestId: "native-privacy" });
      assert.strictEqual((yield* Fiber.join(requestFiber)).decision, "cancelled");
      assert.deepStrictEqual(yield* broker.currentSnapshot, { prompts: [] });
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("keeps a dismissed native notice in Pending approvals until its dialog closes", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "dismissed-privacy",
          kind: "macos-os-auth",
          inputMode: "local-only",
          title: "macOS permission request",
          message: "Choose in the system dialog.",
          macosPrivacyPrompt: true,
          deferWhileOpen: true,
        }),
      );
      yield* Effect.yieldNow;
      const [prompt] = (yield* broker.currentSnapshot).prompts;
      assert.isDefined(prompt);

      // Dismiss hides the card. The dialog on the Mac is still open, so the
      // request stays pending where Notifications can show it.
      yield* broker.respond({
        requestId: "dismissed-privacy",
        createdAt: prompt!.createdAt,
        decision: "deny",
      });
      assert.isUndefined(requestFiber.pollUnsafe());
      assert.deepStrictEqual(yield* broker.currentSnapshot, {
        prompts: [],
        deferredPrompts: [prompt],
      });

      // Answering the dialog on the Mac closes it, and the host cancels.
      yield* broker.cancel({ requestId: "dismissed-privacy" });
      assert.strictEqual((yield* Fiber.join(requestFiber)).decision, "cancelled");
      assert.deepStrictEqual(yield* broker.currentSnapshot, { prompts: [] });
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("clears a native notice for good on a second Dismiss from Pending approvals", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "cleared-auth",
          kind: "macos-os-auth",
          inputMode: "local-only",
          title: "macOS authentication request",
          message: "Answer the system dialog on the Mac.",
          deferWhileOpen: true,
        }),
      );
      yield* Effect.yieldNow;
      yield* broker.respond({ requestId: "cleared-auth", decision: "deny" });
      assert.strictEqual((yield* broker.currentSnapshot).deferredPrompts?.length, 1);
      yield* broker.respond({ requestId: "cleared-auth", decision: "deny" });
      assert.strictEqual((yield* Fiber.join(requestFiber)).decision, "deny");
      assert.deepStrictEqual(yield* broker.currentSnapshot, { prompts: [] });
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("passes the person's choice of the dialog's own buttons to the host", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "privacy-buttons",
          kind: "macos-os-auth",
          inputMode: "local-only",
          title: "macOS permission request",
          message: "Choose an answer here.",
          macosPrivacyPrompt: true,
          nativeChoices: ["Don’t Allow", "Allow"],
          deferWhileOpen: true,
        }),
      );
      yield* Effect.yieldNow;
      const [prompt] = (yield* broker.currentSnapshot).prompts;
      assert.deepStrictEqual(prompt?.nativeChoices, ["Don’t Allow", "Allow"]);

      const unknown = yield* Effect.flip(
        broker.respond({ requestId: "privacy-buttons", decision: "approve", nativeChoice: "OK" }),
      );
      assert.strictEqual(unknown._tag, "HostApprovalInvalidResponseError");
      const mixed = yield* Effect.flip(
        broker.respond({
          requestId: "privacy-buttons",
          decision: "approve",
          nativeChoice: "Allow",
          secret: "fixture-password",
        }),
      );
      assert.strictEqual(mixed._tag, "HostApprovalInvalidResponseError");
      const bare = yield* Effect.flip(
        broker.respond({ requestId: "privacy-buttons", decision: "approve" }),
      );
      assert.strictEqual(bare._tag, "HostApprovalInvalidResponseError");

      yield* broker.respond({
        requestId: "privacy-buttons",
        createdAt: prompt!.createdAt,
        decision: "approve",
        nativeChoice: "Allow",
      });
      const resolution = yield* Fiber.join(requestFiber);
      assert.strictEqual(resolution.decision, "approve");
      assert.strictEqual(resolution.nativeChoice, "Allow");
      assert.deepStrictEqual(yield* broker.currentSnapshot, { prompts: [] });
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("cancels open elevation prompts when the setting is turned off", () =>
    Effect.gen(function* () {
      const broker = yield* HostApprovalBroker.HostApprovalBroker;
      const settings = yield* ServerSettings.ServerSettingsService;
      const requestFiber = yield* Effect.forkChild(
        broker.request({
          requestId: "sudo-cancel-on-disable",
          kind: "macos-sudo",
          inputMode: "password",
          title: "Administrator password required",
          message: "sudo true",
        }),
      );
      yield* Effect.yieldNow;
      assert.strictEqual((yield* broker.currentSnapshot).prompts.length, 1);

      yield* settings.updateSettings({ remoteElevationApproval: false });
      const resolution = yield* Fiber.join(requestFiber);
      assert.strictEqual(resolution.decision, "cancelled");
      assert.strictEqual((yield* broker.currentSnapshot).prompts.length, 0);
    }).pipe(Effect.provide(makeLayer())),
  );
});
