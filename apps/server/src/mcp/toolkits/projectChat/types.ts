import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  UsageLimitErrorCode,
  UsageLimitPauseInfo,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * One flat multi-action input for the `project_chat` tool. Flat rather than a
 * discriminated union at the schema root because a raw `Schema.Union` root
 * breaks the whole MCP `tools/list`; the handler validates per-action fields.
 */
export const ProjectChatInput = Schema.Struct({
  action: Schema.Literals(["start", "list"]).annotate({
    description:
      "`start` opens a new chat in a project and gives it a task; `list` shows the chats this chat started and what each is doing.",
  }),
  projectId: Schema.optional(ProjectId).annotate({
    description:
      "The project to open the chat in, from workspace_consult list_projects. Required for `start`.",
  }),
  task: Schema.optional(Schema.String.check(Schema.isMaxLength(20_000))).annotate({
    description:
      "What the new chat should do, written for a reader who knows nothing of this chat: the goal, the files or context it needs, and what done looks like. Required for `start`.",
  }),
  title: Schema.optional(Schema.String.check(Schema.isMaxLength(120))).annotate({
    description: "A short title for the new chat. Defaults to the task's first line.",
  }),
  mode: Schema.optional(Schema.Literals(["default", "plan", "agent"])).annotate({
    description:
      "How the new chat works. `default` does one turn and stops. `plan` proposes a plan and waits for the person to approve it. `agent` keeps going on its own until it decides the task is done, and is only available when this chat is in Agent mode itself. Defaults to `default`.",
  }),
});
export type ProjectChatInput = typeof ProjectChatInput.Type;

const StartedChat = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** `working`, `waiting`, `blocked`, `ended`, or `settling` while that is not yet known. */
  state: Schema.String,
  /** What it is waiting on, why it is blocked, or how it ended. */
  detail: Schema.optional(Schema.String),
  /** Present and true when the chat is currently paused on a usage limit. */
  pausedOnUsageLimit: Schema.optional(Schema.Boolean),
  /** Present when the chat is paused on a usage limit or its provider/model is out of usage. */
  usageLimit: Schema.optional(UsageLimitPauseInfo),
  mode: Schema.String,
  startedAt: IsoDateTime,
});

export const ProjectChatResult = Schema.Struct({
  action: Schema.Literals(["start", "list"]),
  status: Schema.String,
  /** `start`: the new chat. */
  threadId: Schema.optional(ThreadId),
  title: Schema.optional(Schema.String),
  /** The access the new chat runs with, which is never more than this chat's. */
  access: Schema.optional(Schema.String),
  /** `list`: the chats this chat started that are still open. */
  chats: Schema.optional(Schema.Array(StartedChat)),
});
export type ProjectChatResult = typeof ProjectChatResult.Type;

export class ProjectChatUnavailableError extends Schema.TaggedErrorClass<ProjectChatUnavailableError>()(
  "ProjectChatUnavailableError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "The project_chat tool is not available to this chat.";
  }
}

export class ProjectChatRefusedError extends Schema.TaggedErrorClass<ProjectChatRefusedError>()(
  "ProjectChatRefusedError",
  {
    reason: Schema.String,
    code: Schema.optional(UsageLimitErrorCode),
    usageLimit: Schema.optional(UsageLimitPauseInfo),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class ProjectChatInvalidInputError extends Schema.TaggedErrorClass<ProjectChatInvalidInputError>()(
  "ProjectChatInvalidInputError",
  { action: Schema.String, missing: Schema.String },
) {
  override get message(): string {
    return `project_chat action "${this.action}" requires "${this.missing}".`;
  }
}

export class ProjectChatNotFoundError extends Schema.TaggedErrorClass<ProjectChatNotFoundError>()(
  "ProjectChatNotFoundError",
  { kind: Schema.String, id: Schema.String },
) {
  override get message(): string {
    return `No such ${this.kind}: ${this.id}.`;
  }
}

export class ProjectChatFailedError extends Schema.TaggedErrorClass<ProjectChatFailedError>()(
  "ProjectChatFailedError",
  { operation: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `project_chat failed while ${this.operation}: ${this.detail}`;
  }
}

export const ProjectChatError = Schema.Union([
  ProjectChatUnavailableError,
  ProjectChatRefusedError,
  ProjectChatInvalidInputError,
  ProjectChatNotFoundError,
  ProjectChatFailedError,
]);
export type ProjectChatError = typeof ProjectChatError.Type;
