import * as Crypto from "effect/Crypto";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { TerminalManager } from "../../../terminal/Manager.ts";
import { AgentCalls } from "../../../vm/AgentCalls.ts";
import {
  WorkspaceOrchestrationError,
  WorkspaceOrchestrationInput,
  WorkspaceOrchestrationResult,
} from "./types.ts";

/**
 * Workspace-wide reads and side-chat closing for every chat, and writes for the
 * orchestrator thread.
 *
 * The existing `thread_collaboration` toolkit deliberately scopes a caller to
 * its own side-chat family. Any chat may look across every thread and terminal
 * here (list_threads, describe_thread, list_terminals, read_terminal), so it can
 * find a chat or agent to message with `workspace_consult`. Any chat can also
 * read provider account usage (provider_usage) and move another chat's
 * next-turn model and effort (set_thread_model), so agents can route around an
 * account that is out of credits. The orchestrator and Full Access chats can
 * also settle and un-settle idle chats. Acting for the person on another thread
 * (send_to_thread, interrupt_thread, write_to_terminal, call_user) is the
 * orchestrator's job alone, gated on the reserved thread id rather than on a
 * capability any thread could be granted.
 */
export const WorkspaceOrchestrationTool = Tool.make("workspace_orchestration", {
  description:
    "Inspect every thread in this Solla Code workspace and close side chats; the orchestrator thread can also act on them. Any chat may use the read actions and close_side_chat: list_threads to see all threads except the caller's own, with their status, what each is blocked on, and which terminals they have open (renamed chats include previousTitles and originalTitle so you can identify them by earlier names). Match a project a person names against projectTitle, not the thread title; side chats need includeSideChats. isWorking covers the sidebar's Working and Waiting for slot: a turn in flight, scheduled pendingWork, or backgroundTaskCount tasks still running after the turn; pendingWork.waitingFor provider-capacity means it only waits for a free provider slot. After collecting each completed one-off result, use close_side_chat with the exact threadId to archive the side chat you created. Leave active, waiting, reusable, user-created and other agents’ chats alone. The person can restore the archive. The tool protects working chats: it refuses anything that isn't a side chat and any side chat still working, and a side chat closing itself closes when its turn ends. describe_thread for one thread's detail (both include each chat's model: instanceId, model, effort); provider_usage to see every provider account Solla knows: status ok, near_limit (75%+ used, where the usage bar turns red), exhausted (out of credits or rate-limited until usableAgainAt), unknown or session_scoped, the usage bar's percentages per window with reset times, and the models each serves with their effort levels (pass instanceId for one instance's full model list). Check it before delegating to, or switching a chat onto, a provider. set_thread_model to move a chat (threadId from list_threads, including a custom agent's chat) to another instanceId, model and optional effort, with a short reason the person sees in that chat: e.g. move every chat on an exhausted account to one with headroom. It changes only model and effort, from that chat's next turn, never interrupts a running turn, refuses archived chats and models or efforts the instance does not offer, and returns previousModelSelection to switch back. Chats on other computers are not supported. list_terminals to see every live terminal; read_terminal to read a terminal's current output. Orchestrator and Full Access chats only: settle_threads to move finished chats (threadIds, up to 100) out of the active list, optionally only those idle for minIdleMinutes. Nothing is archived or deleted, new activity brings a chat back, and unsettle_threads undoes it. Each thread gets its own result; chats that are working, waiting on the person, paused on a usage limit, pinned or marked active are refused with a reason, as are side chats, permanent agent chats, and Vibe's builder, reviewer, advisor, release and deploy chats. Orchestrator thread only: write_to_terminal to type into a live terminal; send_to_thread to write a message into any thread exactly as if the user typed it; interrupt_thread to stop an in-flight turn; call_user to ring the person for a live voice call with you (give a one-sentence callReason), when something needs their attention or decision, or an update is worth saying out loud. A call says what they hear; for anything else, write in this chat. Other chats message a thread or agent with workspace_consult ask (waitMs 0 just sends).",
  parameters: WorkspaceOrchestrationInput,
  success: WorkspaceOrchestrationResult,
  failure: WorkspaceOrchestrationError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionSnapshotQuery,
    OrchestrationEngineService,
    Crypto.Crypto,
    TerminalManager,
    AgentCalls,
    ProviderRegistry,
    ServerSettingsService,
  ],
})
  .annotate(Tool.Title, "Inspect or orchestrate the workspace")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const WorkspaceOrchestrationToolkit = Toolkit.make(WorkspaceOrchestrationTool);
