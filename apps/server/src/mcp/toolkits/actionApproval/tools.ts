import { Tool, Toolkit } from "effect/unstable/ai";

import { ServerSettingsService } from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ActionApprovalBroker from "./ActionApprovalBroker.ts";
import * as ActionApprovalPrompt from "./prompt.ts";
import { ActionApprovalError, ActionApprovalInput, ActionApprovalResult } from "./types.ts";

export const ActionApprovalTool = Tool.make("request_action_approval", {
  description:
    "Ask the user to approve a consequential external action before performing it, such as sending an email or message, publishing content, making a purchase, or changing an account. Supply the exact destination and content in preview. A human-gated request returns status pending immediately so it cannot block the T3 MCP connection: do not retry it, create a duplicate blocker or notification, or continue that action branch. End the turn; in Agent mode emit AGENT_STOP. Solla will start a fresh turn carrying the user's approval or corrections. A chat in Full access returns approved automatically, whoever started the work; so does a chat in Agent mode when the person lets Agent mode answer for them in Settings. Vibe Builder, Reviewer and Advisor chats are the exception: their requests always wait for the owner. Otherwise every request waits on an approval card the person answers. This tool approves only the proposal -- the caller must perform the external action afterward.",
  parameters: ActionApprovalInput,
  success: ActionApprovalResult,
  failure: ActionApprovalError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionSnapshotQuery,
    ServerSettingsService,
    ActionApprovalPrompt.ActionApprovalPrompt,
    ActionApprovalBroker.ActionApprovalBroker,
  ],
})
  .annotate(Tool.Title, "Request action approval")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const ActionApprovalToolkit = Toolkit.make(ActionApprovalTool);
