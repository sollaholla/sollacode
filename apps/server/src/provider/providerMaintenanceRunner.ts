import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import {
  ProviderDriverKind,
  ServerProviderUpdateError,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdatedPayload,
  type ServerProviderUpdateState,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { isThreadWorking } from "@t3tools/shared/threadWorking";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/unstable/http";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  ProviderRegistry,
  type ProviderMaintenanceActionKind,
} from "./Services/ProviderRegistry.ts";
import { makeProviderMaintenanceCommandCoordinator } from "./providerMaintenanceCommandCoordinator.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { enrichProviderSnapshotWithVersionAdvisory } from "./providerMaintenance.ts";
import type {
  ProviderInstalledEntry,
  ProviderMaintenanceCapabilities,
} from "./providerMaintenance.ts";
import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);

const UPDATE_TIMEOUT_MS = 5 * 60_000;
const UPDATE_OUTPUT_MAX_BYTES = 10_000;
/** How long to wait for a newly-enabled provider instance to reconcile in ProviderRegistry. */
const ENABLE_RECONCILE_TIMEOUT = Duration.seconds(5);
/** Temporary post-install detection watchdog cadence and bound (~60s total). */
export const INSTALL_DETECTION_WATCHDOG_INTERVAL = Duration.seconds(3);
export const INSTALL_DETECTION_WATCHDOG_MAX_ATTEMPTS = 20;

export interface ProviderMaintenanceCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface ProviderMaintenanceRunnerShape {
  readonly updateProvider: (
    target:
      | ProviderDriverKind
      | {
          readonly provider: ProviderDriverKind;
          readonly instanceId?: ProviderInstanceId | undefined;
          /**
           * Defaults to `update`. `install` runs the from-scratch command and
           * `uninstall` removes the CLI by the plan worked out from where it is.
           */
          readonly action?: ProviderMaintenanceActionKind | undefined;
        },
  ) => Effect.Effect<ServerProviderUpdatedPayload, ServerProviderUpdateError>;
}

export class ProviderMaintenanceRunner extends Context.Service<
  ProviderMaintenanceRunner,
  ProviderMaintenanceRunnerShape
>()("t3/provider/providerMaintenanceRunner") {}

class ProviderMaintenanceCommandError extends Data.TaggedError("ProviderMaintenanceCommandError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

interface VerifiedProviderRefresh {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly verifiedProviders: ReadonlyArray<ServerProvider>;
}

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const runProviderMaintenanceCommandWithSpawner = Effect.fn("ProviderMaintenanceRunner.runCommand")(
  function* (input: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly command: string;
    readonly args: ReadonlyArray<string>;
  }) {
    const collectCommandResult = Effect.fn("ProviderMaintenanceRunner.collectCommandResult")(
      function* () {
        // Resolve the executable for the host platform before spawning. On
        // Windows the update tools are batch shims (e.g. `npm` -> `npm.cmd`),
        // which a bare ChildProcess.spawn cannot launch (spawn npm ENOENT);
        // resolveSpawnCommand finds the real `.cmd` and routes it through the
        // shell. On Linux/macOS (incl. the WSL backend) this is a no-op.
        const env = scrubServerProcessEnv(process.env);
        const resolved = yield* resolveSpawnCommand(input.command, input.args, {
          env,
          extendEnv: false,
        });
        const child = yield* input.spawner
          .spawn(
            ChildProcess.make(resolved.command, resolved.args, {
              env,
              extendEnv: false,
              shell: resolved.shell,
            }),
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderMaintenanceCommandError({
                  message: `Failed to run update command ${input.command}: ${cause.message}`,
                  cause,
                }),
            ),
          );
        yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({
              stream: child.stdout,
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            collectUint8StreamText({
              stream: child.stderr,
              maxBytes: UPDATE_OUTPUT_MAX_BYTES,
            }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderMaintenanceCommandError({
                message: cause instanceof Error ? cause.message : "Update command failed to run.",
                cause,
              }),
          ),
        );

        return {
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: Number(exitCode),
          timedOut: false,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies ProviderMaintenanceCommandResult;
      },
    );

    return yield* collectCommandResult().pipe(
      Effect.scoped,
      Effect.timeoutOption(Duration.millis(UPDATE_TIMEOUT_MS)),
      Effect.map((result) =>
        Option.match(result, {
          onSome: (value) => value,
          onNone: () =>
            ({
              stdout: "",
              stderr: "",
              exitCode: null,
              timedOut: true,
              stdoutTruncated: false,
              stderrTruncated: false,
            }) satisfies ProviderMaintenanceCommandResult,
        }),
      ),
    );
  },
);

function trimNullable(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function truncateText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function commandOutput(result: ProviderMaintenanceCommandResult): string | null {
  const output = trimNullable([result.stderr, result.stdout].filter(Boolean).join("\n\n"));
  if (!output) {
    return null;
  }
  return truncateText(output, UPDATE_OUTPUT_MAX_BYTES);
}

function failureMessage(result: ProviderMaintenanceCommandResult): string {
  if (result.timedOut) {
    return "Update timed out.";
  }
  if (result.exitCode !== null && result.exitCode !== 0) {
    return `Update command exited with code ${result.exitCode}.`;
  }
  return "Update command failed.";
}

/** Chats named in a refusal before the rest are counted. */
const MAX_BUSY_CHATS_NAMED = 3;

/**
 * A path short enough to be someone's whole home or a system folder is never
 * removed, whatever a plan says: `/Users/me/x` has three segments.
 */
const MIN_REMOVABLE_PATH_SEGMENTS = 4;

function isOutdatedProvider(provider: ServerProvider | undefined): boolean {
  return provider?.versionAdvisory?.status === "behind_latest";
}

/**
 * Build the smallest settings patch that enables `instanceId` if it is
 * currently disabled. Returns null when the instance is already enabled.
 */
export function buildEnableProviderInstancePatch(
  settings: Pick<ServerSettings, "providers" | "providerInstances">,
  driver: ProviderDriverKind,
  instanceId: ProviderInstanceId,
): ServerSettingsPatch | null {
  const existingInstance = Object.hasOwn(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  if (existingInstance !== undefined) {
    const configEnabled =
      existingInstance.config !== undefined &&
      typeof existingInstance.config === "object" &&
      existingInstance.config !== null &&
      "enabled" in existingInstance.config
        ? (existingInstance.config as { readonly enabled?: unknown }).enabled
        : undefined;
    const isDisabled =
      existingInstance.enabled === false ||
      (existingInstance.enabled === undefined && configEnabled === false);
    if (!isDisabled) return null;
    const nextConfig =
      existingInstance.config !== undefined &&
      typeof existingInstance.config === "object" &&
      existingInstance.config !== null &&
      "enabled" in existingInstance.config
        ? { ...existingInstance.config, enabled: true }
        : existingInstance.config;
    const nextInstance: ProviderInstanceConfig = {
      ...existingInstance,
      enabled: true,
      ...(nextConfig !== undefined ? { config: nextConfig } : {}),
    };
    return {
      providerInstanceChanges: {
        [instanceId]: nextInstance,
      },
    };
  }

  if (instanceId === defaultInstanceIdForDriver(driver)) {
    const legacyKey = driver as keyof ServerSettings["providers"];
    const legacyConfig = settings.providers[legacyKey];
    if (legacyConfig !== undefined) {
      if (legacyConfig.enabled) return null;
      return {
        providers: {
          [legacyKey]: { enabled: true },
        },
      } as ServerSettingsPatch;
    }
  }

  // Instance-only drivers (such as Kimi) default to disabled until an explicit
  // instance entry exists.
  return {
    providerInstanceChanges: {
      [instanceId]: {
        driver,
        enabled: true,
      },
    },
  };
}

function makeUpdateState(input: {
  readonly status: ServerProviderUpdateState["status"];
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly message: string | null;
  readonly output?: string | null;
}): ServerProviderUpdateState {
  return {
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
    output: input.output ?? null,
  };
}

export const make = Effect.fn("ProviderMaintenanceRunner.make")(function* () {
  const providerRegistry = yield* ProviderRegistry;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const projections = yield* ProjectionSnapshotQuery;
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettingsService);
  const installWatchdogsRef = yield* Ref.make<ReadonlyMap<ProviderInstanceId, Fiber.Fiber<void>>>(
    new Map(),
  );
  yield* Effect.addFinalizer(() =>
    Ref.getAndSet(installWatchdogsRef, new Map()).pipe(
      Effect.flatMap((fibers) =>
        Effect.forEach(fibers.values(), Fiber.interrupt, {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    ),
  );
  const runMaintenanceCommand = (command: string, args: ReadonlyArray<string>) =>
    runProviderMaintenanceCommandWithSpawner({
      spawner,
      command,
      args,
    });
  const commandCoordinator = yield* makeProviderMaintenanceCommandCoordinator({
    makeAlreadyRunningError: () =>
      new ServerProviderUpdateError({
        provider: ProviderDriverKind.make("unknown"),
        reason: "An update is already running for this provider.",
      }),
  });

  const cancelInstallWatchdog = Effect.fn("ProviderMaintenanceRunner.cancelInstallWatchdog")(
    function* (instanceId: ProviderInstanceId) {
      const existing = yield* Ref.modify(installWatchdogsRef, (current) => {
        const fiber = current.get(instanceId) ?? null;
        if (fiber === null) return [null, current] as const;
        const next = new Map(current);
        next.delete(instanceId);
        return [fiber, next] as const;
      });
      if (existing !== null) {
        yield* Fiber.interrupt(existing);
      }
    },
  );

  const isInstanceEnabledIn = (
    providers: ReadonlyArray<ServerProvider>,
    provider: ProviderDriverKind,
    instanceId: ProviderInstanceId,
  ) =>
    providers.some(
      (candidate) =>
        candidate.driver === provider && candidate.instanceId === instanceId && candidate.enabled,
    );

  /**
   * Enable a disabled provider instance after a successful install so it is
   * ready to probe and use without making the person toggle it on by hand.
   * Subscribes to registry changes before writing settings so reconciliation
   * completes before the verification probe runs.
   */
  const enableProviderInstanceIfDisabled = Effect.fn(
    "ProviderMaintenanceRunner.enableProviderInstanceIfDisabled",
  )(function* (provider: ProviderDriverKind, instanceId: ProviderInstanceId) {
    if (Option.isNone(serverSettingsOption)) return false;
    const serverSettings = serverSettingsOption.value;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const currentSettings = yield* serverSettings.getSettings;
        const patch = buildEnableProviderInstancePatch(currentSettings, provider, instanceId);
        if (patch === null) return false;

        const changes = yield* providerRegistry.subscribeChanges;
        yield* serverSettings.updateSettings(patch);
        const currentProviders = yield* providerRegistry.getProviders;
        if (isInstanceEnabledIn(currentProviders, provider, instanceId)) {
          return true;
        }
        yield* changes.pipe(
          Stream.filter((providers) => isInstanceEnabledIn(providers, provider, instanceId)),
          Stream.runHead,
          Effect.timeoutOption(ENABLE_RECONCILE_TIMEOUT),
        );
        return true;
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not auto-enable provider after install", {
          provider,
          instanceId,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(false)),
      ),
    );
  });

  const verifyRefreshedProvider = (
    provider: ProviderDriverKind,
    maintenanceCapabilities: ProviderMaintenanceCapabilities,
    instanceId: ProviderInstanceId,
  ): Effect.Effect<VerifiedProviderRefresh> =>
    providerRegistry.getProviders.pipe(
      Effect.map((providers) => {
        const instanceIds: Array<ProviderInstanceId> = [];
        for (const candidate of providers) {
          if (candidate.driver === provider && candidate.instanceId === instanceId) {
            instanceIds.push(candidate.instanceId);
          }
        }
        return instanceIds;
      }),
      Effect.flatMap((instanceIds) =>
        instanceIds.length === 0
          ? providerRegistry.refreshInstance(instanceId)
          : Effect.forEach(
              instanceIds,
              (instanceId) => providerRegistry.refreshInstance(instanceId),
              {
                concurrency: "unbounded",
                discard: true,
              },
            ).pipe(Effect.andThen(providerRegistry.getProviders)),
      ),
      Effect.flatMap((providers) => {
        const refreshedProviders = providers.filter(
          (candidate) => candidate.driver === provider && candidate.instanceId === instanceId,
        );
        if (refreshedProviders.length === 0) {
          return Effect.succeed<VerifiedProviderRefresh>({
            providers,
            verifiedProviders: [],
          });
        }
        return Effect.forEach(
          refreshedProviders,
          (refreshedProvider) =>
            enrichProviderSnapshotWithVersionAdvisory(
              refreshedProvider,
              maintenanceCapabilities,
            ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
          {
            concurrency: "unbounded",
          },
        ).pipe(
          Effect.map(
            (verifiedProviders): VerifiedProviderRefresh => ({
              providers,
              verifiedProviders,
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Provider post-update version verification failed", {
              provider,
              cause: Cause.pretty(cause),
            }).pipe(
              Effect.as<VerifiedProviderRefresh>({
                providers,
                verifiedProviders: refreshedProviders,
              }),
            ),
          ),
        );
      }),
    );

  /**
   * Chats working on any login of this provider: a turn in flight, one queued
   * or waiting to retry, an Agent-mode chat between turns, background tasks
   * still running. They share the one CLI, so taking it away would fail them.
   */
  const chatsWorkingWith = Effect.fn("ProviderMaintenanceRunner.chatsWorkingWith")(function* (
    provider: ProviderDriverKind,
  ) {
    const instanceIds = new Set<string>(
      (yield* providerRegistry.getProviders)
        .filter((candidate) => candidate.driver === provider)
        .map((candidate) => candidate.instanceId),
    );
    const shell = yield* projections.getShellSnapshot();
    const nowMs = yield* Clock.currentTimeMillis;
    return shell.threads.filter(
      (thread) =>
        thread.archivedAt === null &&
        isThreadWorking(thread, nowMs) &&
        instanceIds.has(thread.session?.providerInstanceId ?? thread.modelSelection.instanceId),
    );
  });

  /**
   * Remove what a vendor's installer left. Each entry is checked against what
   * is really there first: a plan that says "file" never removes a folder,
   * one that says "directory" never follows a link to somewhere else, and
   * nothing near the top of the disk is removed at all. Missing entries are
   * skipped, so a half-finished removal can be run again.
   */
  const removeInstalledEntries = Effect.fn("ProviderMaintenanceRunner.removeInstalledEntries")(
    function* (entries: ReadonlyArray<ProviderInstalledEntry>) {
      const removed: string[] = [];
      for (const entry of entries) {
        const segments = entry.path.split(/[\\/]+/).filter((segment) => segment.length > 0);
        if (segments.length < MIN_REMOVABLE_PATH_SEGMENTS || segments.includes("..")) {
          return yield* new ProviderMaintenanceCommandError({
            message: `Refusing to remove ${entry.path}: it is too close to the top of the disk.`,
          });
        }
        const isLink = yield* fileSystem.readLink(entry.path).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        const info = isLink
          ? null
          : yield* fileSystem.stat(entry.path).pipe(Effect.orElseSucceed(() => null));
        if (!isLink && info === null) continue;
        if (entry.type === "directory") {
          if (isLink || info?.type !== "Directory") {
            return yield* new ProviderMaintenanceCommandError({
              message: `Refusing to remove ${entry.path}: it is not the folder the installer creates.`,
            });
          }
          yield* fileSystem.remove(entry.path, { recursive: true });
        } else {
          if (!isLink && info?.type !== "File") {
            return yield* new ProviderMaintenanceCommandError({
              message: `Refusing to remove ${entry.path}: it is not a file.`,
            });
          }
          // A link is removed itself; what it points at is its own entry.
          yield* fileSystem.remove(entry.path);
        }
        removed.push(entry.path);
      }
      return removed;
    },
    Effect.mapError((cause) =>
      cause instanceof ProviderMaintenanceCommandError
        ? cause
        : new ProviderMaintenanceCommandError({
            message: `Could not remove the provider's files: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
    ),
  );

  const startInstallDetectionWatchdog = Effect.fn(
    "ProviderMaintenanceRunner.startInstallDetectionWatchdog",
  )(function* (input: {
    readonly provider: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
    readonly startedAt: string;
    readonly output: string | null;
    readonly enabledByInstall: boolean;
  }) {
    yield* cancelInstallWatchdog(input.instanceId);
    const watchdogEffect = Effect.gen(function* () {
      let enabledByInstall = input.enabledByInstall;
      for (let attempt = 0; attempt < INSTALL_DETECTION_WATCHDOG_MAX_ATTEMPTS; attempt += 1) {
        yield* Effect.sleep(INSTALL_DETECTION_WATCHDOG_INTERVAL);
        if (!enabledByInstall) {
          enabledByInstall = yield* enableProviderInstanceIfDisabled(
            input.provider,
            input.instanceId,
          );
        }
        const freshCapabilities = yield* providerRegistry
          .getProviderMaintenanceCapabilitiesForInstance(input.instanceId, input.provider)
          .pipe(Effect.orElseSucceed(() => null));
        if (freshCapabilities === null) continue;
        const refreshed = yield* verifyRefreshedProvider(
          input.provider,
          freshCapabilities,
          input.instanceId,
        ).pipe(Effect.orElseSucceed(() => null));
        const detected =
          refreshed !== null &&
          refreshed.verifiedProviders.length > 0 &&
          refreshed.verifiedProviders.every((verifiedProvider) => verifiedProvider.installed);
        if (detected) {
          yield* providerRegistry.setProviderMaintenanceActionState({
            instanceId: input.instanceId,
            action: "install",
            state: makeUpdateState({
              status: "succeeded",
              startedAt: input.startedAt,
              finishedAt: yield* nowIso,
              message: enabledByInstall ? "Provider installed and enabled." : "Provider installed.",
              output: input.output,
            }),
          });
          return;
        }
      }
      yield* providerRegistry.setProviderMaintenanceActionState({
        instanceId: input.instanceId,
        action: "install",
        state: makeUpdateState({
          status: "unchanged",
          startedAt: input.startedAt,
          finishedAt: yield* nowIso,
          message:
            "Install command completed, but Solla Code still cannot find the CLI. It may need a new PATH entry or a restart.",
          output: input.output,
        }),
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Provider install detection watchdog failed", {
          provider: input.provider,
          instanceId: input.instanceId,
          cause: Cause.pretty(cause),
        }),
      ),
    );
    const fiberRef = yield* Ref.make<Fiber.Fiber<void> | null>(null);
    const fiber = yield* watchdogEffect.pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const self = yield* Ref.get(fiberRef);
          yield* Ref.update(installWatchdogsRef, (current) => {
            if (self !== null && current.get(input.instanceId) !== self) {
              return current;
            }
            const next = new Map(current);
            next.delete(input.instanceId);
            return next;
          });
        }),
      ),
      Effect.forkDetach,
    );
    yield* Ref.set(fiberRef, fiber);
    yield* Ref.update(installWatchdogsRef, (current) =>
      new Map(current).set(input.instanceId, fiber),
    );
  });

  const uninstallProvider = Effect.fn("ProviderMaintenanceRunner.uninstallProvider")(function* (
    provider: ProviderDriverKind,
    instanceId: ProviderInstanceId,
  ) {
    yield* cancelInstallWatchdog(instanceId);
    const refuse = (reason: string) => new ServerProviderUpdateError({ provider, reason });
    // Work the plan out again from where the CLI is now, not from what a
    // client was shown some time ago.
    yield* providerRegistry.refreshInstance(instanceId);
    const capabilities = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      provider,
    );
    const plan = capabilities.uninstall;
    if (plan === null) {
      return yield* refuse(
        "Solla Code cannot find this provider's CLI, so there is nothing to uninstall.",
      );
    }
    if (plan.kind === "manual") {
      return yield* refuse(
        `Solla Code cannot tell how the CLI at ${plan.path} was installed, so it will not remove it. Remove it the way it was installed.`,
      );
    }
    /** Why the uninstall cannot go ahead right now, or null when no chat is in the way. */
    const inUse = chatsWorkingWith(provider).pipe(
      Effect.map((busy) => {
        if (busy.length === 0) return null;
        const named = busy
          .slice(0, MAX_BUSY_CHATS_NAMED)
          .map((thread) => `"${thread.title}"`)
          .join(", ");
        const more = busy.length - Math.min(busy.length, MAX_BUSY_CHATS_NAMED);
        return `${busy.length === 1 ? "A chat is" : `${busy.length} chats are`} working with this provider: ${named}${more > 0 ? ` and ${more} more` : ""}. Stop ${busy.length === 1 ? "it" : "them"} or wait, then try again.`;
      }),
      Effect.orElseSucceed(
        (): string | null => "Solla Code could not check which chats are using this provider.",
      ),
    );
    const inUseNow = yield* inUse;
    if (inUseNow !== null) return yield* refuse(inUseNow);

    const setState = (state: ServerProviderUpdateState | null) =>
      providerRegistry.setProviderMaintenanceActionState({
        instanceId,
        action: "uninstall",
        state,
      });
    const startedAtRef = yield* Ref.make<string | null>(null);
    const failed = Effect.fn("ProviderMaintenanceRunner.uninstallFailed")(function* (
      message: string,
      output: string | null = null,
    ) {
      const providers = yield* setState(
        makeUpdateState({
          status: "failed",
          startedAt: yield* Ref.get(startedAtRef),
          finishedAt: yield* nowIso,
          message,
          output,
        }),
      );
      return { providers };
    });

    const run = Effect.gen(function* () {
      const startedAt = yield* nowIso;
      yield* Ref.set(startedAtRef, startedAt);
      // The lock may have been waited for behind another provider's command:
      // a chat can have started in the meantime.
      const inUseAfterWaiting = yield* inUse;
      if (inUseAfterWaiting !== null) return yield* failed(inUseAfterWaiting);
      // "Provider installed" no longer describes this card.
      yield* providerRegistry.setProviderMaintenanceActionState({
        instanceId,
        action: "install",
        state: null,
      });
      yield* setState(
        makeUpdateState({
          status: "running",
          startedAt,
          finishedAt: null,
          message: "Uninstalling provider.",
        }),
      );
      let output: string | null = null;
      if (plan.kind === "command") {
        const result = yield* runMaintenanceCommand(plan.action.executable, plan.action.args);
        output = commandOutput(result);
        if (result.timedOut || result.exitCode !== 0) {
          return yield* failed(
            result.timedOut
              ? "Uninstall timed out."
              : `Uninstall command exited with code ${result.exitCode}.`,
            output,
          );
        }
      } else {
        const removed = yield* removeInstalledEntries(plan.entries);
        output = removed.length > 0 ? `Removed:\n${removed.join("\n")}` : null;
      }

      // Every login of this provider shares the CLI: look again at each, so
      // none goes on showing it as installed.
      const siblings = (yield* providerRegistry.getProviders)
        .filter((candidate) => candidate.driver === provider)
        .map((candidate) => candidate.instanceId);
      yield* Effect.forEach(
        new Set([instanceId, ...siblings]),
        (id) => providerRegistry.refreshInstance(id),
        { concurrency: "unbounded", discard: true },
      );
      const after = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
        instanceId,
        provider,
      );
      const stillAt =
        after.uninstall === null
          ? null
          : after.uninstall.kind === "manual"
            ? after.uninstall.path
            : after.uninstall.kind === "files"
              ? (after.uninstall.entries.at(-1)?.path ?? "another location")
              : "another location";
      const providers = yield* setState(
        makeUpdateState({
          status: stillAt === null ? "succeeded" : "unchanged",
          startedAt,
          finishedAt: yield* nowIso,
          message:
            stillAt === null
              ? "Provider uninstalled. Its sign-in and settings were kept."
              : `The uninstall finished, but Solla Code still finds the CLI at ${stillAt}. There may be a second copy.`,
          output,
        }),
      );
      return { providers };
    }).pipe(
      Effect.catchCause((cause) => {
        const failure = Cause.squash(cause);
        return failed(failure instanceof Error ? failure.message : "Uninstall failed.");
      }),
    );

    return yield* commandCoordinator.withCommandLock({
      targetKey: `instance:${instanceId}`,
      lockKey: plan.kind === "command" ? plan.action.lockKey : plan.lockKey,
      onQueued: setState(
        makeUpdateState({
          status: "queued",
          startedAt: null,
          finishedAt: null,
          message: "Waiting for another provider command to finish.",
        }),
      ).pipe(Effect.asVoid),
      onInterrupted: failed(
        "Uninstall interrupted. Check whether the provider is still installed.",
      ).pipe(Effect.asVoid),
      run,
    });
  });

  const updateProvider: ProviderMaintenanceRunnerShape["updateProvider"] = Effect.fn(
    "ProviderMaintenanceRunner.updateProvider",
  )(function* (target) {
    const provider = typeof target === "string" ? target : target.provider;
    const instanceId =
      typeof target === "string"
        ? defaultInstanceIdForDriver(provider)
        : (target.instanceId ?? defaultInstanceIdForDriver(provider));
    const action: ProviderMaintenanceActionKind =
      typeof target === "string" ? "update" : (target.action ?? "update");
    if (action === "uninstall") {
      return yield* uninstallProvider(provider, instanceId).pipe(
        Effect.mapError((error) =>
          isServerProviderUpdateError(error)
            ? new ServerProviderUpdateError({ provider, reason: error.reason })
            : error,
        ),
      );
    }
    const isInstall = action === "install";
    const targetKey = `instance:${instanceId}`;
    const capabilities = yield* providerRegistry.getProviderMaintenanceCapabilitiesForInstance(
      instanceId,
      provider,
    );
    const update = isInstall ? capabilities.install : capabilities.update;
    if (!update) {
      return yield* new ServerProviderUpdateError({
        provider,
        reason: isInstall
          ? "This provider does not support one-click installs."
          : "This provider does not support one-click updates.",
      });
    }

    const setUpdateState = (state: ServerProviderUpdateState | null) =>
      providerRegistry.setProviderMaintenanceActionState({
        instanceId,
        action,
        state,
      });
    const startedAtRef = yield* Ref.make<string | null>(null);
    const recordInterruptedUpdate = Effect.gen(function* () {
      const startedAt = yield* Ref.get(startedAtRef);
      yield* setUpdateState(
        makeUpdateState({
          status: "failed",
          startedAt,
          finishedAt: yield* nowIso,
          message: isInstall ? "Install interrupted. Try again." : "Update interrupted. Try again.",
          output: null,
        }),
      );
    });
    const setQueuedState = setUpdateState(
      makeUpdateState({
        status: "queued",
        startedAt: null,
        finishedAt: null,
        message: isInstall
          ? "Waiting for another provider install to finish."
          : "Waiting for another provider update to finish.",
      }),
    ).pipe(Effect.asVoid);

    const runProviderUpdate = Effect.fn("ProviderMaintenanceRunner.runProviderUpdate")(
      function* () {
        const finish = (state: ServerProviderUpdateState) =>
          setUpdateState(state).pipe(Effect.map((providers) => ({ providers })));

        const runCommandAndVerify = Effect.fn("ProviderMaintenanceRunner.runCommandAndVerify")(
          function* () {
            yield* cancelInstallWatchdog(instanceId);
            const startedAt = yield* nowIso;
            yield* Ref.set(startedAtRef, startedAt);
            if (isInstall) {
              // "Provider uninstalled" no longer describes this card.
              yield* providerRegistry.setProviderMaintenanceActionState({
                instanceId,
                action: "uninstall",
                state: null,
              });
            }
            yield* setUpdateState(
              makeUpdateState({
                status: "running",
                startedAt,
                finishedAt: null,
                message: isInstall ? "Installing provider." : "Updating provider.",
              }),
            );

            const result = yield* runMaintenanceCommand(update.executable, update.args);
            const finishedAt = yield* nowIso;
            if (result.timedOut || result.exitCode !== 0) {
              return yield* finish(
                makeUpdateState({
                  status: "failed",
                  startedAt,
                  finishedAt,
                  message: failureMessage(result),
                  output: commandOutput(result),
                }),
              );
            }

            // Disabled providers intentionally skip CLI probes, so auto-enable
            // right after a successful install before verifying the CLI.
            const enabledByInstall = isInstall
              ? yield* enableProviderInstanceIfDisabled(provider, instanceId)
              : false;
            const verificationCapabilities = isInstall
              ? yield* providerRegistry
                  .getProviderMaintenanceCapabilitiesForInstance(instanceId, provider)
                  .pipe(Effect.orElseSucceed(() => capabilities))
              : capabilities;
            const { verifiedProviders } = yield* verifyRefreshedProvider(
              provider,
              verificationCapabilities,
              instanceId,
            );
            const couldNotVerify = verifiedProviders.length === 0;
            if (isInstall) {
              // An install is only real once the refreshed probe finds the CLI.
              const stillMissing =
                couldNotVerify ||
                verifiedProviders.some((verifiedProvider) => !verifiedProvider.installed);
              const output = commandOutput(result);
              if (stillMissing) {
                yield* startInstallDetectionWatchdog({
                  provider,
                  instanceId,
                  startedAt,
                  output,
                  enabledByInstall,
                });
                return yield* finish(
                  makeUpdateState({
                    status: "unchanged",
                    startedAt,
                    finishedAt,
                    message: couldNotVerify
                      ? "Install command completed, but Solla Code hasn't verified the provider yet. Checking automatically…"
                      : "Install command completed, but Solla Code hasn't detected the CLI yet. Checking automatically…",
                    output,
                  }),
                );
              }
              return yield* finish(
                makeUpdateState({
                  status: "succeeded",
                  startedAt,
                  finishedAt,
                  message: enabledByInstall
                    ? "Provider installed and enabled."
                    : "Provider installed.",
                  output,
                }),
              );
            }
            const stillOutdated =
              couldNotVerify ||
              verifiedProviders.some((verifiedProvider) => isOutdatedProvider(verifiedProvider));
            return yield* finish(
              makeUpdateState({
                status: stillOutdated ? "unchanged" : "succeeded",
                startedAt,
                finishedAt,
                message: couldNotVerify
                  ? "Update command completed, but Solla Code could not verify the provider version."
                  : stillOutdated
                    ? "Update command completed, but Solla Code still detects an outdated provider version."
                    : "Provider updated.",
                output: commandOutput(result),
              }),
            );
          },
        );

        const recordFailedUpdate = Effect.fn("ProviderMaintenanceRunner.recordFailedUpdate")(
          function* (cause: Cause.Cause<unknown>) {
            const failure = Cause.squash(cause);
            const startedAt = yield* Ref.get(startedAtRef);
            return yield* finish(
              makeUpdateState({
                status: "failed",
                startedAt,
                finishedAt: yield* nowIso,
                message:
                  failure instanceof Error
                    ? failure.message
                    : isInstall
                      ? "Install command failed."
                      : "Update command failed.",
                output: null,
              }),
            );
          },
        );

        return yield* runCommandAndVerify().pipe(Effect.catchCause(recordFailedUpdate));
      },
    );

    return yield* commandCoordinator
      .withCommandLock({
        targetKey,
        lockKey: update.lockKey,
        onQueued: setQueuedState,
        onInterrupted: recordInterruptedUpdate,
        run: runProviderUpdate(),
      })
      .pipe(
        Effect.mapError((error) =>
          isServerProviderUpdateError(error)
            ? new ServerProviderUpdateError({
                provider,
                reason: error.reason,
              })
            : error,
        ),
      );
  });

  return ProviderMaintenanceRunner.of({
    updateProvider,
  });
});

export const layer = Layer.effect(ProviderMaintenanceRunner, make());
