// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Tests verify atomic persistence in temporary OS directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type SharedHostUsageSummary,
  type SharedUsageBudgetConfig,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { normalizeCodexTokenUsage } from "./Layers/codexAdapter/eventHelpers.ts";
import { computeWeightedUsage, SharedUsageLedger } from "./sharedUsageLedger.ts";

const codexId = ProviderInstanceId.make("codex-main");
const claudeId = ProviderInstanceId.make("claude-main");
const agyId = ProviderInstanceId.make("antigravity-main");

function assertHostConservation(host: SharedHostUsageSummary) {
  const parts = [host.attributedTasksTotal, host.sharedOverhead, host.unattributable] as const;
  const sum = (pick: (b: typeof host.hostTotal) => number) =>
    parts.reduce((acc, part) => acc + pick(part), 0);

  expect(host.hostTotal.modelCalls).toBe(sum((b) => b.modelCalls));
  expect(host.hostTotal.uncachedInputTokens).toBe(sum((b) => b.uncachedInputTokens));
  expect(host.hostTotal.cachedInputTokens).toBe(sum((b) => b.cachedInputTokens));
  expect(host.hostTotal.cacheWriteTokens).toBe(sum((b) => b.cacheWriteTokens));
  expect(host.hostTotal.outputTokens).toBe(sum((b) => b.outputTokens));
  expect(host.hostTotal.reasoningTokens).toBe(sum((b) => b.reasoningTokens));
  expect(host.hostTotal.statusPrompts).toBe(sum((b) => b.statusPrompts));
  expect(host.hostTotal.retries).toBe(sum((b) => b.retries));
  expect(host.hostTotal.compactions).toBe(sum((b) => b.compactions));
  expect(host.hostTotal.estimatedInputTokens).toBe(sum((b) => b.estimatedInputTokens));
  expect(host.hostTotal.estimatedOutputTokens).toBe(sum((b) => b.estimatedOutputTokens));
  expect(host.hostTotal.weightedUsage).toBeCloseTo(
    sum((b) => b.weightedUsage),
    2,
  );
  expect(host.hostTotal.estimatedWeightedUsage).toBeCloseTo(
    sum((b) => b.estimatedWeightedUsage),
    2,
  );
}

describe("SharedUsageLedger", () => {
  it("counts cached tokens once, whichever way the adapter reports them", () => {
    const measure = (
      instanceId: ProviderInstanceId,
      provider: string,
      usage: ThreadTokenUsageSnapshot,
    ) => {
      const now = 1_760_000_000_000;
      const ledger = new SharedUsageLedger({ nowMs: () => now });
      ledger.recordProviderEvent({
        instanceId,
        provider: ProviderDriverKind.make(provider),
        event: {
          eventId: EventId.make(`usage-${provider}`),
          provider: ProviderDriverKind.make(provider),
          providerInstanceId: instanceId,
          threadId: ThreadId.make("shared-host"),
          createdAt: "2026-01-01T00:00:00.000Z",
          type: "thread.token-usage.updated",
          payload: { usage },
        },
      });
      const { uncachedInputTokens, cachedInputTokens, outputTokens } =
        ledger.snapshot(now).hosts[0]!.hostTotal;
      return { uncachedInputTokens, cachedInputTokens, outputTokens };
    };
    const expected = { uncachedInputTokens: 1_000, cachedInputTokens: 99_000, outputTokens: 500 };

    // Codex counts cached tokens inside its input tokens.
    const last = {
      inputTokens: 100_000,
      cachedInputTokens: 99_000,
      outputTokens: 500,
      reasoningOutputTokens: 100,
      totalTokens: 100_500,
    };
    const codex = normalizeCodexTokenUsage({ last, total: last, modelContextWindow: 400_000 });
    expect(measure(codexId, "codex", codex!)).toEqual(expected);
    // Antigravity counts them beside it.
    expect(
      measure(agyId, "antigravity", {
        usedTokens: 100_500,
        inputTokens: 1_000,
        cachedInputTokens: 99_000,
        outputTokens: 500,
      }),
    ).toEqual(expected);
    expect(
      measure(agyId, "antigravity", {
        usedTokens: 60_500,
        inputTokens: 40_000,
        cachedInputTokens: 20_000,
        outputTokens: 500,
      }),
    ).toEqual({ uncachedInputTokens: 40_000, cachedInputTokens: 20_000, outputTokens: 500 });
  });

  it("enforces exact-once conservation across overlapping tasks, shared overhead, and unattributable events", () => {
    let now = 1_760_000_000_000;
    const ledger = new SharedUsageLedger({ nowMs: () => now });
    const chatA = ThreadId.make("chat-a");
    const reqA = TurnId.make("req-a");
    const chatB = ThreadId.make("chat-b");
    const reqB = TurnId.make("req-b");

    ledger.recordHostSessionOpened({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      hostSessionId: ThreadId.make("shared-host:codex-main"),
      model: "gpt-5.3-codex",
      atMs: now,
    });

    // Two overlapping tasks share one native turn (live-steer).
    ledger.recordModelCall({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      nativeTurnId: "native-1",
      callKind: "request",
      promptBytes: 400,
      task: { chatId: chatA, requestId: reqA },
      atMs: now,
    });
    ledger.recordModelCall({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      nativeTurnId: "native-1",
      callKind: "request",
      promptBytes: 400,
      task: { chatId: chatB, requestId: reqB },
      activeTasks: [
        { chatId: chatA, requestId: reqA },
        { chatId: chatB, requestId: reqB },
      ],
      atMs: (now += 1_000),
    });

    // Odd token counts must partition cleanly with zero drift across 2 overlapping tasks.
    ledger.recordProviderEvent({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      activeTurnId: "native-1",
      atMs: (now += 1_000),
      event: {
        eventId: EventId.make("evt-1"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexId,
        threadId: ThreadId.make("shared-host:codex-main"),
        turnId: TurnId.make("native-1"),
        createdAt: new Date(now).toISOString(),
        type: "turn.completed",
        payload: {
          state: "completed",
          turnUsage: {
            inputTokens: 101,
            cachedInputTokens: 11,
            cacheWriteTokens: 5,
            outputTokens: 21,
            reasoningTokens: 7,
          },
        },
      } as ProviderRuntimeEvent,
    });

    // Shared overhead turn (status_prompt + retry + compaction) counted EXACTLY ONCE.
    ledger.recordModelCall({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      nativeTurnId: "native-status",
      callKind: "status_prompt",
      promptBytes: 200,
      activeTasks: [
        { chatId: chatA, requestId: reqA },
        { chatId: chatB, requestId: reqB },
      ],
      atMs: (now += 1_000),
    });
    ledger.recordProviderEvent({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      activeTurnId: "native-status",
      atMs: (now += 500),
      event: {
        eventId: EventId.make("evt-status"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexId,
        threadId: ThreadId.make("shared-host:codex-main"),
        turnId: TurnId.make("native-status"),
        createdAt: new Date(now).toISOString(),
        type: "turn.completed",
        payload: {
          state: "completed",
          turnUsage: { inputTokens: 30, cachedInputTokens: 10, outputTokens: 10 },
        },
      } as ProviderRuntimeEvent,
    });
    ledger.recordModelCall({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      nativeTurnId: "native-retry",
      callKind: "retry",
      promptBytes: 120,
      atMs: (now += 500),
    });
    ledger.recordCompaction({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      atMs: (now += 500),
    });

    // Unmappable provider event lands strictly in unattributable.
    ledger.recordProviderEvent({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      atMs: (now += 500),
      event: {
        eventId: EventId.make("evt-orphan"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexId,
        threadId: ThreadId.make("shared-host:codex-main"),
        turnId: TurnId.make("native-unknown-orphan"),
        createdAt: new Date(now).toISOString(),
        type: "turn.completed",
        payload: {
          state: "completed",
          turnUsage: { inputTokens: 50, outputTokens: 5 },
        },
      } as ProviderRuntimeEvent,
    });

    ledger.recordTaskTerminal({
      instanceId: codexId,
      chatId: chatA,
      requestId: reqA,
      status: "completed",
      atMs: (now += 500),
    });
    ledger.recordTaskTerminal({
      instanceId: codexId,
      chatId: chatB,
      requestId: reqB,
      status: "completed",
      atMs: (now += 500),
    });

    const snap = ledger.snapshot(now);
    const host = snap.hosts[0]!;
    assertHostConservation(host);

    expect(host.completedTasks).toBe(2);
    expect(host.activeTasks).toBe(0);
    expect(host.attributedTasksTotal.uncachedInputTokens).toBe(101);
    expect(host.attributedTasksTotal.cachedInputTokens).toBe(11);
    expect(host.attributedTasksTotal.cacheWriteTokens).toBe(5);
    expect(host.attributedTasksTotal.outputTokens).toBe(21);
    expect(host.sharedOverhead.modelCalls).toBe(2);
    expect(host.sharedOverhead.statusPrompts).toBe(1);
    expect(host.sharedOverhead.retries).toBe(1);
    expect(host.sharedOverhead.compactions).toBe(1);
    expect(host.sharedOverhead.uncachedInputTokens).toBe(30);
    expect(host.unattributable.uncachedInputTokens).toBe(50);
    expect(host.unattributable.outputTokens).toBe(5);
    expect(host.weightedUsagePerCompletedTask).toBe(
      Math.round((host.hostTotal.weightedUsage / 2) * 100) / 100,
    );
  });

  it("reconciles cumulative Codex counters, provider resets, duplicate events, and late events without double-counting or negatives", () => {
    let now = 1_760_000_000_000;
    const ledger = new SharedUsageLedger({ nowMs: () => now });
    const chat1 = ThreadId.make("chat-cum-1");
    const req1 = TurnId.make("req-cum-1");
    const chat2 = ThreadId.make("chat-cum-2");
    const req2 = TurnId.make("req-cum-2");

    ledger.recordModelCall({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      nativeTurnId: "t1",
      callKind: "request",
      promptBytes: 300,
      task: { chatId: chat1, requestId: req1 },
      atMs: now,
    });

    // Cumulative Codex snapshot #1
    const cumulativeEvent1 = {
      eventId: EventId.make("codex-u1"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: codexId,
      threadId: ThreadId.make("shared-host:codex-main"),
      turnId: TurnId.make("t1"),
      createdAt: new Date(now).toISOString(),
      type: "thread.token-usage.updated",
      payload: {
        usage: {
          total: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 100 },
          last: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 100 },
        },
      },
    } as unknown as ProviderRuntimeEvent;
    ledger.recordProviderEvent({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      event: cumulativeEvent1,
      atMs: now,
    });
    // Exact duplicate eventId ignored
    ledger.recordProviderEvent({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      event: cumulativeEvent1,
      atMs: now,
    });

    // Mark task 1 completed BEFORE late incremental token event arrives!
    ledger.recordTaskTerminal({
      instanceId: codexId,
      chatId: chat1,
      requestId: req1,
      status: "completed",
      atMs: (now += 1_000),
    });

    // Late cumulative event for turn t1 (additional 200 uncached, 50 output)
    ledger.recordProviderEvent({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      atMs: (now += 500),
      event: {
        eventId: EventId.make("codex-u1-late"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexId,
        threadId: ThreadId.make("shared-host:codex-main"),
        turnId: TurnId.make("t1"),
        createdAt: new Date(now).toISOString(),
        type: "thread.token-usage.updated",
        payload: {
          usage: {
            total: { inputTokens: 1200, cachedInputTokens: 200, outputTokens: 150 },
          },
        },
      } as unknown as ProviderRuntimeEvent,
    });

    // Turn 2 after provider counter resets backwards -> opens epoch 1 with positive delta
    ledger.recordModelCall({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      nativeTurnId: "t2",
      callKind: "request",
      promptBytes: 300,
      task: { chatId: chat2, requestId: req2 },
      atMs: (now += 1_000),
    });
    ledger.recordProviderEvent({
      instanceId: codexId,
      provider: ProviderDriverKind.make("codex"),
      atMs: (now += 500),
      event: {
        eventId: EventId.make("codex-u2-reset"),
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexId,
        threadId: ThreadId.make("shared-host:codex-main"),
        turnId: TurnId.make("t2"),
        createdAt: new Date(now).toISOString(),
        type: "thread.token-usage.updated",
        payload: {
          usage: {
            total: { inputTokens: 400, cachedInputTokens: 100, outputTokens: 40 },
            last: { inputTokens: 400, cachedInputTokens: 100, outputTokens: 40 },
          },
        },
      } as unknown as ProviderRuntimeEvent,
    });
    ledger.recordTaskTerminal({
      instanceId: codexId,
      chatId: chat2,
      requestId: req2,
      status: "interrupted",
      atMs: (now += 500),
    });

    const snap = ledger.snapshot(now);
    const host = snap.hosts[0]!;
    assertHostConservation(host);

    // Epoch incremented on provider reset; interrupted task does NOT count as completed.
    expect(host.epoch).toBe(1);
    expect(host.completedTasks).toBe(1);
    // Turn 1: (1000-200)=800 + late 200 = 1000 uncached, 200 cached, 150 output
    // Turn 2 (after reset): (400-100)=300 uncached, 100 cached, 40 output
    expect(host.hostTotal.uncachedInputTokens).toBe(1300);
    expect(host.hostTotal.cachedInputTokens).toBe(300);
    expect(host.hostTotal.outputTokens).toBe(190);
    const task1 = snap.recentTasks.find((t) => t.chatId === chat1)!;
    expect(task1.usage.uncachedInputTokens).toBe(1000);
    expect(task1.usage.outputTokens).toBe(150);
    const task2 = snap.recentTasks.find((t) => t.chatId === chat2)!;
    expect(task2.status).toBe("interrupted");
    expect(task2.usage.uncachedInputTokens).toBe(300);
  });

  it("handles Claude modelUsage maps and separates missing-field fallback estimates cleanly from observed counts", () => {
    let now = 1_760_000_000_000;
    const ledger = new SharedUsageLedger({ nowMs: () => now });

    // Claude cumulative modelUsage map
    ledger.recordModelCall({
      instanceId: claudeId,
      provider: ProviderDriverKind.make("claudeAgent"),
      nativeTurnId: "cl-1",
      callKind: "request",
      promptBytes: 400,
      task: { chatId: ThreadId.make("c-1"), requestId: TurnId.make("r-1") },
      atMs: now,
    });
    ledger.recordProviderEvent({
      instanceId: claudeId,
      provider: ProviderDriverKind.make("claudeAgent"),
      atMs: (now += 500),
      event: {
        eventId: EventId.make("cl-evt-1"),
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeId,
        threadId: ThreadId.make("shared-host:claude-main"),
        turnId: TurnId.make("cl-1"),
        createdAt: new Date(now).toISOString(),
        type: "turn.completed",
        payload: {
          state: "completed",
          modelUsage: {
            "claude-sonnet-4-6": {
              inputTokens: 500,
              cacheReadInputTokens: 2000,
              cacheCreationInputTokens: 400,
              outputTokens: 250,
            },
          },
        },
      } as ProviderRuntimeEvent,
    });

    // Antigravity turn with missing token usage fields -> separate estimate ONLY
    ledger.recordModelCall({
      instanceId: agyId,
      provider: ProviderDriverKind.make("antigravity"),
      nativeTurnId: "ag-1",
      callKind: "request",
      promptBytes: 800,
      task: { chatId: ThreadId.make("a-1"), requestId: TurnId.make("ar-1") },
      atMs: now,
    });
    ledger.recordReplyBytes({
      instanceId: agyId,
      nativeTurnId: "ag-1",
      bytes: 200,
    });
    ledger.recordProviderEvent({
      instanceId: agyId,
      provider: ProviderDriverKind.make("antigravity"),
      atMs: (now += 500),
      event: {
        eventId: EventId.make("ag-evt-1"),
        provider: ProviderDriverKind.make("antigravity"),
        providerInstanceId: agyId,
        threadId: ThreadId.make("shared-host:antigravity-main"),
        turnId: TurnId.make("ag-1"),
        createdAt: new Date(now).toISOString(),
        type: "turn.completed",
        payload: { state: "completed" },
      } as ProviderRuntimeEvent,
    });
    ledger.recordTaskTerminal({
      instanceId: agyId,
      chatId: ThreadId.make("a-1"),
      requestId: TurnId.make("ar-1"),
      status: "completed",
      atMs: (now += 200),
    });

    const snap = ledger.snapshot(now);
    const claudeHost = snap.hosts.find((h) => h.instanceId === claudeId)!;
    const agyHost = snap.hosts.find((h) => h.instanceId === agyId)!;

    assertHostConservation(claudeHost);
    assertHostConservation(agyHost);

    expect(claudeHost.model).toBe("claude-sonnet-4-6");
    expect(claudeHost.hostTotal.origin).toBe("observed");
    expect(claudeHost.hostTotal.weightedUsage).toBe(
      computeWeightedUsage({
        uncachedInputTokens: 500,
        cacheWriteTokens: 400,
        cachedInputTokens: 2000,
        outputTokens: 250,
      }),
    );
    expect(claudeHost.hostTotal.estimatedWeightedUsage).toBe(0);
    expect(claudeHost.unsupportedMetrics).toContain("reasoningTokens");

    // Estimated host keeps observed token totals strictly 0!
    expect(agyHost.hostTotal.origin).toBe("estimated");
    expect(agyHost.hostTotal.uncachedInputTokens).toBe(0);
    expect(agyHost.hostTotal.outputTokens).toBe(0);
    expect(agyHost.hostTotal.weightedUsage).toBe(0);
    expect(agyHost.hostTotal.estimatedInputTokens).toBe(200);
    expect(agyHost.hostTotal.estimatedOutputTokens).toBe(50);
    expect(agyHost.hostTotal.estimatedWeightedUsage).toBe(
      computeWeightedUsage({ uncachedInputTokens: 200, outputTokens: 50 }),
    );
    expect(agyHost.unsupportedMetrics).toContain("providerTokenUsage");
  });

  it("saves a burst of requests once, and what is left when the server stops", () => {
    vi.useFakeTimers();
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "shared-usage-ledger-test-"));
    const persistPath = NodePath.join(tmpDir, "shared-usage-ledger.json");
    try {
      const now = 1_760_000_000_000;
      const ledger = new SharedUsageLedger({ persistPath, nowMs: () => now });
      const save = vi.spyOn(ledger, "saveToDisk");
      const savedCalls = () =>
        new SharedUsageLedger({ persistPath, nowMs: () => now }).snapshot(now).hosts[0]?.hostTotal
          .modelCalls;
      const request = (id: string) => {
        const task = { chatId: ThreadId.make(`chat-${id}`), requestId: TurnId.make(`req-${id}`) };
        ledger.recordModelCall({
          instanceId: codexId,
          provider: ProviderDriverKind.make("codex"),
          nativeTurnId: id,
          callKind: "request",
          promptBytes: 100,
          task,
          atMs: now,
        });
        ledger.recordTaskTerminal({ instanceId: codexId, ...task, status: "completed", atMs: now });
      };

      for (let n = 0; n < 10; n += 1) request(`burst-${n}`);
      expect(save).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2_000);
      expect(save).toHaveBeenCalledTimes(1);
      expect(savedCalls()).toBe(10);

      request("last");
      ledger.savePending();
      expect(savedCalls()).toBe(11);
      // Nothing is left to save, now or on the timer.
      ledger.savePending();
      vi.advanceTimersByTime(60_000);
      expect(save).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces disabled budgets, boundary crossings, sustained hysteresis, anti-storm cooldown, restart persistence, and payload privacy", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "shared-usage-ledger-test-"));
    const persistPath = NodePath.join(tmpDir, "shared-usage-ledger.json");
    try {
      let now = 1_760_000_000_000;
      let budget: SharedUsageBudgetConfig = {
        ...DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
        enabled: false,
        windowMinutes: 60,
        maxWeightedUsage: 1000,
        maxModelCalls: 3,
        sustainedBreachesRequired: 2,
        cooldownMinutes: 30,
      };

      const ledger = new SharedUsageLedger({
        persistPath,
        getBudgetConfig: () => budget,
        nowMs: () => now,
      });

      const emitTurn = (id: string, inputTokens: number) => {
        ledger.recordModelCall({
          instanceId: codexId,
          provider: ProviderDriverKind.make("codex"),
          nativeTurnId: id,
          callKind: "request",
          promptBytes: 100,
          task: { chatId: ThreadId.make(`chat-${id}`), requestId: TurnId.make(`req-${id}`) },
          atMs: now,
        });
        ledger.recordProviderEvent({
          instanceId: codexId,
          provider: ProviderDriverKind.make("codex"),
          atMs: (now += 100),
          event: {
            eventId: EventId.make(`evt-${id}`),
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexId,
            threadId: ThreadId.make("shared-host:codex-main"),
            turnId: TurnId.make(id),
            createdAt: new Date(now).toISOString(),
            type: "turn.completed",
            payload: { state: "completed", turnUsage: { inputTokens, outputTokens: 0 } },
          } as ProviderRuntimeEvent,
        });
      };

      // 1. Disabled budget produces ZERO alerts even above threshold.
      emitTurn("disabled-1", 600);
      emitTurn("disabled-2", 600);
      emitTurn("disabled-3", 600);
      expect(ledger.snapshot(now).alerts).toHaveLength(0);

      // Reset and enable budget with exact boundary testing.
      ledger.reset();
      budget = { ...budget, enabled: true };

      // 999 < 1000 (just below threshold) -> 0 breaches
      emitTurn("b1", 999);
      expect(ledger.snapshot(now).alerts).toHaveLength(0);

      // +1 -> reaches 1000 (exact boundary crossing): 1st consecutive breach (< 2 required) -> still 0 alerts
      emitTurn("b2", 1);
      expect(ledger.snapshot(now).alerts).toHaveLength(0);

      // +1 -> 2nd consecutive breach (>= 2 required) -> fires EXACTLY 1 weightedUsage alert
      emitTurn("b3", 1);
      const afterFirstAlert = ledger.snapshot(now);
      const weightedAlerts1 = afterFirstAlert.alerts.filter((a) => a.metric === "weightedUsage");
      expect(weightedAlerts1).toHaveLength(1);
      expect(weightedAlerts1[0]!.advisoryNote).toContain("Advisory only");

      // 10 more consecutive breaches within 30m cooldown -> anti-storm suppresses ALL duplicates!
      for (let i = 0; i < 10; i += 1) {
        now += 10_000;
        emitTurn(`storm-${i}`, 50);
      }
      const duringCooldown = ledger.snapshot(now);
      expect(duringCooldown.alerts.filter((a) => a.metric === "weightedUsage")).toHaveLength(1);

      // Persist & reload (simulating server restart): totals, alerts, and cooldown survive!
      ledger.saveToDisk();
      const rawDisk = NodeFS.readFileSync(persistPath, "utf8");
      // Privacy check: no prompt/message payload fields persisted anywhere.
      expect(rawDisk).not.toContain("promptText");
      expect(rawDisk).not.toContain("replyText");
      expect(rawDisk).not.toContain("messageText");

      const restarted = new SharedUsageLedger({
        persistPath,
        getBudgetConfig: () => budget,
        nowMs: () => now,
      });
      const reloadedSnap = restarted.snapshot(now);
      expect(reloadedSnap.hosts[0]!.hostTotal.uncachedInputTokens).toBe(
        duringCooldown.hosts[0]!.hostTotal.uncachedInputTokens,
      );
      expect(reloadedSnap.alerts.filter((a) => a.metric === "weightedUsage")).toHaveLength(1);

      // Breach immediately after restart while still inside cooldown -> STILL suppressed (no restart alert storm).
      now += 60_000;
      restarted.recordModelCall({
        instanceId: codexId,
        provider: ProviderDriverKind.make("codex"),
        nativeTurnId: "post-restart-1",
        callKind: "request",
        promptBytes: 100,
        task: { chatId: ThreadId.make("chat-pr"), requestId: TurnId.make("req-pr") },
        atMs: now,
      });
      expect(
        restarted.snapshot(now).alerts.filter((a) => a.metric === "weightedUsage"),
      ).toHaveLength(1);

      // Advance past 30m cooldown (within 60m window) -> next breach is allowed to fire a fresh alert.
      now += 31 * 60_000;
      restarted.recordModelCall({
        instanceId: codexId,
        provider: ProviderDriverKind.make("codex"),
        nativeTurnId: "post-cooldown-1",
        callKind: "request",
        promptBytes: 100,
        task: { chatId: ThreadId.make("chat-pc"), requestId: TurnId.make("req-pc") },
        atMs: now,
      });
      expect(
        restarted.snapshot(now).alerts.filter((a) => a.metric === "weightedUsage"),
      ).toHaveLength(2);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
