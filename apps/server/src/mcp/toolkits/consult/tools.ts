import * as Crypto from "effect/Crypto";
import { Tool, Toolkit } from "effect/unstable/ai";
import { HttpClient } from "effect/unstable/http";

import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { RelayedEnvironments } from "../../../relay/RelayedEnvironments.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { WorkspaceConsultError, WorkspaceConsultInput, WorkspaceConsultResult } from "./types.ts";

/**
 * The message door between chats: any chat (a person's chat, a custom agent or
 * its side chats, a terminal CLI on a thread's credential) can discover the
 * workspace's projects and conversations, put a real question to one, and get
 * the reply back. `thread_collaboration` covers a caller's own side-chat
 * family; this reaches everything else, on this computer and on the computers
 * its desktop app connected to.
 *
 * Open to every chat holding the universal "collaboration" capability. The
 * handler carries the loop guards: no messages into the caller's own family,
 * the orchestrator, Agent Builder or delegated-worker chats; at most three
 * chats may be blocked waiting along one chain (send-only messages and
 * already-answered asks hold nothing open) and never back to one waiting on
 * it; asks and opened threads are capped per caller. The one way into an orchestrator is from
 * another computer, by a chat that manages agents there, which is how one
 * computer's orchestrator has another act on its machine.
 */
export const WorkspaceConsultTool = Tool.make("workspace_consult", {
  description:
    "Talk to and manage other chats and custom agents, on this computer and on the computers connected to it. `list_projects` and `list_threads` show what exists (`isAgent` marks an agent's chat; renamed chats include `previousTitles` and `originalTitle`; `runtimeMode`, `hasPendingApprovals`, and `hasPendingUserInput` show access state and blockers; `environmentId` and `computer` mark a row on a connected computer, and `computers` says which were reachable); `ask` sends a question or reply to an existing thread, or opens a new thread in a project (sharing the calling chat's browser profile), and waits for the reply (use `waitMs: 0` to deliver an async reply straight back to a chat — even if that chat is currently waiting on your answer). A queued ask is saved but unconfirmed. Check delivery with `read_thread` using the returned threadId and messageId before retrying. Reuse retryKey for retries of the same question on an existing thread. `read_thread` reads a conversation's recent messages plus any open approval prompts or question cards (default up to 16,000 chars per message, `maxChars` up to 120,000; pass `messageId` + `charOffset` to read the rest of any truncated reply in full; with `paged`, `query` or `cursor`, pages through its whole history); `search_threads` finds text and current/previous chat titles across every conversation, here and on connected computers (follow `nextCursor`); `set_runtime_mode`, `respond_approval`, and `respond_user_input` (Full Access owner chats only — refused for Vibe background threads and non-Full-Access chats) change another thread's access mode (switching to `full-access` also auto-approves its pending approvals), resolve pending approval prompts, or answer open non-credential question cards locally or on a connected computer (`environmentId`). Ask the conversation that owns the context instead of guessing about a product, a codebase or a past decision. To have the person called, ask an agent's chat to use call_user. The other chat cannot see yours, so include the context it needs. It is told which chat sent the message, so start with the point: never open with \"From the … chat\" or introduce yourself. The orchestrator, and any chat that can use agent_builder, gets something done on a connected computer (creating an agent there, say) by asking the Orchestrator row `list_threads` shows for that computer, with its `threadId` and `environmentId`. Limits: not your own side-chat family (your main chat and side chats: use thread_collaboration message_related_chat), the orchestrator, Agent Builder or delegated-worker chats; a chain of chats each still waiting on the next's answer stays at most 3 deep (a send-only message or an answered ask does not deepen it), and never block waiting (`waitMs > 0`) on a chat waiting on you (pass `waitMs: 0` to deliver your reply directly); 20 asks per 10 minutes; 10 open threads you created. Work your message starts or joins asks the person before consequential actions, unless that chat runs in Full access, or is in Agent mode and the person lets Agent mode answer for them (Settings).",
  parameters: WorkspaceConsultInput,
  success: WorkspaceConsultResult,
  failure: WorkspaceConsultError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionSnapshotQuery,
    OrchestrationEngineService,
    VmAgentStore,
    ProviderRegistry,
    Crypto.Crypto,
    RelayedEnvironments,
    ServerEnvironment,
    HttpClient.HttpClient,
  ],
})
  .annotate(Tool.Title, "Message other chats and agents")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  // Eagerly loaded: the whole point is that a chat reaches for this instead
  // of guessing, which it will never do if the tool is merely discoverable on
  // search.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const WorkspaceConsultToolkit = Toolkit.make(WorkspaceConsultTool);
