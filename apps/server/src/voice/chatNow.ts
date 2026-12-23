/**
 * What a chat is doing right now, in plain words a live voice can say: the step
 * it is on, its background work and what holds it up.
 *
 * Asked "what's taking so long?", a voice without this says it is on it. All of
 * it comes from what the chat's provider reported, so nothing has to be made up.
 */
import type { OrchestrationThreadActivity, ThreadId } from "@t3tools/contracts";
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

export interface ChatNow {
  readonly working: boolean;
  /** When the running turn began. */
  readonly workingSince: string | null;
  readonly step: ChatStep | null;
  readonly tasks: ReadonlyArray<{ readonly words: string; readonly startedAt: string }>;
  /** What stops it going on: an approval, an answer, a limit, an error. */
  readonly heldUpBy: string | null;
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

/** Reads what a chat is doing now, or none when it can't be read. */
export const readChatNow = Effect.fn("voice.readChatNow")(function* (threadId: ThreadId) {
  const projection = yield* ProjectionSnapshotQuery;
  const { listRunningBackgroundTasks } = projection;
  const [shell, detail, tasks] = yield* Effect.all(
    [
      projection.getThreadShellById(threadId),
      projection.getThreadDetailById(threadId, {
        messageLimit: 6,
        activityLimit: STEP_WINDOW,
        excludeVoiceTranscripts: true,
      }),
      listRunningBackgroundTasks === undefined
        ? Effect.succeed([])
        : listRunningBackgroundTasks(threadId, MAX_TASKS),
    ],
    { concurrency: "unbounded" },
  );
  if (Option.isNone(shell) || Option.isNone(detail)) return Option.none<ChatNow>();
  const chat = shell.value;
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const working = isThreadWorking(chat, nowMs);
  const turnRunning = chat.latestTurn?.state === "running";
  const step = latestStep(
    detail.value.activities.filter((activity) => activity.turnId === chat.latestTurn?.turnId),
  );
  const limit = detectThreadUsageLimit(chat, [], nowMs);
  const heldUpBy = chat.hasPendingApprovals
    ? "an approval from the person, on a card in Solla Code"
    : chat.hasPendingUserInput
      ? "an answer from the person to a question card in Solla Code"
      : limit !== null
        ? `a usage limit on ${limit.providerName}`
        : chat.pendingWork?.waitingFor === "provider-capacity"
          ? "a free slot with its provider"
          : chat.session?.status === "error"
            ? `an error: ${oneLine(chat.session.lastError ?? "it did not say which")}`
            : null;
  const written = detail.value.messages
    .filter((message) => message.role === "assistant" && message.text.trim().length > 0)
    .slice(-WRITTEN_CHARS.length)
    .toReversed()
    .map((message, index) => ({
      text: oneLine(message.text, WRITTEN_CHARS[index]),
      at: message.updatedAt,
    }))
    .toReversed();
  return Option.some<ChatNow>({
    working,
    workingSince: turnRunning ? (chat.latestTurn?.startedAt ?? null) : null,
    step: turnRunning ? step : null,
    // A stopped session has no process left to run anything.
    tasks:
      chat.session?.status === "stopped"
        ? []
        : tasks.map((task) => ({
            words: oneLine(task.detail ?? "a background task"),
            startedAt: task.startedAt,
          })),
    heldUpBy,
    wrote: written,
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

/** One short sentence on what the chat is doing, for a voice to say: "" when it is idle. */
export function spokenChatNow(now: ChatNow, nowMs: number): string {
  const parts = [
    ...(now.heldUpBy === null ? [] : [`Waiting for ${now.heldUpBy}.`]),
    ...(now.step === null
      ? []
      : now.step.running
        ? [`Current step: ${now.step.words}, for ${spokenAge(now.step.at, nowMs)}.`]
        : [`Last step: ${now.step.words}. Working out the next one.`]),
    ...(now.tasks.length === 0
      ? []
      : [
          `Running in the background: ${now.tasks
            .map((task) => `${task.words}, for ${spokenAge(task.startedAt, nowMs)}`)
            .join("; ")}.`,
        ]),
  ];
  return parts.join(" ");
}
