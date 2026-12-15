// @effect-diagnostics nodeBuiltinImport:off - Canonicalize live provider working directories.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  isVibeThreadId,
  isVibeWorkerThreadId,
  type OrchestrationThreadShell,
  type ProviderSession,
} from "@t3tools/contracts";
import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ProviderServiceShape } from "../provider/Services/ProviderService.ts";
import { destinationFreeBytes, measureWorktrees } from "./vibeStorage.ts";

const GiB = 1024 ** 3;
const warningBytes = 20 * GiB;

export const builderStorageGuidance = [
  "Keep this checkout small. Before large writes check free space. At each milestone and before handing off, stop your own finished watchers and reclaim obsolete generated output.",
  "You are authorized to remove your own verified, inactive, reproducible outputs without further confirmation within existing permissions. Use exact paths. Examples include duplicate test captures after keeping representative evidence, stale compiler intermediates and temporary packaging stages you created.",
  "Check ownership, current use and reproducibility first. Being ignored by Git is insufficient. Preserve source, local edits, assets, secrets, databases, final deliverables, failure evidence and anything needed by another process. Never follow links, delete a worktree, purge shared stores or touch a peer checkout. Skip uncertain candidates and continue with safe ones.",
].join(" ");

export function storageNudge(growth: number, free: number) {
  return [
    `Storage check from Solla. This worktree grew by ${formatBytes(growth)} during this turn and the volume has ${formatBytes(free)} free. This is a measurement, not proof that every file is yours.`,
    "At the next safe point, before another large write, inspect the largest new paths in your assigned checkout. Cross-check them against your own commands and active jobs. Reclaim the largest safe outputs first. Do not interrupt running tools or start a rebuild just for cleanup.",
    builderStorageGuidance,
    "Check filesystem free space again. Include the measured change and any important skips in your next normal progress update. Continue the original task and follow its submission and stop rules. No separate cleanup turn is needed.",
  ].join("\n\n");
}

function eligible(shell: OrchestrationThreadShell, session: ProviderSession) {
  return (
    shell.session?.status === "running" &&
    shell.session.activeTurnId === session.activeTurnId &&
    shell.archivedAt === null &&
    !shell.snoozedUntil &&
    shell.settledOverride !== "settled" &&
    !shell.hasPendingApprovals &&
    !shell.hasPendingUserInput &&
    !shell.hasActionableProposedPlan &&
    !shell.isSideChat &&
    (!isVibeThreadId(shell.id) || isVibeWorkerThreadId(shell.id))
  );
}

// Compare canonical checkout roots, including sessions opened in a subdirectory.
const checkout = (base: string, path: string | null | undefined) =>
  Effect.tryPromise(async () => {
    if (!path || !NodePath.isAbsolute(path)) return null;
    const relative = NodePath.relative(base, await NodeFSP.realpath(path));
    const [bucket, name] = relative.split(NodePath.sep);
    if (!bucket || bucket === ".." || !name || NodePath.isAbsolute(relative)) return null;
    const root = NodePath.join(base, bucket, name);
    return (await NodeFSP.lstat(NodePath.join(root, ".git"))).isFile() ? root : null;
  }).pipe(
    Effect.timeout(Duration.seconds(15)),
    Effect.orElseSucceed(() => null),
  );

type Observation = { owner: ProviderSession; baseline: number; notified: boolean };
function sameTurn(a: ProviderSession, b: ProviderSession) {
  return (
    a.threadId === b.threadId &&
    a.providerInstanceId === b.providerInstanceId &&
    a.activeTurnId === b.activeTurnId
  );
}

// A sample belongs to one live turn. Never transfer a previous owner's growth
// to a new turn, or queue a prompt for later delivery to an idle chat.
export function makeWorktreePressureCheck(
  directory: string,
  providers: Pick<ProviderServiceShape, "listSessions" | "getCapabilities" | "sendTurn">,
  projections: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">,
  readFree = destinationFreeBytes,
  measure = measureWorktrees,
) {
  let observations = new Map<string, Observation>();
  const owners = Effect.gen(function* () {
    const base = yield* Effect.tryPromise(() => NodeFSP.realpath(directory)).pipe(
      Effect.timeout(Duration.seconds(15)),
    );
    const sessions = yield* providers
      .listSessions({ includeStale: true })
      .pipe(Effect.timeout(Duration.seconds(15)));
    const found = new Map<string, ProviderSession | null>();
    for (const session of sessions) {
      if (session.status !== "running" && !session.activeBackgroundTaskCount) continue;
      const path = yield* checkout(base, session.cwd);
      if (path) found.set(path, found.has(path) ? null : session);
    }
    const unique = new Map<string, ProviderSession>();
    for (const [path, session] of found) {
      if (!session?.activeTurnId || !session.providerInstanceId || session.status !== "running")
        continue;
      const shell = Option.getOrNull(yield* projections.getThreadShellById(session.threadId));
      if (
        shell &&
        shell.interactionMode !== "plan" &&
        eligible(shell, session) &&
        (yield* checkout(base, shell.worktreePath)) === path
      )
        unique.set(path, session);
    }
    return unique;
  });
  return Effect.gen(function* () {
    const free = yield* readFree(directory);
    if (free === null || free >= warningBytes) {
      observations.clear();
      return;
    }
    const before = yield* owners;
    const next = new Map<string, Observation>();
    const pending = [];
    for (const [worktreePath, session] of before) {
      const prior = observations.get(worktreePath);
      if (prior && sameTurn(prior.owner, session)) next.set(worktreePath, prior);
      if (!next.get(worktreePath)?.notified)
        pending.push({ worktreePath, title: null, state: "protected" as const });
    }
    observations = next;
    if (!pending.length) return;
    const { usage } = yield* measure(directory, pending);
    const candidates = [];
    for (const { worktreePath, bytes } of usage) {
      if (bytes === null) continue;
      const session = before.get(worktreePath);
      if (!session) continue;
      const prior = next.get(worktreePath);
      if (!prior) {
        next.set(worktreePath, { owner: session, baseline: bytes, notified: false });
      } else {
        prior.baseline = Math.min(prior.baseline, bytes);
        const growth = bytes - prior.baseline;
        if (growth >= GiB / 2) candidates.push({ worktreePath, prior, growth });
      }
    }
    if (!candidates.length) return;
    const after = yield* owners;
    for (const { worktreePath, prior, growth } of candidates) {
      const session = after.get(worktreePath);
      if (!session?.activeTurnId || !session.providerInstanceId || !sameTurn(prior.owner, session))
        continue;
      prior.notified = true;
      const capabilities = yield* providers.getCapabilities(session.providerInstanceId).pipe(
        Effect.timeout(Duration.seconds(15)),
        Effect.orElseSucceed(() => null),
      );
      if (!capabilities || capabilities.liveSteering === "unsupported") continue;
      const latest = yield* readFree(directory);
      if (latest === null || latest >= warningBytes) break;
      yield* providers
        .sendTurn({
          threadId: session.threadId,
          input: storageNudge(growth, latest),
          liveSteerTarget: {
            providerInstanceId: session.providerInstanceId,
            activeTurnId: session.activeTurnId,
          },
        })
        .pipe(Effect.timeout(Duration.seconds(15)), Effect.ignore);
    }
  }).pipe(Effect.catchCause(() => Effect.void));
}
