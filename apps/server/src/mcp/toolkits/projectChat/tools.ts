import * as Crypto from "effect/Crypto";
import { Tool, Toolkit } from "effect/unstable/ai";
import { SqlClient } from "effect/unstable/sql";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectChatError, ProjectChatInput, ProjectChatResult } from "./types.ts";

/**
 * Hands a task to a new chat in a project and has Solla report back.
 *
 * `workspace_consult ask` with a project also opens a chat, but it is a
 * question: the asker waits two minutes for a reply and then has to poll.
 * This is for work. `start` returns at once, and the chat that called it gets
 * a message when the new chat finishes, stops to wait for an answer, or
 * cannot go on (see `spawnedChats/SpawnedChatNotices`).
 *
 * The handler carries the limits: the new chat never has more access than
 * the caller, Agent mode only from a chat already in it, no chats started by
 * a chat this tool started or by delegated work, and the same cap on open
 * chats a chat created that `ask` uses.
 */
export const ProjectChatTool = Tool.make("project_chat", {
  description:
    "Hand a task to a new chat in a project, and be told what becomes of it. `start` opens the chat with your `task` and returns straight away: do not wait for it or poll it. Solla sends a message to this chat when that chat finishes its turn (with its last reply), stops to wait for an approval, a question or a plan to be answered, or fails; you then decide whether to do anything. A chat that is not in Agent mode stops after one turn and continues only when it is sent a message (workspace_consult ask with its threadId). `list` shows the chats you started and what each is doing now. Write the task for a reader who cannot see this chat. The new chat uses the project's default model and never has more access than this chat; `mode: agent` is available only when this chat is in Agent mode. Limits: a chat started this way cannot start others, delegated work cannot use this, and at most 10 open chats you created. For a quick question to an existing chat, use workspace_consult instead.",
  parameters: ProjectChatInput,
  success: ProjectChatResult,
  failure: ProjectChatError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionSnapshotQuery,
    OrchestrationEngineService,
    ProviderRegistry,
    SqlClient.SqlClient,
    Crypto.Crypto,
  ],
})
  .annotate(Tool.Title, "Start a chat for a task")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const ProjectChatToolkit = Toolkit.make(ProjectChatTool);
