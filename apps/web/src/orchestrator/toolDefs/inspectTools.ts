import type { ThreadSnapshot } from "../events";
import {
  DEFAULT_MESSAGE_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  MAX_MESSAGE_LIMIT,
  MAX_SEARCH_LIMIT,
  MAX_THREADS_PER_SEARCH,
  readThreadHistory,
  resolveLimit,
  searchThreadMessages,
  statusMessageTail,
  type ThreadSearchMatch,
} from "../threadHistory";
import { formatUsd } from "../usageTracking";
import {
  describePlanAloud,
  findActionablePlan,
  summarizeProposedPlan,
  type ProposedPlanSummary,
} from "../proposedPlan";
import { chooseProject, resolveTarget, summarize } from "./helpers";
import {
  OrchestratorToolError,
  type OrchestratorToolCall,
  type OrchestratorToolContext,
  type OrchestratorUsageReport,
  type ToolResult,
} from "./types";

// ── Usage formatting helpers ─────────────────────────────────────

interface UsageScope {
  readonly wantsProviders: boolean;
  readonly wantsVoice: boolean;
}

/** Under a minute is a real answer; "0 minutes" reads as a broken counter. */
function spokenMinutesPhrase(minutes: number): string {
  if (minutes < 1) return "under a minute";
  const rounded = Math.round(minutes);
  return `about ${rounded} minute${rounded === 1 ? "" : "s"}`;
}

/**
 * What to say about usage, as an instruction rather than a script.
 *
 * Read out in full, quota is a wall of numbers nobody asked for. The one thing
 * a person wants when they ask is the window closest to running out, so that
 * leads; everything else is in the payload if they follow up. Money is always
 * flagged as an estimate — the rates are this app's, not a bill.
 */
function describeUsageAloud(report: OrchestratorUsageReport, scope: UsageScope): string {
  const parts: Array<string> = [];

  if (scope.wantsProviders) {
    const reported = report.providers.flatMap((provider) =>
      provider.windows
        .filter((window) => window.usedPercent !== null)
        .map((window) => ({ provider: provider.name, ...window })),
    );
    const busiest = [...reported].sort(
      (left, right) => (right.usedPercent ?? 0) - (left.usedPercent ?? 0),
    )[0];
    if (busiest === undefined) {
      parts.push(
        "No provider has reported a usage figure. Say that plainly — do not estimate one, and do not imply the user has used nothing.",
      );
    } else {
      parts.push(
        `Lead with the window closest to its limit: ${busiest.provider} is at ${Math.round(busiest.usedPercent ?? 0)}% of its ${busiest.label}. Mention the others only if asked.`,
      );
      const stale = report.providers
        .filter((provider) => provider.state === "stale")
        .map((provider) => provider.name);
      if (stale.length > 0) {
        parts.push(
          `These numbers are out of date for ${stale.join(", ")} — say they are the last reported figures rather than the current ones.`,
        );
      }
    }
  }

  if (scope.wantsVoice) {
    const { today, month } = report.voice;
    const cost =
      month.estimatedCostUsd === null
        ? ""
        : `, an estimated ${formatUsd(month.estimatedCostUsd)} this month`;
    parts.push(
      `Talking to you has taken ${spokenMinutesPhrase(today.spokenMinutes)} today and ${spokenMinutesPhrase(month.spokenMinutes)} this month${cost}. Say any money figure is an estimate, and that it counts this device only.`,
    );
  }

  return parts.join(" ");
}

/** One line for the tool log. */
function summariseUsage(report: OrchestratorUsageReport, scope: UsageScope): string {
  const parts: Array<string> = [];
  if (scope.wantsProviders) parts.push(`${report.providers.length} providers`);
  if (scope.wantsVoice)
    parts.push(`${formatUsd(report.voice.month.estimatedCostUsd)} voice this month`);
  return parts.join(", ");
}

/**
 * The plan a stopped thread is waiting on, or null if it cannot be read.
 *
 * Never throws: a thread whose plan cannot be fetched is still a thread worth
 * describing, and an error here would take the whole answer down over the one
 * field that is merely extra detail.
 */
async function readActionablePlan(
  context: OrchestratorToolContext,
  thread: ThreadSnapshot,
): Promise<ProposedPlanSummary | null> {
  try {
    const plans = await context.readProposedPlans({
      environmentId: thread.environmentId,
      threadId: thread.threadId,
    });
    const actionable = findActionablePlan(plans);
    return actionable === null ? null : summarizeProposedPlan(actionable);
  } catch {
    return null;
  }
}

/** The host lookup behind each orchestrator tool of a different name. */
const HOST_LOOKUPS: Readonly<Record<string, string>> = {
  read_thread_history: "read_thread",
  list_all_threads: "list_threads",
  search_all_threads: "search_threads",
};

// ── Thread inspection & search tools ─────────────────────────────

export async function handleListThreads(context: OrchestratorToolContext): Promise<ToolResult> {
  const terminals = await context.listTerminals();
  const threads = [...context.world.values()].map((snapshot) =>
    summarize(snapshot, Date.now(), context.world, terminals),
  );
  return {
    value: { threads, totalCount: threads.length },
    outcome: "ok",
    detail: `${threads.length} thread${threads.length === 1 ? "" : "s"}`,
  };
}

export async function handleDescribeThread(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, args, "describe");
  if (!target.ok) return target.result;
  const terminals = await context.listTerminals();
  const thread = summarize(target.thread, Date.now(), context.world, terminals);
  // A status without the thread's last words made every answer that
  // mattered need a second read_thread call — and usually got given
  // without one, from nothing. Best-effort on purpose: a status answer
  // must not start failing because a history fetch did, so an unreachable
  // environment simply means the tail is absent.
  const recentMessages = await context
    .readThread({
      environmentId: target.thread.environmentId,
      threadId: target.thread.threadId,
    })
    .then((stored) => statusMessageTail(stored.messages))
    .catch(() => []);
  const described = recentMessages.length > 0 ? { ...thread, recentMessages } : thread;

  // "Waiting on a proposed plan" is true and useless on its own. Fetched
  // only in the one state where there is a plan to fetch, so describing an
  // ordinary thread stays a single synchronous read of the world.
  if (target.thread.waitingOn !== "proposed-plan") {
    return { value: { thread: described }, outcome: "ok", detail: thread.title };
  }

  const plan = await readActionablePlan(context, target.thread);
  if (plan === null) {
    return {
      value: {
        thread: described,
        say: `${thread.title} is waiting for the user to approve a plan, but the plan itself could not be read. Say that, rather than guessing at what it proposes.`,
      },
      outcome: "ok",
      detail: `${thread.title} (plan unreadable)`,
    };
  }

  return {
    value: {
      thread: described,
      proposedPlan: plan,
      say: describePlanAloud(plan, thread.title),
    },
    outcome: "ok",
    detail: `${thread.title} (awaiting approval: ${plan.title})`,
  };
}

export async function handleReadThread(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const target = resolveTarget(context, args, "read");
  if (!target.ok) return target.result;
  const thread = target.thread;
  const limit = resolveLimit(args.limit, DEFAULT_MESSAGE_LIMIT, MAX_MESSAGE_LIMIT);
  const includeActivities = args.includeActivities === true;

  const stored = await context.readThread({
    environmentId: thread.environmentId,
    threadId: thread.threadId,
  });
  const history = readThreadHistory({
    messages: stored.messages,
    activities: stored.activities,
    limit,
    includeActivities,
  });

  return {
    value: {
      thread: thread.title,
      project: thread.projectName,
      ...history,
      say:
        history.messages.length === 0
          ? `"${thread.title}" has nothing said in it yet. Tell the user that rather than guessing what it is doing.`
          : `Use these messages to finish the user's request. They are the real contents of "${thread.title}", newest last${history.truncated ? `, and only the last ${history.messages.length} of ${history.totalMessages}` : ""}. If the user asked you to act, call the action tool now; do not stop at a suggestion. Summarize only when they asked a question, and never read the messages out verbatim.`,
    },
    outcome: "ok",
    detail: `${thread.title}: ${history.messages.length} message${history.messages.length === 1 ? "" : "s"}`,
  };
}

export async function handleSearchThreads(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const query = args.query;
  if (typeof query !== "string" || query.trim().length === 0) {
    throw new OrchestratorToolError("Something to search for is required.");
  }
  const limit = resolveLimit(args.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);

  // Scope narrows the search before any thread is opened, which is what
  // keeps a workspace-wide question from costing one request per thread.
  let candidates: ReadonlyArray<ThreadSnapshot> = [...context.world.values()];
  let scope = "the workspace";
  if (typeof args.thread === "string" && args.thread.trim().length > 0) {
    const target = resolveTarget(context, args, "search");
    if (!target.ok) return target.result;
    candidates = [target.thread];
    scope = `"${target.thread.title}"`;
  } else if (typeof args.project === "string" && args.project.trim().length > 0) {
    const chosen = chooseProject(context.listProjects(), args.project);
    if (!chosen.ok) return chosen.result;
    candidates = candidates.filter((thread) => thread.projectId === chosen.project.projectId);
    scope = chosen.project.name;
  }

  // Newest first, so the cap keeps the threads most likely to be asked about.
  const ordered = [...candidates].sort((left, right) =>
    left.isWorking === right.isWorking ? 0 : left.isWorking ? -1 : 1,
  );
  const searched = ordered.slice(0, MAX_THREADS_PER_SEARCH);
  const skipped = ordered.length - searched.length;

  const matches: Array<ThreadSearchMatch> = [];
  const unreadable: Array<string> = [];
  for (const thread of searched) {
    if (matches.length >= limit) break;
    let stored;
    try {
      stored = await context.readThread({
        environmentId: thread.environmentId,
        threadId: thread.threadId,
      });
    } catch {
      // One unreachable environment must not fail the whole search.
      unreadable.push(thread.title);
      continue;
    }
    matches.push(
      ...searchThreadMessages({
        thread: thread.title,
        project: thread.projectName,
        messages: stored.messages,
        // Errors live here, not in the messages.
        activities: stored.activities,
        query,
        limit: limit - matches.length,
      }),
    );
  }

  const threadsWithMatches = new Set(matches.map((match) => match.thread)).size;
  const errorMatches = matches.filter((match) => match.isError).length;
  return {
    value: {
      query,
      matches,
      threadsSearched: searched.length,
      // Never let a capped search read as an exhaustive one.
      ...(skipped > 0 ? { threadsNotSearched: skipped } : {}),
      ...(unreadable.length > 0 ? { threadsUnreadable: unreadable } : {}),
      say:
        matches.length === 0
          ? `Nothing in ${scope} mentions "${query}".${skipped > 0 ? ` Say that only ${searched.length} threads were searched, and offer to narrow it to a project.` : ""}`
          : `Tell the user what was found and which thread said it — ${matches.length} match${matches.length === 1 ? "" : "es"} across ${threadsWithMatches} thread${threadsWithMatches === 1 ? "" : "s"}.${errorMatches > 0 ? ` ${errorMatches} of them ${errorMatches === 1 ? "is a recorded failure" : "are recorded failures"} — lead with ${errorMatches === 1 ? "that one" : "those"}, and say when ${errorMatches === 1 ? "it" : "they"} happened.` : ""}${skipped > 0 ? ` Mention that ${skipped} further threads were not searched.` : ""}`,
    },
    outcome: "ok",
    detail: `"${query}": ${matches.length} match${matches.length === 1 ? "" : "es"} in ${threadsWithMatches} thread${threadsWithMatches === 1 ? "" : "s"}`,
  };
}

export async function handleHostLookup(
  context: OrchestratorToolContext,
  call: OrchestratorToolCall,
): Promise<ToolResult> {
  const answer = await context.lookup(HOST_LOOKUPS[call.name] ?? call.name, call.args);
  return { value: answer, outcome: "ok", detail: call.name };
}

// ── Self-report, runtime, usage & voice session tools ────────────

export function handleSetOtherNews(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): ToolResult {
  const wanted = args.wanted === true;
  context.setOtherNews(wanted);
  return {
    value: {
      otherNews: wanted ? "on" : "off",
      say: "Say so in a few words, then answer whatever else the user just asked.",
    },
    outcome: "ok",
    detail: `news of other chats ${wanted ? "on" : "off"} for this call`,
  };
}

export function handleEndVoiceSession(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): ToolResult {
  const mode = args.mode === "hush" ? "hush" : "stop";
  context.endVoiceSession(mode);
  return {
    value: {
      ended: mode === "stop",
      // The session stays open long enough to say this; realtimeSession
      // waits for the reply to finish before closing.
      say:
        mode === "stop"
          ? "Say one short goodbye — a few words. Voice closes as soon as you finish speaking, so do not ask a follow-up question."
          : "Stop talking now. Do not answer this; say nothing further until the user speaks again.",
    },
    outcome: "ok",
    detail: mode === "stop" ? "closing voice" : "silenced",
  };
}

export async function handleSetOrchestratorVoice(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const voice = args.voice;
  if (typeof voice !== "string" || voice.trim().length === 0) {
    throw new OrchestratorToolError("A voice name is required.");
  }
  const next = voice.trim();
  const current = context.describeSelf();
  if (next === current.configuredVoice) {
    return {
      value: {
        changed: false,
        voice: next,
        say: `You are already set to ${next}. Say so rather than claiming to have changed it.`,
      },
      outcome: "ok",
      detail: `already ${next}`,
    };
  }

  await context.setOrchestratorVoice(next);
  return {
    value: {
      changed: true,
      voice: next,
      // The voice still rides the session token and cannot change within a
      // session — so a live session is restarted instead, which is why this
      // now reads as active. The restart is why nothing more is said here:
      // the sentence would be cut off by the reconnection anyway.
      activeNow: true,
      say: `The voice is set to ${next} and the session is reconnecting now so the user hears it immediately. Say only that you are switching to ${next} — keep it to a few words, because the reconnection will cut off anything longer.`,
    },
    outcome: "ok",
    detail: `${current.configuredVoice} → ${next}`,
  };
}

export function handleGetOrchestratorSettings(context: OrchestratorToolContext): ToolResult {
  const report = context.describeSelf();
  return {
    value: {
      ...report,
      say: report.restartRequiredToApply
        ? `You are running on ${report.activeModel}, but settings now say ${report.configuredModel}. Tell the user the new setting takes effect when they stop and start voice again — no app restart needed.`
        : `You are running on ${report.activeModel}, which matches the saved setting.`,
    },
    outcome: "ok",
    detail: report.restartRequiredToApply
      ? `${report.activeModel} (settings say ${report.configuredModel})`
      : report.activeModel,
  };
}

export function handleGetUsage(
  context: OrchestratorToolContext,
  args: Record<string, unknown>,
): ToolResult {
  const report = context.describeUsage();
  const scope = typeof args.scope === "string" ? args.scope : "all";
  const wantsProviders = scope !== "voice";
  const wantsVoice = scope !== "providers";
  return {
    value: {
      ...(wantsProviders ? { providers: report.providers } : {}),
      ...(wantsVoice ? { voice: report.voice } : {}),
      say: describeUsageAloud(report, { wantsProviders, wantsVoice }),
    },
    outcome: "ok",
    detail: summariseUsage(report, { wantsProviders, wantsVoice }),
  };
}

export function handleGetRuntimeState(context: OrchestratorToolContext): ToolResult {
  const report = context.describeRuntime();
  return {
    value: report,
    outcome: "ok",
    detail: `${report.threadCounts.total} threads, ${report.environments.length} environment${report.environments.length === 1 ? "" : "s"}`,
  };
}
