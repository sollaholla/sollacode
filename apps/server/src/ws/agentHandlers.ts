import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import {
  type VmAgentStreamItem,
  type VmAgentAttentionStreamItem,
  type VmAgentId,
  VmAgentNotFoundError,
  VmAgentWorkspaceOperationError,
  type VmAgentWorkspaceStreamItem,
  type VmAgentCollaborationWireStreamItem,
  WS_METHODS,
} from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VmManager from "../vm/VmManager.ts";
import * as VmAgentWorkspace from "../vm/VmAgentWorkspace.ts";
import { AgentCallLive } from "../vm/AgentCallLive.ts";
import { AgentCalls, sessionDeviceLabel } from "../vm/AgentCalls.ts";
import { replyToAgentCall } from "../vm/AgentCallReply.ts";
import { AgentModeAutoAnswers } from "../agentMode/AgentModeAnswerReactor.ts";
import { AgentMessages } from "../messages/AgentMessages.ts";
import {
  readVmAgentRulesFile,
  resolveVmAgentRulesPath,
  writeVmAgentRulesFile,
} from "../vm/VmAgentRules.ts";
import * as VmAgentTaskScheduler from "../vm/VmAgentTaskScheduler.ts";
import * as VmAgentCollaboration from "../vm/VmAgentCollaboration.ts";
import {
  createAgentThread,
  deleteAgentThread,
  notifyAgentBlockerResolved,
  openAgentBuilderThread,
} from "../vm/agentThread.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ByteBoundedResyncBuffer from "../stream/ByteBoundedResyncBuffer.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  VM_AGENT_STREAM_MAX_BYTES,
  VM_STREAM_MAX_ITEMS,
  VM_WORKSPACE_STREAM_MAX_BYTES,
  nowIso,
  vmAgentStreamItemByteSize,
  vmAttentionStreamItemByteSize,
  vmCollaborationStreamItemByteSize,
  vmResyncRequired,
  vmWorkspaceStreamItemByteSize,
} from "./helpers.ts";
import { type AgentWsHandlers, type WsRpcSessionContext } from "./shared.ts";

export const makeAgentRpcHandlers = (ctx: WsRpcSessionContext) =>
  Effect.gen(function* () {
    const { currentSessionId, observeRpcEffect, observeRpcStream, toDispatchCommandError } = ctx;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const config = yield* ServerConfig.ServerConfig;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const sessions = yield* SessionStore.SessionStore;
    const vmManager = yield* VmManager.VmManager;
    const vmAgentWorkspace = yield* VmAgentWorkspace.VmAgentWorkspace;
    const vmAgentTaskScheduler = yield* VmAgentTaskScheduler.VmAgentTaskScheduler;
    const vmAgentCollaboration = yield* VmAgentCollaboration.VmAgentCollaboration;
    const vmAgentStore = yield* VmAgentStore;
    const agentCalls = yield* AgentCalls;
    const agentModeAutoAnswers = yield* AgentModeAutoAnswers;
    const agentMessages = yield* AgentMessages;
    const agentCallLive = yield* AgentCallLive;
    const textGeneration = yield* TextGeneration.TextGeneration;

    const resolveVmAgentRulesFile = Effect.fn("Ws.resolveVmAgentRulesFile")(function* (
      vmAgentId: VmAgentId,
    ) {
      const agent = yield* vmAgentStore.getById(vmAgentId).pipe(
        Effect.mapError(
          (error) =>
            new VmAgentWorkspaceOperationError({
              operation: "resolving agent rules",
              detail: error.message,
            }),
        ),
      );
      if (Option.isNone(agent)) {
        return yield* new VmAgentNotFoundError({ vmAgentId });
      }
      if (agent.value.threadId === null) {
        return yield* new VmAgentWorkspaceOperationError({
          operation: "resolving agent rules",
          detail: "The agent has no dedicated chat session.",
        });
      }
      const thread = yield* projectionSnapshotQuery.getThreadShellById(agent.value.threadId).pipe(
        Effect.mapError(
          (error) =>
            new VmAgentWorkspaceOperationError({
              operation: "resolving agent rules",
              detail: error.message,
            }),
        ),
      );
      if (Option.isNone(thread) || thread.value.worktreePath === null) {
        return yield* new VmAgentWorkspaceOperationError({
          operation: "resolving agent rules",
          detail: "The agent does not have a dedicated working directory yet.",
        });
      }
      const rulesPath = resolveVmAgentRulesPath(
        path,
        config.agentsWorkspaceDir,
        thread.value.worktreePath,
      );
      if (rulesPath === null) {
        return yield* new VmAgentWorkspaceOperationError({
          operation: "resolving agent rules",
          detail: "The agent working directory is not isolated below the agents directory.",
        });
      }
      return {
        rulesPath,
        claudeRulesPath: path.join(path.dirname(rulesPath), "CLAUDE.md"),
      };
    });

    const handlers: AgentWsHandlers = {
      [WS_METHODS.vmAgentCreate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCreate,
          Effect.gen(function* () {
            // Create the agent's dedicated chat thread first, then the agent.
            const threadId = yield* createAgentThread(input.name).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
            const agent = yield* vmManager.create({ ...input, threadId });
            yield* vmAgentWorkspace.ensure(agent.vmAgentId).pipe(Effect.ignoreCause({ log: true }));
            return agent;
          }),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentBuilderOpen]: () =>
        observeRpcEffect(
          WS_METHODS.vmAgentBuilderOpen,
          openAgentBuilderThread.pipe(
            Effect.map((threadId) => ({ threadId })),
            Effect.mapError((cause) =>
              toDispatchCommandError(cause, "The Agent Builder chat could not be opened."),
            ),
          ),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentDelete]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentDelete,
          vmManager.deleteAgent(input.vmAgentId).pipe(
            // A deleted agent's calls end with it.
            Effect.tap(() => agentCalls.endForAgent(input.vmAgentId)),
            Effect.flatMap((threadId) =>
              threadId === null ? Effect.void : deleteAgentThread(threadId),
            ),
          ),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentStart]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentStart,
          Effect.gen(function* () {
            const agent = yield* vmAgentStore.getById(input.vmAgentId).pipe(Effect.orDie);
            if (Option.isSome(agent) && agent.value.status !== "running") {
              const backlogCount = yield* vmAgentWorkspace.prepareResume(
                input.vmAgentId,
                input.backlog,
              );
              if (backlogCount > 0) return { backlogCount };
            }
            const started = yield* vmManager.setStatus(input.vmAgentId, "running");
            yield* vmAgentTaskScheduler.wake();
            return started;
          }),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentStop]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentStop,
          vmManager
            .setStatus(input.vmAgentId, "stopped")
            .pipe(Effect.tap(() => vmAgentTaskScheduler.interruptAgent(input.vmAgentId))),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentRename]: (input) =>
        observeRpcEffect(WS_METHODS.vmAgentRename, vmManager.rename(input.vmAgentId, input.name), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.vmAgentVoiceSet]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentVoiceSet,
          vmManager.setVoice(input.vmAgentId, input.voice),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.messagesGet]: (_input) =>
        observeRpcEffect(WS_METHODS.messagesGet, agentMessages.overview, {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesConnect]: (input) =>
        observeRpcEffect(WS_METHODS.messagesConnect, agentMessages.connect(input.connected), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesRulesSet]: (input) =>
        observeRpcEffect(WS_METHODS.messagesRulesSet, agentMessages.setRules(input.rules), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesOpenPrivacySettings]: (input) =>
        observeRpcEffect(
          WS_METHODS.messagesOpenPrivacySettings,
          agentMessages.openPrivacySettings(input.pane).pipe(Effect.as({})),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.messagesConversations]: (input) =>
        observeRpcEffect(
          WS_METHODS.messagesConversations,
          agentMessages.conversations(input.query, input.refreshContacts),
          {
            "rpc.aggregate": "vm",
          },
        ),
      [WS_METHODS.messagesSendTest]: (input) =>
        observeRpcEffect(WS_METHODS.messagesSendTest, agentMessages.sendTest(input.vmAgentId), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesInboxSet]: (input) =>
        observeRpcEffect(WS_METHODS.messagesInboxSet, agentMessages.setInbox(input.inboxAddress), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesContactsApprovalModeSet]: (input) =>
        observeRpcEffect(
          WS_METHODS.messagesContactsApprovalModeSet,
          agentMessages.setContactsApprovalMode(input.mode),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.messagesAgentSet]: (input) =>
        observeRpcEffect(WS_METHODS.messagesAgentSet, agentMessages.setAgent(input), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesRemoteAgentSet]: (input) =>
        observeRpcEffect(WS_METHODS.messagesRemoteAgentSet, agentMessages.setRemoteAgent(input), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.vmAgentSubscribe]: (_input) =>
        observeRpcStream(
          WS_METHODS.vmAgentSubscribe,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<VmAgentStreamItem>({
                maxBytes: VM_AGENT_STREAM_MAX_BYTES,
                maxItems: VM_STREAM_MAX_ITEMS,
                resyncItem: vmResyncRequired,
                sizeOf: vmAgentStreamItemByteSize,
              });
              yield* Effect.acquireRelease(
                vmManager.subscribeAgents((event) => buffer.offer(event).pipe(Effect.asVoid)),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentWorkspaceSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.vmAgentWorkspaceSubscribe,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<VmAgentWorkspaceStreamItem>({
                maxBytes: VM_WORKSPACE_STREAM_MAX_BYTES,
                maxItems: VM_STREAM_MAX_ITEMS,
                resyncItem: vmResyncRequired,
                sizeOf: vmWorkspaceStreamItemByteSize,
              });
              yield* Effect.acquireRelease(
                vmAgentWorkspace.subscribe(input.vmAgentId, (snapshot) =>
                  buffer.offer(snapshot).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentRulesGet]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentRulesGet,
          Effect.gen(function* () {
            const { rulesPath } = yield* resolveVmAgentRulesFile(input.vmAgentId);
            return yield* readVmAgentRulesFile({
              fileSystem,
              rulesPath,
              vmAgentId: input.vmAgentId,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new VmAgentWorkspaceOperationError({
                    operation: "reading agent rules",
                    detail: error.detail,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentRulesUpdate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentRulesUpdate,
          Effect.gen(function* () {
            const { claudeRulesPath, rulesPath } = yield* resolveVmAgentRulesFile(input.vmAgentId);
            return yield* writeVmAgentRulesFile({
              claudeRulesPath,
              content: input.content,
              fileSystem,
              rulesPath,
              vmAgentId: input.vmAgentId,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new VmAgentWorkspaceOperationError({
                    operation: "saving agent rules",
                    detail: error.detail,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentAttentionSubscribe]: () =>
        observeRpcStream(
          WS_METHODS.vmAgentAttentionSubscribe,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<VmAgentAttentionStreamItem>({
                maxBytes: VM_AGENT_STREAM_MAX_BYTES,
                maxItems: VM_STREAM_MAX_ITEMS,
                resyncItem: vmResyncRequired,
                sizeOf: vmAttentionStreamItemByteSize,
              });
              yield* Effect.acquireRelease(
                vmAgentWorkspace.subscribeAttention((snapshot) =>
                  buffer.offer(snapshot).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentInboxPage]: (before) =>
        observeRpcEffect(WS_METHODS.vmAgentInboxPage, vmAgentWorkspace.inboxPage(before), {
          "rpc.aggregate": "vm-workspace",
        }),
      [WS_METHODS.vmAgentCollaborationSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.vmAgentCollaborationSubscribe,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer =
                yield* ByteBoundedResyncBuffer.make<VmAgentCollaborationWireStreamItem>({
                  maxBytes: VM_WORKSPACE_STREAM_MAX_BYTES,
                  maxItems: VM_STREAM_MAX_ITEMS,
                  resyncItem: vmResyncRequired,
                  sizeOf: vmCollaborationStreamItemByteSize,
                });
              const subscription =
                VmAgentCollaboration.collaborationSubscriptionMode(input.compact) === "compact"
                  ? vmAgentCollaboration.subscribe((snapshot) =>
                      buffer.offer(snapshot).pipe(Effect.asVoid),
                    )
                  : vmAgentCollaboration.subscribeLegacy((snapshot) =>
                      buffer.offer(snapshot).pipe(Effect.asVoid),
                    );
              yield* Effect.acquireRelease(subscription, (unsubscribe) => Effect.sync(unsubscribe));
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "vm-collaboration" },
        ),
      [WS_METHODS.vmAgentCollaborationGet]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCollaborationGet,
          vmAgentCollaboration.getDetail({ kind: "user" }, input.delegationId, {
            ...(input.beforeSequence === undefined ? {} : { beforeSequence: input.beforeSequence }),
            messageLimit: VmAgentCollaboration.delegationDetailMessageLimit(input.paged),
          }),
          { "rpc.aggregate": "vm-collaboration" },
        ),
      [WS_METHODS.vmAgentCollaborationSendMessage]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCollaborationSendMessage,
          vmAgentCollaboration
            .sendMessage({ kind: "user" }, input)
            .pipe(Effect.tap(() => vmAgentTaskScheduler.wake())),
          { "rpc.aggregate": "vm-collaboration" },
        ),
      [WS_METHODS.vmAgentCollaborationCancel]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCollaborationCancel,
          vmAgentCollaboration.cancel({ kind: "user" }, input.delegationId),
          { "rpc.aggregate": "vm-collaboration" },
        ),
      [WS_METHODS.vmAgentTaskCreate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskCreate,
          vmAgentWorkspace
            .createTask({ ...input, createdBy: "user", activate: true })
            .pipe(Effect.tap(() => vmAgentTaskScheduler.wake())),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentTaskUpdate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskUpdate,
          vmAgentWorkspace.updateTask(input).pipe(Effect.tap(() => vmAgentTaskScheduler.wake())),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentTaskDelete]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskDelete,
          vmAgentWorkspace.deleteTask(input.vmAgentId, input.taskId),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentTaskRunNow]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskRunNow,
          vmAgentWorkspace
            .runTaskNow(input.vmAgentId, input.taskId)
            .pipe(Effect.tap(() => vmAgentTaskScheduler.wake())),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentTaskGeneratePrompt]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskGeneratePrompt,
          Effect.gen(function* () {
            yield* vmAgentWorkspace.ensure(input.vmAgentId);
            const agent = yield* vmAgentStore.getById(input.vmAgentId).pipe(
              Effect.mapError(
                (error) =>
                  new VmAgentWorkspaceOperationError({
                    operation: "resolving agent for prompt generation",
                    detail: error.message,
                  }),
              ),
            );
            if (Option.isNone(agent)) {
              return yield* new VmAgentNotFoundError({ vmAgentId: input.vmAgentId });
            }
            if (agent.value.threadId === null) {
              return yield* new VmAgentWorkspaceOperationError({
                operation: "generating task prompt",
                detail: "The agent has no dedicated chat session.",
              });
            }
            const thread = yield* projectionSnapshotQuery
              .getThreadShellById(agent.value.threadId)
              .pipe(
                Effect.mapError(
                  (error) =>
                    new VmAgentWorkspaceOperationError({
                      operation: "resolving task generation model",
                      detail: error.message,
                    }),
                ),
              );
            if (Option.isNone(thread)) {
              return yield* new VmAgentWorkspaceOperationError({
                operation: "generating task prompt",
                detail: "The agent chat session no longer exists.",
              });
            }
            const modelSelection = ServerSettings.resolveUtilityAiModelSelection(
              yield* serverSettings.getSettings.pipe(
                Effect.mapError(
                  (error) =>
                    new VmAgentWorkspaceOperationError({
                      operation: "resolving Utility AI model for task drafting",
                      detail: error.message,
                    }),
                ),
              ),
            );
            return yield* textGeneration.generateVmAgentTaskPrompt({
              cwd: thread.value.worktreePath ?? config.agentsWorkspaceDir,
              agentName: agent.value.name,
              agentPurpose: agent.value.purpose,
              request: input.request,
              currentTime: yield* nowIso,
              modelSelection,
            });
          }),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentNotificationMarkRead]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentNotificationMarkRead,
          vmAgentWorkspace.markNotificationRead(input.vmAgentId, input.notificationId),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentNotificationUpdate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentNotificationUpdate,
          vmAgentWorkspace.updateNotification(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentNotificationDismissAll]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentNotificationDismissAll,
          vmAgentWorkspace.dismissAllNotifications(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.agentModeAutoAnswersSubscribe]: () =>
        observeRpcStream(WS_METHODS.agentModeAutoAnswersSubscribe, agentModeAutoAnswers.stream, {
          "rpc.aggregate": "agent-mode",
        }),
      [WS_METHODS.agentModeAutoAnswerHold]: (input) =>
        observeRpcEffect(WS_METHODS.agentModeAutoAnswerHold, agentModeAutoAnswers.hold(input), {
          "rpc.aggregate": "agent-mode",
        }),
      [WS_METHODS.vmAgentCallsSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.vmAgentCallsSubscribe,
          input.presentComposerCalls
            ? agentCalls.changes
            : agentCalls.changes.pipe(
                Stream.map((snapshot) => ({
                  ...snapshot,
                  calls: snapshot.calls.filter((call) => call.composerThreadId === undefined),
                })),
              ),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentCallPlace]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCallPlace,
          sessionDeviceLabel(sessions, currentSessionId).pipe(
            Effect.flatMap((deviceLabel) =>
              agentCalls.place({ vmAgentId: input.vmAgentId, deviceLabel }),
            ),
          ),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentCallDecline]: (input) =>
        observeRpcEffect(WS_METHODS.vmAgentCallDecline, agentCalls.decline(input.callId), {
          "rpc.aggregate": "vm-workspace",
        }),
      [WS_METHODS.vmAgentCallReply]: (input) =>
        observeRpcEffect(WS_METHODS.vmAgentCallReply, replyToAgentCall(input), {
          "rpc.aggregate": "vm-workspace",
        }),
      [WS_METHODS.vmAgentCallEnd]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCallEnd,
          agentCalls.end(input.callId, { ifRinging: input.ifRinging === true }),
          {
            "rpc.aggregate": "vm-workspace",
          },
        ),
      [WS_METHODS.vmAgentCallRoster]: (input) =>
        observeRpcEffect(WS_METHODS.vmAgentCallRoster, agentCallLive.roster(input.callId), {
          "rpc.aggregate": "vm-workspace",
        }),
      [WS_METHODS.vmAgentCallAddParticipant]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCallAddParticipant,
          agentCallLive.addParticipant(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentCallRemoveParticipant]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCallRemoveParticipant,
          agentCallLive.removeParticipant(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentBlockerResolve]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentBlockerResolve,
          Effect.gen(function* () {
            const resolvedBy = input.dismissed === true ? "dismissed" : "user";
            const resolved = yield* vmAgentWorkspace.resolveBlocker({
              vmAgentId: input.vmAgentId,
              blockerId: input.blockerId,
              resolvedBy,
            });
            // Only on a real transition: resolving an already-resolved
            // blocker (a double click, two clients racing) must not start a
            // second turn saying the same thing.
            if (Option.isNone(resolved)) return;
            // Nor when the user already answered in the chat: their message
            // is the hand-off, and a canned turn after it says the same
            // thing twice, less well.
            if (input.answeredInChat === true) return;
            const agent = yield* vmAgentStore
              .getById(input.vmAgentId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            const threadId = Option.isSome(agent) ? agent.value.threadId : null;
            if (threadId === null) return;
            yield* notifyAgentBlockerResolved({
              threadId,
              title: resolved.value.title,
              resolvedBy,
            });
          }).pipe(Effect.asVoid),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentNotificationPreferencesUpdate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentNotificationPreferencesUpdate,
          vmAgentWorkspace.updateNotificationPreferences(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
    };
    return handlers;
  });
