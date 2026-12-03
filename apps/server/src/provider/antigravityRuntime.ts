import {
  ProviderDriverKind,
  RuntimeItemId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeEventBase,
  type ProviderTurnUsage,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import {
  ANTIGRAVITY_TOOL_OUTPUT_MAX_CHARS,
  normalizeAntigravityToolPayload,
  type AntigravityToolFields,
} from "@t3tools/shared/antigravityTools";
import type {
  AntigravityEvent,
  AntigravityStepUpdateEvent,
  AntigravityUsage,
} from "./antigravityProtocol.ts";

export const ANTIGRAVITY_DRIVER_KIND = ProviderDriverKind.make("antigravity");

/**
 * Context windows `agy` never reports, keyed by model-slug prefix.
 *
 * The stream carries per-call token counts but nothing about the window
 * those counts sit in, so without this the meter can only show a raw token
 * total with no percentage. Slugs embed an effort suffix
 * (`gemini-3.8-flash-low`), so match on the family prefix rather than the
 * whole slug. An unknown family yields no `maxTokens`, and the meter falls
 * back to counting tokens rather than guessing a limit.
 */
const ANTIGRAVITY_CONTEXT_WINDOWS: ReadonlyArray<readonly [prefix: string, tokens: number]> = [
  ["gemini-", 1_048_576],
  ["claude-", 200_000],
  ["gpt-oss-120b", 131_072],
];

export function antigravityContextWindowTokens(
  model: string | null | undefined,
): number | undefined {
  const slug = model?.trim().toLowerCase();
  if (!slug) return undefined;
  return ANTIGRAVITY_CONTEXT_WINDOWS.find(([prefix]) => slug.startsWith(prefix))?.[1];
}

/** Running token totals for one native conversation, carried across turns. */
export interface AntigravityUsageTally {
  /** Sum of every completed turn's `result.usage.total_tokens`. */
  readonly settledTokens: number;
  /** Sum of the step totals seen so far in the turn in flight. */
  readonly turnTokens: number;
  /** The most recent model call, whose prompt size is the live context. */
  readonly lastStep: AntigravityUsage | null;
}

export const EMPTY_ANTIGRAVITY_USAGE_TALLY: AntigravityUsageTally = {
  settledTokens: 0,
  turnTokens: 0,
  lastStep: null,
};

function nonNegative(value: number): number {
  return Math.max(0, Math.round(value));
}

/**
 * Every token a call read and wrote. `total_tokens` leaves cache reads out:
 * agy 1.5.12 reported input 2,132 + output 443 = total 2,575 beside 153,804
 * cached, so taking the total alone put a 156k context at 0% of the meter.
 * Cache reads are added unless the total already covers them.
 */
function usageTotal(usage: AntigravityUsage): number {
  const explicit = nonNegative(usage.totalTokens);
  const input = nonNegative(usage.inputTokens);
  const output = nonNegative(usage.outputTokens);
  const cached = nonNegative(usage.cacheReadTokens);
  const counted = explicit > 0 ? explicit : input + output + nonNegative(usage.thinkingTokens);
  if (counted <= 0 && cached <= 0) return 0;
  return cached > 0 && explicit >= input + output + cached ? explicit : counted + cached;
}

/**
 * Computes one turn's usage from a persistent `agy` process's cumulative
 * `result.usage`. When `previous` is null (first turn of the process) or any
 * counter moves backwards (a non-cumulative emitter), returns `current` as-is.
 */
export function diffAntigravityResultUsage(
  current: AntigravityUsage,
  previous: AntigravityUsage | null,
): AntigravityUsage {
  if (previous === null) return current;
  const inputTokens = current.inputTokens - previous.inputTokens;
  const outputTokens = current.outputTokens - previous.outputTokens;
  const thinkingTokens = current.thinkingTokens - previous.thinkingTokens;
  const cacheReadTokens = current.cacheReadTokens - previous.cacheReadTokens;
  const totalTokens = current.totalTokens - previous.totalTokens;
  if (
    inputTokens < 0 ||
    outputTokens < 0 ||
    thinkingTokens < 0 ||
    cacheReadTokens < 0 ||
    totalTokens < 0
  ) {
    return current;
  }
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    totalTokens,
  };
}

/**
 * A turn's usage for project statistics, from the `result` frame's aggregate.
 * Thinking is part of the output agy reports (the total is input plus
 * output), and Antigravity charges no cache writes.
 */
export function antigravityTurnUsage(
  usage: AntigravityUsage,
  model: string | null | undefined,
): ProviderTurnUsage | null {
  const inputTokens = nonNegative(usage.inputTokens);
  const cachedInputTokens = nonNegative(usage.cacheReadTokens);
  const outputTokens = nonNegative(usage.outputTokens);
  if (inputTokens + cachedInputTokens + outputTokens === 0) return null;
  const reasoningTokens = Math.min(nonNegative(usage.thinkingTokens), outputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens: 0,
    outputTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(model?.trim() ? { model: model.trim() } : {}),
  };
}

/** Longest thought published, matching the ingestion cap for reasoning rows. */
export const ANTIGRAVITY_THINKING_MAX_CHARS = 16_000;
/** A thought still being written is republished once it has grown this much. */
const THINKING_PROGRESS_CHARS = 1_000;

interface StepThinking {
  text: string;
  published: string;
  mode: "unknown" | "cumulative" | "delta";
}

/**
 * Gemini's thinking for each response step of one turn.
 *
 * Each frame's `thinking` is read as either the whole thought so far or the
 * next piece of it, decided by the second frame: one that extends the first
 * is the whole, anything else is a piece. A thought is published when it
 * settles (the step's reply text starts, or the step ends), and on the way
 * when a long one grows by `THINKING_PROGRESS_CHARS`, so a durable row is
 * not rewritten on every token.
 */
export class AntigravityThinking {
  private readonly steps = new Map<number, StepThinking>();

  observe(
    event: AntigravityStepUpdateEvent,
  ): ReadonlyArray<{ readonly stepIndex: number; readonly text: string }> {
    if (event.stepType !== "agent_response" || event.stepIndex === null) return [];
    const step = this.steps.get(event.stepIndex) ?? { text: "", published: "", mode: "unknown" };
    this.steps.set(event.stepIndex, step);
    const piece = event.thinking ?? "";
    if (piece.length > 0) {
      if (step.text.length === 0) {
        step.text = piece;
      } else if (step.mode === "unknown") {
        step.mode = piece.startsWith(step.text) ? "cumulative" : "delta";
        step.text = step.mode === "cumulative" ? piece : step.text + piece;
      } else if (step.mode === "cumulative") {
        if (piece.length >= step.text.length) step.text = piece;
      } else {
        step.text += piece;
      }
    }
    const settled = event.state === "DONE" || (event.textDelta ?? "").length > 0;
    const grown = step.text.length - step.published.length >= THINKING_PROGRESS_CHARS;
    return settled || grown ? this.publish(event.stepIndex, step) : [];
  }

  /** Whatever has not been published yet, for a turn that ends mid-thought. */
  flush(): ReadonlyArray<{ readonly stepIndex: number; readonly text: string }> {
    return [...this.steps.entries()].flatMap(([stepIndex, step]) => this.publish(stepIndex, step));
  }

  private publish(
    stepIndex: number,
    step: StepThinking,
  ): ReadonlyArray<{ readonly stepIndex: number; readonly text: string }> {
    const text = step.text.trim();
    if (text.length === 0 || text === step.published) return [];
    step.published = text;
    return [{ stepIndex, text: text.slice(0, ANTIGRAVITY_THINKING_MAX_CHARS) }];
  }
}

/** The reasoning row for one step's thought, beside the step's reply text. */
export function antigravityThinkingEvent(
  base: ProviderRuntimeEventBase,
  thought: { readonly stepIndex: number; readonly text: string },
): ProviderRuntimeEvent {
  return {
    ...base,
    itemId: RuntimeItemId.make(`${base.turnId}:step:${thought.stepIndex}:thinking`),
    type: "item.updated",
    payload: { itemType: "reasoning", status: "inProgress", detail: thought.text, folded: true },
  };
}

/**
 * Fold one usage-bearing frame into the tally and derive the meter snapshot.
 *
 * A `step_update` usage describes the model call that produced that step, so
 * its total is the size of the live context: prompt (fresh plus cache hits)
 * and completion. The `result` usage is the turn's aggregate — summing it on
 * top of the steps would double count, so it only settles the running total
 * and re-reports the last step's context. Frames with no tokens produce no
 * snapshot: the meter treats zero as "unknown", not "empty".
 */
export function foldAntigravityUsage(input: {
  readonly tally: AntigravityUsageTally;
  readonly kind: "step_update" | "result";
  readonly usage: AntigravityUsage;
  readonly model: string | null | undefined;
}): { readonly tally: AntigravityUsageTally; readonly snapshot: ThreadTokenUsageSnapshot | null } {
  const total = usageTotal(input.usage);
  const maxTokens = antigravityContextWindowTokens(input.model);
  const tally: AntigravityUsageTally =
    input.kind === "step_update"
      ? {
          settledTokens: input.tally.settledTokens,
          turnTokens: input.tally.turnTokens + total,
          lastStep: total > 0 ? input.usage : input.tally.lastStep,
        }
      : {
          settledTokens: input.tally.settledTokens + Math.max(total, input.tally.turnTokens),
          turnTokens: 0,
          lastStep: input.tally.lastStep ?? (total > 0 ? input.usage : null),
        };
  const context = tally.lastStep;
  if (context === null) return { tally, snapshot: null };
  const usedTokens = usageTotal(context);
  if (usedTokens <= 0) return { tally, snapshot: null };
  const totalProcessedTokens = tally.settledTokens + tally.turnTokens;
  const inputTokens = nonNegative(context.inputTokens);
  const cachedInputTokens = nonNegative(context.cacheReadTokens);
  const outputTokens = nonNegative(context.outputTokens);
  const reasoningOutputTokens = nonNegative(context.thinkingTokens);
  return {
    tally,
    snapshot: {
      usedTokens,
      ...(totalProcessedTokens > usedTokens ? { totalProcessedTokens } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      inputTokens,
      cachedInputTokens,
      outputTokens,
      reasoningOutputTokens,
      lastUsedTokens: usedTokens,
      lastInputTokens: inputTokens,
      lastCachedInputTokens: cachedInputTokens,
      lastOutputTokens: outputTokens,
      lastReasoningOutputTokens: reasoningOutputTokens,
    },
  };
}

/** Map a native frame without replaying result.response over streamed text. */
export function mapAntigravityEvent(
  event: AntigravityEvent,
  base: ProviderRuntimeEventBase,
  options?: { readonly model?: string | null | undefined },
): ReadonlyArray<ProviderRuntimeEvent> {
  switch (event.kind) {
    case "init":
      return [
        {
          ...base,
          type: "session.started",
          payload: {
            ...(event.conversationId ? { resume: { conversationId: event.conversationId } } : {}),
            message: "Antigravity session started.",
          },
        },
      ];
    case "step_update": {
      const itemId = RuntimeItemId.make(`${base.turnId}:step:${event.stepIndex ?? "unknown"}`);
      if (event.stepType === "agent_response") {
        const events: ProviderRuntimeEvent[] = [];
        if (event.textDelta)
          events.push({
            ...base,
            itemId,
            type: "content.delta",
            payload: {
              streamKind: "assistant_text",
              delta: event.textDelta,
            },
          });
        if (event.state === "DONE")
          events.push({
            ...base,
            itemId,
            type: "item.completed",
            payload: {
              itemType: "assistant_message",
              status: "completed",
            },
          });
        return events;
      }
      if (event.stepType !== "tool") return [];
      const info = event.toolInfo;
      const name = info?.name ?? event.toolName;
      const failed = Boolean(info?.errorMessage || info?.errorType);
      const output = typeof info?.output === "string" ? info.output : undefined;
      // AGY's own names, argument keys and output report become the fields
      // the work log reads; see `antigravityTools`.
      const payload = normalizeAntigravityToolPayload({
        ...(output?.trim() ? { detail: output.slice(0, ANTIGRAVITY_TOOL_OUTPUT_MAX_CHARS) } : {}),
        data: {
          ...(event.stepIndex !== null ? { toolCallId: itemId } : {}),
          name,
          arguments: info?.parameters,
          output: output?.slice(0, ANTIGRAVITY_TOOL_OUTPUT_MAX_CHARS),
          subagents: event.subagents,
        },
      });
      const normalized: AntigravityToolFields = payload;
      const detail = info?.errorMessage ?? normalized.detail;
      return [
        {
          ...base,
          itemId,
          type: event.state === "DONE" ? "item.completed" : "item.updated",
          payload: {
            itemType: normalized.itemType ?? "dynamic_tool_call",
            // The CLI's own error outranks whatever the output looked like.
            status:
              failed || normalized.status === "failed"
                ? "failed"
                : event.state === "DONE"
                  ? "completed"
                  : "inProgress",
            title: normalized.title ?? name ?? "Tool call",
            ...(detail?.trim() ? { detail: detail.trim() } : {}),
            data: payload.data,
          },
        },
      ];
    }
    case "result": {
      if (event.status === "WAITING" || event.status === "RUNNING") return [];
      const turnUsage = event.usage ? antigravityTurnUsage(event.usage, options?.model) : null;
      return [
        {
          ...base,
          type: "turn.completed",
          payload: {
            state:
              event.status === "SUCCESS"
                ? "completed"
                : event.status === "CANCELED" || event.status === "INTERRUPTED"
                  ? "interrupted"
                  : "failed",
            ...(event.error?.trim() ? { errorMessage: event.error } : {}),
            ...(event.usage ? { usage: event.usage } : {}),
            ...(turnUsage ? { turnUsage } : {}),
          },
        },
      ];
    }
    case "unknown":
    case "malformed":
      return [];
  }
}
