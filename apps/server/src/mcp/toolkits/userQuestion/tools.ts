import { ServerSettingsService } from "../../../serverSettings.ts";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as UserQuestionPrompt from "./prompt.ts";
import { UserQuestionError, UserQuestionInput, UserQuestionResult } from "./types.ts";

export const UserQuestionTool = Tool.make("ask_user_question", {
  description:
    "Show an interactive question card (multiple-choice, multi-select, or free-text) to the user in Solla Code. Prefer your provider's native structured question tool (`AskUserQuestion`, `ask_question`, or `request_user_input`) when available; fall back to `ask_user_question` whenever the native question tool is missing or unsupported. Agent mode may answer a question by itself after a while; when only the person may decide, use this tool with `personOnly: true` even if you have a native one. Pass 1 to 5 questions; omit `options` (or pass `[]`) for free-text input. An exact recorded Vibe choice can return answered. Otherwise returns status `pending` immediately and pauses the turn: do not retry it or repeat the questions in prose. End the turn (in Agent mode emit AGENT_STOP); Solla will start a fresh turn carrying the user's answers.",
  parameters: UserQuestionInput,
  success: UserQuestionResult,
  failure: UserQuestionError,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ProjectionSnapshotQuery,
    ServerSettingsService,
    UserQuestionPrompt.UserQuestionPrompt,
  ],
})
  .annotate(Tool.Title, "Ask user question")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const UserQuestionToolkit = Toolkit.make(UserQuestionTool);
