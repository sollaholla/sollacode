/**
 * What a chat is doing right now, in plain words a live voice can say: the step
 * it is on, its background work and what holds it up.
 *
 * Asked "what's taking so long?", a voice without this says it is on it. All of
 * it comes from what the chat's provider reported, so nothing has to be made up.
 */
import type {
  OrchestrationMessage,
  OrchestrationThreadActivity,
  OrchestrationThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import { isToolLifecycleItemType } from "@t3tools/shared/providerRuntime";
import { isThreadWorking } from "@t3tools/shared/threadWorking";
import {
  classifyToolActivity,
  normalizeToolActivityPayload,
  type ToolActivityAction,
} from "@t3tools/shared/toolActivity";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { detectThreadUsageLimit } from "../provider/usageLimitStatus.ts";
import { openRequest } from "../vm/agentCall/requestsAndApprovals.ts";

/** Enough to reach the latest step past usage and checkpoint reports. */
const STEP_WINDOW = 24;
const MAX_TASKS = 4;
const MAX_STEP_CHARS = 160;
/** Newest text first in the budget: the last thing written answers most questions. */
const WRITTEN_CHARS = [1_500, 500] as const;

export interface ChatStep {
  /** "Build the models", or "running a command" when the provider gave no description. */
  readonly words: string;
  /** What exactly, such as the command, for a model to interpret; never read out. */
  readonly detail: string | null;
  readonly at: string;
  /** False once it finished and the chat is thinking about the next one. */
  readonly running: boolean;
}

/** Where a chat's work stands. */
export interface ChatWork {
  readonly working: boolean;
  /** When the running turn began. */
  readonly workingSince: string | null;
  readonly step: ChatStep | null;
  readonly tasks: ReadonlyArray<{ readonly words: string; readonly startedAt: string }>;
  /** What stops it going on: an approval, an answer, a limit, an error. */
  readonly heldUpBy: string | null;
}

export interface ChatNow extends ChatWork {
  /** What it last wrote, oldest first, without what was said on a call. */
  readonly wrote: ReadonlyArray<{ readonly text: string; readonly at: string }>;
}

const STEP_WORDS: Record<ToolActivityAction, string> = {
  command: "running a command",
  read: "reading a file",
  file_change: "changing files",
  search: "searching",
  think: "thinking",
  other: "using a tool",
};

const decodeStep = Schema.decodeUnknownOption(
  Schema.Struct({
    itemType: Schema.optional(Schema.Unknown),
    title: Schema.optional(Schema.Unknown),
    detail: Schema.optional(Schema.Unknown),
    data: Schema.optional(Schema.Unknown),
  }),
);
const decodeDescribed = Schema.decodeUnknownOption(
  Schema.Struct({ input: Schema.Struct({ description: Schema.NonEmptyString }) }),
);
const decodeCallId = Schema.decodeUnknownOption(
  Schema.Struct({ data: Schema.Struct({ toolCallId: Schema.NonEmptyString }) }),
);

const oneLine = (text: string, max = MAX_STEP_CHARS) => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
};

type StepActivity = Pick<OrchestrationThreadActivity, "kind" | "payload" | "createdAt">;

/** The step one tool activity reports, or null for anything else. */
function stepOf(activity: StepActivity): ChatStep | null {
  if (!/^tool\.(?:started|updated|completed)$/u.test(activity.kind)) return null;
  const decoded = Option.getOrNull(decodeStep(activity.payload));
  if (decoded === null) return null;
  const payload = normalizeToolActivityPayload(decoded);
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const title = text(payload.title);
  const detail = text(payload.detail);
  const itemType = text(payload.itemType) ?? "";
  const described = Option.getOrNull(decodeDescribed(payload.data))?.input.description;
  const toolName = /^.+ · (.+)$/u.exec(title ?? "")?.[1]?.replaceAll("_", " ");
  const action = classifyToolActivity({
    title,
    detail,
    data: payload.data,
    ...(isToolLifecycleItemType(itemType) ? { itemType } : {}),
  });
  return {
    words:
      described !== undefined
        ? oneLine(described)
        : toolName !== undefined
          ? `using ${oneLine(toolName)}`
          : STEP_WORDS[action],
    // A step announced before its arguments has only "Bash: {}" to say.
    detail: detail === undefined || detail.endsWith("{}") ? null : oneLine(detail),
    at: activity.createdAt,
    running: activity.kind !== "tool.completed",
  };
}

/** The newest step among a turn's activities, oldest first, dated from when it began. */
export function latestStep(activities: ReadonlyArray<StepActivity>): ChatStep | null {
  const index = activities.findLastIndex((activity) => stepOf(activity) !== null);
  const newest = activities[index];
  const step = newest === undefined ? null : stepOf(newest);
  if (newest === undefined || step === null) return null;
  const callId = Option.getOrNull(decodeCallId(newest.payload))?.data.toolCallId;
  if (callId === undefined) return step;
  const first = activities.find(
    ({ payload }) => Option.getOrNull(decodeCallId(payload))?.data.toolCallId === callId,
  );
  return { ...step, at: first?.createdAt ?? step.at };
}

/** The background work a chat has running, longest first. */
export const readRunningTasks = (
  projection: Pick<ProjectionSnapshotQuery["Service"], "listRunningBackgroundTasks">,
  threadId: ThreadId,
) => projection.listRunningBackgroundTasks?.(threadId, MAX_TASKS) ?? Effect.succeed([]);

type RunningTasks = Effect.Success<ReturnType<typeof readRunningTasks>>;

/**
 * What a chat waits for from the person. A question an earlier turn left open
 * keeps its flag, though nothing waits for its answer any more.
 */
function waitsForPerson(
  chat: OrchestrationThreadShell,
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): string | null {
  if (chat.hasPendingApprovals) return "an approval from the person, on a card in Solla Code";
  if (!chat.hasPendingUserInput) return null;
  const leftOver =
    openRequest(activities, "user-input") !== undefined &&
    openRequest(activities, "user-input", { latestTurnId: chat.latestTurn?.turnId }) === undefined;
  return leftOver ? null : "an answer from the person to a question card in Solla Code";
}

/**
 * Where a chat's work stands, from what was read of it. What it waits for from
 * the person is not in it: a call reads that out by itself.
 */
export function chatWork(
  chat: OrchestrationThreadShell,
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  tasks: RunningTasks,
  nowMs: number,
): ChatWork {
  const turnRunning = chat.latestTurn?.state === "running";
  const limit = detectThreadUsageLimit(chat, [], nowMs);
  return {
    working: isThreadWorking(chat, nowMs),
    workingSince: turnRunning ? (chat.latestTurn?.startedAt ?? null) : null,
    step: turnRunning
      ? latestStep(activities.filter((activity) => activity.turnId === chat.latestTurn?.turnId))
      : null,
    // A stopped session has no process left to run anything.
    tasks:
      chat.session?.status === "stopped"
        ? []
        : tasks.map((task) => ({
            words: oneLine(task.detail ?? "a background task"),
            startedAt: task.startedAt,
          })),
    heldUpBy:
      limit !== null
        ? `a usage limit on ${limit.providerName}`
        : chat.pendingWork?.waitingFor === "provider-capacity"
          ? "a free slot with its provider"
          : chat.session?.status === "error"
            ? `an error: ${oneLine(chat.session.lastError ?? "it did not say which")}`
            : null,
  };
}

const lastWritten = (messages: ReadonlyArray<OrchestrationMessage>) =>
  messages
    .filter((message) => message.role === "assistant" && message.text.trim().length > 0)
    .slice(-WRITTEN_CHARS.length)
    .toReversed()
    .map((message, index) => ({
      text: oneLine(message.text, WRITTEN_CHARS[index]),
      at: message.updatedAt,
    }))
    .toReversed();

/** Reads what a chat is doing now, or none when it can't be read. */
export const readChatNow = Effect.fn("voice.readChatNow")(function* (threadId: ThreadId) {
  const projection = yield* ProjectionSnapshotQuery;
  const [shell, detail, tasks] = yield* Effect.all(
    [
      projection.getThreadShellById(threadId),
      projection.getThreadDetailById(threadId, {
        messageLimit: 6,
        activityLimit: STEP_WINDOW,
        excludeVoiceTranscripts: true,
      }),
      readRunningTasks(projection, threadId),
    ],
    { concurrency: "unbounded" },
  );
  if (Option.isNone(shell) || Option.isNone(detail)) return Option.none<ChatNow>();
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const work = chatWork(shell.value, detail.value.activities, tasks, nowMs);
  return Option.some<ChatNow>({
    ...work,
    heldUpBy: waitsForPerson(shell.value, detail.value.activities) ?? work.heldUpBy,
    wrote: lastWritten(detail.value.messages),
  });
});

const MINUTE_MS = 60_000;

/** How long since `iso`, as someone would say it: "2 minutes". */
export function spokenAge(iso: string, nowMs: number): string {
  const minutes = Math.floor(Math.max(0, nowMs - Date.parse(iso)) / MINUTE_MS);
  const many = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;
  if (!Number.isFinite(minutes)) return "a while";
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return many(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return many(Math.floor(hours / 24), "day");
  const rest = minutes % 60;
  return rest === 0 ? many(hours, "hour") : `${many(hours, "hour")} ${many(rest, "minute")}`;
}

/** What the chat is doing, step by step, with each age as `age` words it. */
const describeWork = (work: ChatWork, age: (iso: string) => string): string =>
  [
    ...(work.heldUpBy === null ? [] : [`Waiting for ${work.heldUpBy}.`]),
    ...(work.step === null
      ? []
      : work.step.running
        ? [`Current step: ${work.step.words}${age(work.step.at)}.`]
        : [`Last step: ${work.step.words}. Working out the next one.`]),
    ...(work.tasks.length === 0
      ? []
      : [
          `Running in the background: ${work.tasks
            .map((task) => `${task.words}${age(task.startedAt)}`)
            .join("; ")}.`,
        ]),
  ].join(" ");

/** One short sentence on what the chat is doing, for a voice to say: "" when it is idle. */
export const spokenChatNow = (work: ChatWork, nowMs: number): string =>
  describeWork(work, (iso) => `, for ${spokenAge(iso, nowMs)}`);

/** New words about running work reach a voice at most this often. */
const PROGRESS_EVERY_MS = 15_000;
/** The same step is told again after this long, so how long it has run stays right. */
const PROGRESS_REFRESH_MS = 2 * MINUTE_MS;

/**
 * What a call tells its voice of work still running: told in silence as it
 * changes, so that "what's taking so long?" has a true answer waiting. Call it
 * at every read of the chat; it repeats its last words until there is something
 * new to tell, and is "" when nothing is known. `note` is what the chat last
 * wrote about its own work.
 */
export function workProgress() {
  let told = { words: "", facts: "", at: Number.NEGATIVE_INFINITY };
  return (work: ChatWork, note: string, nowMs: number): string => {
    const doing = describeWork(work, () => "");
    const facts = `${work.working} ${note} ${doing}`;
    const age = nowMs - told.at;
    if (age < (facts === told.facts ? PROGRESS_REFRESH_MS : PROGRESS_EVERY_MS)) return told.words;
    const since =
      work.workingSince === null ? "" : `Working for ${spokenAge(work.workingSince, nowMs)}.`;
    const words = [
      note,
      work.working ? since : "",
      spokenChatNow(work, nowMs) || (work.working ? "No step of the work reported yet." : ""),
    ]
      .filter(Boolean)
      .join(" ");
    told = { words, facts, at: nowMs };
    return words;
  };
}
