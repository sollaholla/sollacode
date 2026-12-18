// @effect-diagnostics nodeBuiltinImport:off
import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import * as NodeCrypto from "node:crypto";
import { VmAgentBlockerId, VmAgentTaskId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { AgentMessages } from "../../../messages/AgentMessages.ts";
import { AgentCalls, type AgentCallRingOutcome } from "../../../vm/AgentCalls.ts";
import { resolveOwningVmAgent } from "../../../vm/owningAgent.ts";
import { VmAgentWorkspace } from "../../../vm/VmAgentWorkspace.ts";
import { VmAgentTaskScheduler } from "../../../vm/VmAgentTaskScheduler.ts";
import { VmManager } from "../../../vm/VmManager.ts";
import { AgentWorkspaceToolkit } from "./tools.ts";
import {
  AgentWorkspaceCapabilityUnavailableError,
  AgentWorkspaceFailedError,
  AgentWorkspaceInvalidInputError,
  AgentWorkspaceNoAgentError,
  type AgentWorkspaceInput,
  type AgentWorkspaceResult,
} from "./types.ts";

const requireString = (
  input: AgentWorkspaceInput,
  field:
    | "taskId"
    | "title"
    | "prompt"
    | "notificationBody"
    | "blockerDetail"
    | "blockerId"
    | "textChatId"
    | "textBody",
) => {
  const value = input[field];
  return typeof value === "string" && value.trim().length > 0
    ? Effect.succeed(value.trim())
    : Effect.fail(new AgentWorkspaceInvalidInputError({ action: input.action, missing: field }));
};

/**
 * What call_user tells the agent; it decides its next step from this. An
 * answered call always talks in the agent's main chat (AgentCallLive pins the
 * session there), so a side chat or delegated worker hears nothing back.
 */
const CALL_USER_STATUS: Record<AgentCallRingOutcome["status"], string> = {
  ringing:
    "ringing — if the user answers, the call's conversation arrives in this chat, the agent's main chat, as messages. End your turn so you can reply to them.",
  disabled: "calls are turned off",
  "in-chat": "the person is already in this chat",
  "already-ringing": "already ringing",
  busy: "already on a call with the user",
  duplicate: "already ringing",
  cooldown: "rate-limited — use report_blocker instead",
  "rate-limited": "rate-limited — use report_blocker instead",
};
const CALL_USER_RINGING_ELSEWHERE =
  "ringing — if the user answers, the call's conversation goes into this agent's main chat, not this one; the main chat replies to them. End your turn.";

/**
 * Whether the caller's current turn was started by another chat: delegated
 * work, or a message another chat sent. Such a turn cannot approve work for the
 * person, so the tasks it adds or changes wait for them — the rule
 * request_action_approval applies. The orchestrator speaks for the person.
 * Fails closed: an unreadable trigger counts as another chat.
 */
const turnStartedByAnotherChat = (projection: ProjectionSnapshotQueryShape, threadId: ThreadId) =>
  projection.getTurnTrigger === undefined
    ? Effect.succeed(true)
    : projection.getTurnTrigger(threadId).pipe(
        Effect.map(
          Option.match({
            onNone: () => false,
            onSome: ({ senderThreadId, delegationId }) =>
              delegationId !== null ||
              (senderThreadId !== null && !isOrchestratorThreadId(senderThreadId)),
          }),
        ),
        Effect.orElseSucceed(() => true),
      );

const ANOTHER_CHAT_APPROVAL =
  "waiting for user approval: another chat started this turn, so the person approves the work it adds or changes.";

const mapFailure = (operation: string) => (error: unknown) =>
  new AgentWorkspaceFailedError({
    operation,
    detail: error instanceof Error ? error.message : String(error),
  });

export const handleAgentWorkspace = Effect.fn("AgentWorkspace.handle")(function* (
  input: AgentWorkspaceInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("vm")) {
    return yield* new AgentWorkspaceCapabilityUnavailableError({ threadId: invocation.threadId });
  }
  const agents = yield* VmAgentStore;
  const projection = yield* ProjectionSnapshotQuery;
  const workspace = yield* VmAgentWorkspace;
  const scheduler = yield* VmAgentTaskScheduler;
  // An agent's side chats and its delegated workers (side chats of its chat)
  // act as the agent, so the lookup walks the side-chat chain.
  const agent = yield* resolveOwningVmAgent({
    threadId: invocation.threadId,
    getAgentByThreadId: agents.getByThreadId,
    getThreadShellById: projection.getThreadShellById,
  }).pipe(Effect.mapError(mapFailure("resolving this agent")));
  if (Option.isNone(agent)) {
    return yield* new AgentWorkspaceNoAgentError({ threadId: invocation.threadId });
  }
  const vmAgentId = agent.value.vmAgentId;

  switch (input.action) {
    case "set_icon": {
      if (input.icon === undefined) {
        return yield* new AgentWorkspaceInvalidInputError({
          action: input.action,
          missing: "icon",
        });
      }
      const manager = yield* VmManager;
      yield* manager
        .setIcon(vmAgentId, input.icon)
        .pipe(Effect.mapError(mapFailure("setting the agent icon")));
      return { action: input.action, status: `Icon set to "${input.icon}".` };
    }
    case "list_tasks": {
      const snapshot = yield* workspace
        .snapshot(vmAgentId)
        .pipe(Effect.mapError(mapFailure("listing tasks")));
      return { action: input.action, status: "Workspace loaded.", workspace: snapshot };
    }
    case "propose_task":
    case "create_task": {
      const title = yield* requireString(input, "title");
      const prompt = yield* requireString(input, "prompt");
      // The agent's task auto-approval switch is the person's standing answer:
      // while it is on, nothing waits, whoever is talking to the agent. While
      // it is off, work a turn another chat started also waits for them.
      const autoApproves = yield* workspace
        .autoApprovesTasks(vmAgentId)
        .pipe(Effect.mapError(mapFailure("checking the task approval boundary")));
      const fromAnotherChat = autoApproves
        ? false
        : yield* turnStartedByAnotherChat(projection, invocation.threadId);
      const created = yield* workspace
        .createTask({
          vmAgentId,
          title,
          prompt,
          completionCriteria: input.completionCriteria ?? [],
          schedule: input.schedule ?? null,
          notificationPolicy: input.notificationPolicy ?? "always",
          createdBy: "agent",
          activate: input.action === "create_task" && !fromAnotherChat,
          // A draft is never scheduled; the update below withdraws any approval
          // createTask gave it.
          ...(fromAnotherChat ? { status: "draft" as const } : {}),
        })
        .pipe(Effect.mapError(mapFailure("creating a task")));
      const task =
        fromAnotherChat && created.approvalState !== "pending"
          ? yield* workspace
              .updateTask({
                vmAgentId,
                taskId: created.taskId,
                status: "draft",
                approvalState: "pending",
              })
              .pipe(Effect.mapError(mapFailure("creating a task")))
          : created;
      yield* scheduler.wake();
      return {
        action: input.action,
        status:
          task.approvalState === "pending"
            ? fromAnotherChat
              ? `Task saved as a draft and is ${ANOTHER_CHAT_APPROVAL}`
              : "Task saved as a draft and is waiting for user approval."
            : agent.value.status !== "running"
              ? "Task saved, but this agent is stopped. It will not run until the agent is started; do not report it as scheduled to execute."
              : task.schedule?.kind === "interval"
                ? "Task created and activated (auto-approved: task auto-approval is on for this agent)."
                : "Task created and queued when due.",
        task,
      };
    }
    case "update_task": {
      const taskId = VmAgentTaskId.make(yield* requireString(input, "taskId"));
      const snapshot = yield* workspace
        .snapshot(vmAgentId)
        .pipe(Effect.mapError(mapFailure("checking the task approval boundary")));
      const current = snapshot.tasks.find((task) => task.taskId === taskId);
      const recurring =
        input.schedule === undefined
          ? current?.schedule?.kind === "interval"
          : input.schedule?.kind === "interval";
      // Changing what a task does or when it runs is new work.
      const changesWork =
        input.title !== undefined ||
        input.prompt !== undefined ||
        input.completionCriteria !== undefined ||
        input.schedule !== undefined;
      const autoApproves =
        recurring || changesWork
          ? yield* workspace
              .autoApprovesTasks(vmAgentId)
              .pipe(Effect.mapError(mapFailure("checking the task approval boundary")))
          : false;
      // With auto-approval on, an edit never waits, whoever started the turn.
      const fromAnotherChat =
        changesWork && !autoApproves
          ? yield* turnStartedByAnotherChat(projection, invocation.threadId)
          : false;
      const needsApproval = recurring || (fromAnotherChat && changesWork);
      // Auto-approval approves a waiting draft; it never resumes a task the
      // person paused or finished.
      const autoApproved = needsApproval && autoApproves;
      const approvalChange = !needsApproval
        ? {}
        : autoApproved
          ? current?.approvalState === "pending" || current?.status === "draft"
            ? { status: "active" as const, approvalState: "approved" as const }
            : { approvalState: "approved" as const }
          : { status: "draft" as const, approvalState: "pending" as const };
      const task = yield* workspace
        .updateTask({
          vmAgentId,
          taskId,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
          ...(input.completionCriteria !== undefined
            ? { completionCriteria: input.completionCriteria }
            : {}),
          ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
          ...(input.notificationPolicy !== undefined
            ? { notificationPolicy: input.notificationPolicy }
            : {}),
          ...approvalChange,
        })
        .pipe(Effect.mapError(mapFailure("updating the task")));
      yield* scheduler.wake();
      return {
        action: input.action,
        status:
          task.approvalState !== "pending" && agent.value.status !== "running"
            ? "Task updated, but this agent is stopped. It will not run until the agent is started; do not report it as scheduled to execute."
            : !needsApproval
              ? "Task updated."
              : autoApproved
                ? task.status === "active"
                  ? "Task updated and active (auto-approved: task auto-approval is on for this agent)."
                  : `Task updated and approved; it stays ${task.status} (auto-approval never resumes a paused or finished task).`
                : fromAnotherChat
                  ? `Task update saved and is ${ANOTHER_CHAT_APPROVAL}`
                  : "Recurring task update saved and is waiting for user approval.",
        task,
      };
    }
    case "complete_task": {
      const taskId = VmAgentTaskId.make(yield* requireString(input, "taskId"));
      const task = yield* workspace
        .updateTask({ vmAgentId, taskId, status: "completed" })
        .pipe(Effect.mapError(mapFailure("completing the task")));
      return { action: input.action, status: "Task marked complete.", task };
    }
    case "delete_task": {
      const taskId = VmAgentTaskId.make(yield* requireString(input, "taskId"));
      const snapshot = yield* workspace
        .snapshot(vmAgentId)
        .pipe(Effect.mapError(mapFailure("finding the task")));
      const task = snapshot.tasks.find((candidate) => candidate.taskId === taskId);
      if (task === undefined) {
        return yield* new AgentWorkspaceFailedError({
          operation: "deleting the task",
          detail: "No task with that id in this agent's workspace.",
        });
      }
      // The person's own tasks stay theirs to delete; the agent can pause or
      // complete one, or ask them.
      if (task.createdBy !== "agent") {
        return yield* new AgentWorkspaceFailedError({
          operation: "deleting the task",
          detail:
            "The person made this task, so only they can delete it. Pause or complete it with update_task or complete_task, or ask them to delete it.",
        });
      }
      yield* workspace
        .deleteTask(vmAgentId, taskId)
        .pipe(Effect.mapError(mapFailure("deleting the task")));
      yield* scheduler.wake();
      return { action: input.action, status: `Task "${task.title}" deleted.` };
    }
    case "notify_user": {
      const title = yield* requireString(input, "title");
      const body = yield* requireString(input, "notificationBody");
      const delivered = yield* workspace
        .notify({ vmAgentId, kind: "agent-message", title, body })
        .pipe(Effect.mapError(mapFailure("notifying the user")));
      return {
        action: input.action,
        status: delivered
          ? "Notification sent."
          : "Notification preferences are disabled; no notification was delivered.",
      };
    }
    case "report_blocker": {
      const title = yield* requireString(input, "title");
      const detail = yield* requireString(input, "blockerDetail");
      const blocker = yield* workspace
        .raiseBlocker({ vmAgentId, title, detail, url: input.blockerUrl ?? null })
        .pipe(Effect.mapError(mapFailure("reporting a blocker")));
      return {
        action: input.action,
        status:
          "Blocker recorded as the standing alert the user sees until it is resolved. No separate notification is needed: do not call notify_user for this request. Re-reporting the same title refreshes it; call resolve_blocker when it no longer blocks you.",
        blocker,
      };
    }
    case "resolve_blocker": {
      const blockerId = VmAgentBlockerId.make(yield* requireString(input, "blockerId"));
      const resolved = yield* workspace
        .resolveBlocker({ vmAgentId, blockerId, resolvedBy: "agent" })
        .pipe(Effect.mapError(mapFailure("resolving a blocker")));
      if (Option.isNone(resolved)) {
        return {
          action: input.action,
          status: "No open blocker with that id — it may already be resolved.",
        };
      }
      return { action: input.action, status: "Blocker resolved.", blocker: resolved.value };
    }
    case "call_user": {
      const calls = yield* AgentCalls;
      const outcome = yield* calls.ring({
        vmAgentId,
        reason: "request",
        threadId: invocation.threadId,
        topic: input.callReason?.trim() || null,
        key: `request:${invocation.threadId}:${NodeCrypto.randomUUID()}`,
      });
      return {
        action: input.action,
        status:
          outcome.status === "ringing" && agent.value.threadId !== invocation.threadId
            ? CALL_USER_RINGING_ELSEWHERE
            : CALL_USER_STATUS[outcome.status],
      };
    }
    case "send_text": {
      const target = yield* requireString(input, "textChatId");
      const attachments = (input.textAttachments ?? []).filter((path) => path.trim().length > 0);
      const text =
        attachments.length > 0
          ? (input.textBody?.trim() ?? "")
          : yield* requireString(input, "textBody");
      const messages = yield* AgentMessages;
      const sent = yield* messages
        .sendText({ vmAgentId, agentName: agent.value.name, target, text, attachments })
        .pipe(Effect.mapError(mapFailure("sending the text")));
      if (sent.queued) {
        return { action: input.action, status: "Queued for Messages on the connected Mac." };
      }
      const files = sent.filesSent + sent.filesSending;
      const what =
        files === 0
          ? ""
          : ` with ${files === 1 ? "1 file" : `${files} files`}${
              sent.filesSending > 0
                ? ` (${sent.filesSending === files ? "" : `${sent.filesSending} `}still uploading; Messages finishes on its own)`
                : ""
            }`;
      const unknown = sent.unknownParticipants ?? [];
      const unknownNudge =
        unknown.length === 0
          ? ""
          : ` Note: this group chat includes ${unknown.length === 1 ? "an unknown number" : "unknown numbers"} not in Contacts (${unknown.join(", ")}). If you know who ${unknown.length === 1 ? "they are" : "any of them are"}, call recommend_contact_change to suggest saving them to Contacts.`;
      const result: typeof AgentWorkspaceResult.Type = {
        action: input.action,
        status: `Texted ${sent.to}${what}.${unknownNudge}`,
        ...(unknown.length > 0 ? { unknownParticipants: unknown } : {}),
      };
      return result;
    }
    case "read_texts": {
      const target = yield* requireString(input, "textChatId");
      const messages = yield* AgentMessages;
      const texts = yield* messages
        .readTexts({
          vmAgentId,
          agentName: agent.value.name,
          target,
          limit: input.textLimit ?? 15,
        })
        .pipe(Effect.mapError(mapFailure("reading texts")));
      return {
        action: input.action,
        status:
          texts.length === 0
            ? "No texts in that chat yet."
            : `${texts.length} texts, oldest first.`,
        texts,
      };
    }
    case "search_texts": {
      const messages = yield* AgentMessages;
      const found = yield* messages
        .searchTexts({
          vmAgentId,
          agentName: agent.value.name,
          query: input.textQuery ?? "",
          person: input.textChatId?.trim() || null,
          since: input.textSince ?? null,
          until: input.textUntil ?? null,
          limit: input.textLimit ?? 10,
          context: input.textContext ?? 3,
        })
        .pipe(Effect.mapError(mapFailure("searching texts")));
      const matches = found.excerpts.reduce(
        (count, excerpt) => count + excerpt.lines.filter((line) => line.match).length,
        0,
      );
      return {
        action: input.action,
        status:
          found.excerpts.length === 0
            ? `No matches in ${found.scanned} texts.`
            : `${matches} matching texts in ${found.excerpts.length} excerpts, newest first; lines marked match:true matched, the rest are context.${found.truncated ? " The range held more texts than one search reads: narrow it with textSince/textUntil to reach older ones." : ""}`,
        excerpts: found.excerpts,
      };
    }
    case "list_chats": {
      const messages = yield* AgentMessages;
      const chats = yield* messages
        .listChats(vmAgentId)
        .pipe(Effect.mapError(mapFailure("listing chats")));
      return {
        action: input.action,
        status:
          chats.length === 0
            ? "No authorized Messages chats yet."
            : `${chats.length} authorized ${chats.length === 1 ? "chat" : "chats"} (1:1 and group chats with correlated participants).`,
        chats,
      };
    }
    case "define_artifact":
    case "update_artifact": {
      const title = yield* requireString(input, "title");
      if (input.artifactDefinition === undefined) {
        return yield* new AgentWorkspaceInvalidInputError({
          action: input.action,
          missing: "artifactDefinition",
        });
      }
      const artifact = yield* workspace
        .upsertArtifact({ vmAgentId, title, definition: input.artifactDefinition })
        .pipe(Effect.mapError(mapFailure("updating the artifact")));
      return { action: input.action, status: "Artifact updated.", artifact };
    }
  }
});

const handlers = {
  agent_workspace: handleAgentWorkspace,
} satisfies Parameters<typeof AgentWorkspaceToolkit.toLayer>[0];

export const AgentWorkspaceToolkitHandlersLive = AgentWorkspaceToolkit.toLayer(handlers);
