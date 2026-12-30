import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Tracer from "effect/Tracer";

/** The span around one whole scheduler pass. */
const SCHEDULER_PASS_SPAN = "VibeScheduler.drain";

/**
 * Spans opened by routine work whether or not there is anything to do: the
 * Vibe scheduler's passes, the other timers, and handlers that see every chat
 * event. Exact names only: a prefix would also hide one-off work such as a
 * deploy or a landing.
 *
 * Before adding one, check how it shows that it acted, because a quick pass
 * that acts is dropped too unless `markPollChanged` marks it, a span of its
 * own covers the action, or the action is saved elsewhere. Those spans stay off
 * the list. So do the spans around one process, so every Git process that really
 * starts is still written: `Vibe.git.*`, `VcsProcess.run`, and every span with a
 * `git.operation` attribute, such as `GitVcsDriver.*`.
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
  // Reads existing usage pauses once per board. A board update still marks the enclosing pass.
  "VibeBoards.usageHold",
  "VibeBoards.releaseAuditRunning",
  "VibeBoards.resolveLegacyDeployScope",
  "VibeBoards.queuedDeployOrder",
  "Vibe.restoreSparse",
  "Vibe.checkBuilderDisk",
  "Vibe.checkWorktreeBudget",
  "Vibe.estimateCheckout",
  "Vibe.checkoutSize",
  // Room for a checkout, on every pass while a ticket waits for it. A checkout
  // that is let through is written as its `Vibe.git.*` process, and measuring
  // the others only updates numbers in memory. A stopped group whose merge goes
  // on updates the board, which marks the pass.
  "Vibe.decideSpace",
  "Vibe.measureWrittenPromises",
  "VibeScheduler.groupMergeRoom",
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
  // Preview tabs, every one or two seconds. Control that changes is written as
  // `PreviewManager.lapseDueControl` or `PreviewManager.releaseAgentControl`.
  "PreviewManager.lapseIdleControl",
  "PreviewManager.list",
  "PreviewControlRelease.check",
  "PreviewControlRelease.controllerWorking",
  "PreviewControlRelease.anyAgentWorking",
  // Local servers, every three seconds. A changed list is written as
  // `PortDiscovery.broadcast`, a new process as `PortDiscovery.readDetails`,
  // and a failed probe as `PortDiscovery.probeCommonPorts`.
  "PortDiscovery.pollTick",
  "PortDiscovery.scanAndCommit",
  "PortDiscovery.scan",
  "PortDiscovery.withDetails",
  // Open terminals. Each one inspected is `terminal.applySubprocessInspect`.
  "terminal.pollSubprocessActivity",
  // Once per chat event. A started chat that is looked at is written as
  // `SpawnedChatNotices.evaluate`.
  "SpawnedChatNotices.touched",
  "SpawnedChatNotices.handle",
  // Once per chat event, command or streamed block. The task events and the
  // decided events are saved in the database; the block is only in memory.
  "observeTaskEvent",
  "decideRuntimeStateCommand",
  "ensureAssistantTextBlock",
  // Git status, about every 30 seconds for each watched folder. A changed status
  // is written as `VcsStatusBroadcaster.publishRemoteStatus`, each Git process
  // under its own name, a pull request lookup as `resolveBranchHeadContext`, and
  // a new repository check as `VcsDriverRegistry.detectResolvedKind`.
  "VcsStatusBroadcaster.refreshRemoteStatus",
  "VcsStatusBroadcaster.updateCachedRemoteStatus",
  "GitWorkflowService.detectGitRepositoryForStatus",
  "VcsDriverRegistry.detect",
  "VcsProjectConfig.resolveKind",
  "VcsProjectConfig.findConfigPath",
  "invalidateRemoteStatus",
  "remoteStatus",
  "readRemoteStatus",
  "lookupStatusPr",
  "statusDetailsRemote",
  "computeAheadCountAgainstBase",
  "resolveBaseBranchForNoUpstream",
  // Once per folder on PATH while looking for a program. The search itself is
  // `shell.resolveCommandPath`, which fails when it finds nothing.
  "shell.isExecutableFile",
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
