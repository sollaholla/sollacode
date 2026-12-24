// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Priority classes are set through the host's own process API, also from synchronous spawn hooks.
import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { windowsJobHost } from "../vibe/processHost.ts";
import { powershell } from "../vibe/windowsJobs.ts";

/**
 * A server that shares a priority with the agents, builds and tests it starts
 * can be starved by them: pages load slowly, timers fire late and its own
 * checks time out. Its jobs therefore run below normal. On Windows the server
 * also runs above normal; other systems allow that only to an administrator.
 */
export interface PriorityHost {
  readonly windows: boolean;
  /** `pid` 0 is this process. Throws when the system refuses. */
  readonly setPriority: (pid: number, priority: number) => void;
  readonly warn: (message: string) => void;
}

const nativePriorityHost: PriorityHost = {
  windows: windowsJobHost,
  setPriority: NodeOS.setPriority,
  warn: (message) => console.warn(message),
};

/** The host whose priorities are set. Tests replace it. */
export const ProcessPriorityHost = Context.Reference<PriorityHost>(
  "t3/process/processPriority/ProcessPriorityHost",
  { defaultValue: () => nativePriorityHost },
);

const trySetPriority = (host: PriorityHost, pid: number, priority: number, what: string) => {
  try {
    host.setPriority(pid, priority);
  } catch (cause) {
    host.warn(
      `Could not set the priority of ${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
};

/** Puts this server above the jobs it starts. A refusal is logged and changes nothing else. */
export const raiseServerPriority = Effect.gen(function* () {
  const host = yield* ProcessPriorityHost;
  if (!host.windows) return;
  trySetPriority(host, 0, NodeOS.constants.priority.PRIORITY_ABOVE_NORMAL, "the server");
});

/**
 * Puts an agent, build or test process below the server. What it starts
 * inherits that. Call it right after the spawn. A launch wrapped for Vibe's
 * process tracking is left alone: its wrapper has to answer quickly, and it
 * starts the real job below normal itself (see `windowsJobs.ts`).
 */
export function lowerJobPriority(
  launch: { readonly command: string },
  pid: number | undefined,
  host: PriorityHost = nativePriorityHost,
): void {
  if (pid === undefined || pid <= 0 || launch.command === powershell) return;
  trySetPriority(host, pid, NodeOS.constants.priority.PRIORITY_BELOW_NORMAL, `process ${pid}`);
}

/** `lowerJobPriority` for a process handle from Effect's spawner; use with `Effect.tap`. */
export const lowerSpawnedJob =
  (launch: { readonly command: string }) =>
  (child: { readonly pid: number }): Effect.Effect<void> =>
    Effect.gen(function* () {
      const host = yield* ProcessPriorityHost;
      lowerJobPriority(launch, Number(child.pid), host);
    });
