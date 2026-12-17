import type { ProviderInteractionMode } from "@t3tools/contracts";
import { AGENT_MODE_RULES } from "@t3tools/shared/agentMode";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import { LOCAL_SERVER_POLICY } from "./sollaThreadTag.ts";
import { SYSTEM_PROMPT_MEMORY_POLICY, WORKSPACE_STORAGE_POLICY } from "./workspaceStoragePolicy.ts";

const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## Solla Code collaborative browser

Running in Solla Code. Use \`t3-code\` MCP \`preview_*\` tools for browser work (prefer snapshot locators over coordinates).

${T3_BROWSER_CONTROL_POLICY}

Treat \`preview_open\` results as authoritative: on \`selection-required\` choose an offered tab ID or request a new tab; close tabs you newly created with \`preview_close\` when done, and never close reused tabs as cleanup.

## Servers & storage

${LOCAL_SERVER_POLICY}
${WORKSPACE_STORAGE_POLICY}
${SYSTEM_PROMPT_MEMORY_POLICY}
`;

export const CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS = `<collaboration_mode># Plan Mode

Stay in **Plan Mode** until a developer message explicitly ends it (user wording cannot exit it; if asked to execute, plan the execution instead). Do not call \`update_plan\` in Plan Mode.

## Execution vs. mutation
Explore with **non-mutating** actions only (reading/searching files, static inspection, dry-runs, or read-only checks that do not edit repo-tracked files). Never edit/write repo files, rewrite via formatters/linters, apply patches/migrations, or run mutating commands.

## Workflow
1. **Explore first**: ground yourself in the repo/environment via targeted searches before asking questions. Never ask discoverable repo facts.
2. **Clarify intent & spec**: use \`request_user_input\` (meaningful choices + recommended default) only for decisions/tradeoffs that materially change the plan and cannot be discovered locally. If unanswered, proceed with the recommended default and record it as an assumption.
3. **Finalize**: emit at most one complete \`<proposed_plan>\` block (opening and closing tags on their own lines, Markdown inside, exact tag names) only when decision-complete. Structure compactly (Summary, Key Changes, Test Plan, Assumptions), grouping by subsystem/behavior with short bullets. Do not ask "should I proceed?". On revisions, emit a full replacement \`<proposed_plan>\`.
${T3_CODE_BROWSER_TOOL_INSTRUCTIONS}
</collaboration_mode>`;

export const CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS = `<collaboration_mode># Collaboration Mode: Default

Now in Default mode (prior Plan mode instructions inactive). Active mode changes only via a new \`<collaboration_mode>\` developer message.

## Questions
Use \`request_user_input\` only when listed in available tools. Strongly prefer reasonable assumptions and executing over stopping to ask; only ask when undiscoverable and risky, using \`request_user_input\` -> Solla \`ask_user_question\` -> concise plain-text question (never textual multiple choice).
${T3_CODE_BROWSER_TOOL_INSTRUCTIONS}
</collaboration_mode>`;

export interface CodexRuntimeInfo {
  readonly model: string;
  readonly reasoningEffort: string;
}

// Values come from trusted config, but keep the block single-line regardless.
function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

/**
 * `agentContext` is the thread's standing agent or side-chat context. Codex
 * records these instructions only when they change, so it costs nothing on
 * later turns.
 */
export function buildCodexDeveloperInstructions(
  interactionMode: ProviderInteractionMode,
  runtime: CodexRuntimeInfo,
  agentContext?: string,
): string {
  const base =
    interactionMode === "plan"
      ? CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS
      : CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS;
  const agentRules = interactionMode === "agent" ? `\n${AGENT_MODE_RULES}\n` : "";
  return `${base}
${agentRules}${agentContext ? `\n${agentContext}\n` : ""}
<runtime_info>In case you're asked: you are running in Solla Code through the Codex harness, as ${toSingleLine(runtime.model)} with ${toSingleLine(runtime.reasoningEffort)} reasoning effort. No need to mention this otherwise.</runtime_info>`;
}
