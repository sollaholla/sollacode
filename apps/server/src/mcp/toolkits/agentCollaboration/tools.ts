import { Tool, Toolkit } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { VmAgentCollaborationStore } from "../../../persistence/Services/VmAgentCollaborations.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { VmAgentCollaboration } from "../../../vm/VmAgentCollaboration.ts";
import { VmAgentTaskScheduler } from "../../../vm/VmAgentTaskScheduler.ts";
import {
  AgentCollaborationError,
  AgentCollaborationInput,
  AgentCollaborationResult,
} from "./types.ts";

export const AgentCollaborationTool = Tool.make("agent_collaboration", {
  description:
    "Collaborate with custom agents in this Solla environment through bounded durable work. Any chat can list_agents, which returns sanitized capabilities and provider/model summaries plus hasMoreAgents when the roster is truncated. The other actions belong to a custom agent's chat, its side chats (which act as that agent) and its delegated workers; other chats message an agent's chat with workspace_consult ask instead. delegate targets either one explicit existing agent or a hidden one-off ephemeral worker; list_work returns compact previews for work in your authorized family plus hasMoreWork when older work is truncated, and read_work returns one full request, result, error, and message history; send_message adds a durable note, question, answer, or follow-up; cancel stops work you coordinate. The server derives source identity from this credential, enforces one generation of workers, three active children by default, a 30-minute wall clock, five follow-ups, 200 messages, same-environment/model inheritance, and human approval for consequential delegated actions unless the chat doing them runs in Full access, or is in Agent mode and the person lets Agent mode answer for them (Settings). Only when the person expressly asks for more simultaneous workers, pass requestedMaxActiveChildren (clamped to 12, restated on each over-default delegate) to lift the children ceiling for that call; delegate results report the family's worker slots, and workers past the environment's automatic-turn limits wait for a provider slot while their wall clock keeps running.",
  parameters: AgentCollaborationInput,
  success: AgentCollaborationResult,
  failure: AgentCollaborationError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    VmAgentStore,
    VmAgentCollaborationStore,
    ProjectionSnapshotQuery,
    ProviderRegistry,
    ServerSettingsService,
    VmAgentCollaboration,
    VmAgentTaskScheduler,
  ],
})
  .annotate(Tool.Title, "Collaborate with custom agents")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const AgentCollaborationToolkit = Toolkit.make(AgentCollaborationTool);
