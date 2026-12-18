import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import { PtyAdapter } from "../terminal/PtyAdapter.ts";
import {
  make as makeProviderAccountSwitch,
  providerAccountSwitchInternals,
} from "./providerAccountSwitch.ts";
import type { ProviderInteractiveAccountAuthInput } from "./ProviderDriver.ts";
import { ProviderInstanceRegistry } from "./Services/ProviderInstanceRegistry.ts";
import { ProviderRegistry } from "./Services/ProviderRegistry.ts";

describe("provider account switch", () => {
  it("extracts a provider authentication URL from streamed console output", () => {
    expect(
      providerAccountSwitchInternals.extractAuthUrl(
        "Complete login in your browser:\nhttps://auth.openai.com/oauth/authorize?state=abc\n",
      ),
    ).toBe("https://auth.openai.com/oauth/authorize?state=abc");
  });

  it("falls back to a local login URL and trims console punctuation", () => {
    expect(
      providerAccountSwitchInternals.extractAuthUrl(
        "If the browser did not open, visit http://localhost:1455/login).",
      ),
    ).toBe("http://localhost:1455/login");
  });

  it("reads the link out of a terminal hyperlink", () => {
    const url =
      "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=xyz";
    for (const end of ["\u0007", "\u001b\\"]) {
      expect(
        providerAccountSwitchInternals.extractAuthUrl(
          `If the browser didn't open, visit: \u001b]8;;${url}${end}${url}\u001b]8;;${end}\nPaste code here if prompted > `,
        ),
      ).toBe(url);
    }
  });

  it("detects Claude Code's browser authentication-code prompt", () => {
    expect(
      providerAccountSwitchInternals.hasManualAuthCodePrompt(
        "\u001b[2mPaste the authentication code from your browser here:\u001b[0m",
      ),
    ).toBe(true);
    expect(
      providerAccountSwitchInternals.hasManualAuthCodePrompt("Paste code here if prompted >"),
    ).toBe(true);
  });

  it("does not mistake OAuth URL parameters for a manual code prompt", () => {
    expect(
      providerAccountSwitchInternals.hasManualAuthCodePrompt(
        "Opening https://claude.ai/oauth/authorize?code_challenge=abc123 in your browser.",
      ),
    ).toBe(false);
  });

  it.effect("writes the pasted code and one submit newline to the provider process", () =>
    Effect.gen(function* () {
      const chunks: Uint8Array[] = [];
      const stdin = Sink.forEach((chunk: Uint8Array) =>
        Effect.sync(() => {
          chunks.push(chunk);
        }),
      );

      yield* providerAccountSwitchInternals.writeAuthCodeToStdin("browser-code#state", stdin);

      expect(chunks.map((chunk) => new TextDecoder().decode(chunk)).join("")).toBe(
        "browser-code#state\n",
      );
    }),
  );

  it.live("rejects sign-in-only when the CLI sees credentials after a signed-out snapshot", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claude_work");
      const driver = ProviderDriverKind.make("claudeAgent");
      const snapshot: ServerProvider = {
        instanceId,
        driver,
        displayName: "Claude Work",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "unauthenticated" },
        checkedAt: "2026-12-06T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      };
      const checked = yield* Deferred.make<void>();
      const statusOutputs: string[] = [];
      const service = yield* makeProviderAccountSwitch().pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(PtyAdapter, { spawn: () => Effect.die("Login must not start") }),
            Layer.succeed(ProviderInstanceRegistry, {
              getInstance: () =>
                Effect.succeed({
                  instanceId,
                  driverKind: driver,
                  snapshot: { getSnapshot: Effect.succeed(snapshot) },
                  accountAuth: {
                    binaryPath: "/usr/bin/printf",
                    environment: {},
                    statusArgs: ["already-authenticated"],
                    logoutArgs: ["unexpected-logout"],
                    loginArgs: ["unexpected-login"],
                    parseStatus: (stdout: string) => {
                      statusOutputs.push(stdout);
                      return { loggedIn: stdout === "already-authenticated", accountLabel: null };
                    },
                  },
                } as never),
              listInstances: Effect.succeed([]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.die("unused"),
            }),
            Layer.succeed(ProviderRegistry, {
              refreshInstance: () =>
                Deferred.succeed(checked, undefined).pipe(Effect.as([snapshot])),
            } as never),
          ),
        ),
      );
      const started = yield* service.start({ instanceId, intent: "sign-in" });
      yield* Deferred.await(checked);
      yield* Effect.yieldNow;
      const final = yield* service.get({ instanceId, switchId: started.id });
      expect(statusOutputs).toEqual(["already-authenticated"]);
      expect(final?.status).toBe("failed");
      expect(final?.message).toMatch(/already signed in/i);
    }),
  );

  it.live(
    "recycles warm sessions and refreshes sibling Antigravity instances after switching accounts",
    () =>
      Effect.gen(function* () {
        const primaryId = ProviderInstanceId.make("antigravity");
        const siblingId = ProviderInstanceId.make("antigravity_secondary");
        const recycled: ProviderInstanceId[] = [];
        const refreshed: ProviderInstanceId[] = [];
        const done = yield* Deferred.make<void>();

        const makeSnapshot = (instanceId: ProviderInstanceId): ServerProvider => ({
          instanceId,
          driver: ProviderDriverKind.make("antigravity"),
          displayName: String(instanceId),
          enabled: true,
          installed: true,
          version: "1.5.25",
          status: "ready",
          auth: { status: "authenticated", email: "former@example.com", type: "Google account" },
          checkedAt: "2026-12-06T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        });

        const makeMockInstance = (instanceId: ProviderInstanceId) => ({
          instanceId,
          driverKind: ProviderDriverKind.make("antigravity"),
          continuationIdentity: {
            driverKind: ProviderDriverKind.make("antigravity"),
            continuationKey: `antigravity:instance:${instanceId}`,
          },
          displayName: String(instanceId),
          enabled: true,
          snapshot: {
            maintenanceCapabilities: {} as never,
            getSnapshot: Effect.succeed(makeSnapshot(instanceId)),
            refresh: Effect.succeed(makeSnapshot(instanceId)),
            streamChanges: Stream.empty,
          },
          adapter: {
            provider: ProviderDriverKind.make("antigravity"),
            capabilities: { sessionModelSwitch: "in-session" as const },
            recycleWarmSessions: () =>
              Effect.sync(() => {
                recycled.push(instanceId);
              }),
          } as never,
          textGeneration: {} as never,
          accountAuth: {
            switchAccount: () =>
              Effect.succeed({ loggedIn: true, accountLabel: "selected@example.com" }),
          },
        });

        const instances = [makeMockInstance(primaryId), makeMockInstance(siblingId)];

        const service = yield* makeProviderAccountSwitch().pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(PtyAdapter, {
                spawn: () => Effect.die("unused"),
              }),
              Layer.succeed(ProviderInstanceRegistry, {
                listInstances: Effect.succeed(instances),
                listUnavailable: Effect.succeed([]),
                getInstance: (id) =>
                  Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
                streamChanges: Stream.empty,
                subscribeChanges: Effect.die("unused"),
              }),
              Layer.succeed(ProviderRegistry, {
                refreshInstance: (id: ProviderInstanceId) =>
                  Effect.sync(() => {
                    refreshed.push(id);
                    if (id === siblingId) {
                      Deferred.doneUnsafe(done, Effect.void);
                    }
                    return [makeSnapshot(primaryId), makeSnapshot(siblingId)];
                  }),
              } as never),
            ),
          ),
        );

        const started = yield* service.start({ instanceId: primaryId, intent: "reauthenticate" });
        yield* Deferred.await(done);
        // Yield once so `updateState(..., { status: "succeeded" })` commits after sibling refresh.
        yield* Effect.yieldNow;

        const finalState = yield* service.get({ instanceId: primaryId, switchId: started.id });
        expect(finalState?.status).toBe("succeeded");
        expect(finalState?.currentAccountLabel).toBe("selected@example.com");
        expect(recycled).toEqual([primaryId, siblingId]);
        expect(refreshed).toEqual([primaryId, siblingId]);
      }),
  );

  it.live(
    "leaves Signing out and refreshes the account as soon as the provider proves sign-out",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("antigravity");
        const driver = ProviderDriverKind.make("antigravity");
        const refreshed: ProviderInstanceId[] = [];
        const firstRefresh = yield* Deferred.make<void>();
        const finalRefresh = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        const waitingForBrowser = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const snapshot: ServerProvider = {
          instanceId,
          driver,
          displayName: "Antigravity",
          enabled: true,
          installed: true,
          version: "1.5.32",
          status: "ready",
          auth: { status: "authenticated", email: "former@example.com", type: "Google account" },
          checkedAt: "2026-12-16T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        };
        const instance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "antigravity:instance:x" },
          displayName: "Antigravity",
          enabled: true,
          snapshot: {
            maintenanceCapabilities: {} as never,
            getSnapshot: Effect.succeed(snapshot),
            refresh: Effect.succeed(snapshot),
            streamChanges: Stream.empty,
          },
          adapter: {
            provider: driver,
            capabilities: { sessionModelSwitch: "in-session" as const },
          } as never,
          textGeneration: {} as never,
          accountAuth: {
            switchAccount: (input: ProviderInteractiveAccountAuthInput) =>
              Effect.gen(function* () {
                input.onSignedOut?.();
                yield* Deferred.await(proceed);
                input.onProgress({ authUrl: "https://accounts.google.com/o/oauth2/auth?x=1" });
                // A repeated receipt must not move a sign-in that is already under way back.
                input.onSignedOut?.();
                Deferred.doneUnsafe(waitingForBrowser, Effect.void);
                yield* Deferred.await(finish);
                return { loggedIn: true, accountLabel: "selected@example.com" };
              }),
          },
        };
        const service = yield* makeProviderAccountSwitch().pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(PtyAdapter, { spawn: () => Effect.die("unused") }),
              Layer.succeed(ProviderInstanceRegistry, {
                listInstances: Effect.succeed([instance]),
                listUnavailable: Effect.succeed([]),
                getInstance: () => Effect.succeed(instance),
                streamChanges: Stream.empty,
                subscribeChanges: Effect.die("unused"),
              } as never),
              Layer.succeed(ProviderRegistry, {
                refreshInstance: (id: ProviderInstanceId) =>
                  Effect.sync(() => {
                    refreshed.push(id);
                    Deferred.doneUnsafe(
                      refreshed.length === 1 ? firstRefresh : finalRefresh,
                      Effect.void,
                    );
                    return [snapshot];
                  }),
              } as never),
            ),
          ),
        );

        const started = yield* service.start({ instanceId, intent: "reauthenticate" });
        expect(started.status).toBe("logging_out");
        // The provider's own signed-out screen, not a timer, ends Signing out.
        yield* Deferred.await(firstRefresh);
        const signedOut = yield* service.get({ instanceId, switchId: started.id });
        expect(signedOut?.status).toBe("starting_login");
        expect(signedOut?.message).toBe("Signed out. Opening sign-in…");

        Deferred.doneUnsafe(proceed, Effect.void);
        yield* Deferred.await(waitingForBrowser);
        const waiting = yield* service.get({ instanceId, switchId: started.id });
        expect(waiting?.status).toBe("waiting_for_authentication");

        Deferred.doneUnsafe(finish, Effect.void);
        yield* Deferred.await(finalRefresh);
        // Yield once so `updateState(..., { status: "succeeded" })` commits after the refresh.
        yield* Effect.yieldNow;
        const final = yield* service.get({ instanceId, switchId: started.id });
        expect(final?.status).toBe("succeeded");
        expect(refreshed).toEqual([instanceId, instanceId]);
      }),
  );

  it.effect(
    "refreshes the instance and shared-credential siblings when an active switch is cancelled",
    () =>
      Effect.gen(function* () {
        const primaryId = ProviderInstanceId.make("muse");
        const siblingId = ProviderInstanceId.make("muse_2");
        const refreshed: ProviderInstanceId[] = [];
        const refreshDone = yield* Deferred.make<void>();
        const startedSwitch = yield* Deferred.make<void>();

        const makeSnapshot = (instanceId: ProviderInstanceId): ServerProvider => ({
          instanceId,
          driver: ProviderDriverKind.make("muse"),
          displayName: String(instanceId),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated", label: "old@example.com" },
          checkedAt: "2026-11-01T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        });

        const makeMockInstance = (instanceId: ProviderInstanceId) => ({
          instanceId,
          driverKind: ProviderDriverKind.make("muse"),
          continuationIdentity: {
            driverKind: ProviderDriverKind.make("muse"),
            continuationKey: `muse:instance:${instanceId}`,
          },
          displayName: String(instanceId),
          enabled: true,
          snapshot: {
            maintenanceCapabilities: {} as never,
            getSnapshot: Effect.succeed(makeSnapshot(instanceId)),
            refresh: Effect.succeed(makeSnapshot(instanceId)),
            streamChanges: Stream.empty,
          },
          adapter: {
            provider: ProviderDriverKind.make("muse"),
            capabilities: { sessionModelSwitch: "in-session" as const },
          } as never,
          textGeneration: {} as never,
          accountAuth: {
            requiresPty: false as const,
            switchAccount: () =>
              Effect.gen(function* () {
                Deferred.doneUnsafe(startedSwitch, Effect.void);
                return yield* Effect.never;
              }),
          },
        });

        const instances = [makeMockInstance(primaryId), makeMockInstance(siblingId)];

        const service = yield* makeProviderAccountSwitch().pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(PtyAdapter, {
                spawn: () => Effect.die("unused"),
              }),
              Layer.succeed(ProviderInstanceRegistry, {
                listInstances: Effect.succeed(instances),
                listUnavailable: Effect.succeed([]),
                getInstance: (id) =>
                  Effect.succeed(instances.find((candidate) => candidate.instanceId === id)),
                streamChanges: Stream.empty,
                subscribeChanges: Effect.die("unused"),
              }),
              Layer.succeed(ProviderRegistry, {
                refreshInstance: (id: ProviderInstanceId) =>
                  Effect.sync(() => {
                    refreshed.push(id);
                    if (id === siblingId) {
                      Deferred.doneUnsafe(refreshDone, Effect.void);
                    }
                    return [makeSnapshot(primaryId), makeSnapshot(siblingId)];
                  }),
              } as never),
            ),
          ),
        );

        const started = yield* service.start({ instanceId: primaryId, intent: "reauthenticate" });
        yield* Deferred.await(startedSwitch);
        const cancelled = yield* service.cancel({ instanceId: primaryId, switchId: started.id });
        expect(cancelled.status).toBe("cancelled");
        yield* Deferred.await(refreshDone);
        expect(refreshed).toEqual([primaryId, siblingId]);
      }),
  );

  it.effect(
    "does not overwrite a terminal succeeded flow with cancelled when cancel races completion",
    () =>
      Effect.gen(function* () {
        const primaryId = ProviderInstanceId.make("muse");
        const inRefresh = yield* Deferred.make<void>();
        const releaseRefresh = yield* Deferred.make<void>();

        const makeSnapshot = (instanceId: ProviderInstanceId): ServerProvider => ({
          instanceId,
          driver: ProviderDriverKind.make("muse"),
          displayName: "Muse",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "unauthenticated" },
          checkedAt: "2026-11-01T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        });

        const instance = {
          instanceId: primaryId,
          driverKind: ProviderDriverKind.make("muse"),
          continuationIdentity: {
            driverKind: ProviderDriverKind.make("muse"),
            continuationKey: `muse:instance:${primaryId}`,
          },
          displayName: "Muse",
          enabled: true,
          snapshot: {
            maintenanceCapabilities: {} as never,
            getSnapshot: Effect.succeed(makeSnapshot(primaryId)),
            refresh: Effect.succeed(makeSnapshot(primaryId)),
            streamChanges: Stream.empty,
          },
          adapter: {
            provider: ProviderDriverKind.make("muse"),
            capabilities: { sessionModelSwitch: "in-session" as const },
          } as never,
          textGeneration: {} as never,
          accountAuth: {
            requiresPty: false as const,
            switchAccount: () =>
              Effect.uninterruptible(
                Effect.gen(function* () {
                  Deferred.doneUnsafe(inRefresh, Effect.void);
                  yield* Deferred.await(releaseRefresh);
                  return { loggedIn: true, accountLabel: "winner@example.com" };
                }),
              ),
          },
        };

        const service = yield* makeProviderAccountSwitch().pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(PtyAdapter, { spawn: () => Effect.die("unused") }),
              Layer.succeed(ProviderInstanceRegistry, {
                listInstances: Effect.succeed([instance]),
                listUnavailable: Effect.succeed([]),
                getInstance: (id) => Effect.succeed(id === primaryId ? instance : undefined),
                streamChanges: Stream.empty,
                subscribeChanges: Effect.die("unused"),
              }),
              Layer.succeed(ProviderRegistry, {
                refreshInstance: () => Effect.succeed([makeSnapshot(primaryId)]),
              } as never),
            ),
          ),
        );

        const started = yield* service.start({ instanceId: primaryId, intent: "sign-in" });
        yield* Deferred.await(inRefresh);
        // Release completion right as cancel starts; if the flow finishes before
        // interrupt takes effect, cancel must return the terminal state instead
        // of overwriting it.
        Deferred.doneUnsafe(releaseRefresh, Effect.void);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const result = yield* service.cancel({ instanceId: primaryId, switchId: started.id });
        expect(result.status).toBe("succeeded");
        expect(result.currentAccountLabel).toBe("winner@example.com");
      }),
  );
});
