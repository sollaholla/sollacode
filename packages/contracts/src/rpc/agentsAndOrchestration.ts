import * as Schema from "effect/Schema";
import * as Rpc from "effect/unstable/rpc/Rpc";

import {
  AgentCall,
  AgentCallEndInput,
  AgentCallError,
  AgentCallParticipantInput,
  AgentCallPlaceInput,
  AgentCallRef,
  AgentCallReplyInput,
  AgentCallRoster,
  AgentCallsSnapshot,
} from "../agentCall.ts";
import {
  MessagesConnectInput,
  MessagesContactsApprovalModeSetInput,
  MessagesConversationsInput,
  MessagesConversationsResult,
  MessagesInboxSetInput,
  MessagesOpenPrivacySettingsInput,
  MessagesOverview,
  MessagesRemoteAgentSetInput,
  MessagesRulesSetInput,
  MessagesSendTestInput,
  VmAgentMessagesError,
  VmAgentMessagesSetInput,
} from "../agentMessages.ts";
import {
  AgentModeAutoAnswerHoldInput,
  AgentModeAutoAnswersSnapshot,
} from "../agentModeAutoAnswer.ts";
import { EnvironmentAuthorizationError } from "../auth.ts";
import { ThreadId as ThreadIdSchema } from "../baseSchemas.ts";
import { TextGenerationError } from "../git.ts";
import {
  ClientOrchestrationCommand,
  ORCHESTRATION_WS_METHODS,
  OrchestrationDispatchCommandError,
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetFullThreadDiffInput,
  OrchestrationGetProjectStatisticsError,
  OrchestrationGetProjectStatisticsInput,
  OrchestrationGetSnapshotError,
  OrchestrationGetTurnDiffError,
  OrchestrationGetTurnDiffInput,
  OrchestrationMeasureProjectFoldersInput,
  OrchestrationProjectFolders,
  OrchestrationRpcSchemas,
  OrchestrationSearchThreadsError,
  OrchestrationSearchThreadsInput,
} from "../orchestration.ts";
import {
  VmAgent,
  VmAgentAttentionItem,
  VmAgentAttentionStreamItem,
  VmAgentBlockerResolveInput,
  VmAgentCollaborationError,
  VmAgentCollaborationReceipt,
  VmAgentCollaborationSubscribeInput,
  VmAgentCollaborationWireStreamItem,
  VmAgentCreateInput,
  VmAgentDelegationDetail,
  VmAgentDelegationRef,
  VmAgentDelegationSendMessageInput,
  VmAgentError,
  VmAgentInboxCursor,
  VmAgentNotificationDismissAllInput,
  VmAgentNotificationPreferences,
  VmAgentNotificationPreferencesInput,
  VmAgentNotificationRef,
  VmAgentNotificationUpdateInput,
  VmAgentRef,
  VmAgentRenameInput,
  VmAgentRules,
  VmAgentRulesUpdateInput,
  VmAgentStreamItem,
  VmAgentTask,
  VmAgentTaskCreateInput,
  VmAgentTaskPromptGenerationInput,
  VmAgentTaskPromptGenerationResult,
  VmAgentTaskRef,
  VmAgentTaskUpdateInput,
  VmAgentVoiceSetInput,
  VmAgentWorkspaceError,
  VmAgentWorkspaceStreamItem,
} from "../vm.ts";
import { WS_METHODS } from "./methods.ts";

export const WsVmAgentCreateRpc = Rpc.make(WS_METHODS.vmAgentCreate, {
  payload: VmAgentCreateInput,
  success: VmAgent,
  error: Schema.Union([VmAgentError, EnvironmentAuthorizationError]),
});

/**
 * Opens the singleton Agent Builder chat: ensures the one persistent thread in
 * the hidden agents project exists (its prefixed id grants it the
 * agent_builder tool) and returns its id for navigation. Idempotent — a second
 * open finds the thread already there.
 */
export const VmAgentBuilderOpenInput = Schema.Struct({});
export type VmAgentBuilderOpenInput = typeof VmAgentBuilderOpenInput.Type;

export const VmAgentBuilderOpenResult = Schema.Struct({
  threadId: ThreadIdSchema,
});
export type VmAgentBuilderOpenResult = typeof VmAgentBuilderOpenResult.Type;

export const WsVmAgentBuilderOpenRpc = Rpc.make(WS_METHODS.vmAgentBuilderOpen, {
  payload: VmAgentBuilderOpenInput,
  success: VmAgentBuilderOpenResult,
  error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
});

export const WsVmAgentDeleteRpc = Rpc.make(WS_METHODS.vmAgentDelete, {
  payload: VmAgentRef,
  error: Schema.Union([VmAgentError, EnvironmentAuthorizationError]),
});

/** Switch an agent on: scheduled tasks resume and the scheduler is woken. */
export const WsVmAgentStartRpc = Rpc.make(WS_METHODS.vmAgentStart, {
  payload: Schema.Struct({
    ...VmAgentRef.fields,
    backlog: Schema.optional(Schema.Literals(["combine", "skip"])),
  }),
  success: Schema.Union([VmAgent, Schema.Struct({ backlogCount: Schema.Number })]),
  error: Schema.Union([VmAgentError, VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

/**
 * Switch an agent off: its in-flight turn is interrupted, due scheduled tasks
 * are ignored and run-now is refused until it is started again.
 */
export const WsVmAgentStopRpc = Rpc.make(WS_METHODS.vmAgentStop, {
  payload: VmAgentRef,
  success: VmAgent,
  error: Schema.Union([VmAgentError, EnvironmentAuthorizationError]),
});

export const WsVmAgentRenameRpc = Rpc.make(WS_METHODS.vmAgentRename, {
  payload: VmAgentRenameInput,
  success: VmAgent,
  error: Schema.Union([VmAgentError, EnvironmentAuthorizationError]),
});

/** Chooses the voice an agent speaks with on calls, from its next call. */
export const WsVmAgentVoiceSetRpc = Rpc.make(WS_METHODS.vmAgentVoiceSet, {
  payload: VmAgentVoiceSetInput,
  success: VmAgent,
  error: Schema.Union([VmAgentError, EnvironmentAuthorizationError]),
});

const MessagesRpcError = Schema.Union([
  VmAgentError,
  VmAgentMessagesError,
  EnvironmentAuthorizationError,
]);

/** Messages (Mac): the host's access, the connect switch, rules, and each agent's contacts. */
export const WsMessagesGetRpc = Rpc.make(WS_METHODS.messagesGet, {
  payload: Schema.Struct({}),
  success: MessagesOverview,
  error: MessagesRpcError,
});

/** Connects Messages (checking access, which may show macOS's prompt) or disconnects it. */
export const WsMessagesConnectRpc = Rpc.make(WS_METHODS.messagesConnect, {
  payload: MessagesConnectInput,
  success: MessagesOverview,
  error: MessagesRpcError,
});

/** The rules every agent follows when it reads and sends texts. */
export const WsMessagesRulesSetRpc = Rpc.make(WS_METHODS.messagesRulesSet, {
  payload: MessagesRulesSetInput,
  success: MessagesOverview,
  error: MessagesRpcError,
});

/** Opens System Settings › Privacy & Security on the Mac that runs Messages. */
export const WsMessagesOpenPrivacySettingsRpc = Rpc.make(WS_METHODS.messagesOpenPrivacySettings, {
  payload: MessagesOpenPrivacySettingsInput,
  success: Schema.Struct({}),
  error: MessagesRpcError,
});

/** Recent one-to-one conversations on the Mac, named from Contacts, for picking people. */
export const WsMessagesConversationsRpc = Rpc.make(WS_METHODS.messagesConversations, {
  payload: MessagesConversationsInput,
  success: MessagesConversationsResult,
  error: MessagesRpcError,
});

/** Texts the note-to-self chat from an agent, so the user can see the loop work. */
export const WsMessagesSendTestRpc = Rpc.make(WS_METHODS.messagesSendTest, {
  payload: MessagesSendTestInput,
  success: MessagesOverview,
  error: MessagesRpcError,
});

/** Sets the address the user texts to reach their agents. */
export const WsMessagesInboxSetRpc = Rpc.make(WS_METHODS.messagesInboxSet, {
  payload: MessagesInboxSetInput,
  success: MessagesOverview,
  error: MessagesRpcError,
});

/** Sets how agent contact add/update recommendations are approved on this Mac. */
export const WsMessagesContactsApprovalModeSetRpc = Rpc.make(
  WS_METHODS.messagesContactsApprovalModeSet,
  {
    payload: MessagesContactsApprovalModeSetInput,
    success: MessagesOverview,
    error: MessagesRpcError,
  },
);

/** Authorizes an agent for Messages and sets the people it hears and texts. */
export const WsMessagesAgentSetRpc = Rpc.make(WS_METHODS.messagesAgentSet, {
  payload: VmAgentMessagesSetInput,
  success: MessagesOverview,
  error: MessagesRpcError,
});

export const WsMessagesRemoteAgentSetRpc = Rpc.make(WS_METHODS.messagesRemoteAgentSet, {
  payload: MessagesRemoteAgentSetInput,
  success: MessagesOverview,
  error: MessagesRpcError,
});

export const WsVmAgentSubscribeRpc = Rpc.make(WS_METHODS.vmAgentSubscribe, {
  payload: Schema.Struct({}),
  success: VmAgentStreamItem,
  error: Schema.Union([VmAgentError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsVmAgentWorkspaceSubscribeRpc = Rpc.make(WS_METHODS.vmAgentWorkspaceSubscribe, {
  payload: VmAgentRef,
  success: VmAgentWorkspaceStreamItem,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsVmAgentRulesGetRpc = Rpc.make(WS_METHODS.vmAgentRulesGet, {
  payload: VmAgentRef,
  success: VmAgentRules,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentRulesUpdateRpc = Rpc.make(WS_METHODS.vmAgentRulesUpdate, {
  payload: VmAgentRulesUpdateInput,
  success: VmAgentRules,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentTaskCreateRpc = Rpc.make(WS_METHODS.vmAgentTaskCreate, {
  payload: VmAgentTaskCreateInput,
  success: VmAgentTask,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentTaskUpdateRpc = Rpc.make(WS_METHODS.vmAgentTaskUpdate, {
  payload: VmAgentTaskUpdateInput,
  success: VmAgentTask,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentTaskDeleteRpc = Rpc.make(WS_METHODS.vmAgentTaskDelete, {
  payload: VmAgentTaskRef,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentTaskRunNowRpc = Rpc.make(WS_METHODS.vmAgentTaskRunNow, {
  payload: VmAgentTaskRef,
  success: VmAgentTask,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentTaskGeneratePromptRpc = Rpc.make(WS_METHODS.vmAgentTaskGeneratePrompt, {
  payload: VmAgentTaskPromptGenerationInput,
  success: VmAgentTaskPromptGenerationResult,
  error: Schema.Union([TextGenerationError, VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentNotificationMarkReadRpc = Rpc.make(WS_METHODS.vmAgentNotificationMarkRead, {
  payload: VmAgentNotificationRef,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentNotificationUpdateRpc = Rpc.make(WS_METHODS.vmAgentNotificationUpdate, {
  payload: VmAgentNotificationUpdateInput,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentNotificationDismissAllRpc = Rpc.make(
  WS_METHODS.vmAgentNotificationDismissAll,
  {
    payload: VmAgentNotificationDismissAllInput,
    error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
  },
);

export const WsVmAgentAttentionSubscribeRpc = Rpc.make(WS_METHODS.vmAgentAttentionSubscribe, {
  payload: Schema.Struct({}),
  success: VmAgentAttentionStreamItem,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsVmAgentInboxPageRpc = Rpc.make(WS_METHODS.vmAgentInboxPage, {
  payload: VmAgentInboxCursor,
  success: Schema.Array(VmAgentAttentionItem),
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

/** Agent mode's countdowns on open questions; a full snapshot on every change. */
export const WsAgentModeAutoAnswersSubscribeRpc = Rpc.make(
  WS_METHODS.agentModeAutoAnswersSubscribe,
  {
    payload: Schema.Struct({}),
    success: AgentModeAutoAnswersSnapshot,
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

/** Holds or releases one question's countdown while the person is on its card. */
export const WsAgentModeAutoAnswerHoldRpc = Rpc.make(WS_METHODS.agentModeAutoAnswerHold, {
  payload: AgentModeAutoAnswerHoldInput,
  error: EnvironmentAuthorizationError,
});

/** Open and recently ended agent calls; a full snapshot on every change. */
export const WsVmAgentCallsSubscribeRpc = Rpc.make(WS_METHODS.vmAgentCallsSubscribe, {
  payload: Schema.Struct({ presentComposerCalls: Schema.optionalKey(Schema.Boolean) }),
  success: AgentCallsSnapshot,
  error: Schema.Union([AgentCallError, EnvironmentAuthorizationError]),
  stream: true,
});

/** The person calls an agent. Rings only on the placing device until it opens voice. */
export const WsVmAgentCallPlaceRpc = Rpc.make(WS_METHODS.vmAgentCallPlace, {
  payload: AgentCallPlaceInput,
  success: AgentCall,
  error: Schema.Union([AgentCallError, EnvironmentAuthorizationError]),
});

export const WsVmAgentCallDeclineRpc = Rpc.make(WS_METHODS.vmAgentCallDecline, {
  payload: AgentCallRef,
  error: Schema.Union([AgentCallError, EnvironmentAuthorizationError]),
});

/** Answers a call in writing: the text goes to the caller's chat. Idempotent per call. */
export const WsVmAgentCallReplyRpc = Rpc.make(WS_METHODS.vmAgentCallReply, {
  payload: AgentCallReplyInput,
  error: Schema.Union([AgentCallError, EnvironmentAuthorizationError]),
});

/** Hangs up an active call or cancels a ringing one. Idempotent. */
export const WsVmAgentCallEndRpc = Rpc.make(WS_METHODS.vmAgentCallEnd, {
  payload: AgentCallEndInput,
  error: Schema.Union([AgentCallError, EnvironmentAuthorizationError]),
});

/** Who the live call's voice can transfer to or add: the roster it started with. */
export const WsVmAgentCallRosterRpc = Rpc.make(WS_METHODS.vmAgentCallRoster, {
  payload: AgentCallRef,
  success: AgentCallRoster,
  error: Schema.Union([AgentCallError, EnvironmentAuthorizationError]),
});

/** Adds a chat to an active call (at most `AGENT_CALL_MAX_PARTICIPANTS`). */
export const WsVmAgentCallAddParticipantRpc = Rpc.make(WS_METHODS.vmAgentCallAddParticipant, {
  payload: AgentCallParticipantInput,
  success: AgentCall,
  error: Schema.Union([AgentCallError, EnvironmentAuthorizationError]),
});

/** Takes a chat off a call. Idempotent. */
export const WsVmAgentCallRemoveParticipantRpc = Rpc.make(WS_METHODS.vmAgentCallRemoveParticipant, {
  payload: AgentCallParticipantInput,
  success: AgentCall,
  error: Schema.Union([AgentCallError, EnvironmentAuthorizationError]),
});

export const WsVmAgentBlockerResolveRpc = Rpc.make(WS_METHODS.vmAgentBlockerResolve, {
  payload: VmAgentBlockerResolveInput,
  error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
});

export const WsVmAgentNotificationPreferencesUpdateRpc = Rpc.make(
  WS_METHODS.vmAgentNotificationPreferencesUpdate,
  {
    payload: VmAgentNotificationPreferencesInput,
    success: VmAgentNotificationPreferences,
    error: Schema.Union([VmAgentWorkspaceError, EnvironmentAuthorizationError]),
  },
);

export const WsVmAgentCollaborationSubscribeRpc = Rpc.make(
  WS_METHODS.vmAgentCollaborationSubscribe,
  {
    payload: VmAgentCollaborationSubscribeInput,
    success: VmAgentCollaborationWireStreamItem,
    error: Schema.Union([VmAgentCollaborationError, EnvironmentAuthorizationError]),
    stream: true,
  },
);

export const WsVmAgentCollaborationGetRpc = Rpc.make(WS_METHODS.vmAgentCollaborationGet, {
  payload: VmAgentDelegationRef,
  success: VmAgentDelegationDetail,
  error: Schema.Union([VmAgentCollaborationError, EnvironmentAuthorizationError]),
});

export const WsVmAgentCollaborationSendMessageRpc = Rpc.make(
  WS_METHODS.vmAgentCollaborationSendMessage,
  {
    payload: VmAgentDelegationSendMessageInput,
    success: VmAgentCollaborationReceipt,
    error: Schema.Union([VmAgentCollaborationError, EnvironmentAuthorizationError]),
  },
);

export const WsVmAgentCollaborationCancelRpc = Rpc.make(WS_METHODS.vmAgentCollaborationCancel, {
  payload: VmAgentDelegationRef,
  success: VmAgentCollaborationReceipt,
  error: Schema.Union([VmAgentCollaborationError, EnvironmentAuthorizationError]),
});

export const WsOrchestrationDispatchCommandRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.dispatchCommand,
  {
    payload: ClientOrchestrationCommand,
    success: OrchestrationRpcSchemas.dispatchCommand.output,
    error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationGetTurnDiffRpc = Rpc.make(ORCHESTRATION_WS_METHODS.getTurnDiff, {
  payload: OrchestrationGetTurnDiffInput,
  success: OrchestrationRpcSchemas.getTurnDiff.output,
  error: Schema.Union([OrchestrationGetTurnDiffError, EnvironmentAuthorizationError]),
});

export const WsOrchestrationGetFullThreadDiffRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getFullThreadDiff,
  {
    payload: OrchestrationGetFullThreadDiffInput,
    success: OrchestrationRpcSchemas.getFullThreadDiff.output,
    error: Schema.Union([OrchestrationGetFullThreadDiffError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationSearchThreadsRpc = Rpc.make(ORCHESTRATION_WS_METHODS.searchThreads, {
  payload: OrchestrationSearchThreadsInput,
  success: OrchestrationRpcSchemas.searchThreads.output,
  error: Schema.Union([OrchestrationSearchThreadsError, EnvironmentAuthorizationError]),
});

export const WsOrchestrationGetProjectStatisticsRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getProjectStatistics,
  {
    payload: OrchestrationGetProjectStatisticsInput,
    success: OrchestrationRpcSchemas.getProjectStatistics.output,
    error: Schema.Union([OrchestrationGetProjectStatisticsError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationSubscribeProjectFoldersRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.subscribeProjectFolders,
  {
    payload: Schema.Struct({}),
    success: OrchestrationProjectFolders,
    error: EnvironmentAuthorizationError,
    stream: true,
  },
);

export const WsOrchestrationMeasureProjectFoldersRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.measureProjectFolders,
  {
    payload: OrchestrationMeasureProjectFoldersInput,
    success: Schema.Struct({}),
    error: EnvironmentAuthorizationError,
  },
);

export const WsOrchestrationGetArchivedShellSnapshotRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot,
  {
    payload: OrchestrationRpcSchemas.getArchivedShellSnapshot.input,
    success: OrchestrationRpcSchemas.getArchivedShellSnapshot.output,
    error: Schema.Union([OrchestrationGetSnapshotError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationDeleteArchivedThreadsRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.deleteArchivedThreads,
  {
    payload: OrchestrationRpcSchemas.deleteArchivedThreads.input,
    success: OrchestrationRpcSchemas.deleteArchivedThreads.output,
    error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationResumePausedThreadsRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.resumePausedThreads,
  {
    payload: OrchestrationRpcSchemas.resumePausedThreads.input,
    success: OrchestrationRpcSchemas.resumePausedThreads.output,
    error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationStopResumingThreadsRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.stopResumingThreads,
  {
    payload: OrchestrationRpcSchemas.stopResumingThreads.input,
    success: OrchestrationRpcSchemas.stopResumingThreads.output,
    error: Schema.Union([OrchestrationDispatchCommandError, EnvironmentAuthorizationError]),
  },
);

export const WsOrchestrationSubscribeShellRpc = Rpc.make(ORCHESTRATION_WS_METHODS.subscribeShell, {
  payload: OrchestrationRpcSchemas.subscribeShell.input,
  success: OrchestrationRpcSchemas.subscribeShell.output,
  error: Schema.Union([OrchestrationGetSnapshotError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsOrchestrationSubscribeThreadRpc = Rpc.make(
  ORCHESTRATION_WS_METHODS.subscribeThread,
  {
    payload: OrchestrationRpcSchemas.subscribeThread.input,
    success: OrchestrationRpcSchemas.subscribeThread.output,
    error: Schema.Union([OrchestrationGetSnapshotError, EnvironmentAuthorizationError]),
    stream: true,
  },
);
