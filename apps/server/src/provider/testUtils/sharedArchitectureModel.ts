// @effect-diagnostics preferSchemaOverJson:off - Reads the adapter's own protocol envelopes.
/**
 * A deterministic model of one provider account, for comparing single-agent designs.
 *
 * Every design gets the same tasks with the same steps. The shared conversation runs through
 * the real adapter, so its prompts, wake-ups, queue and rotation are the shipped ones, and only
 * the agent behind it is scripted. Separate sessions use the real admission rules.
 */
import { ThreadId, TurnId, RuntimeItemId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ProviderAdapterRequestError } from "../Errors.ts";
import type { SharedConversationOptions } from "../Layers/sharedConversation.ts";
import { countPeopleInARow, nextTurn, type AdmissionLimits } from "../sharedAdmission.ts";
import { publishSharedThreadObservation } from "../sharedConversationRegistry.ts";
import { computeWeightedUsage } from "../sharedUsageLedger.ts";
import { makeFleet, settle } from "./sharedFleet.ts";

/** One model call and the tool it asks for. */
export interface Step {
  readonly modelMs: number;
  readonly outputTokens: number;
  readonly toolMs: number;
  readonly toolTokens: number;
  /** The tool is a long process, such as a build, that the agent can walk away from. */
  readonly longProcess?: boolean;
}

export interface Task {
  readonly id: string;
  readonly chat: string;
  readonly background: boolean;
  /** When the message is sent, or how long after `after` finished. */
  readonly at: number;
  readonly after?: string;
  /** Not sent before this time either. */
  readonly earliest?: number;
  readonly promptTokens: number;
  readonly steps: ReadonlyArray<Step>;
}

export interface Workload {
  readonly name: string;
  readonly tasks: ReadonlyArray<Task>;
}

/** What nobody outside the provider knows for sure. Every result is shown for each. */
export interface CostAssumptions {
  readonly name: string;
  readonly cacheTtlMs: number;
  /** A new session finds the instructions and tool list in the cache. */
  readonly sharesPrefix: boolean;
}

/** How the scripted agent behaves. */
export interface AgentAssumptions {
  /** Chats that one model call can move forward when several are open. */
  readonly chatsPerCall: number;
  /** What a chat reads again after it lost its history. */
  readonly reReadTokens: number;
}

export interface TokenUse {
  uncached: number;
  cacheWrite: number;
  cached: number;
  output: number;
}

export interface DesignResult {
  readonly finished: number;
  readonly expected: number;
  readonly duplicateFinals: number;
  readonly misrouted: number;
  readonly modelCalls: number;
  readonly overheadCalls: number;
  /** The most agents that were open for work at the same time. */
  readonly peakAgents: number;
  readonly sessions: number;
  readonly refusals: number;
  readonly failures: ReadonlyArray<string>;
  /** For people's messages: sent until the agent first acted on it. */
  readonly personWaits: ReadonlyArray<number>;
  readonly backgroundWaits: ReadonlyArray<number>;
  /** For people's messages: sent until answered. */
  readonly personFinishes: ReadonlyArray<number>;
  readonly endedAt: number;
  readonly use: Readonly<Record<string, TokenUse>>;
}

/** Instructions and tool list at the head of every session. */
export const PREFIX_TOKENS = 22_000;
/** Every design compacts here, so that none gets smaller calls for free. */
export const COMPACT_AT_TOKENS = 200_000;
const COMPACTED_TOKENS = 12_000;
const COMPACTION_OUTPUT_TOKENS = 2_000;
const FINAL_TOKENS = 300;
/** The message that tells a separate session its process is done. */
const WAKE_TOKENS = 60;
/** The JSON around a reply in the shared conversation, and its "working" and "waiting" lines. */
const REPLY_FRAME_TOKENS = 45;
/** Far longer than any workload, so a run that gets here is stuck. */
const GIVE_UP_AFTER_MS = 40 * 60 * 60_000;
const HANDOFF_BYTES = 3_000;
const HISTORY_MARK = "[earlier messages]";
const ONE_AT_A_TIME: AdmissionLimits = { active: 1, background: 1 };
const LIMIT_MESSAGE = "You've hit your session limit · resets later";

const tokensIn = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);

export const weightedUse = (use: TokenUse) =>
  computeWeightedUsage({
    uncachedInputTokens: use.uncached,
    cacheWriteTokens: use.cacheWrite,
    cachedInputTokens: use.cached,
    outputTokens: use.output,
  });

/** Counts the same calls under every cost assumption at once. */
class Meter {
  calls = 0;
  overheadCalls = 0;
  readonly use: Record<string, TokenUse> = {};
  private readonly prefixReadAt = new Map<string, number>();
  readonly costs: ReadonlyArray<CostAssumptions>;
  constructor(costs: ReadonlyArray<CostAssumptions>) {
    this.costs = costs;
    for (const { name } of costs)
      this.use[name] = { uncached: 0, cacheWrite: 0, cached: 0, output: 0 };
  }
  call(session: Session, at: number, input: number, output: number, overhead: boolean) {
    this.calls += 1;
    if (overhead) this.overheadCalls += 1;
    for (const cost of this.costs) {
      const use = this.use[cost.name]!;
      const warm = at - session.lastCallAt <= cost.cacheTtlMs;
      const prefixWarm =
        cost.sharesPrefix &&
        at - (this.prefixReadAt.get(cost.name) ?? -Infinity) <= cost.cacheTtlMs;
      const cached = warm ? PREFIX_TOKENS + session.cachedTokens : prefixWarm ? PREFIX_TOKENS : 0;
      use.cached += cached;
      use.cacheWrite += PREFIX_TOKENS + session.tokens + input - cached;
      use.output += output;
      this.prefixReadAt.set(cost.name, at);
    }
    session.tokens += input;
    session.cachedTokens = session.tokens;
    session.tokens += output;
    session.lastCallAt = at;
  }
}

class Session {
  /** Conversation so far, without the prefix. */
  tokens = 0;
  cachedTokens = 0;
  lastCallAt = -Infinity;
  /** Returns whether the history was replaced by a summary. */
  compactIfFull(meter: Meter, at: number) {
    if (PREFIX_TOKENS + this.tokens < COMPACT_AT_TOKENS) return false;
    meter.call(this, at, 0, COMPACTION_OUTPUT_TOKENS, true);
    this.tokens = COMPACTED_TOKENS;
    this.cachedTokens = 0;
    return true;
  }
}

const reReadStep = (tokens: number): Step => ({
  modelMs: 8_000,
  outputTokens: 150,
  toolMs: 1_000,
  toolTokens: tokens,
});

const sendTime = (task: Task, finishedAt: ReadonlyMap<string, number>) =>
  task.after === undefined
    ? task.at
    : Math.max(task.earliest ?? 0, (finishedAt.get(task.after) ?? Infinity) + task.at);

interface Waits {
  readonly person: number[];
  readonly background: number[];
}
const recordWait = (waits: Waits, task: Task, ms: number) =>
  (task.background ? waits.background : waits.person).push(ms);

/** An account that sells only so much usage per window. */
export interface AccountWindow {
  readonly capacity: number;
  readonly windowMs: number;
  /** Which cost assumption the provider bills by. */
  readonly billedAs: string;
}

class Allowance {
  private spentBefore = 0;
  private windowStart = 0;
  refusals = 0;
  private readonly window: AccountWindow | undefined;
  private readonly meter: Meter;
  constructor(window: AccountWindow | undefined, meter: Meter) {
    this.window = window;
    this.meter = meter;
  }
  usedPercent(at: number): number {
    if (!this.window) return 0;
    const spent = weightedUse(this.meter.use[this.window.billedAs]!);
    while (at >= this.windowStart + this.window.windowMs) {
      this.windowStart += this.window.windowMs;
      this.spentBefore = spent;
    }
    return ((spent - this.spentBefore) / this.window.capacity) * 100;
  }
  resetAt() {
    return this.windowStart + (this.window?.windowMs ?? Infinity);
  }
}

/** Whether background work has to wait, and until when at the latest. */
export type PaceBackground = (usage: {
  readonly usedPercent: number;
  readonly resetAt: number;
  readonly windowMs: number;
  readonly at: number;
}) => number | null;

/**
 * Design 3: each chat keeps its own session and one turn runs at a time. An ordinary tool keeps
 * the slot, because the turn goes on by itself when it ends. A long process gives the slot away:
 * the turn ends there, and the rest of the task lines up again once the process is done.
 */
export function runSeparateSessions(input: {
  readonly workload: Workload;
  readonly costs: ReadonlyArray<CostAssumptions>;
  readonly account?: AccountWindow;
  readonly pace?: PaceBackground;
}): DesignResult {
  const { workload, account, pace } = input;
  const meter = new Meter(input.costs);
  const allowance = new Allowance(account, meter);
  const sessions = new Map<string, Session>();
  const waits: Waits = { person: [], background: [] };
  const finishedAt = new Map<string, number>();
  const personFinishes: number[] = [];
  const upcoming = [...workload.tasks];
  interface Waiting {
    readonly task: Task;
    readonly since: number;
    readonly background: boolean;
    readonly urgent: false;
    readonly paced: boolean;
    /** Steps done before the slot was given away. */
    readonly done: number;
    /** What the session has to read first. */
    readonly unread: number;
  }
  let waiting: Waiting[] = [];
  let asleep: Array<{ readonly wakesAt: number; readonly turn: Waiting }> = [];
  let peopleInARow = 0;
  let at = 0;
  const sentAt = (task: Task) => sendTime(task, finishedAt);
  while (at < GIVE_UP_AFTER_MS) {
    for (const task of upcoming.filter((next) => sentAt(next) <= at)) {
      upcoming.splice(upcoming.indexOf(task), 1);
      waiting.push({
        task,
        since: sentAt(task),
        background: task.background,
        urgent: false,
        paced: false,
        done: 0,
        unread: task.promptTokens,
      });
    }
    waiting.push(...asleep.filter(({ wakesAt }) => wakesAt <= at).map(({ turn }) => turn));
    asleep = asleep.filter(({ wakesAt }) => wakesAt > at);
    const usedPercent = allowance.usedPercent(at);
    const heldUntil = account
      ? (pace?.({ usedPercent, resetAt: allowance.resetAt(), windowMs: account.windowMs, at }) ??
        null)
      : null;
    // Work that has begun is never paced, as in the adapter.
    waiting = waiting.map((turn) => ({
      ...turn,
      paced: turn.background && turn.done === 0 && heldUntil !== null,
    }));
    const next = nextTurn({
      waiting,
      peopleInARow,
      active: 0,
      activeBackground: 0,
      limits: ONE_AT_A_TIME,
    });
    if (!next) {
      const wake = Math.min(
        ...upcoming.map(sentAt),
        ...asleep.map(({ wakesAt }) => wakesAt),
        waiting.length > 0 ? heldUntil! : Infinity,
      );
      if (!Number.isFinite(wake)) break;
      at = Math.max(at + 1, wake);
      continue;
    }
    if (usedPercent >= 100) {
      allowance.refusals += 1;
      at = allowance.resetAt();
      continue;
    }
    waiting = waiting.filter((turn) => turn !== next);
    peopleInARow = countPeopleInARow(peopleInARow, next, waiting);
    const { task } = next;
    const session = sessions.get(task.chat) ?? new Session();
    sessions.set(task.chat, session);
    let { unread } = next;
    let gaveSlotAway = false;
    for (const [index, step] of task.steps.entries()) {
      if (index < next.done) continue;
      if (allowance.usedPercent(at) >= 100) {
        allowance.refusals += 1;
        at = allowance.resetAt();
      }
      session.compactIfFull(meter, at);
      meter.call(session, at, unread, step.outputTokens, false);
      at += step.modelMs;
      if (index === 0) recordWait(waits, task, at - next.since);
      unread = step.toolTokens;
      if (step.longProcess) {
        const turn = { ...next, done: index + 1, unread: unread + WAKE_TOKENS };
        asleep.push({ wakesAt: at + step.toolMs, turn });
        gaveSlotAway = true;
        break;
      }
      at += step.toolMs;
    }
    if (gaveSlotAway) continue;
    meter.call(session, at, unread, FINAL_TOKENS, false);
    at += 5_000;
    finishedAt.set(task.id, at);
    if (!task.background) personFinishes.push(at - next.since);
  }
  return {
    finished: finishedAt.size,
    expected: workload.tasks.length,
    duplicateFinals: 0,
    misrouted: 0,
    modelCalls: meter.calls,
    overheadCalls: meter.overheadCalls,
    // This model runs one turn to its end before the next, so there is no second one to count.
    peakAgents: 1,
    sessions: sessions.size,
    refusals: allowance.refusals,
    failures: [],
    personWaits: waits.person,
    backgroundWaits: waits.background,
    personFinishes,
    endedAt: at,
    use: meter.use,
  };
}

/**
 * Designs 1 and 2: every chat in one conversation, through the real adapter. Once the agent has
 * a turn it works through its open requests, a person's first, and takes in new messages
 * between two steps.
 */
export const runSharedConversation = Effect.fn("runSharedConversation")(function* (input: {
  readonly workload: Workload;
  readonly costs: ReadonlyArray<CostAssumptions>;
  readonly agent: AgentAssumptions;
  readonly shared: SharedConversationOptions;
  /** Off for the design as it was, which served every message in order of arrival. */
  readonly tellsPeopleApart: boolean;
  readonly account?: AccountWindow;
}) {
  const { workload, agent } = input;
  const meter = new Meter(input.costs);
  const allowance = new Allowance(input.account, meter);
  const waits: Waits = { person: [], background: [] };
  const finishedAt = new Map<string, number>();
  const personFinishes: number[] = [];
  const finals = new Map<string, number>();

  interface Open {
    readonly task: Task;
    readonly requestId: TurnId;
    readonly steps: ReadonlyArray<Step>;
    done: number;
    /** A long process the agent walked away from. */
    waitsUntil: number | undefined;
    seenAliveAt: number;
  }
  const open = new Map<ThreadId, Open>();
  const taskOf = new Map<ThreadId, { task: Task; since: number }>();
  let session = new Session();
  let sessions = 0;
  let unread = 0;
  let turn: TurnId | undefined;
  /** The model call or tool under way. */
  let step: { readonly endsAt: number; readonly finish: () => void } | undefined;
  let at = 0;
  let itemSeq = 0;
  let misrouted = 0;
  /** Chats a nudge asked about. The agent says where each stands with its next call. */
  const asked = new Set<ThreadId>();
  const failures: string[] = [];

  let peakAgents = 0;
  const fleet = yield* makeFleet({
    provider: "claudeAgent",
    shared: input.shared,
    onPrompt: ({ raw, envelope }, turnId) => {
      turn = turnId;
      unread += tokensIn(raw);
      const { chatId, requestId } = envelope;
      const sent = chatId ? taskOf.get(chatId) : undefined;
      if (envelope.type !== "request" || !chatId || !requestId || !sent) {
        // Whoever it lists gets looked at again.
        for (const listed of envelope.pending ?? []) {
          const entry = open.get(listed.chatId);
          if (entry && entry.requestId !== listed.requestId) misrouted += 1;
          if (entry) asked.add(listed.chatId);
        }
        return;
      }
      const lostHistory = "historyNote" in envelope || raw.includes(HISTORY_MARK);
      open.set(chatId, {
        task: sent.task,
        requestId,
        steps:
          lostHistory && agent.reReadTokens > 0
            ? [reReadStep(agent.reReadTokens), ...sent.task.steps]
            : sent.task.steps,
        done: 0,
        waitsUntil: undefined,
        seenAliveAt: at,
      });
    },
    onConversation: (openAgents) => {
      peakAgents = Math.max(peakAgents, openAgents);
      session = new Session();
      sessions += 1;
      unread = 0;
      turn = undefined;
      step = undefined;
    },
    onSend: () =>
      Effect.suspend(() => {
        if (allowance.usedPercent(at) < 100) return Effect.void;
        allowance.refusals += 1;
        return Effect.fail(
          new ProviderAdapterRequestError({
            provider: "claudeAgent",
            method: "turn/start",
            detail: LIMIT_MESSAGE,
          }),
        );
      }),
  });

  const spend = (tokens: number, overhead = false) => {
    if (session.compactIfFull(meter, at)) {
      fleet.emitHost("thread.state.changed", { state: "compacted" });
    }
    meter.call(session, at, unread, tokens, overhead);
    unread = 0;
    fleet.emitHost("thread.token-usage.updated", {
      usage: { usedTokens: PREFIX_TOKENS + session.tokens },
    });
    if (!input.account) return;
    fleet.emitHost("account.rate-limits.updated", {
      rateLimits: {
        rate_limit_info: {
          status: allowance.usedPercent(at) >= 100 ? "rejected" : "allowed",
          rateLimitType: "five_hour",
          utilization: Math.min(1, allowance.usedPercent(at) / 100),
          resetsAt: Math.ceil((fleet.startedAt + allowance.resetAt()) / 1_000),
        },
      },
    });
  };
  const runnable = () =>
    [...open]
      .filter(([, entry]) => entry.waitsUntil === undefined)
      .sort(
        ([, a], [, b]) => Number(a.task.background) - Number(b.task.background) || a.done - b.done,
      );

  const answerNudges = () => {
    for (const chat of asked) {
      const entry = open.get(chat);
      if (!entry) continue;
      fleet.reply(chat, entry.requestId, entry.waitsUntil === undefined ? "working" : "waiting");
    }
    asked.clear();
  };

  /** Starts the agent's next model call, or ends its turn. */
  const think = () => {
    if (allowance.usedPercent(at) >= 100) {
      allowance.refusals += 1;
      turn = undefined;
      fleet.emitHost("turn.completed", { state: "failed", errorMessage: LIMIT_MESSAGE });
      return;
    }
    const chosen = runnable().slice(0, agent.chatsPerCall);
    if (chosen.length === 0) {
      if (unread > 0) {
        // A nudge with nothing to do yet still costs a call.
        spend(REPLY_FRAME_TOKENS * Math.max(1, asked.size), true);
        answerNudges();
      }
      step = undefined;
      turn = undefined;
      fleet.emitHost("turn.completed", { state: "completed" });
      return;
    }
    let output = REPLY_FRAME_TOKENS * asked.size;
    let modelMs = 0;
    for (const [, entry] of chosen) {
      const next = entry.steps[entry.done];
      output += next ? next.outputTokens : FINAL_TOKENS + REPLY_FRAME_TOKENS;
      if (entry.done === 0) output += REPLY_FRAME_TOKENS;
      modelMs = Math.max(modelMs, next?.modelMs ?? 5_000);
    }
    spend(output);
    step = {
      endsAt: at + modelMs,
      finish: () => {
        answerNudges();
        let toolMs = 0;
        const items: RuntimeItemId[] = [];
        for (const [chat, entry] of chosen) {
          if (entry.done === 0) {
            recordWait(waits, entry.task, at - taskOf.get(chat)!.since);
            fleet.reply(chat, entry.requestId, "working");
          }
          const next = entry.steps[entry.done];
          entry.done += 1;
          if (!next) {
            fleet.reply(chat, entry.requestId, "final", `Finished ${entry.task.id}`);
            open.delete(chat);
            continue;
          }
          unread += next.toolTokens;
          if (next.longProcess) {
            entry.waitsUntil = at + next.toolMs;
            entry.seenAliveAt = at;
            publishSharedThreadObservation(chat, {
              kind: "process.started",
              processId: `${entry.task.id}-${entry.done}`,
              label: "build",
            });
            fleet.reply(chat, entry.requestId, "waiting");
            continue;
          }
          toolMs = Math.max(toolMs, next.toolMs);
          const itemId = RuntimeItemId.make(`tool-${++itemSeq}`);
          items.push(itemId);
          fleet.emitHost(
            "item.started",
            {
              itemType: "command_execution",
              data: { command: "run", cwd: `/worktrees/${chat}` },
            },
            { itemId },
          );
        }
        if (toolMs === 0) {
          step = undefined;
          return;
        }
        step = {
          endsAt: at + toolMs,
          finish: () => {
            for (const itemId of items) {
              fleet.emitHost("item.completed", { itemType: "command_execution" }, { itemId });
            }
            step = undefined;
          },
        };
      },
    };
  };

  const upcoming = [...workload.tasks];
  const sentAt = (task: Task) => sendTime(task, finishedAt);
  const seenChats = new Set<string>();
  let seenEvents = 0;
  while (at < GIVE_UP_AFTER_MS && finishedAt.size < workload.tasks.length) {
    for (const event of fleet.emitted.slice(seenEvents)) {
      if (event.type !== "turn.completed") continue;
      const sent = taskOf.get(event.threadId);
      if (!sent) continue;
      if (event.payload.state !== "completed") {
        failures.push(`${sent.task.id}: ${event.payload.errorMessage ?? event.payload.state}`);
        continue;
      }
      finals.set(sent.task.id, (finals.get(sent.task.id) ?? 0) + 1);
      finishedAt.set(sent.task.id, at);
      if (!sent.task.background) personFinishes.push(at - sent.since);
    }
    seenEvents = fleet.emitted.length;
    for (const task of upcoming.filter((next) => sentAt(next) <= at)) {
      upcoming.splice(upcoming.indexOf(task), 1);
      const threadId = ThreadId.make(`${workload.name}-${task.chat}`);
      yield* Effect.gen(function* () {
        const returning = seenChats.has(task.chat) && !(yield* fleet.adapter.hasSession(threadId));
        seenChats.add(task.chat);
        if (!(yield* fleet.adapter.hasSession(threadId))) yield* fleet.open(threadId);
        const text = "x".repeat(task.promptTokens * 4);
        const message = {
          threadId,
          input: returning ? `${HISTORY_MARK}${"h".repeat(HANDOFF_BYTES)}${text}` : text,
          ...(input.tellsPeopleApart
            ? { messageId: `${task.background ? "vibe:" : "message:"}${task.id}` as never }
            : {}),
        };
        yield* fleet.adapter.withTurnAdmission!(
          message,
          Effect.suspend(() => {
            taskOf.set(threadId, { task, since: sentAt(task) });
            return fleet.adapter.sendTurn(message);
          }).pipe(Effect.map((turnStarted) => ({ turn: turnStarted }))),
        );
      }).pipe(
        // The server sends again when a chat's session closed as its message arrived.
        Effect.retry({
          times: 1,
          while: (error) => error._tag === "ProviderAdapterSessionClosedError",
        }),
        Effect.catch((error) => Effect.sync(() => failures.push(`${task.id}: ${error.message}`))),
        Effect.forkScoped,
      );
    }
    yield* settle;
    for (const [chat, entry] of open) {
      if (entry.waitsUntil === undefined) continue;
      const processId = `${entry.task.id}-${entry.done}`;
      if (entry.waitsUntil > at) {
        if (at - entry.seenAliveAt < 60_000) continue;
        entry.seenAliveAt = at;
        publishSharedThreadObservation(chat, { kind: "process.alive", processId });
        continue;
      }
      entry.waitsUntil = undefined;
      publishSharedThreadObservation(chat, {
        kind: "process.exited",
        processId,
        label: "build",
        exitCode: 0,
      });
    }
    if (step && step.endsAt <= at) step.finish();
    yield* settle;
    if (!step && turn) think();
    yield* settle;
    if (step && step.endsAt <= at) continue;
    const due = [
      step?.endsAt ?? Infinity,
      ...upcoming.map(sentAt),
      ...[...open.values()].map((entry) => entry.waitsUntil ?? Infinity),
    ];
    const next = Math.min(at + 15_000, ...due.map((time) => Math.max(time, at + 1)));
    yield* fleet.advance(next - at, 15_000);
    at = next;
  }
  for (const task of workload.tasks) {
    if (!finishedAt.has(task.id) && !failures.some((line) => line.startsWith(`${task.id}:`))) {
      failures.push(`${task.id}: never finished${upcoming.includes(task) ? ", never sent" : ""}`);
    }
  }
  const extraFinals = [...finals.values()].filter((count) => count > 1).length;
  return {
    finished: finishedAt.size,
    expected: workload.tasks.length,
    duplicateFinals: extraFinals,
    misrouted,
    modelCalls: meter.calls,
    overheadCalls: meter.overheadCalls,
    peakAgents,
    sessions,
    refusals: allowance.refusals,
    failures,
    personWaits: waits.person,
    backgroundWaits: waits.background,
    personFinishes,
    endedAt: at,
    use: meter.use,
  } satisfies DesignResult;
});
