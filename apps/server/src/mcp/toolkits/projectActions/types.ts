import {
  ProjectId,
  ProjectScript,
  ProjectScriptIcon,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const ProjectActionsInput = Schema.Struct({
  action: Schema.Literals(["list", "add", "update"]),
  actionId: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "update only: the id of the action to change, from list.",
  }),
  name: Schema.optional(TrimmedNonEmptyString).annotate({
    description: "Short name shown on the button, e.g. Dev server. Required for add.",
  }),
  command: Schema.optional(TrimmedNonEmptyString).annotate({
    description:
      "Shell command run in a terminal at the project root (or the thread's worktree). Required for add.",
  }),
  icon: Schema.optional(ProjectScriptIcon).annotate({
    description: "play (default), test, lint, configure, build or debug.",
  }),
  runOnWorktreeCreate: Schema.optional(Schema.Boolean).annotate({
    description:
      "Run automatically when a new worktree is created, e.g. installing dependencies. One action per project.",
  }),
  checkBeforeDone: Schema.optional(Schema.Boolean).annotate({
    description:
      "The project's check: the agent runs it after editing files and keeps working until it passes. One action per project.",
  }),
  previewUrl: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)).annotate({
    description:
      "URL the action serves, opened in the in-app preview when it runs, e.g. http://localhost:5173. null removes it.",
  }),
  autoOpenPreview: Schema.optional(Schema.Boolean).annotate({
    description: "Open the preview at previewUrl as soon as the action starts.",
  }),
});
export type ProjectActionsInput = typeof ProjectActionsInput.Type;

export const ProjectActionsResult = Schema.Struct({
  action: Schema.Literals(["list", "add", "update"]),
  projectId: ProjectId,
  projectTitle: Schema.String,
  workspaceRoot: Schema.String,
  saved: Schema.optional(ProjectScript),
  actions: Schema.Array(ProjectScript),
});
export type ProjectActionsResult = typeof ProjectActionsResult.Type;

export class ProjectActionsInvalidInputError extends Schema.TaggedErrorClass<ProjectActionsInvalidInputError>()(
  "ProjectActionsInvalidInputError",
  {
    action: Schema.String,
    missing: Schema.String,
  },
) {
  override get message(): string {
    return `project_actions action "${this.action}" requires "${this.missing}".`;
  }
}

export class ProjectActionsNotFoundError extends Schema.TaggedErrorClass<ProjectActionsNotFoundError>()(
  "ProjectActionsNotFoundError",
  {
    threadId: ThreadId,
    actionId: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.actionId === undefined
      ? "This chat does not belong to a project."
      : `This project has no action "${this.actionId}". Call list to see its actions.`;
  }
}

export class ProjectActionsOperationFailedError extends Schema.TaggedErrorClass<ProjectActionsOperationFailedError>()(
  "ProjectActionsOperationFailedError",
  {
    operation: Schema.String,
  },
) {
  override get message(): string {
    return `project_actions failed while ${this.operation}.`;
  }
}

export const ProjectActionsError = Schema.Union([
  ProjectActionsInvalidInputError,
  ProjectActionsNotFoundError,
  ProjectActionsOperationFailedError,
]);
export type ProjectActionsError = typeof ProjectActionsError.Type;
