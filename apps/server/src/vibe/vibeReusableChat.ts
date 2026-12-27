// @effect-diagnostics nodeBuiltinImport:off - Fallback suffix uses randomBytes when all canonical epochs are exhausted.
import * as NodeCrypto from "node:crypto";

import {
  CommandId,
  type ModelSelection,
  type OrchestrationThreadShell,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { liveBackgroundTasks } from "@t3tools/shared/threadWorking";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { VibeStoreShape, VibeThreadState } from "../persistence/Services/VibeStore.ts";
import { parsePositiveIntEnv } from "./vibeStoragePolicy.ts";

/** Default turn cap before rotating a project-scoped steering chat to the next epoch. */
export const VIBE_DEFAULT_MAX_STEER_THREAD_TURNS = 40;
/** Default turn cap before rotating a project-scoped Auto-route chat to the next epoch. */
export const VIBE_DEFAULT_MAX_INTAKE_THREAD_TURNS = 40;
/** Default turn cap before rotating a project-scoped Deploy chat to the next epoch. */
export const VIBE_DEFAULT_MAX_DEPLOY_THREAD_TURNS = 40;
/** Maximum canonical epochs (`<prefix><projectId>`, `:e1`, ..., `:e63`) probed before fallback. */
export const VIBE_REUSABLE_THREAD_MAX_EPOCHS = 64;

export const maxVibeSteerThreadTurns = (): number =>
  Math.max(
    1,
    parsePositiveIntEnv(
      process.env.T3CODE_VIBE_MAX_STEER_THREAD_TURNS,
      VIBE_DEFAULT_MAX_STEER_THREAD_TURNS,
    ),
  );

export const maxVibeIntakeThreadTurns = (): number =>
  Math.max(
    1,
    parsePositiveIntEnv(
      process.env.T3CODE_VIBE_MAX_INTAKE_THREAD_TURNS,
      VIBE_DEFAULT_MAX_INTAKE_THREAD_TURNS,
    ),
  );

export const maxVibeDeployThreadTurns = (): number =>
  Math.max(
    1,
    parsePositiveIntEnv(
      process.env.T3CODE_VIBE_MAX_DEPLOY_THREAD_TURNS,
      VIBE_DEFAULT_MAX_DEPLOY_THREAD_TURNS,
    ),
  );

/** Builds the canonical project-scoped Vibe thread ID for a given epoch (`0` = base, `>=1` = `:e<n>`). */
export const canonicalProjectVibeThreadId = (
  prefix: string,
  projectId: ProjectId,
  epoch: number,
): ThreadId =>
  ThreadId.make(epoch === 0 ? `${prefix}${projectId}` : `${prefix}${projectId}:e${epoch}`);

/** Returns true when `threadId` is `<prefix><projectId>` or `<prefix><projectId>:e<digits>`. */
export const isCanonicalProjectVibeThreadId = (
  threadId: string,
  prefix: string,
  projectId: string,
): boolean => {
  const canonical = `${prefix}${projectId}`;
  return (
    threadId === canonical ||
    (threadId.startsWith(`${canonical}:e`) && /^e\d+$/u.test(threadId.slice(canonical.length + 1)))
  );
};

const normalizeModelOptions = (options: ModelSelection["options"]): string =>
  options && options.length > 0
    ? [...options]
        .toSorted((left, right) => left.id.localeCompare(right.id))
        .map((entry) => `${entry.id}=${JSON.stringify(entry.value)}`)
        .join("&")
    : "";

/** Structural comparison of two ModelSelection values (provider instance, model slug, and options). */
export const sameVibeModelSelection = (left: ModelSelection, right: ModelSelection): boolean =>
  left.instanceId === right.instanceId &&
  left.model === right.model &&
  normalizeModelOptions(left.options) === normalizeModelOptions(right.options);

const defaultIsShellBusy = (
  shell: OrchestrationThreadShell,
  // @effect-diagnostics-next-line globalDate:off
  nowMs: number = Date.now(),
): boolean =>
  shell.archivedAt === null &&
  (shell.session?.status === "running" ||
    shell.session?.status === "starting" ||
    (shell.session?.activeTurnId ?? null) !== null ||
    shell.latestTurn?.state === "running" ||
    (shell.pendingWork ?? null) !== null ||
    liveBackgroundTasks(shell, nowMs) !== null);

/**
 * Returns the newest finite timestamp recorded on a thread shell's session or
 * latest turn, used to tell stale prior-turn terminal state on a reused chat
 * apart from terminal state belonging to the current dispatch.
 */
export function latestShellActivityMs(
  shell: Pick<OrchestrationThreadShell, "session" | "latestTurn">,
): number | null {
  const candidates = [
    shell.latestTurn?.completedAt,
    shell.latestTurn?.startedAt,
    shell.latestTurn?.requestedAt,
    shell.session?.updatedAt,
  ];
  let newest: number | null = null;
  for (const raw of candidates) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && (newest === null || ms > newest)) {
      newest = ms;
    }
  }
  return newest;
}

export type ReusableProjectVibeThreadResolution =
  | {
      readonly kind: "reuse";
      readonly threadId: ThreadId;
      readonly shell: OrchestrationThreadShell;
    }
  | {
      readonly kind: "create";
      readonly threadId: ThreadId;
    }
  | {
      readonly kind: "busy";
      readonly threadId: ThreadId;
      readonly shell: OrchestrationThreadShell;
    };

/**
 * Resolves the single active project-scoped Vibe auto chat for `prefix` and `projectId`.
 *
 * - Prefers an active `preferredThreadId` (e.g. an upgraded board's existing
 *   `steeringThreadId`) when it belongs to this project and is under `maxTurns`.
 * - Otherwise probes canonical epochs `<prefix><projectId>`, `:e1`, `:e2`, ...:
 *   reusing the active epoch under `maxTurns`, rotating (archiving) when an
 *   active epoch reaches `maxTurns`, skipping archived/deleted epochs, and
 *   creating the first absent epoch.
 * - With `reviveArchived`, brings the newest archived epoch back while it is under
 *   `maxTurns` instead of creating another, but only when no epoch is active.
 * - Reports `{ kind: "busy" }` if the active chat currently has a running turn
 *   so callers never spawn duplicate chats or inject overlapping turns.
 */
export const resolveReusableProjectVibeThread = Effect.fn("vibe.resolveReusableProjectVibeThread")(
  function* (input: {
    readonly prefix: string;
    readonly projectId: ProjectId;
    readonly preferredThreadId?: ThreadId | null;
    readonly maxTurns: number;
    readonly fallbackSuffix: string;
    readonly rotateCommandPrefix: string;
    /**
     * Reuse an archived chat rather than starting a fresh one. Only for chats the server
     * archives itself; elsewhere an archive is the person's choice and stays.
     */
    readonly reviveArchived?: boolean;
    readonly projections: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">;
    readonly store: Pick<VibeStoreShape, "getThreadState" | "countThreadUserTurns">;
    readonly engine: Pick<OrchestrationEngineShape, "dispatch">;
    readonly isBusy?: (shell: OrchestrationThreadShell, nowMs: number) => boolean;
  }): Effect.fn.Return<ReusableProjectVibeThreadResolution> {
    const customIsBusy = input.isBusy ?? defaultIsShellBusy;
    const isBusy = (shell: OrchestrationThreadShell, nowMs: number): boolean =>
      customIsBusy(shell, nowMs) ||
      (shell.archivedAt === null && liveBackgroundTasks(shell, nowMs) !== null);
    const getShell = (threadId: ThreadId) =>
      input.projections
        .getThreadShellById(threadId)
        .pipe(Effect.orElseSucceed(() => Option.none<OrchestrationThreadShell>()));
    const getThreadState = (threadId: ThreadId) =>
      input.store
        .getThreadState(threadId)
        .pipe(Effect.orElseSucceed((): VibeThreadState => "absent"));
    const countTurns = (threadId: ThreadId) =>
      input.store.countThreadUserTurns(threadId).pipe(Effect.orElseSucceed(() => 0));
    const archiveSaturated = (threadId: ThreadId) => {
      // Without the `server:` prefix the event log would record the archive and
      // its cascaded `thread.session-stop-requested` event as client-initiated.
      const prefix = input.rotateCommandPrefix.startsWith("server:")
        ? input.rotateCommandPrefix
        : `server:${input.rotateCommandPrefix}`;
      return input.engine
        .dispatch({
          type: "thread.archive",
          commandId: CommandId.make(
            `${prefix}:${threadId}:${NodeCrypto.randomBytes(4).toString("hex")}`,
          ),
          threadId,
        })
        .pipe(Effect.ignoreCause({ log: false }));
    };

    /** Unarchives `threadId` for reuse, or returns null when it cannot take another turn. */
    const revive = Effect.fn("vibe.reviveReusableProjectVibeThread")(function* (
      threadId: ThreadId,
    ): Effect.fn.Return<ReusableProjectVibeThreadResolution | null> {
      if ((yield* countTurns(threadId)) >= input.maxTurns) return null;
      // Without the `server:` prefix the event log would record this as the person's restore.
      yield* input.engine
        .dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make(
            `server:vibe-revive:${threadId}:${NodeCrypto.randomBytes(4).toString("hex")}`,
          ),
          threadId,
        })
        .pipe(Effect.ignoreCause({ log: true }));
      // Read the outcome rather than the dispatch result: the person may have restored the
      // chat first, or sent a message into it while it was archived.
      const shell = Option.getOrNull(yield* getShell(threadId));
      if (shell === null || shell.archivedAt !== null) return null;
      const nowMs = yield* Clock.currentTimeMillis;
      return { kind: isBusy(shell, nowMs) ? "busy" : "reuse", threadId, shell };
    });

    const skippedPreferred = new Set<string>();
    if (input.preferredThreadId != null && input.preferredThreadId.startsWith(input.prefix)) {
      const preferredShellOpt = yield* getShell(input.preferredThreadId);
      if (
        Option.isSome(preferredShellOpt) &&
        preferredShellOpt.value.archivedAt === null &&
        preferredShellOpt.value.projectId === input.projectId
      ) {
        const nowMs = yield* Clock.currentTimeMillis;
        if (isBusy(preferredShellOpt.value, nowMs)) {
          return {
            kind: "busy",
            threadId: input.preferredThreadId,
            shell: preferredShellOpt.value,
          };
        }
        const turns = yield* countTurns(input.preferredThreadId);
        if (turns < input.maxTurns) {
          return {
            kind: "reuse",
            threadId: input.preferredThreadId,
            shell: preferredShellOpt.value,
          };
        }
        yield* archiveSaturated(input.preferredThreadId);
        skippedPreferred.add(input.preferredThreadId);
      }
    }

    let createId = ThreadId.make(`${input.prefix}${input.projectId}:${input.fallbackSuffix}`);
    let newestArchived: ThreadId | null = null;
    for (let epoch = 0; epoch < VIBE_REUSABLE_THREAD_MAX_EPOCHS; epoch += 1) {
      const candidateId = canonicalProjectVibeThreadId(input.prefix, input.projectId, epoch);
      if (skippedPreferred.has(candidateId)) continue;
      const shellOpt = yield* getShell(candidateId);
      if (Option.isSome(shellOpt)) {
        const shell = shellOpt.value;
        if (shell.projectId !== input.projectId) continue;
        if (shell.archivedAt !== null) {
          newestArchived = candidateId;
          continue;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        if (isBusy(shell, nowMs)) {
          return { kind: "busy", threadId: candidateId, shell };
        }
        const turns = yield* countTurns(candidateId);
        if (turns >= input.maxTurns) {
          yield* archiveSaturated(candidateId);
          newestArchived = null;
          continue;
        }
        return { kind: "reuse", threadId: candidateId, shell };
      }

      const state = yield* getThreadState(candidateId);
      if (state === "absent") {
        createId = candidateId;
        break;
      }
      if (state === "archived") newestArchived = candidateId;
    }

    // Only now is it certain that no later epoch is active, so reviving cannot leave two live.
    if (input.reviveArchived === true && newestArchived !== null) {
      const revived = yield* revive(newestArchived);
      if (revived !== null) return revived;
    }
    return { kind: "create", threadId: createId };
  },
);
