import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import { lowerSpawnedJob } from "../../../process/processPriority.ts";
import { noteSpawnedChatProcess } from "../../chatProcessRoots.ts";
import { ownedCommand } from "../../../vibe/processHost.ts";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import { SOLLA_SCRATCH_DIR_ENV, SOLLA_THREAD_ENV } from "../../sollaThreadTag.ts";
import type { AcpSessionRuntimeOptions } from "./types.ts";

interface ProcessTableEntry {
  readonly pid: number;
  readonly parentPid: number;
  readonly processGroupId: number;
}

/**
 * Finds process groups descended from the ACP host but detached from its own
 * group. Grok deliberately starts tool shells in separate groups; killing
 * only the `grok agent stdio` group otherwise leaves those tools orphaned.
 */
export function descendantProcessGroupsFromPs(
  rootPid: number,
  protectedPid: number,
  psOutput: string,
): ReadonlyArray<number> {
  const entries = psOutput
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number))
    .flatMap(([pid, parentPid, processGroupId]) =>
      Number.isSafeInteger(pid) &&
      Number.isSafeInteger(parentPid) &&
      Number.isSafeInteger(processGroupId)
        ? [{ pid: pid!, parentPid: parentPid!, processGroupId: processGroupId! }]
        : [],
    ) satisfies ReadonlyArray<ProcessTableEntry>;
  const descendantPids = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of entries) {
      if (!descendantPids.has(entry.parentPid) || descendantPids.has(entry.pid)) continue;
      descendantPids.add(entry.pid);
      changed = true;
    }
  }
  const protectedGroupId = entries.find((entry) => entry.pid === protectedPid)?.processGroupId;
  return Array.from(
    new Set(
      entries
        .filter((entry) => entry.pid !== rootPid && descendantPids.has(entry.pid))
        .map((entry) => entry.processGroupId)
        .filter(
          (processGroupId) =>
            processGroupId > 0 && processGroupId !== rootPid && processGroupId !== protectedGroupId,
        ),
    ),
  );
}

export function spawnAcpChildProcess(deps: {
  readonly options: AcpSessionRuntimeOptions;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly runtimeScope: Scope.Scope;
}) {
  const { options, spawner, runtimeScope } = deps;
  return Effect.gen(function* () {
    // Start from a scrubbed server environment so internal host tokens and
    // loader flags never leak into coding-agent subprocesses, then overlay the
    // caller's session env and thread attribution tag.
    const spawnEnv: NodeJS.ProcessEnv = {
      ...scrubServerProcessEnv(process.env),
      ...options.spawn.env,
      ...(options.sollaThreadId ? { [SOLLA_THREAD_ENV]: options.sollaThreadId } : {}),
      ...(options.sollaScratchDir ? { [SOLLA_SCRATCH_DIR_ENV]: options.sollaScratchDir } : {}),
    };
    const resolvedLaunch = yield* resolveSpawnCommand(options.spawn.command, options.spawn.args, {
      env: spawnEnv,
      extendEnv: false,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpSpawnError({
            command: options.spawn.command,
            cause,
          }),
      ),
    );
    const spawnCommand = ownedCommand(resolvedLaunch, spawnEnv);
    return yield* spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          ...(options.spawn.cwd ? { cwd: options.spawn.cwd } : {}),
          env: spawnEnv,
          extendEnv: false,
          ...(options.spawn.forceKillAfter !== undefined
            ? { forceKillAfter: options.spawn.forceKillAfter }
            : {}),
          shell: spawnCommand.shell,
        }),
      )
      .pipe(
        Effect.tap(lowerSpawnedJob(spawnCommand)),
        Effect.tap(noteSpawnedChatProcess(options.sollaThreadId)),
        Effect.provideService(Scope.Scope, runtimeScope),
        Effect.mapError(
          (cause) =>
            new EffectAcpErrors.AcpSpawnError({
              command: options.spawn.command,
              cause,
            }),
        ),
      );
  });
}

export function makeProcessShutdown(deps: {
  readonly options: AcpSessionRuntimeOptions;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly child: ChildProcessSpawner.ChildProcessHandle;
}) {
  const { options, spawner, child } = deps;
  return Effect.gen(function* () {
    const hostPlatform = yield* HostProcessPlatform;
    const discoveredDescendantProcessGroups =
      hostPlatform === "win32"
        ? Effect.succeed<ReadonlyArray<number>>([])
        : spawner
            .string(
              ChildProcess.make("ps", ["-axo", "pid=,ppid=,pgid="], {
                stdout: "pipe",
                stderr: "ignore",
              }),
            )
            .pipe(
              Effect.map((output) =>
                descendantProcessGroupsFromPs(Number(child.pid), globalThis.process.pid, output),
              ),
              Effect.timeout("500 millis"),
              // Process enumeration is defense in depth. The normal process
              // group teardown still runs if `ps` is unavailable or wedged.
              Effect.orElseSucceed(() => []),
            );
    const knownDetachedProcessGroupsRef = yield* Ref.make<ReadonlyArray<number>>([]);
    const captureDescendantProcessGroups = discoveredDescendantProcessGroups.pipe(
      Effect.flatMap((discovered) =>
        Ref.update(knownDetachedProcessGroupsRef, (known) =>
          Array.from(new Set([...known, ...discovered])),
        ),
      ),
    );
    const signalProcessGroups = (processGroupIds: ReadonlyArray<number>, signal: NodeJS.Signals) =>
      Effect.forEach(
        processGroupIds,
        (processGroupId) =>
          Effect.try(() => globalThis.process.kill(-processGroupId, signal)).pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      );
    const shutdown = Effect.gen(function* () {
      // Capture once more, but retain snapshots taken before cancel/close: a
      // provider can exit during the cooperative request and reparent its tool
      // shells, at which point a fresh descendant walk can no longer see them.
      yield* captureDescendantProcessGroups;
      const detachedGroups = yield* Ref.get(knownDetachedProcessGroupsRef);
      yield* signalProcessGroups(detachedGroups, "SIGTERM");
      if (detachedGroups.length > 0) {
        // Escalate while the captured PGIDs are still fresh. Waiting through
        // the host's multi-second force-kill bound first creates an avoidable
        // window in which the OS could recycle a departed numeric PGID for an
        // unrelated process group.
        yield* Effect.sleep("100 millis");
        yield* signalProcessGroups(detachedGroups, "SIGKILL");
      }
      yield* child
        .kill({
          forceKillAfter: options.spawn.forceKillAfter ?? "2 seconds",
        })
        .pipe(Effect.ignore);
    });

    return {
      captureDescendantProcessGroups,
      shutdown,
    };
  });
}
