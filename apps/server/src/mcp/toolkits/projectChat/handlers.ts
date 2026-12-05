import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorProjectId } from "@t3tools/shared/orchestratorIds";
import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationThreadShell,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";
import { spawnedChatStatus, type SpawnedChatStatus } from "@t3tools/shared/spawnedChats";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  processSpawnedChats,
  recordSpawnedChat,
  type SpawnedChatIndex,
} from "../../../spawnedChats/SpawnedChatWatches.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectChatToolkit } from "./tools.ts";
import {
  ProjectChatFailedError,
  ProjectChatInvalidInputError,
  ProjectChatNotFoundError,
  ProjectChatRefusedError,
  ProjectChatUnavailableError,
  type ProjectChatInput,
} from "./types.ts";

/** Open chats one chat may have created, counted together with `workspace_consult ask`. */
const MAX_OPEN_CREATED_THREADS = 10;
const DELEGATION_WORKER_THREAD_PREFIX = "delegation-worker:";

/** Least to most access. A started chat is never to the right of its starter. */
const RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
/**
 * What a started chat gets when its starter has at least this much: enough to
 * work without a person approving each step, short of the highest tier, which
 * a chat another chat opened in someone's project does not receive silently.
 */
const STARTED_CHAT_RUNTIME_MODE: RuntimeMode = "auto";

/** The access a started chat runs with: the default, or the starter's own when that is less. */
export function startedChatRuntimeMode(starter: RuntimeMode): RuntimeMode {
  return RUNTIME_MODES.indexOf(starter) < RUNTIME_MODES.indexOf(STARTED_CHAT_RUNTIME_MODE)
    ? starter
    : STARTED_CHAT_RUNTIME_MODE;
}

const isInternalProject = (projectId: string): boolean =>
  isAgentsProjectId(projectId) || isOrchestratorProjectId(projectId);

const titleFromTask = (task: string): string => {
  const firstLine = task.trim().split("\n")[0] ?? task.trim();
  return firstLine.length <= 80 ? firstLine : `${firstLine.slice(0, 79)}…`;
};

const failed = (operation: string) => (cause: unknown) =>
  new ProjectChatFailedError({
    operation,
    detail: cause instanceof Error ? cause.message : String(cause),
  });

const describeStatus = (status: SpawnedChatStatus): { state: string; detail?: string } => {
  switch (status.kind) {
    case "working":
      return { state: "working" };
    case "unsettled":
      return { state: "settling" };
    case "waiting":
      return {
        state: "waiting",
        detail:
          status.on === "approval"
            ? "waiting for an approval"
            : status.on === "question"
              ? "waiting for an answer to its question"
              : "waiting for its plan to be approved",
      };
    case "blocked":
      return {
        state: "blocked",
        detail: status.reason === "failed" ? "its turn failed" : "its first turn never started",
      };
    case "ended":
      return {
        state: "ended",
        detail:
          status.outcome === "completed"
            ? "finished its turn"
            : status.outcome === "interrupted"
              ? "stopped before its turn finished"
              : "ended unexpectedly",
      };
  }
};

export const handleProjectChat = Effect.fn("ProjectChat.handle")(function* (
  input: ProjectChatInput,
  index: SpawnedChatIndex = processSpawnedChats,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("collaboration")) {
    return yield* new ProjectChatUnavailableError({ threadId: invocation.threadId });
  }
  const projection = yield* ProjectionSnapshotQuery;
  const engine = yield* OrchestrationEngineService;
  const crypto = yield* Crypto.Crypto;
  const callerThreadId = invocation.threadId;
  const shell = yield* projection
    .getShellSnapshot()
    .pipe(Effect.mapError(failed("reading the workspace")));
  const nowMs = yield* Clock.currentTimeMillis;

  if (input.action === "list") {
    const threadsById = new Map<string, OrchestrationThreadShell>(
      shell.threads.map((thread) => [thread.id, thread]),
    );
    const chats = [...(index.bySpawner.get(callerThreadId) ?? [])].flatMap((childThreadId) => {
      const thread = threadsById.get(childThreadId);
      const watch = index.byChild.get(childThreadId);
      if (thread === undefined || watch === undefined || thread.archivedAt !== null) return [];
      // A reading for the caller, not a notice: a settled chat is shown as ended.
      const status = spawnedChatStatus(thread, {
        nowMs,
        schedulerSettled: true,
        replyStreaming: false,
      });
      return [
        {
          threadId: thread.id,
          title: thread.title,
          ...describeStatus(status),
          mode: thread.interactionMode,
          startedAt: watch.createdAt,
        },
      ];
    });
    return {
      action: "list" as const,
      status:
        chats.length === 0
          ? "This chat has not started any chats that are still open."
          : `${chats.length} chat(s) started by this chat. You are sent a message when one finishes, waits or is blocked, so there is no need to poll.`,
      chats,
    };
  }

  const task = input.task?.trim();
  if (!task) {
    return yield* new ProjectChatInvalidInputError({ action: input.action, missing: "task" });
  }
  if (input.projectId === undefined) {
    return yield* new ProjectChatInvalidInputError({ action: input.action, missing: "projectId" });
  }
  const projectId = input.projectId;
  const project = shell.projects.find(
    (candidate) => candidate.id === projectId && !isInternalProject(candidate.id),
  );
  if (!project) {
    return yield* new ProjectChatNotFoundError({ kind: "project", id: projectId });
  }
  const caller = shell.threads.find((thread) => thread.id === callerThreadId);
  if (!caller) {
    return yield* new ProjectChatNotFoundError({ kind: "calling chat", id: callerThreadId });
  }

  // One generation: a chat started this way reports to its starter and does
  // not start chats of its own, or ten chats each starting ten would follow.
  if (index.byChild.has(callerThreadId)) {
    return yield* new ProjectChatRefusedError({
      reason:
        "This chat was itself started with project_chat, so it cannot start others. Do the work here, or say in your reply what further chats would help; the chat that started you is told when you finish.",
    });
  }
  // Delegated work stays one generation deep as well.
  const trigger =
    projection.getTurnTrigger === undefined
      ? Option.none()
      : yield* projection
          .getTurnTrigger(callerThreadId)
          .pipe(Effect.mapError(failed("checking who started this request")));
  if (
    callerThreadId.startsWith(DELEGATION_WORKER_THREAD_PREFIX) ||
    (Option.isSome(trigger) && trigger.value.delegationId !== null)
  ) {
    return yield* new ProjectChatRefusedError({
      reason: "Delegated work cannot start new chats.",
    });
  }
  const openCreated = shell.threads.filter(
    (thread) =>
      thread.createdByThreadId === callerThreadId &&
      thread.archivedAt === null &&
      thread.isSideChat !== true &&
      !isInternalProject(thread.projectId),
  ).length;
  if (openCreated >= MAX_OPEN_CREATED_THREADS) {
    return yield* new ProjectChatRefusedError({
      reason: `This chat already has ${openCreated} open chats it created. Give one of them more to do with workspace_consult ask, or ask the person to archive some.`,
    });
  }
  const interactionMode: ProviderInteractionMode = input.mode ?? "default";
  // Agent mode keeps itself going and, when the person allows it, answers its
  // own approval requests. Only a chat the person already put in Agent mode
  // may hand that on.
  if (interactionMode === "agent" && caller.interactionMode !== "agent") {
    return yield* new ProjectChatRefusedError({
      reason:
        "mode agent is available only when this chat is in Agent mode itself. Start the chat in the default mode; it does one turn and you are told when it finishes.",
    });
  }
  // The project's own default, else the model the person chose for this chat.
  const modelSelection = project.defaultModelSelection ?? caller.modelSelection;

  const randomId = crypto.randomUUIDv4.pipe(
    Effect.mapError(() => failed("generating identifiers")(new Error("id generation failed"))),
  );
  const runtimeMode = startedChatRuntimeMode(caller.runtimeMode);
  const title = input.title?.trim() || titleFromTask(task);
  const threadId = ThreadId.make(yield* randomId);
  const createdAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
  yield* engine
    .dispatch({
      type: "thread.create",
      commandId: CommandId.make(yield* randomId),
      threadId,
      projectId: project.id,
      title,
      createdByThreadId: callerThreadId,
      browserProfileThreadId: caller.browserProfileThreadId ?? callerThreadId,
      modelSelection,
      interactionMode,
      runtimeMode,
      branch: null,
      worktreePath: null,
      createdAt,
    })
    .pipe(Effect.mapError(failed("opening the chat")));
  // Watched before its first turn starts, so nothing it does is missed.
  yield* recordSpawnedChat(
    { childThreadId: threadId, spawnerThreadId: callerThreadId, createdAt },
    index,
  ).pipe(Effect.mapError(failed("recording the new chat")));
  yield* engine
    .dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(yield* randomId),
      threadId,
      message: {
        messageId: MessageId.make(yield* randomId),
        role: "user",
        senderThreadId: callerThreadId,
        senderThreadTitle: caller.title,
        text: task,
        attachments: [],
      },
      modelSelection,
      titleSeed: title,
      runtimeMode,
      interactionMode,
      createdAt,
    })
    .pipe(Effect.mapError(failed("giving the chat its task")));

  return {
    action: "start" as const,
    status: `Started "${title}" in ${project.title}. Do not wait for it or poll it: you will get a message in this chat when it finishes, stops to wait for an answer, or fails.${
      interactionMode === "agent"
        ? ""
        : " It does one turn and then stops; workspace_consult ask with its threadId gives it more to do."
    }`,
    threadId,
    title,
    access: runtimeMode,
  };
});

export const ProjectChatToolkitHandlersLive = ProjectChatToolkit.toLayer({
  project_chat: (input: ProjectChatInput) => handleProjectChat(input),
} satisfies Parameters<typeof ProjectChatToolkit.toLayer>[0]);
