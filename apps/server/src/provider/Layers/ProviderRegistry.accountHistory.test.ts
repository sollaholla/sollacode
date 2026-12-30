import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import type { ProviderInstance } from "../ProviderDriver.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import * as ProviderInstanceRegistry from "../Services/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../Services/ProviderRegistry.ts";
import { findProviderUsageLimit } from "../usageLimitStatus.ts";
import { ProviderRegistryLive } from "./ProviderRegistry.ts";

const codex = ProviderDriverKind.make("codex");
const codexId = ProviderInstanceId.make("codex");
const START = Date.parse("2026-12-12T09:00:00.000Z");
const HOME = "home@example.com";
const WORK = "work@example.com";

const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(START + minutes * 60_000));
const weekly = (usedPercent: number) => ({
  rateLimits: {
    primary: {
      usedPercent,
      windowDurationMins: 10_080,
      resetsAt: Date.parse("2026-12-19T09:00:00.000Z") / 1_000,
    },
  },
});

const pending: ServerProvider = {
  instanceId: codexId,
  driver: codex,
  enabled: true,
  installed: false,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: at(0),
  message: "Checking Codex provider status.",
  models: [],
  slashCommands: [],
  skills: [],
};
const signedIn = (minutes: number, email: string, usedPercent: number): ServerProvider => ({
  ...pending,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Plus", email },
  checkedAt: at(minutes),
  accountUsage: weekly(usedPercent),
  accountUsageReportedAt: at(minutes),
});
const withAuth = (minutes: number, auth: ServerProvider["auth"]): ServerProvider => ({
  ...pending,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth,
  checkedAt: at(minutes),
});
/** Codex names no account for an API key and reports no limits for it. */
const API_KEY = { status: "authenticated", type: "apiKey", label: "OpenAI API Key" } as const;

/** The real registry over one Codex login whose checks the test scripts. */
const startRegistry = Effect.fn("startRegistry")(function* (baseDir: string) {
  const snapshot = yield* Ref.make(pending);
  const instance = {
    instanceId: codexId,
    driverKind: codex,
    continuationIdentity: { driverKind: codex, continuationKey: "codex:test" },
    displayName: undefined,
    enabled: true,
    snapshot: {
      maintenanceCapabilities: makeManualOnlyProviderMaintenanceCapabilities({
        provider: codex,
        packageName: null,
      }),
      getSnapshot: Ref.get(snapshot),
      refresh: Ref.get(snapshot),
      streamChanges: Stream.empty,
    },
    adapter: {
      capabilities: { sessionModelSwitch: "in-session" },
    } as ProviderInstance["adapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;
  const services = yield* Layer.build(
    ProviderRegistryLive.pipe(
      Layer.provideMerge(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (instanceId) =>
            Effect.succeed(instanceId === codexId ? instance : undefined),
          listInstances: Effect.succeed([instance]),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
        }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
  const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(services));
  return {
    registry,
    config,
    provider: Effect.map(registry.getProviders, (providers) => providers[0]!),
    check: (next: ServerProvider) =>
      Ref.set(snapshot, next).pipe(Effect.andThen(registry.refreshInstance(codexId))),
    liveUsage: (minutes: number, usedPercent: number, turnStartedAt: string) =>
      registry.recordAccountUsage({
        instanceId: codexId,
        driver: codex,
        accountUsage: weekly(usedPercent),
        reportedAt: at(minutes),
        turnStartedAt,
      }),
  };
});

const past = (provider: ServerProvider) =>
  provider.pastAccounts?.map((account) => [account.email, account.windows[0]?.usedPercent]);

it.layer(NodeServices.layer)("ProviderRegistry account history", (it) => {
  const withBaseDir = <A, E, R>(use: (baseDir: string) => Effect.Effect<A, E, R>) =>
    Effect.scoped(
      FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) =>
          fs.makeTempDirectoryScoped({ prefix: "t3-provider-account-history-" }),
        ),
        Effect.flatMap(use),
      ),
    );

  describe("across a restart", () => {
    it.effect("still lists the past account before the first check has finished", () =>
      withBaseDir((baseDir) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const first = yield* startRegistry(baseDir);
              yield* first.check(signedIn(1, HOME, 40));
              yield* first.check(signedIn(5, WORK, 3));
              const shown = yield* first.provider;
              assert.deepStrictEqual(past(shown), [[HOME, 40]]);
              assert.strictEqual(shown.accountSince, at(5));
              // One copy on disk, so removing an account removes it.
              const cache = yield* fs.readFileString(
                path.join(first.config.providerStatusCacheDir, "codex.json"),
              );
              assert.include(cache, WORK);
              assert.notInclude(cache, HOME);
            }),
          );

          const second = yield* startRegistry(baseDir);
          const restarted = yield* second.provider;
          assert.strictEqual(restarted.auth.status, "unknown");
          assert.deepStrictEqual(past(restarted), [[HOME, 40]]);
          assert.strictEqual(restarted.accountSince, at(5));
          // The login was changed outside the app while it was closed.
          yield* second.check(signedIn(60, HOME, 41));
          assert.deepStrictEqual(past(yield* second.provider), [[WORK, 3]]);
        }),
      ),
    );

    it.effect("starts with the account that was signed in before history was kept", () =>
      withBaseDir((baseDir) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const first = yield* startRegistry(baseDir);
              yield* first.check(signedIn(1, HOME, 40));
              yield* fs.remove(path.join(first.config.stateDir, "provider-account-history.json"));
            }),
          );
          const second = yield* startRegistry(baseDir);
          yield* second.check(signedIn(60, WORK, 3));
          assert.deepStrictEqual(past(yield* second.provider), [[HOME, 40]]);
        }),
      ),
    );
  });

  it.effect("keeps a past account's usage away from the current one", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        const { check, liveUsage, provider } = yield* startRegistry(baseDir);
        yield* check(signedIn(1, HOME, 90));
        yield* check(signedIn(10, HOME, 95));
        // The turn that used up the account, still running at the last check.
        yield* liveUsage(12, 100, at(8));
        yield* check(signedIn(15, WORK, 3));
        assert.deepStrictEqual(past(yield* provider), [[HOME, 100]]);

        // The same turn reports once more, after the switch.
        yield* liveUsage(16, 100, at(8));
        const shown = yield* provider;
        assert.deepStrictEqual(shown.accountUsage, weekly(3));
        assert.isNull(
          findProviderUsageLimit({ instanceId: codexId }, [shown], START + 16 * 60_000),
        );

        yield* liveUsage(17, 6, at(16));
        assert.deepStrictEqual((yield* provider).accountUsage, weekly(6));
      }),
    ),
  );

  for (const signedOutFirst of [true, false]) {
    it.effect(
      `keeps a past account's usage away from an API key that replaced it${signedOutFirst ? " after a sign-out" : ""}`,
      () =>
        withBaseDir((baseDir) =>
          Effect.gen(function* () {
            const { check, liveUsage, provider } = yield* startRegistry(baseDir);
            yield* check(signedIn(1, HOME, 90));
            yield* check(signedIn(10, HOME, 95));
            if (signedOutFirst) yield* check(withAuth(15, { status: "unauthenticated" }));
            yield* check(withAuth(16, API_KEY));

            // The turn that used up the account reports once more.
            yield* liveUsage(17, 100, at(8));
            const shown = yield* provider;
            assert.deepStrictEqual(past(shown), [[HOME, 95]]);
            assert.isUndefined(shown.accountUsage);
            assert.isNull(
              findProviderUsageLimit({ instanceId: codexId }, [shown], START + 17 * 60_000),
            );
          }),
        ),
    );
  }

  it.effect("keeps an API key's usage away from the account that replaced it", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        const { check, liveUsage, provider } = yield* startRegistry(baseDir);
        yield* check(withAuth(1, API_KEY));
        yield* check(signedIn(10, HOME, 5));
        yield* liveUsage(12, 100, at(8));
        assert.deepStrictEqual((yield* provider).accountUsage, weekly(5));
        // Nor is it saved as that account's last known usage.
        yield* check(signedIn(15, WORK, 3));
        assert.deepStrictEqual(past(yield* provider), [[HOME, 5]]);
      }),
    ),
  );

  it.effect("removes a past account for every client and for good", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { check, provider, registry } = yield* startRegistry(baseDir);
            yield* check(signedIn(1, HOME, 40));
            yield* check(signedIn(5, WORK, 3));
            const accountId = (yield* provider).pastAccounts![0]!.id;
            const changes = yield* registry.subscribeChanges;
            yield* registry.forgetPastAccount({ instanceId: codexId, accountId });
            const told = Option.getOrThrow(yield* Stream.runHead(changes));
            assert.deepStrictEqual(told[0]?.pastAccounts, []);
            assert.strictEqual(told[0]?.auth.email, WORK);
            // Another device may still show the row; removing it twice is fine.
            yield* registry.forgetPastAccount({ instanceId: codexId, accountId });
          }),
        );
        const restarted = yield* startRegistry(baseDir);
        assert.deepStrictEqual((yield* restarted.provider).pastAccounts, []);
      }),
    ),
  );

  it.effect("refuses a removal it can't save, and leaves the account listed", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { check, config, provider, registry } = yield* startRegistry(baseDir);
        yield* check(signedIn(1, HOME, 40));
        yield* check(signedIn(5, WORK, 3));
        const filePath = path.join(config.stateDir, "provider-account-history.json");
        yield* fs.remove(filePath);
        yield* fs.makeDirectory(path.join(filePath, "in-the-way"), { recursive: true });
        const error = yield* registry
          .forgetPastAccount({
            instanceId: codexId,
            accountId: (yield* provider).pastAccounts![0]!.id,
          })
          .pipe(Effect.flip);
        assert.strictEqual(error._tag, "ProviderAccountHistoryError");
        assert.deepStrictEqual(past(yield* provider), [[HOME, 40]]);
      }),
    ),
  );

  it.effect("takes in the accounts a browser remembered", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START + 60 * 60_000);
        const { check, provider, registry } = yield* startRegistry(baseDir);
        yield* check(signedIn(5, WORK, 3));
        yield* registry.importAccountHistory(
          [HOME, WORK].map((email) => ({
            driver: codex,
            email,
            windows: [{ key: "weekly", label: "Weekly", usedPercent: 70, resetAt: null }],
            reportedAt: at(2),
          })),
        );
        const shown = yield* provider;
        assert.deepStrictEqual(past(shown), [[HOME, 70]]);
        assert.deepStrictEqual(shown.accountUsage, weekly(3));
      }),
    ),
  );

  it.effect("keeps the list while an update runs", () =>
    withBaseDir((baseDir) =>
      Effect.gen(function* () {
        const { check, provider, registry } = yield* startRegistry(baseDir);
        yield* check(signedIn(1, HOME, 40));
        yield* check(signedIn(5, WORK, 3));
        yield* registry.setProviderMaintenanceActionState({
          instanceId: codexId,
          action: "update",
          state: {
            status: "running",
            startedAt: at(6),
            finishedAt: null,
            message: null,
            output: null,
          },
        });
        const shown = yield* provider;
        assert.strictEqual(shown.updateState?.status, "running");
        assert.deepStrictEqual(past(shown), [[HOME, 40]]);
      }),
    ),
  );
});
