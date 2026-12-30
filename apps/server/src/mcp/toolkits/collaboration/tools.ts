import * as Crypto from "effect/Crypto";
import { Tool, Toolkit } from "effect/unstable/ai";

import { ServerSettingsService } from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { VmAgentCollaborationStore } from "../../../persistence/Services/VmAgentCollaborations.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import * as ThreadHistoryQuery from "../history/ThreadHistoryQuery.ts";
import {
  ThreadCollaborationError,
  ThreadCollaborationInput,
  ThreadCollaborationResult,
} from "./types.ts";

export const ThreadCollaborationTool = Tool.make("thread_collaboration", {
  description:
    "Coordinate this credential-bound Solla Code chat with its side chats. Use action=set_model to change the calling chat's model and, when supplied, its access or interaction mode without sending a user message (to move another chat's model, or to check which provider accounts are out of usage first, use workspace_orchestration set_thread_model and provider_usage); create_side_chat to fork the current conversation and immediately launch an isolated concurrent side task (in Agent mode only when the person turned on Start chats in Agent mode in Settings, unless interactionMode says otherwise); list_related_chats to inspect the current chat, parent, child, and sibling states (renamed chats include previousTitles and originalTitle so you can recognize them by prior names); query_related_chat to read bounded persisted history from one listed related chat; or message_related_chat to send one listed related chat a message, which is how a side chat tells its main chat something (and the reverse). It does not wait for a reply: read the answer later with query_related_chat. Once a one-off side chat you created finishes, collect its result and archive it with workspace_orchestration action=close_side_chat using its exact threadId. Relationship authorization is resolved server-side: unrelated, deleted, archived, or promoted/disconnected threads cannot be accessed. Side-chat agents receive concurrency safety context and can use this same tool to inspect and message their parent and siblings.",
  parameters: ThreadCollaborationInput,
  success: ThreadCollaborationResult,
  failure: ThreadCollaborationError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionSnapshotQuery,
    ServerSettingsService,
    OrchestrationEngineService,
    ProviderRegistry,
    VmAgentCollaborationStore,
    VmAgentStore,
    ThreadHistoryQuery.ThreadHistoryQuery,
    Crypto.Crypto,
  ],
})
  .annotate(Tool.Title, "Collaborate across side chats")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const ThreadCollaborationToolkit = Toolkit.make(ThreadCollaborationTool);
