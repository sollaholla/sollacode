import { Tool, Toolkit } from "effect/unstable/ai";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeBoards } from "../../../vibe/VibeBoards.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  VibeBoardToolInput,
  VibeBoardToolResult,
  VibeReportProgressInput,
  VibeSubmitReviewInput,
  VibeSubmitWorkInput,
  VibeToolError,
  VibeToolResult,
} from "./types.ts";

const dependencies = [McpInvocationContext.McpInvocationContext, VibeBoards];
const boardDependencies = [
  McpInvocationContext.McpInvocationContext,
  ProjectionSnapshotQuery,
  VibeBoards,
];

export const VibeReportProgressTool = Tool.make("vibe_report_progress", {
  description:
    "Add a progress note to the Vibe board item this chat is working on or reviewing, so the person watching the board can follow along. One short note per meaningful step.",
  parameters: VibeReportProgressInput,
  success: VibeToolResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Report Vibe progress")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeSubmitWorkTool = Tool.make("vibe_submit_work", {
  description:
    "Hand this chat's Vibe board item in for review once it is fully done and verified. An independent reviewer then grades it; call it once, then end your turn with AGENT_STOP.",
  parameters: VibeSubmitWorkInput,
  success: VibeToolResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Submit Vibe work")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeSubmitReviewTool = Tool.make("vibe_submit_review", {
  description:
    "Submit your grades for the Vibe board item this chat is reviewing. Only the reviewer of the open review can submit, and only once; then end your turn with AGENT_STOP.",
  parameters: VibeSubmitReviewInput,
  success: VibeToolResult,
  failure: VibeToolError,
  dependencies,
})
  .annotate(Tool.Title, "Submit Vibe review")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeToolkit = Toolkit.make(
  VibeReportProgressTool,
  VibeSubmitWorkTool,
  VibeSubmitReviewTool,
);

export const VibeBoardTool = Tool.make("vibe_board", {
  description:
    "Inspect and manage project Vibe Kanban boards (defaults to this chat's project when projectId is omitted). Use it to read board status/items, transfer or queue work items, reorder the queue, retry or requeue items needing attention, and start, pause, or configure the board.",
  parameters: VibeBoardToolInput,
  success: VibeBoardToolResult,
  failure: VibeToolError,
  dependencies: boardDependencies,
})
  .annotate(Tool.Title, "Manage Vibe board")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false);

export const VibeBoardToolkit = Toolkit.make(VibeBoardTool);
