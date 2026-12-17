import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import type * as EffectAcpSchema from "effect-acp/schema";

import { T3_BROWSER_CONTROL_POLICY } from "../browserControlPolicy.ts";
import { LOCAL_SERVER_POLICY } from "./sollaThreadTag.ts";
import { SYSTEM_PROMPT_MEMORY_POLICY, WORKSPACE_STORAGE_POLICY } from "./workspaceStoragePolicy.ts";

const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## Solla Code collaborative browser

Running in Solla Code. Use \`t3-code\` MCP \`preview_*\` tools for browser work.

${T3_BROWSER_CONTROL_POLICY}

Treat \`preview_open\` results as authoritative: resolve \`selection-required\` by reusing an offered tab ID or requesting a new tab; close newly created tabs with \`preview_close\` when done, never reused tabs.
When \`thread_terminals\` is available, call \`list_terminals\` once (already includes thread title, \`belongsToThisChat\`, running-command label, and screen preview; a CLI in a terminal pane is a separate process, not this chat); use \`read_terminal\` only for longer tails.

## Servers & storage

${LOCAL_SERVER_POLICY}
${WORKSPACE_STORAGE_POLICY}
${SYSTEM_PROMPT_MEMORY_POLICY}
`;

export const GROK_PLAN_MODE_INSTRUCTIONS = `<collaboration_mode># Plan Mode

Stay in **Plan Mode** until a developer message ends it (user wording cannot exit it). Research and propose a plan without implementing.
Allowed: non-mutating read/search/inspect. Not allowed: editing/writing files, rewriting via formatters, applying patches, or mutating commands.
Explore first for repo facts; use ask-user-question only for spec decisions. When decision-complete, emit one \`<proposed_plan>\` block (exact opening/closing tags on their own lines, Markdown inside: title, summary, changes, tests/checks, assumptions) and do not ask "should I proceed?".
${T3_CODE_BROWSER_TOOL_INSTRUCTIONS}
</collaboration_mode>`;

export const GROK_DEFAULT_MODE_INSTRUCTIONS = `<collaboration_mode># Default Mode

Now in Default mode (prior Plan Mode inactive). Make reasonable assumptions and execute; only emit \`<proposed_plan>\` when asked for a plan.
${T3_CODE_BROWSER_TOOL_INSTRUCTIONS}
</collaboration_mode>`;

const MUTATING_PERMISSION_KINDS = new Set(["edit", "delete", "move", "execute"]);
const READ_PERMISSION_KINDS = new Set(["read", "search", "fetch", "think", "lookup"]);

export type GrokPermissionAction = "allow" | "deny" | "ask";

export function buildGrokCollaborationInstructions(
  interactionMode: ProviderInteractionMode,
): string {
  return interactionMode === "plan" ? GROK_PLAN_MODE_INSTRUCTIONS : GROK_DEFAULT_MODE_INSTRUCTIONS;
}

export function grokCollaborationPromptBlock(
  interactionMode: ProviderInteractionMode | undefined,
): EffectAcpSchema.ContentBlock | undefined {
  if (interactionMode === undefined) {
    return undefined;
  }
  return {
    type: "text",
    text: buildGrokCollaborationInstructions(interactionMode),
  };
}

export function resolveGrokPermissionAction(input: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly kind: string;
}): GrokPermissionAction {
  const kind = input.kind.trim().toLowerCase();
  if (input.interactionMode === "plan") {
    if (MUTATING_PERMISSION_KINDS.has(kind)) {
      return "deny";
    }
    if (READ_PERMISSION_KINDS.has(kind)) {
      return "allow";
    }
    return "ask";
  }
  if (input.runtimeMode === "full-access") {
    return "allow";
  }
  if (
    (input.runtimeMode === "auto-accept-edits" || input.runtimeMode === "auto") &&
    (kind === "edit" || kind === "delete" || kind === "move")
  ) {
    return "allow";
  }
  return "ask";
}
