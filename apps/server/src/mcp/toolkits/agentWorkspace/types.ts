import {
  ThreadId,
  VmAgentArtifact,
  VmAgentArtifactDefinition,
  VmAgentBlocker,
  VmAgentIcon,
  VmAgentTask,
  VmAgentTaskNotificationPolicy,
  VmAgentTaskSchedule,
  VmAgentWorkspaceSnapshot,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const AgentWorkspaceInput = Schema.Struct({
  action: Schema.Literals([
    "list_tasks",
    "propose_task",
    "create_task",
    "update_task",
    "complete_task",
    "delete_task",
    "notify_user",
    "report_blocker",
    "resolve_blocker",
    "call_user",
    "send_text",
    "read_texts",
    "search_texts",
    "list_chats",
    "define_artifact",
    "update_artifact",
    "set_icon",
  ]).annotate({
    description:
      "Workspace operation. delete_task removes a task this agent created (drafts, duplicates, work that's no longer wanted) for good; tasks the person made can only be paused or completed. While the user leaves task auto-approval on for this agent, tasks it creates or changes activate immediately, whoever started the turn. With it off, recurring tasks it creates, and tasks added or changed during a turn another chat started, wait for approval. report_blocker keeps a standing, visible request in front of the user when work is blocked on something only they can do (a login, a CAPTCHA, a permission, a purchase) — it persists across turns and runs until resolved, unlike prose in the chat. A blocker is already user-visible attention: NEVER also call notify_user for that request. notify_user is only for independent informational updates that require no user action. resolve_blocker clears one you raised once it no longer blocks you. call_user rings the user's devices for a live voice call with you; use it only when a real conversation is genuinely needed. report_blocker and questions already ring the user when calls are on, so never pair call_user with report_blocker or notify_user. send_text texts through Messages on the user's Mac when Messages is on for this agent: the user's note-to-self chat (textChatId: self), an authorized contact, or an authorized group chat (call list_chats to see current 1:1 and group chats); it sends words (textBody), images or videos (textAttachments: file paths), or both; read_texts reads the latest texts of such a chat; search_texts searches all of them (or one person/group) across history or a date range with surrounding context. Texts to and from them arrive in this agent's main chat. If the user assigned this agent to a different Mac, use a contact's textChatId from the incoming text or list_chats to read or search that contact's history, or send a queued text in Reply mode. Use self to text the user.",
  }),
  taskId: Schema.optional(Schema.String).annotate({
    description: "Task id for update_task, complete_task, or delete_task.",
  }),
  icon: Schema.optional(VmAgentIcon).annotate({
    description:
      "set_icon: legacy glyph for older clients. Current clients automatically assign each agent a blob avatar and stable color; this command does not change that avatar and is not a setup step.",
  }),
  title: Schema.optional(VmAgentTask.fields.title),
  prompt: Schema.optional(VmAgentTask.fields.prompt),
  completionCriteria: Schema.optional(VmAgentTask.fields.completionCriteria),
  schedule: Schema.optional(Schema.NullOr(VmAgentTaskSchedule)),
  notificationPolicy: Schema.optional(VmAgentTaskNotificationPolicy),
  notificationBody: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))).annotate({
    description:
      "notify_user only: an independent informational update that requires no user action. Never use this to repeat or announce a report_blocker request; the waiting-on-you card is already the alert.",
  }),
  artifactDefinition: Schema.optional(VmAgentArtifactDefinition),
  blockerId: Schema.optional(Schema.String).annotate({
    description:
      "Blocker id for resolve_blocker (from report_blocker's result or the workspace snapshot).",
  }),
  blockerDetail: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))).annotate({
    description:
      "report_blocker: what is blocked and the one thing the user must do to unblock it, in a sentence or two. Shown on the standing request card — put the page in blockerUrl (the card's Open button), not in this text, and raise separate blockers for separate actions instead of a numbered list here.",
  }),
  blockerUrl: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(500)))).annotate(
    {
      description: "report_blocker: where the user should go to unblock, when there is one place.",
    },
  ),
  textChatId: Schema.optional(Schema.String.check(Schema.isMaxLength(300))).annotate({
    description:
      "send_text / read_texts / search_texts: who or which chat — \"self\" for the user's note-to-self chat, a chat id (including an authorized group chat's id from list_chats or an incoming group text), a group chat's name, or an authorized contact's phone number or email.",
  }),
  textBody: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))).annotate({
    description:
      "send_text: the text to send. To a contact it goes out as the user, from the user's own number or Apple Account; in the note-to-self chat it is signed with this agent's name. May be left out when textAttachments has files.",
  }),
  textAttachments: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(4_096))).check(Schema.isMaxLength(10)),
  ).annotate({
    description:
      "send_text: absolute paths of images or videos to text (PNG, JPEG, HEIC, GIF, WebP, MP4, MOV or M4V; up to 10, 100 MB each), each sent as its own bubble after textBody. Files must be in your own working folder or the temp folder: copy anything else (a browser screenshot, say) into your working folder first. Never text a link to a screenshot instead of the screenshot.",
  }),
  textQuery: Schema.optional(Schema.String.check(Schema.isMaxLength(500))).annotate({
    description:
      'search_texts: words that must all appear (any order, any case), "quoted phrases" that must appear as written, and -words that must not. Leave empty with textSince/textUntil to list everything said in that range.',
  }),
  textSince: Schema.optional(Schema.String.check(Schema.isMaxLength(40))).annotate({
    description: "search_texts: only texts sent on or after this date or time, e.g. 2024-06-01.",
  }),
  textUntil: Schema.optional(Schema.String.check(Schema.isMaxLength(40))).annotate({
    description: "search_texts: only texts sent on or before this date or time.",
  }),
  textContext: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 })),
  ).annotate({
    description:
      "search_texts: how many texts before and after each match to include (default 3). Raise it to read the whole exchange around something.",
  }),
  textLimit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 })),
  ).annotate({
    description:
      "read_texts: how many of the latest texts to return (default 15, at most 40). search_texts: how many excerpts to return, newest first (default 10, at most 30).",
  }),
  callReason: Schema.optional(Schema.String.check(Schema.isMaxLength(500))).annotate({
    description:
      "call_user: one sentence on why you are calling. The call opens with it, and it shows on the incoming-call screen.",
  }),
});
export type AgentWorkspaceInput = typeof AgentWorkspaceInput.Type;

export const AgentWorkspaceResult = Schema.Struct({
  action: Schema.String,
  status: Schema.String,
  workspace: Schema.optional(VmAgentWorkspaceSnapshot),
  task: Schema.optional(VmAgentTask),
  artifact: Schema.optional(VmAgentArtifact),
  blocker: Schema.optional(VmAgentBlocker),
  texts: Schema.optional(
    Schema.Array(
      Schema.Struct({ from: Schema.String, sentAt: Schema.String, text: Schema.String }),
    ),
  ),
  unknownParticipants: Schema.optional(Schema.Array(Schema.String)),
  chats: Schema.optional(
    Schema.Array(
      Schema.Struct({
        chatId: Schema.String,
        label: Schema.String,
        isGroup: Schema.Boolean,
        mode: Schema.Literals(["reply", "listen"]),
        service: Schema.NullOr(Schema.String),
        lastAt: Schema.NullOr(Schema.String),
        participants: Schema.Array(
          Schema.Struct({
            handle: Schema.String,
            name: Schema.NullOr(Schema.String),
            known: Schema.Boolean,
            authorized: Schema.Boolean,
          }),
        ),
      }),
    ),
  ),
  excerpts: Schema.optional(
    Schema.Array(
      Schema.Struct({
        chat: Schema.String,
        lines: Schema.Array(
          Schema.Struct({
            from: Schema.String,
            sentAt: Schema.String,
            text: Schema.String,
            match: Schema.Boolean,
          }),
        ),
      }),
    ),
  ),
});

export class AgentWorkspaceCapabilityUnavailableError extends Schema.TaggedErrorClass<AgentWorkspaceCapabilityUnavailableError>()(
  "AgentWorkspaceCapabilityUnavailableError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The agent_workspace tool belongs to custom agents: it works in an agent's chat, its side chats and its delegated workers. To have the person called, ask an agent with workspace_consult ask (its chat) to use call_user.";
  }
}

export class AgentWorkspaceNoAgentError extends Schema.TaggedErrorClass<AgentWorkspaceNoAgentError>()(
  "AgentWorkspaceNoAgentError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This chat does not belong to a custom agent.";
  }
}

export class AgentWorkspaceInvalidInputError extends Schema.TaggedErrorClass<AgentWorkspaceInvalidInputError>()(
  "AgentWorkspaceInvalidInputError",
  { action: Schema.String, missing: Schema.String },
) {
  override get message(): string {
    return `agent_workspace action "${this.action}" requires "${this.missing}".`;
  }
}

export class AgentWorkspaceFailedError extends Schema.TaggedErrorClass<AgentWorkspaceFailedError>()(
  "AgentWorkspaceFailedError",
  { operation: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `agent_workspace failed while ${this.operation}: ${this.detail}`;
  }
}

export const AgentWorkspaceError = Schema.Union([
  AgentWorkspaceCapabilityUnavailableError,
  AgentWorkspaceNoAgentError,
  AgentWorkspaceInvalidInputError,
  AgentWorkspaceFailedError,
]);
