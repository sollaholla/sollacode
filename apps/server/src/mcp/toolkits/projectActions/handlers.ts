import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import {
  CommandId,
  EventId,
  PROJECT_ACTION_SAVED_ACTIVITY_KIND,
  type ProjectScript,
} from "@t3tools/contracts";
import {
  buildProjectScript,
  nextProjectScriptId,
  scriptsForThread,
  withoutExclusiveScriptFlags,
} from "@t3tools/shared/projectScripts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectActionsToolkit } from "./tools.ts";
import {
  ProjectActionsInvalidInputError,
  ProjectActionsNotFoundError,
  ProjectActionsOperationFailedError,
  type ProjectActionsInput,
} from "./types.ts";

export const handleProjectActions = Effect.fn("ProjectActions.handle")(function* (
  input: ProjectActionsInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("collaboration")) {
    return yield* new ProjectActionsOperationFailedError({
      operation: "managing project actions without the collaboration capability",
    });
  }
  const projection = yield* ProjectionSnapshotQuery;
  const readFailed = (operation: string) =>
    Effect.mapError(() => new ProjectActionsOperationFailedError({ operation }));

  const thread = yield* projection
    .getThreadShellById(invocation.threadId)
    .pipe(readFailed("reading this chat"));
  if (Option.isNone(thread)) {
    return yield* new ProjectActionsNotFoundError({ threadId: invocation.threadId });
  }
  const projectOption = yield* projection
    .getProjectShellById(thread.value.projectId)
    .pipe(readFailed("reading the project"));
  if (Option.isNone(projectOption)) {
    return yield* new ProjectActionsNotFoundError({ threadId: invocation.threadId });
  }
  const project = projectOption.value;
  const threadId = thread.value.id;
  const visible = (scripts: ReadonlyArray<ProjectScript>) =>
    scriptsForThread(scripts, project.id, threadId);
  const result = (saved: ProjectScript | undefined, scripts: ReadonlyArray<ProjectScript>) => ({
    action: input.action,
    projectId: project.id,
    projectTitle: project.title,
    workspaceRoot: project.workspaceRoot,
    ...(saved ? { saved } : {}),
    actions: [...visible(scripts)],
  });

  if (input.action === "list") {
    return result(undefined, project.scripts);
  }

  if (thread.value.runtimeMode !== "full-access" || thread.value.interactionMode === "plan") {
    return yield* new ProjectActionsOperationFailedError({
      operation:
        "saving project actions requires Full Access mode (not Plan or approval-gated mode)",
    });
  }

  let saved: ProjectScript;
  if (input.action === "add") {
    if (input.name === undefined) {
      return yield* new ProjectActionsInvalidInputError({ action: input.action, missing: "name" });
    }
    if (input.command === undefined) {
      return yield* new ProjectActionsInvalidInputError({
        action: input.action,
        missing: "command",
      });
    }
    const previewUrl = input.previewUrl ?? null;
    saved = {
      ...buildProjectScript(
        nextProjectScriptId(
          input.name,
          project.scripts.map((script) => script.id),
        ),
        {
          name: input.name,
          command: input.command,
          icon: input.icon ?? "play",
          runOnWorktreeCreate: input.runOnWorktreeCreate ?? false,
          checkBeforeDone: input.checkBeforeDone ?? false,
          previewUrl,
          autoOpenPreview: previewUrl !== null && (input.autoOpenPreview ?? false),
        },
      ),
      // Agents share one project; each agent's actions belong to its own chat.
      ...(isAgentsProjectId(project.id) ? { ownerThreadId: threadId } : {}),
    };
  } else {
    if (input.actionId === undefined) {
      return yield* new ProjectActionsInvalidInputError({
        action: input.action,
        missing: "actionId",
      });
    }
    const existing = visible(project.scripts).find((script) => script.id === input.actionId);
    if (existing === undefined) {
      return yield* new ProjectActionsNotFoundError({ threadId, actionId: input.actionId });
    }
    const previewUrl =
      input.previewUrl === undefined ? (existing.previewUrl ?? null) : input.previewUrl;
    saved = {
      ...buildProjectScript(existing.id, {
        name: input.name ?? existing.name,
        command: input.command ?? existing.command,
        icon: input.icon ?? existing.icon,
        runOnWorktreeCreate: input.runOnWorktreeCreate ?? existing.runOnWorktreeCreate,
        checkBeforeDone: input.checkBeforeDone ?? existing.checkBeforeDone === true,
        previewUrl,
        autoOpenPreview:
          previewUrl !== null && (input.autoOpenPreview ?? existing.autoOpenPreview === true),
      }),
      ...(existing.ownerThreadId ? { ownerThreadId: existing.ownerThreadId } : {}),
    };
  }

  // A project has one setup action and one check; claiming either takes it over.
  const claimed = {
    runOnWorktreeCreate: saved.runOnWorktreeCreate,
    checkBeforeDone: saved.checkBeforeDone === true,
  };
  const updated = project.scripts.map((script) =>
    script.id === saved.id
      ? saved
      : script.ownerThreadId === saved.ownerThreadId
        ? withoutExclusiveScriptFlags(script, claimed)
        : script,
  );
  const nextScripts = input.action === "add" ? [...updated, saved] : updated;

  const crypto = yield* Crypto.Crypto;
  const engine = yield* OrchestrationEngineService;
  const commandId = yield* crypto.randomUUIDv4.pipe(readFailed("generating a command id"));
  yield* engine
    .dispatch({
      type: "project.meta.update",
      commandId: CommandId.make(commandId),
      projectId: project.id,
      scripts: nextScripts,
    })
    .pipe(readFailed("saving the project's actions"));
  // Tells the person the action is ready: a line in the chat, a notification
  // on their devices, and a toast in the open chat.
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  const activityId = yield* crypto.randomUUIDv4.pipe(readFailed("generating an activity id"));
  yield* engine
    .dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(`server:project-action-saved:${activityId}`),
      threadId,
      activity: {
        id: EventId.make(`project-action-saved:${activityId}`),
        tone: "info",
        kind: PROJECT_ACTION_SAVED_ACTIVITY_KIND,
        summary: `${input.action === "add" ? "Action ready" : "Action updated"}: ${saved.name}`,
        payload: {
          actionId: saved.id,
          name: saved.name,
          command: saved.command,
          projectTitle: project.title,
          added: input.action === "add",
        },
        turnId: null,
        createdAt,
      },
      createdAt,
    })
    // The action is saved either way; a missing notice must not report failure.
    .pipe(Effect.ignoreCause({ log: true }));
  return result(saved, nextScripts);
});

const handlers = {
  project_actions: handleProjectActions,
} satisfies Parameters<typeof ProjectActionsToolkit.toLayer>[0];

export const ProjectActionsToolkitHandlersLive = ProjectActionsToolkit.toLayer(handlers);
