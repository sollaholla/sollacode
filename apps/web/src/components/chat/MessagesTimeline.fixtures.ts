import { EnvironmentId, MessageId } from "@t3tools/contracts";
import { createRef } from "react";
import type { LegendListRef } from "@legendapp/list/react";
const ACTIVE_THREAD_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
export const MESSAGE_CREATED_AT = "2026-03-17T19:12:28.000Z";

export function buildProps() {
  return {
    isWorking: false,
    activeTurnInProgress: false,
    activeTurnStartedAt: null,
    listRef: createRef<LegendListRef | null>(),
    latestTurn: null,
    runningTurnId: null,
    turnDiffSummaryByAssistantMessageId: new Map(),
    routeThreadKey: "environment-local:thread-1",
    onOpenTurnDiff: () => {},
    revertTurnCountByUserMessageId: new Map(),
    onRevertUserMessage: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ACTIVE_THREAD_ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light" as const,
    diffThemeName: "pierre-light",
    timestampFormat: "locale" as const,
    workspaceRoot: undefined,
    onIsAtEndChange: () => {},
    onManualNavigation: () => {},
    onScrollStateChange: () => {},
    onCompactAndContinue: () => {},
    isCompactAndContinueBusy: false,
    resumableAssistantMessageId: null,
    resumableRuntimeErrorActivityId: null,
    onResumeIncompleteTurn: () => {},
    isResumeIncompleteTurnBusy: false,
    isResumeIncompleteTurnDisabled: false,
  };
}

export function buildUserTimelineEntry(text: string) {
  return {
    id: "entry-1",
    kind: "message" as const,
    createdAt: MESSAGE_CREATED_AT,
    message: {
      id: MessageId.make("message-1"),
      role: "user" as const,
      text,
      turnId: null,
      createdAt: MESSAGE_CREATED_AT,
      updatedAt: MESSAGE_CREATED_AT,
      streaming: false,
    },
  };
}

/** A scheduled prompt that was taken back out of the queue, and the note saying so. */
export function buildWithdrawnPromptEntries() {
  const prompt = buildUserTimelineEntry("[Scheduled task: Nightly report]\n\nWrite the report.");
  const promptId = MessageId.make("vm-task:nightly");
  const noteId = MessageId.make("vm-task-failed:nightly");
  return {
    promptId,
    entries: [
      { ...prompt, id: promptId, message: { ...prompt.message, id: promptId } },
      {
        ...prompt,
        id: noteId,
        message: {
          ...prompt.message,
          id: noteId,
          role: "assistant" as const,
          text: "The scheduled task did not run. No provider slot came free within an hour.",
        },
      },
    ],
  };
}
