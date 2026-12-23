import { Tool, Toolkit } from "effect/unstable/ai";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import * as OrchestrationEngine from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerConfig from "../../../config.ts";
import { AgentCalls } from "../../../vm/AgentCalls.ts";
import { VmAgentTaskScheduler } from "../../../vm/VmAgentTaskScheduler.ts";
import { VmAgentWorkspace } from "../../../vm/VmAgentWorkspace.ts";
import { VmManager } from "../../../vm/VmManager.ts";
import { AgentBuilderError, AgentBuilderInput, AgentBuilderResult } from "./types.ts";

export const AgentBuilderTool = Tool.make("agent_builder", {
  description:
    "Design and manage custom agents end to end from this chat. create_agent makes a named agent with a dedicated chat, sharing the environment's browser profile and its logins; then configure everything it has: its chat's model and access (configure_agent_chat), scheduled or manual tasks with full prompts, criteria, schedules and notification policies (create_task/update_task/delete_task/run_task_now), notification preferences, and its artifact (define_artifact — structured data or an HTML/CSS dashboard). get_agent returns the full picture to verify against. rename_agent changes the display name using name, preserving the agent ID, @mention handle, chat, tasks, and workspace. set_voice picks the voice it speaks with on calls. start_agent and stop_agent switch an agent on and off: stopping interrupts its running turn, withdraws a scheduled prompt still queued, and makes the scheduler ignore its tasks (run_task_now is refused) until start_agent. delete_agent destroys the agent and requires confirmName to equal its name exactly. Act as the user's pen: what you create is live immediately, so read back with get_agent and report what you built.",
  parameters: AgentBuilderInput,
  success: AgentBuilderResult,
  failure: AgentBuilderError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    VmAgentStore,
    VmAgentWorkspace,
    VmAgentTaskScheduler,
    VmManager,
    OrchestrationEngine.OrchestrationEngineService,
    ProjectionSnapshotQuery,
    // delete_agent ends the agent's calls.
    AgentCalls,
    // createAgentThread provisions the agent's isolated working directory.
    ServerConfig.ServerConfig,
    FileSystem.FileSystem,
    Path.Path,
  ],
})
  .annotate(Tool.Title, "Build and configure custom agents")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const AgentBuilderToolkit = Toolkit.make(AgentBuilderTool);
