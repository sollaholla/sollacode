import { isOrchestratorThreadId } from "@t3tools/shared/orchestratorIds";
import {
  isVibeAdvisorThreadId,
  isVibeDeployThreadId,
  isVibeReleaseThreadId,
  isVibeReviewThreadId,
  type ThreadId,
} from "@t3tools/contracts";
import { findSollaFeatureMentions } from "@t3tools/shared/sollaFeatureMentions";
import { findSollaToolMentions, resolveSollaToolMention } from "@t3tools/shared/sollaToolMentions";
import { Tool } from "effect/unstable/ai";

import type { McpCapability } from "./McpInvocationContext.ts";
import { ActionApprovalToolkit } from "./toolkits/actionApproval/tools.ts";
import { AgentBuilderToolkit } from "./toolkits/agentBuilder/tools.ts";
import { AgentCollaborationToolkit } from "./toolkits/agentCollaboration/tools.ts";
import { AgentWorkspaceToolkit } from "./toolkits/agentWorkspace/tools.ts";
import { AppUpdateToolkit } from "./toolkits/appUpdate/tools.ts";
import { ThreadArtifactToolkit } from "./toolkits/artifacts/tools.ts";
import { ThreadCollaborationToolkit } from "./toolkits/collaboration/tools.ts";
import { WorkspaceConsultToolkit } from "./toolkits/consult/tools.ts";
import { ContactsToolkit } from "./toolkits/contacts/tools.ts";
import { CredentialRequestToolkit } from "./toolkits/credentialRequest/tools.ts";
import { reviewerTools } from "../vibe/reviewerPolicy.ts";
import { ThreadHistoryToolkit } from "./toolkits/history/tools.ts";
import { JevToolkit } from "./toolkits/jev/tools.ts";
import { PreviewSnapshotToolkit, PreviewStandardToolkit } from "./toolkits/preview/tools.ts";
import { ProjectActionsToolkit } from "./toolkits/projectActions/tools.ts";
import { ProjectChatToolkit } from "./toolkits/projectChat/tools.ts";
import { ReplyToolkit } from "./toolkits/reply/tools.ts";
import {
  SHARED_BACKEND_MUX_TOOL_NAMES,
  SharedBackendMuxToolkit,
} from "./toolkits/sharedBackendMux/tools.ts";
import { VibeBoardToolkit, VibeToolkit } from "./toolkits/vibe/tools.ts";
import { ShipItToolkit } from "./toolkits/shipIt/tools.ts";
import { ThreadTerminalsToolkit } from "./toolkits/terminals/tools.ts";
import { UserQuestionToolkit } from "./toolkits/userQuestion/tools.ts";
import { WorkspaceOrchestrationToolkit } from "./toolkits/workspace/tools.ts";

export interface McpToolCatalogScope {
  readonly threadId: ThreadId;
  readonly capabilities: ReadonlySet<McpCapability>;
}

export interface McpToolCatalogEntry {
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly summary: string;
}

interface McpToolkitCatalogSpec {
  readonly category: string;
  readonly toolkit: { readonly tools: Record<string, Tool.Any> };
  readonly isAvailable: (scope: McpToolCatalogScope) => boolean;
}

const alwaysAvailable = () => true;
const requiresCapability =
  (capability: McpCapability) =>
  (scope: McpToolCatalogScope): boolean =>
    scope.capabilities.has(capability);

/**
 * Every MCP toolkit registered by `McpHttpServer` paired with its handler
 * scope gate. Deriving tool metadata directly from the live Effect `Toolkit`
 * definitions guarantees that adding a tool to any toolkit immediately enters
 * delta tracking without maintaining a second hand-edited tool list.
 */
const MCP_TOOLKIT_CATALOG_SPECS: ReadonlyArray<McpToolkitCatalogSpec> = [
  { category: "t3-jev", toolkit: JevToolkit, isAvailable: alwaysAvailable },
  {
    category: "t3-preview",
    toolkit: PreviewStandardToolkit,
    isAvailable: requiresCapability("preview"),
  },
  {
    category: "t3-preview",
    toolkit: PreviewSnapshotToolkit,
    isAvailable: requiresCapability("preview"),
  },
  {
    category: "t3-history",
    toolkit: ThreadHistoryToolkit,
    isAvailable: requiresCapability("history"),
  },
  { category: "t3-code", toolkit: ReplyToolkit, isAvailable: alwaysAvailable },
  {
    category: "t3-collaboration",
    toolkit: ThreadCollaborationToolkit,
    isAvailable: requiresCapability("collaboration"),
  },
  {
    category: "t3-collaboration",
    toolkit: ActionApprovalToolkit,
    isAvailable: requiresCapability("collaboration"),
  },
  { category: "t3-code", toolkit: UserQuestionToolkit, isAvailable: alwaysAvailable },
  {
    category: "t3-preview",
    toolkit: CredentialRequestToolkit,
    isAvailable: requiresCapability("preview"),
  },
  {
    category: "t3-updates",
    toolkit: AppUpdateToolkit,
    isAvailable: requiresCapability("app-update"),
  },
  {
    category: "t3-workspace",
    toolkit: WorkspaceOrchestrationToolkit,
    isAvailable: (scope) =>
      isOrchestratorThreadId(scope.threadId) || scope.capabilities.has("collaboration"),
  },
  {
    category: "t3-terminals",
    toolkit: ThreadTerminalsToolkit,
    isAvailable: requiresCapability("terminals"),
  },
  {
    category: "t3-projects",
    toolkit: ProjectActionsToolkit,
    isAvailable: requiresCapability("collaboration"),
  },
  { category: "t3-code", toolkit: ShipItToolkit, isAvailable: alwaysAvailable },
  {
    category: "t3-workspace",
    toolkit: WorkspaceConsultToolkit,
    isAvailable: requiresCapability("collaboration"),
  },
  {
    category: "t3-projects",
    toolkit: ProjectChatToolkit,
    isAvailable: requiresCapability("collaboration"),
  },
  { category: "t3-agents", toolkit: AgentWorkspaceToolkit, isAvailable: requiresCapability("vm") },
  {
    category: "t3-contacts",
    toolkit: ContactsToolkit,
    isAvailable: requiresCapability("contacts"),
  },
  {
    category: "t3-agents",
    toolkit: AgentBuilderToolkit,
    isAvailable: requiresCapability("agent-builder"),
  },
  {
    category: "t3-agents",
    toolkit: AgentCollaborationToolkit,
    isAvailable: requiresCapability("collaboration"),
  },
  {
    category: "t3-artifacts",
    toolkit: ThreadArtifactToolkit,
    isAvailable: requiresCapability("artifacts"),
  },
  { category: "t3-vibe", toolkit: VibeToolkit, isAvailable: requiresCapability("vibe") },
  {
    category: "t3-vibe",
    toolkit: VibeBoardToolkit,
    isAvailable: (scope) =>
      !isVibeReviewThreadId(scope.threadId) &&
      !isVibeAdvisorThreadId(scope.threadId) &&
      !isVibeReleaseThreadId(scope.threadId) &&
      !isVibeDeployThreadId(scope.threadId) &&
      (isOrchestratorThreadId(scope.threadId) || scope.capabilities.has("collaboration")),
  },
  {
    category: "t3-shared-backend-mux",
    toolkit: SharedBackendMuxToolkit,
    isAvailable: requiresCapability("shared-backend-mux"),
  },
];

const MAX_TOOL_SUMMARY_CHARS = 180;

/** Extracts a concise single-line summary from a tool's full MCP description. */
export function summarizeMcpToolDescription(description: string | undefined): string {
  const normalized = (description ?? "").replace(/\s+/gu, " ").trim();
  if (normalized.length === 0) return "";
  const firstSentenceMatch = /^(.+?[.!?])(?:\s|$)/u.exec(normalized);
  const candidate = firstSentenceMatch?.[1]?.trim() ?? normalized;
  if (candidate.length <= MAX_TOOL_SUMMARY_CHARS) return candidate;
  const truncated = candidate.slice(0, MAX_TOOL_SUMMARY_CHARS - 1).trimEnd();
  return `${truncated}…`;
}

interface CompiledCatalogEntry {
  readonly entry: McpToolCatalogEntry;
  readonly isAvailable: (scope: McpToolCatalogScope) => boolean;
}

const COMPILED_CATALOG: ReadonlyArray<CompiledCatalogEntry> = (() => {
  const byName = new Map<string, CompiledCatalogEntry>();
  for (const spec of MCP_TOOLKIT_CATALOG_SPECS) {
    for (const tool of Object.values(spec.toolkit.tools)) {
      const description = Tool.getDescription(tool) ?? "";
      byName.set(tool.name, {
        entry: {
          name: tool.name,
          category: spec.category,
          description,
          summary: summarizeMcpToolDescription(description),
        },
        isAvailable:
          tool.name === "vibe_ci_receipts"
            ? (scope) => isVibeReviewThreadId(scope.threadId) && spec.isAvailable(scope)
            : spec.isAvailable,
      });
    }
  }
  return [...byName.values()].toSorted((a, b) =>
    a.entry.name < b.entry.name ? -1 : a.entry.name > b.entry.name ? 1 : 0,
  );
})();

/** Every MCP tool registered on Solla Code's MCP server, sorted deterministically by name. */
export function listAllCatalogMcpTools(): ReadonlyArray<McpToolCatalogEntry> {
  return COMPILED_CATALOG.map((item) => item.entry);
}

/** Tools currently available to a thread under its granted MCP capabilities. */
export function mcpToolsForThreadScope(
  scope: McpToolCatalogScope,
): ReadonlyArray<McpToolCatalogEntry> {
  if (scope.capabilities.has("shared-backend-mux")) {
    return COMPILED_CATALOG.filter((item) =>
      SHARED_BACKEND_MUX_TOOL_NAMES.has(item.entry.name),
    ).map((item) => item.entry);
  }
  const reviewer = isVibeReviewThreadId(scope.threadId);
  return COMPILED_CATALOG.filter(
    (item) =>
      !SHARED_BACKEND_MUX_TOOL_NAMES.has(item.entry.name) &&
      (!reviewer || reviewerTools.includes(item.entry.name)) &&
      item.isAvailable(scope),
  ).map((item) => item.entry);
}

/**
 * Computes tools present in `currentTools` that are missing from
 * `knownToolNames` (last tool update, initial turn, or handoff baseline).
 */
export function computeAddedMcpTools(
  knownToolNames: ReadonlyArray<string>,
  currentTools: ReadonlyArray<McpToolCatalogEntry>,
): ReadonlyArray<McpToolCatalogEntry> {
  const known = new Set(knownToolNames);
  return currentTools.filter((tool) => !known.has(tool.name));
}

/** Explain feature references and resolve tool aliases for this provider session. */
export function buildSollaToolMentionContext(
  input: string | undefined,
  availableTools: ReadonlyArray<McpToolCatalogEntry>,
): string | undefined {
  if (!input?.includes("@")) return undefined;
  const featureMentions = [...findSollaFeatureMentions(input)];
  const toolMentions = [...findSollaToolMentions(input)];
  if (featureMentions.length === 0 && toolMentions.length === 0) return undefined;

  const availableNames = new Set(availableTools.map((tool) => tool.name));
  const features = new Map<string, string>();
  for (const { feature } of featureMentions) {
    if (features.has(feature.name)) continue;
    const guidance = availableNames.has(feature.tool)
      ? `When the user requests it, use t3-code MCP ${feature.tool}. ${feature.guidance}`
      : `The t3-code MCP tool ${feature.tool} is unavailable to this chat.`;
    features.set(feature.name, `@${feature.name}: ${feature.description} ${guidance}`);
  }

  const references = new Map<string, string>();
  const catalog = toolMentions.length ? listAllCatalogMcpTools() : [];
  for (const { category, name } of toolMentions) {
    const label = `@${category}${name ? `/${name}` : ""}`;
    if (references.has(label)) continue;

    const matching = resolveSollaToolMention(catalog, category, name);
    if (matching.length === 0) continue;

    const visibleNames = matching
      .map((tool) => tool.name)
      .filter((name) => availableNames.has(name));
    references.set(
      label,
      visibleNames.length > 0
        ? `${label} maps to t3-code MCP: ${visibleNames.join(", ")}.`
        : `${label} refers to t3-code MCP tools unavailable to this chat.`,
    );
  }
  const sections = [];
  if (features.size > 0) {
    sections.push(["Solla feature mentions in the user message:", ...features.values()].join("\n"));
  }
  if (references.size > 0) {
    sections.push(["Solla tool mentions in the user message:", ...references.values()].join("\n"));
  }
  return sections.join("\n\n") || undefined;
}
