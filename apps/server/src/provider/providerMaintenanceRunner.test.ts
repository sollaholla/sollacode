// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, it, assert } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type OrchestrationShellSnapshot,
  type ServerProvider,
  type ServerProviderUpdateState,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { ServerProviderUpdateError } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { ChildProcessSpawner } from "effect/unstable/process";
import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  ProviderRegistry,
  type ProviderMaintenanceActionKind,
  type ProviderRegistryShape,
} from "./Services/ProviderRegistry.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import {
  makeProviderMaintenanceCapabilities,
  ProviderVersionCache,
  type ProviderMaintenanceCapabilities,
} from "./providerMaintenance.ts";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CURSOR_INSTANCE_ID = ProviderInstanceId.make("cursor");
const OPENCODE_INSTANCE_ID = ProviderInstanceId.make("opencode");
const encoder = new TextEncoder();

// Pin a non-win32 platform so `resolveSpawnCommand` is a no-op and the raw
// `{ command, args }` assertions below hold deterministically on any host
// (including Windows). Windows-specific resolution is covered by the dedicated
// win32 case at the end of this suite.
const NonWindowsPlatform = Layer.succeed(HostProcessPlatform, "linux");

function lifecycleFor(provider: ProviderDriverKind): ProviderMaintenanceCapabilities {
  if (provider === CURSOR_DRIVER) {
    return makeProviderMaintenanceCapabilities({
      provider,
      packageName: null,
      updateExecutable: "cursor-agent",
      updateArgs: ["update"],
      updateLockKey: "cursor-agent",
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider,
    packageName: provider === OPENCODE_DRIVER ? "opencode-ai" : "@openai/codex",
    updateExecutable: "npm",
    updateArgs:
      provider === OPENCODE_DRIVER
        ? ["install", "-g", "opencode-ai@latest"]
        : ["install", "-g", "@openai/codex@latest"],
    updateLockKey: "npm-global",
  });
}

const baseProvider: ServerProvider = {
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const baseCursorProvider: ServerProvider = {
  ...baseProvider,
  instanceId: CURSOR_INSTANCE_ID,
  driver: CURSOR_DRIVER,
};

const baseOpenCodeProvider: ServerProvider = {
  ...baseProvider,
  instanceId: OPENCODE_INSTANCE_ID,
  driver: OPENCODE_DRIVER,
};

const latestVersionHttpClient = (version: string) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ version }, { headers: { "content-type": "application/json" } }),
        ),
      ),
    ),
  );

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: result.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function mockSpawnerLayer(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
      };
      return Effect.succeed(mockHandle(handler(childProcess.command, childProcess.args)));
    }),
  );
}

const ACTION_STATE_KEY = {
  update: "updateState",
  install: "installState",
  uninstall: "uninstallState",
} as const;

function makeRegistry(
  initialProviders: ServerProvider | ReadonlyArray<ServerProvider> = baseProvider,
  /** What the host says about the CLI each time it is asked; defaults to `lifecycleFor`. */
  capabilitiesFor: (provider: ProviderDriverKind) => ProviderMaintenanceCapabilities = lifecycleFor,
) {
  return Effect.gen(function* () {
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      Array.isArray(initialProviders) ? initialProviders : [initialProviders],
    );
    const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderUpdateState>>([]);

    const setProviderMaintenanceActionState = Effect.fn(
      "providerMaintenanceRunner.test.setProviderMaintenanceActionState",
    )(function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly action: ProviderMaintenanceActionKind;
      readonly state: ServerProviderUpdateState | null;
    }) {
      const updateState = input.state;
      if (updateState) {
        yield* Ref.update(updateStatesRef, (states) => [...states, updateState]);
      }
      return yield* Ref.updateAndGet(providersRef, (providers) =>
        providers.map((candidate) => {
          if (candidate.instanceId !== input.instanceId) {
            return candidate;
          }
          const stateKey = ACTION_STATE_KEY[input.action];
          if (!updateState) {
            const { [stateKey]: _updateState, ...providerWithoutUpdateState } = candidate;
            return providerWithoutUpdateState;
          }
          return { ...candidate, [stateKey]: updateState };
        }),
      );
    });

    const registry: ProviderRegistryShape = {
      getProviders: Ref.get(providersRef),
      refresh: () => Ref.get(providersRef),
      refreshInstance: () => Ref.get(providersRef),
      refreshStale: () => Ref.get(providersRef),
      consumeUsageReset: () => Effect.succeed("noCredit"),
      forgetPastAccount: () => Effect.void,
      importAccountHistory: () => Effect.void,
      applyUsageResetNotice: () => Effect.succeed([]),
      recordAccountUsage: () => Ref.get(providersRef),
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.sync(() => capabilitiesFor(provider)),
      setProviderMaintenanceActionState,
      streamChanges: Stream.empty,
      subscribeChanges: Effect.succeed(Stream.empty),
    };

    return {
      registry,
      updateStatesRef,
    };
  });
}

const makeTestRunner = (
  registry: ProviderRegistryShape,
  /** The chats the workspace has each time it is asked, for the in-use check before an uninstall. */
  threads:
    | ReadonlyArray<Record<string, unknown>>
    | (() => ReadonlyArray<Record<string, unknown>>) = [],
) =>
  Effect.service(ProviderMaintenanceRunner.ProviderMaintenanceRunner).pipe(
    Effect.provide(
      ProviderMaintenanceRunner.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProviderRegistry, registry),
            Layer.succeed(ProviderVersionCache, new Map()),
            Layer.mock(ProjectionSnapshotQuery)({
              getShellSnapshot: () =>
                Effect.sync(
                  () =>
                    ({
                      threads: typeof threads === "function" ? threads() : threads,
                    }) as unknown as OrchestrationShellSnapshot,
                ),
            }),
            // Only the file system is real. The process spawner must stay the
            // test's own: the whole Node layer would run these commands for real.
            NodeFileSystem.layer,
          ),
        ),
      ),
    ),
  );

describe("providerMaintenanceRunner", () => {
  // These tests name real commands (`npm install -g …`). They are safe only
  // because every test supplies its own fake spawner. If this harness ever
  // brought one itself it would win over the fake and run them on the machine
  // running the suite, which happened once (2026-11-19). The type below stops
  // compiling the moment `makeTestRunner` no longer needs a spawner from the
  // test, and the test beside it checks the same thing when run.
  type RunnerNeeds = Effect.Services<ReturnType<typeof makeTestRunner>>;
  const harnessBringsNoSpawner: ChildProcessSpawner.ChildProcessSpawner extends RunnerNeeds
    ? true
    : never = true;

  it.effect("has no command runner unless the test supplies one", () => {
    const spawned: string[] = [];
    return Effect.gen(function* () {
      assert.isTrue(harnessBringsNoSpawner);
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);
      yield* updater.updateProvider(CODEX_DRIVER);
      // The command went to the test's spawner, and only there.
      assert.deepStrictEqual(spawned, ["npm install -g @openai/codex@latest"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          mockSpawnerLayer((command, args) => {
            spawned.push([command, ...args].join(" "));
            return {};
          }),
          NonWindowsPlatform,
          latestVersionHttpClient("0.0.0"),
        ),
      ),
    );
  });

  it.effect.each(
    (["update", "install"] as const).flatMap((action) =>
      (["queued", "running", "verification"] as const).map((stage) => ({ action, stage })),
    ),
  )(
    "clears OpenCode's $action state when interrupted during $stage and permits retry",
    ({ action, stage }) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        let block = true;
        const pause = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
        const { registry } = yield* makeRegistry(baseOpenCodeProvider);
        const updater = yield* makeTestRunner({
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => {
            const capabilities = lifecycleFor(OPENCODE_DRIVER);
            return Effect.succeed({ ...capabilities, install: capabilities.update });
          },
          setProviderMaintenanceActionState: Effect.fn("test.publishMaintenanceState")(
            function* (input) {
              const providers = yield* registry.setProviderMaintenanceActionState(input);
              if (block && stage === "queued" && input.state?.status === "queued")
                return yield* pause;
              return providers;
            },
          ),
          refreshInstance: (instanceId) =>
            block && stage === "verification" ? pause : registry.refreshInstance(instanceId),
        }).pipe(
          Effect.provide(
            mockSpawnerLayer(() => ({
              stdout: "updated",
              ...(block && stage === "running" ? { exitCode: pause } : {}),
            })),
          ),
        );
        const target = { provider: OPENCODE_DRIVER, action };
        const updating = yield* updater.updateProvider(target).pipe(Effect.forkScoped);
        yield* Deferred.await(reached);
        yield* Fiber.interrupt(updating);
        const stateKey = action === "install" ? "installState" : "updateState";
        const otherStateKey = action === "install" ? "updateState" : "installState";
        const snapshot = (yield* registry.getProviders)[0];
        const interrupted = snapshot?.[stateKey];
        assert.isUndefined(snapshot?.[otherStateKey]);
        assert.equal(interrupted?.status, "failed");
        assert.include(interrupted?.message ?? "", "interrupted");
        assert.isString(interrupted?.finishedAt);
        if (stage === "queued") assert.isNull(interrupted?.startedAt);
        else assert.isString(interrupted?.startedAt);
        block = false;
        const retry = yield* updater.updateProvider(target);
        assert.equal(retry.providers[0]?.[stateKey]?.status, "succeeded");
      }).pipe(Effect.provide(Layer.mergeAll(NonWindowsPlatform, latestVersionHttpClient("0.0.0")))),
  );

  it.effect("runs the allowlisted provider update command and records success", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseCursorProvider);
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CURSOR_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "cursor-agent",
          args: ["update"],
        },
      ]);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => state.status),
        ["queued", "running", "succeeded"],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NonWindowsPlatform,
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "cancels a queued OpenCode update without changing the provider holding the shared lock",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const secondQueued = yield* Deferred.make<void>();
        const calls: string[] = [];
        const { registry } = yield* makeRegistry([baseProvider, baseOpenCodeProvider]);
        const updater = yield* makeTestRunner({
          ...registry,
          setProviderMaintenanceActionState: Effect.fn("test.observeQueuedUpdate")(
            function* (input) {
              const providers = yield* registry.setProviderMaintenanceActionState(input);
              if (input.instanceId === OPENCODE_INSTANCE_ID && input.state?.status === "queued") {
                yield* Deferred.succeed(secondQueued, undefined);
              }
              return providers;
            },
          ),
        }).pipe(
          Effect.provide(
            mockSpawnerLayer((_command, args) => {
              calls.push(args.join(" "));
              return calls.length === 1
                ? {
                    exitCode: Deferred.succeed(firstStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseFirst)),
                      Effect.as(ChildProcessSpawner.ExitCode(0)),
                    ),
                  }
                : { stdout: "updated" };
            }),
          ),
        );
        const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
        yield* Deferred.await(firstStarted);
        const second = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkScoped);
        yield* Deferred.await(secondQueued);
        yield* Fiber.interrupt(second);
        const providers = yield* registry.getProviders;
        assert.equal(providers[0]?.updateState?.status, "running");
        assert.equal(providers[1]?.updateState?.status, "failed");
        assert.isNull(providers[1]?.updateState?.startedAt);
        assert.deepStrictEqual(calls, ["install -g @openai/codex@latest"]);
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Fiber.join(first);
        const retry = yield* updater.updateProvider(OPENCODE_DRIVER);
        assert.equal(retry.providers[1]?.updateState?.status, "succeeded");
        assert.equal(calls.length, 2);
      }).pipe(Effect.provide(Layer.mergeAll(NonWindowsPlatform, latestVersionHttpClient("0.0.0")))),
  );

  it.effect("uses the resolved provider capabilities when choosing the update executable", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry({
        ...baseProvider,
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "2.0.14",
          latestVersion: "2.1.123",
          updateCommand: "bun i -g @anthropic-ai/claude-code@latest",
          canUpdate: true,
          installCommand: null,
          canInstall: false,
          uninstall: null,
          checkedAt: "2026-04-30T12:00:00.000Z",
          message: "Update available.",
        },
      });
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider: CODEX_DRIVER,
              packageName: "@openai/codex",
              updateExecutable: "bun",
              updateArgs: ["i", "-g", "@openai/codex@latest"],
              updateLockKey: "bun-global",
            }),
          ),
      });

      yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "bun",
          args: ["i", "-g", "@openai/codex@latest"],
        },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NonWindowsPlatform,
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "runs update commands through Effect ChildProcess when no test runner is injected",
    () => {
      const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      return Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseProvider);
        const runner = yield* makeTestRunner(registry);

        const result = yield* runner.updateProvider(CODEX_DRIVER);

        assert.deepStrictEqual(calls, [
          {
            command: "npm",
            args: ["install", "-g", "@openai/codex@latest"],
          },
        ]);
        assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NonWindowsPlatform,
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer((command, args) => {
              calls.push({ command, args });
              return { stdout: "updated" };
            }),
          ),
        ),
      );
    },
  );

  it.effect("updates a single provider instance without touching sibling instances", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const personalInstanceId = ProviderInstanceId.make("codex_personal");
      const workInstanceId = ProviderInstanceId.make("codex_work");
      const refreshedInstanceIds: Array<ProviderInstanceId> = [];
      const { registry } = yield* makeRegistry([
        {
          ...baseProvider,
          instanceId: personalInstanceId,
          version: "0.124.0-alpha.3",
        },
        {
          ...baseProvider,
          instanceId: workInstanceId,
          version: "0.124.0-alpha.3",
        },
      ]);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: "@openai/codex-instance-test",
              updateExecutable: "vp",
              updateArgs: ["i", "-g", "@openai/codex"],
              updateLockKey: "vite-plus-global",
            }),
          ).pipe(
            Effect.tap(() => Effect.sync(() => assert.strictEqual(instanceId, personalInstanceId))),
          ),
        refreshInstance: (instanceId) =>
          registry.refreshInstance(instanceId).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                refreshedInstanceIds.push(instanceId);
              }),
            ),
          ),
      });

      const result = yield* updater.updateProvider({
        provider: CODEX_DRIVER,
        instanceId: personalInstanceId,
      });

      assert.deepStrictEqual(calls, [
        {
          command: "vp",
          args: ["i", "-g", "@openai/codex"],
        },
      ]);
      assert.deepStrictEqual(refreshedInstanceIds, [personalInstanceId]);
      assert.strictEqual(result.providers[0]?.instanceId, personalInstanceId);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.strictEqual(result.providers[1]?.instanceId, workInstanceId);
      assert.strictEqual(result.providers[1]?.updateState, undefined);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NonWindowsPlatform,
          latestVersionHttpClient("0.124.0-alpha.3"),
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("records command failure output in provider update state", () =>
    Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      const updateState = result.providers[0]?.updateState;

      assert.strictEqual(updateState?.status, "failed");
      assert.strictEqual(updateState?.message, "Update command exited with code 1.");
      assert.include(updateState?.output ?? "", "permission denied");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NonWindowsPlatform,
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => ({ stderr: "permission denied", code: 1 })),
        ),
      ),
    ),
  );

  it.effect(
    "marks successful commands as unchanged when the refreshed provider is still outdated",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry({
          ...baseProvider,
          installed: true,
          version: "0.1.0",
        });
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateProvider(CODEX_DRIVER);

        assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
        assert.include(result.providers[0]?.updateState?.message ?? "", "still detects");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NonWindowsPlatform,
            latestVersionHttpClient("9.9.9"),
            mockSpawnerLayer(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );

  it.effect("prevents concurrent updates for the same provider", () => {
    const startedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseLatch: { resolve: () => void } = { resolve: () => {} };
    const started = new Promise<void>((resolve) => {
      startedLatch.resolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLatch.resolve = resolve;
    });
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started);

      const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(second), true);
      if (Exit.isFailure(second)) {
        const error = Cause.squash(second.cause);
        assert.strictEqual(isServerProviderUpdateError(error), true);
        if (isServerProviderUpdateError(error)) {
          assert.include(error.reason, "already running");
        }
      }

      assert.equal((yield* registry.getProviders)[0]?.updateState?.status, "running");

      releaseLatch.resolve();
      yield* Fiber.join(first);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NonWindowsPlatform,
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer(() => {
            startedLatch.resolve();
            return {
              stdout: "updated",
              exitCode: Effect.promise(() => release).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            };
          }),
        ),
      ),
    );
  });

  it.effect("serializes different providers that share the same update lock key", () => {
    const firstStartedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseFirstLatch: { resolve: () => void } = { resolve: () => {} };
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedLatch.resolve = resolve;
    });
    const releaseFirst = new Promise<void>((resolve) => {
      releaseFirstLatch.resolve = resolve;
    });
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry([baseProvider, baseOpenCodeProvider]);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: provider === OPENCODE_DRIVER ? "opencode-ai" : "@openai/codex",
              updateExecutable: "npm",
              updateArgs:
                provider === OPENCODE_DRIVER
                  ? ["install", "-g", "opencode-ai@latest"]
                  : ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "npm-global",
            }),
          ),
      });

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => firstStarted);

      const second = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkScoped);
      let providersWhileQueued: ReadonlyArray<ServerProvider> = [];
      for (let attempt = 0; attempt < 20; attempt += 1) {
        providersWhileQueued = yield* registry.getProviders;
        const queuedStatus = providersWhileQueued.find(
          (provider) => provider.instanceId === OPENCODE_INSTANCE_ID,
        )?.updateState?.status;
        if (queuedStatus === "queued") {
          break;
        }
        yield* Effect.yieldNow;
      }
      assert.deepStrictEqual(calls, ["install -g @openai/codex@latest"]);
      assert.strictEqual(
        providersWhileQueued.find((provider) => provider.instanceId === OPENCODE_INSTANCE_ID)
          ?.updateState?.status,
        "queued",
      );

      releaseFirstLatch.resolve();
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepStrictEqual(calls, [
        "install -g @openai/codex@latest",
        "install -g opencode-ai@latest",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NonWindowsPlatform,
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((_command, args) => {
            calls.push(args.join(" "));
            if (calls.length === 1) {
              firstStartedLatch.resolve();
              return {
                stdout: "updated",
                exitCode: Effect.promise(() => releaseFirst).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              };
            }
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("accepts arbitrary driver-provided update lock keys", () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider,
              packageName: "@openai/codex",
              updateExecutable: "npm",
              updateArgs: ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "unknown-lock-key",
            }),
          ),
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(calls, ["install -g @openai/codex@latest"]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NonWindowsPlatform,
          latestVersionHttpClient("0.0.0"),
          mockSpawnerLayer((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect(
    "releases the running-provider marker when interrupted after queuing but before the lock run starts",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseProvider);
        let blockQueuedState = true;
        const queuedStateWrittenLatch: { resolve: () => void } = { resolve: () => {} };
        const releaseQueuedStateLatch: { resolve: () => void } = { resolve: () => {} };
        const queuedStateWritten = new Promise<void>((resolve) => {
          queuedStateWrittenLatch.resolve = resolve;
        });
        const releaseQueuedState = new Promise<void>((resolve) => {
          releaseQueuedStateLatch.resolve = resolve;
        });

        const updater = yield* makeTestRunner({
          ...registry,
          setProviderMaintenanceActionState: Effect.fn(
            "providerMaintenanceRunner.test.blockQueuedState",
          )(function* (input) {
            const providers = yield* registry.setProviderMaintenanceActionState(input);
            if (input.state?.status === "queued" && blockQueuedState) {
              queuedStateWrittenLatch.resolve();
              yield* Effect.promise(() => releaseQueuedState);
            }
            return providers;
          }),
        });

        const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
        yield* Effect.promise(() => queuedStateWritten);
        blockQueuedState = false;

        yield* Fiber.interrupt(first);
        releaseQueuedStateLatch.resolve();

        const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
        assert.strictEqual(Exit.isSuccess(second), true);
        if (Exit.isSuccess(second)) {
          assert.strictEqual(second.value.providers[0]?.updateState?.status, "succeeded");
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NonWindowsPlatform,
            latestVersionHttpClient("0.0.0"),
            mockSpawnerLayer(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );

  it.effect("resolves npm to a .cmd shim and routes through the shell on win32", () => {
    const captured: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly shell: boolean | string | undefined;
    }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider);
      const runner = yield* makeTestRunner(registry);

      const result = yield* runner.updateProvider(CODEX_DRIVER);

      // On win32, resolveSpawnCommand resolves `npm` to the `.cmd` shim and
      // routes the spawn through cmd.exe (shell: true), escaping every arg.
      assert.strictEqual(captured.length, 1);
      const call = captured[0];
      assert.ok(call, "expected the spawner to be invoked once");
      // The resolved command is the escaped `.cmd` path. Asserting the precise
      // escaped string is brittle, so verify it carries the resolved shim and
      // that shell mode was used.
      assert.match(call.command, /npm\.cmd/i);
      assert.strictEqual(call.shell, true);
      // Args are escaped for cmd.exe shell mode (each quoted) but still carry
      // the original install command (`install -g @openai/codex@latest`) in order.
      assert.strictEqual(call.args.length, 3);
      assert.match(call.args[0] ?? "", /install/);
      assert.match(call.args[1] ?? "", /-g/);
      assert.match(call.args[2] ?? "", /@openai\/codex@latest/);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcessPlatform, "win32"),
          Layer.succeed(HostProcessEnvironment, {
            PATH: "C:\\fake\\npm",
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          }),
          Layer.succeed(SpawnExecutableResolution, (command) =>
            command === "npm" ? "C:\\fake\\npm\\npm.cmd" : undefined,
          ),
          latestVersionHttpClient("0.0.0"),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const childProcess = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options: { readonly shell?: boolean | string | undefined };
              };
              captured.push({
                command: childProcess.command,
                args: childProcess.args,
                shell: childProcess.options.shell,
              });
              return Effect.succeed(mockHandle({ stdout: "updated" }));
            }),
          ),
        ),
      ),
    );
  });
});

describe("providerMaintenanceRunner uninstall", () => {
  const NPM_UNINSTALL = ["uninstall", "-g", "--prefix", "/opt/tools", "@openai/codex"];
  const withPlan = (
    uninstall: ProviderMaintenanceCapabilities["uninstall"],
  ): ProviderMaintenanceCapabilities => ({ ...lifecycleFor(CODEX_DRIVER), uninstall });
  const commandPlan = withPlan({
    kind: "command",
    action: {
      command: `npm ${NPM_UNINSTALL.join(" ")}`,
      executable: "npm",
      args: NPM_UNINSTALL,
      lockKey: "npm-global",
    },
  });
  const uninstall = (
    updater: ProviderMaintenanceRunner.ProviderMaintenanceRunnerShape,
    instanceId = CODEX_INSTANCE_ID,
  ) => updater.updateProvider({ provider: CODEX_DRIVER, instanceId, action: "uninstall" });
  const lastState = (updateStatesRef: Ref.Ref<ReadonlyArray<ServerProviderUpdateState>>) =>
    Ref.get(updateStatesRef).pipe(Effect.map((states) => states.at(-1)));
  /** Everything the runner reaches outside itself, with the spawner the test's own. */
  const onHost = (spawner: ReturnType<typeof mockSpawnerLayer> = mockSpawnerLayer(() => ({}))) =>
    Effect.provide(Layer.mergeAll(spawner, NonWindowsPlatform, latestVersionHttpClient("1.0.0")));

  it.effect(
    "runs the owning package manager's uninstall and reports it once the CLI is gone",
    () => {
      const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
      let removed = false;
      return Effect.gen(function* () {
        const { registry, updateStatesRef } = yield* makeRegistry(baseProvider, () =>
          removed ? withPlan(null) : commandPlan,
        );
        const updater = yield* makeTestRunner(registry);
        const result = yield* uninstall(updater);

        assert.deepStrictEqual(calls, [{ command: "npm", args: NPM_UNINSTALL }]);
        assert.strictEqual(result.providers[0]?.uninstallState?.status, "succeeded");
        assert.strictEqual(
          (yield* lastState(updateStatesRef))?.message,
          "Provider uninstalled. Its sign-in and settings were kept.",
        );
      }).pipe(
        onHost(
          mockSpawnerLayer((command, args) => {
            calls.push({ command, args });
            removed = true;
            return { stdout: "removed 1 package" };
          }),
        ),
      );
    },
  );

  it.effect("says so when the CLI is still found afterwards, and where", () => {
    let ran = false;
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseProvider, () =>
        ran ? withPlan({ kind: "manual", path: "/Users/me/.local/bin/codex" }) : commandPlan,
      );
      const updater = yield* makeTestRunner(registry);
      yield* uninstall(updater);
      const state = yield* lastState(updateStatesRef);
      assert.isTrue(ran);
      assert.strictEqual(state?.status, "unchanged");
      assert.include(state?.message, "still finds the CLI at /Users/me/.local/bin/codex");
    }).pipe(
      onHost(
        mockSpawnerLayer(() => {
          ran = true;
          return {};
        }),
      ),
    );
  });

  it.effect("reports a failed uninstall command with its output", () =>
    Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseProvider, () => commandPlan);
      const updater = yield* makeTestRunner(registry);
      yield* uninstall(updater);
      const state = yield* lastState(updateStatesRef);
      assert.strictEqual(state?.status, "failed");
      assert.strictEqual(state?.message, "Uninstall command exited with code 1.");
      assert.include(state?.output, "EACCES");
    }).pipe(onHost(mockSpawnerLayer(() => ({ code: 1, stderr: "EACCES: permission denied" })))),
  );

  it.effect("refuses, and runs nothing, when it cannot tell how the CLI was installed", () => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      for (const [plan, expected] of [
        [withPlan({ kind: "manual", path: "/Users/me/tools/codex" }), "cannot tell how the CLI at"],
        [withPlan(null), "cannot find this provider's CLI"],
      ] as const) {
        const { registry, updateStatesRef } = yield* makeRegistry(baseProvider, () => plan);
        const updater = yield* makeTestRunner(registry);
        const error = yield* uninstall(updater).pipe(Effect.flip);
        assert.isTrue(isServerProviderUpdateError(error));
        assert.include(error.reason, expected);
        assert.deepStrictEqual(yield* Ref.get(updateStatesRef), []);
      }
      assert.deepStrictEqual(calls, []);
    }).pipe(
      onHost(
        mockSpawnerLayer((command) => {
          calls.push(command);
          return {};
        }),
      ),
    );
  });

  it.effect("refuses while a chat is working with any login of the provider, and names it", () => {
    const calls: string[] = [];
    const session = (status: string, providerInstanceId: string) => ({
      status,
      activeTurnId: status === "running" ? "turn-1" : null,
      providerInstanceId,
    });
    const chat = (title: string, overrides: Record<string, unknown>) => ({
      id: title,
      title,
      archivedAt: null,
      modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt" },
      session: null,
      ...overrides,
    });
    return Effect.gen(function* () {
      const second = ProviderInstanceId.make("codex_work");
      const { registry } = yield* makeRegistry(
        [baseProvider, { ...baseProvider, instanceId: second }],
        () => commandPlan,
      );
      const updater = yield* makeTestRunner(registry, [
        // Another login of the same provider shares the CLI.
        chat("Fix the login test", { session: session("running", second) }),
        chat("Idle chat", { session: session("ready", CODEX_INSTANCE_ID) }),
        chat("Other provider", { session: session("running", CURSOR_INSTANCE_ID) }),
        chat("Archived", {
          session: session("running", CODEX_INSTANCE_ID),
          archivedAt: "2026-01-02T00:00:00.000Z",
        }),
      ]);
      const error = yield* uninstall(updater).pipe(Effect.flip);
      assert.include(error.reason, 'A chat is working with this provider: "Fix the login test"');
      assert.deepStrictEqual(calls, []);

      // Not mid-turn, but not idle either: a queued turn, or an Agent-mode
      // chat between turns, is about to need the CLI.
      const queued = yield* makeTestRunner(registry, [
        chat("Queued follow-up", {
          session: session("ready", CODEX_INSTANCE_ID),
          pendingWork: { kind: "agent-continuation", state: "pending" },
        }),
      ]);
      assert.include((yield* uninstall(queued).pipe(Effect.flip)).reason, '"Queued follow-up"');
      assert.deepStrictEqual(calls, []);
    }).pipe(
      onHost(
        mockSpawnerLayer((command) => {
          calls.push(command);
          return {};
        }),
      ),
    );
  });

  it.effect("checks again once it holds the lock, in case a chat started while it waited", () => {
    const calls: string[] = [];
    let asked = 0;
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseProvider, () => commandPlan);
      const updater = yield* makeTestRunner(registry, () =>
        // Idle when the request arrives; working by the time its turn comes.
        asked++ === 0
          ? []
          : [
              {
                id: "late",
                title: "Started meanwhile",
                archivedAt: null,
                modelSelection: { instanceId: CODEX_INSTANCE_ID, model: "gpt" },
                session: { status: "running", activeTurnId: "turn-1" },
              },
            ],
      );
      yield* uninstall(updater);
      const state = yield* lastState(updateStatesRef);
      assert.strictEqual(state?.status, "failed");
      assert.include(state?.message, '"Started meanwhile"');
      assert.deepStrictEqual(calls, []);
    }).pipe(
      onHost(
        mockSpawnerLayer((command) => {
          calls.push(command);
          return {};
        }),
      ),
    );
  });

  it.effect("drops the other action's last message, which no longer describes the card", () => {
    let removed = false;
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(
        {
          ...baseProvider,
          installState: {
            status: "succeeded",
            startedAt: null,
            finishedAt: null,
            message: "Provider installed.",
            output: null,
          },
        },
        () => (removed ? withPlan(null) : commandPlan),
      );
      const updater = yield* makeTestRunner(registry);
      const result = yield* uninstall(updater);
      assert.isUndefined(result.providers[0]?.installState);
      assert.strictEqual(result.providers[0]?.uninstallState?.status, "succeeded");
    }).pipe(
      onHost(
        mockSpawnerLayer(() => {
          removed = true;
          return {};
        }),
      ),
    );
  });

  it.effect("removes a vendor installer's files and nothing beside them", () =>
    Effect.gen(function* () {
      const home = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-uninstall-")),
      );
      const standalone = NodePath.join(home, ".tool", "packages", "standalone");
      const binary = NodePath.join(standalone, "releases", "1.0.0", "bin", "tool");
      const launcher = NodePath.join(home, ".local", "bin", "tool");
      const signIn = NodePath.join(home, ".tool", "auth.json");
      NodeFS.mkdirSync(NodePath.dirname(binary), { recursive: true });
      NodeFS.mkdirSync(NodePath.dirname(launcher), { recursive: true });
      NodeFS.writeFileSync(binary, "#!/bin/sh\n");
      NodeFS.writeFileSync(signIn, "{}");
      NodeFS.symlinkSync(binary, launcher);

      let removed = false;
      const { registry, updateStatesRef } = yield* makeRegistry(baseProvider, () => {
        // Asked again after the removal: the launcher no longer resolves.
        if (removed || !NodeFS.existsSync(binary)) {
          removed = true;
          return withPlan(null);
        }
        return withPlan({
          kind: "files",
          lockKey: "standalone:tool",
          entries: [
            { path: launcher, type: "file" },
            { path: standalone, type: "directory" },
            // Named by the plan but not on this host: skipped, not an error.
            { path: `${binary}.bak`, type: "file" },
          ],
        });
      });
      const updater = yield* makeTestRunner(registry);
      yield* uninstall(updater);

      const state = yield* lastState(updateStatesRef);
      assert.strictEqual(state?.status, "succeeded");
      assert.strictEqual(state?.output, `Removed:\n${launcher}\n${standalone}`);
      assert.isFalse(NodeFS.existsSync(standalone));
      assert.isFalse(NodeFS.lstatSync(launcher, { throwIfNoEntry: false }) !== undefined);
      // The sign-in beside the installer's folder is untouched.
      assert.isTrue(NodeFS.existsSync(signIn));
      NodeFS.rmSync(home, { recursive: true, force: true });
    }).pipe(onHost()),
  );

  it.effect("removes nothing when what is on disk is not what the plan describes", () =>
    Effect.gen(function* () {
      const home = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-uninstall-")),
      );
      const data = NodePath.join(home, "a", "b", "data");
      const kept = NodePath.join(data, "keep.txt");
      const link = NodePath.join(home, "a", "b", "link");
      NodeFS.mkdirSync(data, { recursive: true });
      NodeFS.writeFileSync(kept, "keep");
      NodeFS.symlinkSync(data, link);

      for (const [entries, expected] of [
        // A folder where the plan expects a file.
        [[{ path: data, type: "file" }], "it is not a file"],
        // A link where the plan expects the installer's own folder.
        [[{ path: link, type: "directory" }], "not the folder the installer creates"],
        // Never anything this near the top of the disk.
        [[{ path: "/Users/me", type: "directory" }], "too close to the top of the disk"],
        [[{ path: `${data}/../../..`, type: "directory" }], "too close to the top of the disk"],
      ] as const) {
        const { registry, updateStatesRef } = yield* makeRegistry(baseProvider, () =>
          withPlan({ kind: "files", lockKey: "standalone:tool", entries: [...entries] }),
        );
        const updater = yield* makeTestRunner(registry);
        yield* uninstall(updater);
        const state = yield* lastState(updateStatesRef);
        assert.strictEqual(state?.status, "failed");
        assert.include(state?.message, expected);
        assert.isTrue(NodeFS.existsSync(kept));
      }
      NodeFS.rmSync(home, { recursive: true, force: true });
    }).pipe(onHost()),
  );
});

describe("providerMaintenanceRunner install auto-enable and detection watchdog", () => {
  const KIMI_DRIVER = ProviderDriverKind.make("kimi");
  const KIMI_INSTANCE_ID = ProviderInstanceId.make("kimi");

  const installLifecycleFor = (provider: ProviderDriverKind): ProviderMaintenanceCapabilities => ({
    ...lifecycleFor(provider),
    install: {
      command: "npm install -g opencode-ai@latest",
      executable: "npm",
      args: ["install", "-g", "opencode-ai@latest"],
      lockKey: "npm-global",
    },
  });

  const makeMockServerSettings = (
    initialSettings: ServerSettings,
    onPatch?: (next: ServerSettings, patch: ServerSettingsPatch) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      const settingsRef = yield* Ref.make(initialSettings);
      const patchesRef = yield* Ref.make<ReadonlyArray<ServerSettingsPatch>>([]);
      const service = ServerSettingsService.of({
        start: Effect.void,
        ready: Effect.void,
        getSettings: Ref.get(settingsRef),
        getProviderApiKey: () => Effect.succeed(null),
        createClaudeAccount: Effect.die(new Error("unused in this test")),
        updateSettings: (patch) =>
          Effect.gen(function* () {
            yield* Ref.update(patchesRef, (patches) => [...patches, patch]);
            const next = yield* Ref.updateAndGet(settingsRef, (current) =>
              applyServerSettingsPatch(current, patch),
            );
            if (onPatch) yield* onPatch(next, patch);
            return next;
          }),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.succeed(Stream.empty),
      });
      return { service, settingsRef, patchesRef };
    });

  const makeRunnerWithSettings = (
    registry: ProviderRegistryShape,
    serverSettings: typeof ServerSettingsService.Service,
  ) =>
    Effect.service(ProviderMaintenanceRunner.ProviderMaintenanceRunner).pipe(
      Effect.provide(
        ProviderMaintenanceRunner.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProviderRegistry, registry),
              Layer.succeed(ServerSettingsService, serverSettings),
              Layer.succeed(ProviderVersionCache, new Map()),
              Layer.mock(ProjectionSnapshotQuery)({
                getShellSnapshot: () =>
                  Effect.succeed({ threads: [] } as unknown as OrchestrationShellSnapshot),
              }),
              NodeFileSystem.layer,
            ),
          ),
        ),
      ),
    );

  const settle = Effect.gen(function* () {
    for (let tick = 0; tick < 30; tick += 1) yield* Effect.yieldNow;
  });

  it("builds minimal enable patches for legacy, explicit, and instance-only disabled providers", () => {
    const disabledLegacy: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providers: {
        ...DEFAULT_SERVER_SETTINGS.providers,
        opencode: { ...DEFAULT_SERVER_SETTINGS.providers.opencode, enabled: false },
      },
    };
    assert.deepStrictEqual(
      ProviderMaintenanceRunner.buildEnableProviderInstancePatch(
        disabledLegacy,
        OPENCODE_DRIVER,
        OPENCODE_INSTANCE_ID,
      ),
      { providers: { opencode: { enabled: true } } },
    );

    const enabledLegacy: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providers: {
        ...DEFAULT_SERVER_SETTINGS.providers,
        opencode: { ...DEFAULT_SERVER_SETTINGS.providers.opencode, enabled: true },
      },
    };
    assert.isNull(
      ProviderMaintenanceRunner.buildEnableProviderInstancePatch(
        enabledLegacy,
        OPENCODE_DRIVER,
        OPENCODE_INSTANCE_ID,
      ),
    );

    const disabledExplicit: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [OPENCODE_INSTANCE_ID]: {
          driver: OPENCODE_DRIVER,
          enabled: false,
          config: { enabled: false, binaryPath: "/custom/opencode" },
        },
      },
    };
    assert.deepStrictEqual(
      ProviderMaintenanceRunner.buildEnableProviderInstancePatch(
        disabledExplicit,
        OPENCODE_DRIVER,
        OPENCODE_INSTANCE_ID,
      ),
      {
        providerInstanceChanges: {
          [OPENCODE_INSTANCE_ID]: {
            driver: OPENCODE_DRIVER,
            enabled: true,
            config: { enabled: true, binaryPath: "/custom/opencode" },
          },
        },
      },
    );

    const disabledKimi: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providers: {
        ...DEFAULT_SERVER_SETTINGS.providers,
        kimi: { ...DEFAULT_SERVER_SETTINGS.providers.kimi, enabled: false },
      },
    };
    assert.deepStrictEqual(
      ProviderMaintenanceRunner.buildEnableProviderInstancePatch(
        disabledKimi,
        KIMI_DRIVER,
        KIMI_INSTANCE_ID,
      ),
      { providers: { kimi: { enabled: true } } },
    );

    const instanceOnlyDriver = ProviderDriverKind.make("custom-driver");
    const instanceOnlyId = ProviderInstanceId.make("custom-driver");
    assert.deepStrictEqual(
      ProviderMaintenanceRunner.buildEnableProviderInstancePatch(
        DEFAULT_SERVER_SETTINGS,
        instanceOnlyDriver,
        instanceOnlyId,
      ),
      {
        providerInstanceChanges: {
          [instanceOnlyId]: {
            driver: instanceOnlyDriver,
            enabled: true,
          },
        },
      },
    );
  });

  it.effect(
    "auto-enables a disabled provider after install succeeds so verification detects the CLI immediately",
    () => {
      let installedOnDisk = false;
      return Effect.gen(function* () {
        const changes = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
        const disabledOpenCode: ServerProvider = {
          ...baseOpenCodeProvider,
          enabled: false,
          installed: false,
          status: "disabled",
        };
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([disabledOpenCode]);
        const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderUpdateState>>([]);

        const { service: serverSettings, settingsRef } = yield* makeMockServerSettings(
          {
            ...DEFAULT_SERVER_SETTINGS,
            providers: {
              ...DEFAULT_SERVER_SETTINGS.providers,
              opencode: { ...DEFAULT_SERVER_SETTINGS.providers.opencode, enabled: false },
            },
          },
          (next) =>
            Effect.gen(function* () {
              const enabled = next.providers.opencode.enabled;
              const updated = yield* Ref.updateAndGet(providersRef, (list) =>
                list.map((entry) =>
                  entry.instanceId === OPENCODE_INSTANCE_ID
                    ? { ...entry, enabled, status: enabled ? "warning" : "disabled" }
                    : entry,
                ),
              );
              yield* PubSub.publish(changes, updated);
            }),
        );

        const registry: ProviderRegistryShape = {
          getProviders: Ref.get(providersRef),
          refresh: () => Ref.get(providersRef),
          refreshInstance: (instanceId) =>
            Ref.updateAndGet(providersRef, (list) =>
              list.map((entry) => {
                if (entry.instanceId !== instanceId) return entry;
                // Mirrors real OpenCodeProvider: only probes when enabled.
                if (!entry.enabled) return { ...entry, installed: false };
                return {
                  ...entry,
                  installed: installedOnDisk,
                  version: installedOnDisk ? "1.19.6" : null,
                  status: installedOnDisk ? "ready" : "error",
                };
              }),
            ),
          refreshStale: () => Ref.get(providersRef),
          consumeUsageReset: () => Effect.succeed("noCredit"),
          forgetPastAccount: () => Effect.void,
          importAccountHistory: () => Effect.void,
          applyUsageResetNotice: () => Effect.succeed([]),
          recordAccountUsage: () => Ref.get(providersRef),
          getProviderMaintenanceCapabilitiesForInstance: (_id, provider) =>
            Effect.succeed(installLifecycleFor(provider)),
          setProviderMaintenanceActionState: (input) =>
            Effect.gen(function* () {
              if (input.state) {
                yield* Ref.update(updateStatesRef, (states) => [...states, input.state!]);
              }
              return yield* Ref.updateAndGet(providersRef, (list) =>
                list.map((entry) =>
                  entry.instanceId === input.instanceId
                    ? { ...entry, ...(input.state ? { installState: input.state } : {}) }
                    : entry,
                ),
              );
            }),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: Effect.map(PubSub.subscribe(changes), (sub) =>
            Stream.fromSubscription(sub),
          ),
        };

        const updater = yield* makeRunnerWithSettings(registry, serverSettings);
        const result = yield* updater.updateProvider({
          provider: OPENCODE_DRIVER,
          instanceId: OPENCODE_INSTANCE_ID,
          action: "install",
        });

        assert.isTrue((yield* Ref.get(settingsRef)).providers.opencode.enabled);
        assert.isTrue(result.providers[0]?.enabled);
        assert.isTrue(result.providers[0]?.installed);
        assert.strictEqual(result.providers[0]?.installState?.status, "succeeded");
        assert.strictEqual(
          result.providers[0]?.installState?.message,
          "Provider installed and enabled.",
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NonWindowsPlatform,
            latestVersionHttpClient("1.19.6"),
            mockSpawnerLayer(() => {
              installedOnDisk = true;
              return { stdout: "installed opencode-ai@1.19.6" };
            }),
          ),
        ),
      );
    },
  );

  it.effect("does not auto-enable a disabled provider when the install command fails", () =>
    Effect.gen(function* () {
      const disabledOpenCode: ServerProvider = {
        ...baseOpenCodeProvider,
        enabled: false,
        installed: false,
        status: "disabled",
      };
      const { registry } = yield* makeRegistry(disabledOpenCode, installLifecycleFor);
      const { service: serverSettings, patchesRef } = yield* makeMockServerSettings({
        ...DEFAULT_SERVER_SETTINGS,
        providers: {
          ...DEFAULT_SERVER_SETTINGS.providers,
          opencode: { ...DEFAULT_SERVER_SETTINGS.providers.opencode, enabled: false },
        },
      });
      const updater = yield* makeRunnerWithSettings(registry, serverSettings);
      const result = yield* updater.updateProvider({
        provider: OPENCODE_DRIVER,
        instanceId: OPENCODE_INSTANCE_ID,
        action: "install",
      });

      assert.strictEqual(result.providers[0]?.installState?.status, "failed");
      assert.deepStrictEqual(yield* Ref.get(patchesRef), []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NonWindowsPlatform,
          latestVersionHttpClient("1.19.6"),
          mockSpawnerLayer(() => ({ stderr: "network error", code: 1 })),
        ),
      ),
    ),
  );

  it.effect(
    "runs a temporary detection watchdog after install and promotes status to succeeded once detected",
    () =>
      Effect.gen(function* () {
        let refreshCount = 0;
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          { ...baseOpenCodeProvider, installed: false, status: "error" },
        ]);
        const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderUpdateState>>([]);
        const registry: ProviderRegistryShape = {
          getProviders: Ref.get(providersRef),
          refresh: () => Ref.get(providersRef),
          refreshInstance: (instanceId) =>
            Effect.gen(function* () {
              refreshCount += 1;
              const detectedNow = refreshCount >= 3;
              return yield* Ref.updateAndGet(providersRef, (list) =>
                list.map((entry) =>
                  entry.instanceId === instanceId
                    ? {
                        ...entry,
                        installed: detectedNow,
                        version: detectedNow ? "1.19.6" : null,
                        status: detectedNow ? "ready" : "error",
                      }
                    : entry,
                ),
              );
            }),
          refreshStale: () => Ref.get(providersRef),
          consumeUsageReset: () => Effect.succeed("noCredit"),
          forgetPastAccount: () => Effect.void,
          importAccountHistory: () => Effect.void,
          applyUsageResetNotice: () => Effect.succeed([]),
          recordAccountUsage: () => Ref.get(providersRef),
          getProviderMaintenanceCapabilitiesForInstance: (_id, provider) =>
            Effect.succeed(installLifecycleFor(provider)),
          setProviderMaintenanceActionState: (input) =>
            Effect.gen(function* () {
              if (input.state) {
                yield* Ref.update(updateStatesRef, (states) => [...states, input.state!]);
              }
              return yield* Ref.updateAndGet(providersRef, (list) =>
                list.map((entry) =>
                  entry.instanceId === input.instanceId
                    ? { ...entry, ...(input.state ? { installState: input.state } : {}) }
                    : entry,
                ),
              );
            }),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.succeed(Stream.empty),
        };
        const { service: serverSettings } = yield* makeMockServerSettings(DEFAULT_SERVER_SETTINGS);
        const updater = yield* makeRunnerWithSettings(registry, serverSettings);

        const initial = yield* updater.updateProvider({
          provider: OPENCODE_DRIVER,
          instanceId: OPENCODE_INSTANCE_ID,
          action: "install",
        });
        assert.strictEqual(initial.providers[0]?.installState?.status, "unchanged");
        assert.include(initial.providers[0]?.installState?.message ?? "", "Checking automatically");

        // First watchdog tick (refreshCount becomes 2): still missing.
        yield* TestClock.adjust(ProviderMaintenanceRunner.INSTALL_DETECTION_WATCHDOG_INTERVAL);
        yield* settle;
        assert.strictEqual((yield* Ref.get(providersRef))[0]?.installState?.status, "unchanged");

        // Second watchdog tick (refreshCount becomes 3): CLI detected -> succeeded and watchdog stops.
        yield* TestClock.adjust(ProviderMaintenanceRunner.INSTALL_DETECTION_WATCHDOG_INTERVAL);
        yield* settle;
        const afterDetect = (yield* Ref.get(providersRef))[0];
        assert.isTrue(afterDetect?.installed);
        assert.strictEqual(afterDetect?.installState?.status, "succeeded");
        assert.strictEqual(afterDetect?.installState?.message, "Provider installed.");
        const countAfterDetect = refreshCount;

        // Advancing further proves the temporary watchdog stopped.
        yield* TestClock.adjust("30 seconds");
        yield* settle;
        assert.strictEqual(refreshCount, countAfterDetect);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NonWindowsPlatform,
            latestVersionHttpClient("1.19.6"),
            mockSpawnerLayer(() => ({ stdout: "installed" })),
          ),
        ),
      ),
  );

  it.effect(
    "stops the detection watchdog after its bounded attempts when the CLI never appears",
    () =>
      Effect.gen(function* () {
        let refreshCount = 0;
        const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
          { ...baseOpenCodeProvider, installed: false, status: "error" },
        ]);
        const registry: ProviderRegistryShape = {
          getProviders: Ref.get(providersRef),
          refresh: () => Ref.get(providersRef),
          refreshInstance: () =>
            Effect.sync(() => {
              refreshCount += 1;
            }).pipe(Effect.andThen(Ref.get(providersRef))),
          refreshStale: () => Ref.get(providersRef),
          consumeUsageReset: () => Effect.succeed("noCredit"),
          forgetPastAccount: () => Effect.void,
          importAccountHistory: () => Effect.void,
          applyUsageResetNotice: () => Effect.succeed([]),
          recordAccountUsage: () => Ref.get(providersRef),
          getProviderMaintenanceCapabilitiesForInstance: (_id, provider) =>
            Effect.succeed(installLifecycleFor(provider)),
          setProviderMaintenanceActionState: (input) =>
            Ref.updateAndGet(providersRef, (list) =>
              list.map((entry) =>
                entry.instanceId === input.instanceId
                  ? { ...entry, ...(input.state ? { installState: input.state } : {}) }
                  : entry,
              ),
            ),
          streamChanges: Stream.empty,
          subscribeChanges: Effect.succeed(Stream.empty),
        };
        const { service: serverSettings } = yield* makeMockServerSettings(DEFAULT_SERVER_SETTINGS);
        const updater = yield* makeRunnerWithSettings(registry, serverSettings);

        yield* updater.updateProvider({
          provider: OPENCODE_DRIVER,
          instanceId: OPENCODE_INSTANCE_ID,
          action: "install",
        });

        for (
          let i = 0;
          i < ProviderMaintenanceRunner.INSTALL_DETECTION_WATCHDOG_MAX_ATTEMPTS;
          i += 1
        ) {
          yield* TestClock.adjust(ProviderMaintenanceRunner.INSTALL_DETECTION_WATCHDOG_INTERVAL);
          yield* settle;
        }

        const settled = (yield* Ref.get(providersRef))[0];
        assert.strictEqual(settled?.installState?.status, "unchanged");
        assert.include(settled?.installState?.message ?? "", "still cannot find the CLI");
        const finalCount = refreshCount;

        yield* TestClock.adjust("60 seconds");
        yield* settle;
        assert.strictEqual(refreshCount, finalCount);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NonWindowsPlatform,
            latestVersionHttpClient("1.19.6"),
            mockSpawnerLayer(() => ({ stdout: "installed" })),
          ),
        ),
      ),
  );

  it.effect("interrupts active install-detection watchdogs when the runner scope closes", () =>
    Effect.gen(function* () {
      let refreshCount = 0;
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        { ...baseOpenCodeProvider, installed: false, status: "error" },
      ]);
      const registry: ProviderRegistryShape = {
        getProviders: Ref.get(providersRef),
        refresh: () => Ref.get(providersRef),
        refreshInstance: () =>
          Effect.sync(() => {
            refreshCount += 1;
          }).pipe(Effect.andThen(Ref.get(providersRef))),
        refreshStale: () => Ref.get(providersRef),
        consumeUsageReset: () => Effect.succeed("noCredit"),
        forgetPastAccount: () => Effect.void,
        importAccountHistory: () => Effect.void,
        applyUsageResetNotice: () => Effect.succeed([]),
        recordAccountUsage: () => Ref.get(providersRef),
        getProviderMaintenanceCapabilitiesForInstance: (_id, provider) =>
          Effect.succeed(installLifecycleFor(provider)),
        setProviderMaintenanceActionState: (input) =>
          Ref.updateAndGet(providersRef, (list) =>
            list.map((entry) =>
              entry.instanceId === input.instanceId
                ? { ...entry, ...(input.state ? { installState: input.state } : {}) }
                : entry,
            ),
          ),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.succeed(Stream.empty),
      };
      const { service: serverSettings } = yield* makeMockServerSettings(DEFAULT_SERVER_SETTINGS);

      const runnerScope = yield* Scope.make();
      const updater = yield* ProviderMaintenanceRunner.make().pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ProviderRegistry, registry),
            Layer.succeed(ServerSettingsService, serverSettings),
            Layer.succeed(ProviderVersionCache, new Map()),
            Layer.mock(ProjectionSnapshotQuery)({
              getShellSnapshot: () =>
                Effect.succeed({ threads: [] } as unknown as OrchestrationShellSnapshot),
            }),
            NodeFileSystem.layer,
          ),
        ),
        Scope.provide(runnerScope),
      );
      yield* updater.updateProvider({
        provider: OPENCODE_DRIVER,
        instanceId: OPENCODE_INSTANCE_ID,
        action: "install",
      });

      yield* TestClock.adjust(ProviderMaintenanceRunner.INSTALL_DETECTION_WATCHDOG_INTERVAL);
      yield* settle;
      const countBeforeClose = refreshCount;
      assert.isAbove(countBeforeClose, 1);

      yield* Scope.close(runnerScope, Exit.void);
      yield* TestClock.adjust("60 seconds");
      yield* settle;
      assert.strictEqual(refreshCount, countBeforeClose);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NonWindowsPlatform,
          latestVersionHttpClient("1.19.6"),
          mockSpawnerLayer(() => ({ stdout: "installed" })),
        ),
      ),
    ),
  );
});
