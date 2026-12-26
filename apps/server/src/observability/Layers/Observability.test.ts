import { assert, describe, it } from "@effect/vitest";

import type { EffectTraceRecord } from "@t3tools/shared/observability";

import { POLL_CHANGED_ATTRIBUTE, ROUTINE_POLL_SPANS } from "../routinePollSpans.ts";
import { shouldPersistServerEffectSpan as shouldPersist } from "./Observability.ts";

const shouldPersistServerEffectSpan = (
  record: Pick<EffectTraceRecord, "durationMs" | "exit" | "name"> &
    Partial<Pick<EffectTraceRecord, "attributes" | "events">>,
) => shouldPersist({ attributes: {}, events: [], ...record });

describe("server local trace filtering", () => {
  it("drops fast successful SQL spans while retaining slow and failed work", () => {
    assert.isFalse(
      shouldPersistServerEffectSpan({
        name: "sql.execute",
        durationMs: 2,
        exit: { _tag: "Success" },
      }),
    );
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "sql.execute",
        durationMs: 125,
        exit: { _tag: "Success" },
      }),
    );
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "sql.execute",
        durationMs: 2,
        exit: { _tag: "Failure", cause: "database unavailable" },
      }),
    );
  });

  it("drops fast successful per-message spans but keeps failed ones", () => {
    assert.isFalse(
      shouldPersistServerEffectSpan({
        name: "handleSdkMessage",
        durationMs: 0.1,
        exit: { _tag: "Success" },
      }),
    );
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "handleSdkMessage",
        durationMs: 0.1,
        exit: { _tag: "Failure", cause: "malformed message" },
      }),
    );
  });

  it("drops fast per-event projection and reactor spans, keeping slow ones", () => {
    for (const name of [
      "processDomainEvent",
      "sql.transaction",
      "WebPush.onEvent",
      "AgentMode.onEvent",
    ]) {
      assert.isFalse(
        shouldPersistServerEffectSpan({ name, durationMs: 3, exit: { _tag: "Success" } }),
        name,
      );
    }
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "AgentCalls.onEvent",
        durationMs: 240,
        exit: { _tag: "Success" },
      }),
    );
  });

  it("drops a routine Vibe poll unless it failed, was slow, logged or changed something", () => {
    const quiet = { name: "VibeScheduler.stepItem", durationMs: 14 } as const;
    const success = { _tag: "Success" } as const;
    const log = { name: "vibe.scheduler.drain-failed", timeUnixNano: "1", attributes: {} };
    for (const name of ROUTINE_POLL_SPANS)
      assert.isFalse(shouldPersistServerEffectSpan({ ...quiet, name, exit: success }), name);
    for (const kept of [
      { ...quiet, exit: { _tag: "Failure", cause: "database unavailable" } },
      { ...quiet, exit: { _tag: "Interrupted", cause: "stopped" } },
      { ...quiet, exit: success, durationMs: 100 },
      // Polls catch their own errors and only log them.
      { ...quiet, exit: success, events: [log] },
      { ...quiet, exit: success, attributes: { [POLL_CHANGED_ATTRIBUTE]: true } },
    ] as const)
      assert.isTrue(shouldPersistServerEffectSpan(kept));
    // A busy storage span logs routinely, so a log line does not keep it.
    assert.isFalse(
      shouldPersistServerEffectSpan({
        name: "sql.transaction",
        durationMs: 2,
        exit: success,
        events: [log],
      }),
    );
  });

  // Written out, so a name that falls off the list fails here.
  const OTHER_ROUTINE_SPANS = [
    "PreviewManager.lapseIdleControl",
    "PreviewManager.list",
    "PreviewControlRelease.check",
    "PreviewControlRelease.controllerWorking",
    "PreviewControlRelease.anyAgentWorking",
    "PortDiscovery.pollTick",
    "PortDiscovery.scanAndCommit",
    "PortDiscovery.scan",
    "PortDiscovery.withDetails",
    "terminal.pollSubprocessActivity",
    "SpawnedChatNotices.touched",
    "SpawnedChatNotices.handle",
    "observeTaskEvent",
    "decideRuntimeStateCommand",
    "ensureAssistantTextBlock",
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
    "shell.isExecutableFile",
  ];

  it.each(OTHER_ROUTINE_SPANS)("drops %s unless it failed, was slow or logged", (name) => {
    const success = { _tag: "Success" } as const;
    const log = { name: "preview port scan failed", timeUnixNano: "1", attributes: {} };
    const quiet = { name, durationMs: 99, exit: success };
    assert.isFalse(shouldPersistServerEffectSpan(quiet));
    for (const [why, kept] of Object.entries({
      failed: { ...quiet, exit: { _tag: "Failure", cause: "database unavailable" } },
      interrupted: { ...quiet, exit: { _tag: "Interrupted", cause: "stopped" } },
      slow: { ...quiet, durationMs: 100 },
      logged: { ...quiet, events: [log] },
    } as const))
      assert.isTrue(shouldPersistServerEffectSpan(kept), why);
  });

  it("keeps the spans that show a routine poll acted", () => {
    for (const name of [
      "PreviewManager.lapseDueControl",
      "PreviewManager.releaseAgentControl",
      "PortDiscovery.broadcast",
      "PortDiscovery.readDetails",
      "PortDiscovery.probeCommonPorts",
      "terminal.applySubprocessInspect",
      "SpawnedChatNotices.evaluate",
      "VcsStatusBroadcaster.publishRemoteStatus",
      "VcsDriverRegistry.detectResolvedKind",
      "VcsProjectConfig.readConfiguredKind",
      "resolveBranchHeadContext",
      "shell.resolveCommandPath",
    ])
      assert.isTrue(
        shouldPersistServerEffectSpan({ name, durationMs: 3, exit: { _tag: "Success" } }),
        name,
      );
  });

  it("keeps quick one-off Vibe work and every Git process", () => {
    for (const name of [
      "VibeScheduler.landGroup",
      "VibeBoards.approveDeploy",
      "Vibe.git.rev-parse",
      "GitVcsDriver.readConfigValue",
      "GitVcsDriver.statusDetailsRemote.tracking",
      "GitVcsDriver.resolveBaseBranchForNoUpstream.config",
      "GitVcsDriver.computeAheadCountAgainstBase",
      "GitManager.isUnpublishedBranch",
      "VcsProcess.run",
      "processRunner.runProcessCore",
    ])
      assert.isTrue(
        shouldPersistServerEffectSpan({ name, durationMs: 3, exit: { _tag: "Success" } }),
        name,
      );
  });

  it("retains startup and normal operational spans", () => {
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "server.startup.database",
        durationMs: 1,
        exit: { _tag: "Success" },
      }),
    );
    assert.isTrue(
      shouldPersistServerEffectSpan({
        name: "orchestration.command.thread.turn.start",
        durationMs: 1,
        exit: { _tag: "Success" },
      }),
    );
  });
});
