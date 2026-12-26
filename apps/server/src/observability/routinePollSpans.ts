import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Tracer from "effect/Tracer";

/** The span around one whole scheduler pass. */
const SCHEDULER_PASS_SPAN = "VibeScheduler.drain";

/**
 * Spans the Vibe scheduler opens on every pass, about every two seconds and
 * mostly once per open item, whether or not there is anything to do. Exact
 * names only: a prefix would also hide one-off work such as a deploy or a
 * landing. `Vibe.git.*` is left out on purpose, so every Git process that
 * really starts is still written.
 */
export const ROUTINE_POLL_SPANS: ReadonlySet<string> = new Set([
  SCHEDULER_PASS_SPAN,
  "VibeScheduler.stepItem",
  "VibeScheduler.stepDeploy",
  "VibeScheduler.stallCheck",
  "VibeScheduler.bindResetChat",
  "VibeScheduler.providerBusy",
  "VibeScheduler.providerHasLiveBackgroundTasks",
  "VibeScheduler.threadHasLiveTrackedProcesses",
  "VibeScheduler.retryBuilderStartup",
  "VibeScheduler.retryInterruptedBuilder",
  "VibeBoards.projectContext",
  "VibeBoards.detectRepository",
  "VibeBoards.itemRepositoryRoot",
  "VibeBoards.reconcileAutoDequeue",
  "VibeBoards.releaseAuditRunning",
  "VibeBoards.resolveLegacyDeployScope",
  "VibeBoards.queuedDeployOrder",
  "Vibe.restoreSparse",
  "Vibe.checkBuilderDisk",
  "Vibe.checkWorktreeBudget",
  "Vibe.estimateCheckout",
  "Vibe.checkoutSize",
  "Vibe.collectRestartImpact",
  "vibe.syncSharedWorkerActivity",
  "vibe.keepProviderQuestion",
  "VibeProcess.reconcile",
  "VibeProcess.hasLiveProcesses",
  "checkVibeRepository",
  "resolveVibeDirectory",
  // Shared with callers outside Vibe. The last two sit inside every Git
  // command's own span, which is written.
  "listSessions",
  "runGitCommand",
  "createTrace2Monitor",
]);

/** Set on a routine span whose pass did something, so the trace file keeps it. */
export const POLL_CHANGED_ATTRIBUTE = "vibe.changed";

/**
 * Marks the scheduler step that is running, and its pass, as having changed
 * something. Board updates and every command Vibe sends to a chat call it; a
 * step that acts in any other way calls it itself. Steps of other items stay
 * unmarked. Outside a scheduler pass it marks at most the routine spans around
 * the caller, and with no span nothing.
 */
export const markPollChanged: Effect.Effect<void> = Effect.currentSpan.pipe(
  Effect.map((current) => {
    let span: Tracer.AnySpan | undefined = current;
    while (span?._tag === "Span") {
      if (ROUTINE_POLL_SPANS.has(span.name)) span.attribute(POLL_CHANGED_ATTRIBUTE, true);
      if (span.name === SCHEDULER_PASS_SPAN) return;
      span = Option.getOrUndefined(span.parent);
    }
  }),
  Effect.ignore,
);
