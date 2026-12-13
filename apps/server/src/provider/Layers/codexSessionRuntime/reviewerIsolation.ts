import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as CodexSchema from "effect-codex-app-server/schema";
import { reviewerTools } from "../../../vibe/reviewerPolicy.ts";
import { isMcpToolApproval } from "./mcpElicitation.ts";
import { ReviewerIsolationError } from "./types.ts";

export const disabledReviewerFeatures = [
  "shell_tool",
  "js_repl",
  "code_mode",
  "code_mode_host",
  "config_tools",
  "multi_agent",
  "multi_agent_v2",
  "multi_agent_v2_dynamic_tools",
  "multi_agent_mode",
  "subagent_thread_environments",
  "enable_fanout",
  "agent_message_board",
  "agent_message_board_mcp",
  "runtime_agent_instances",
  "apps",
  "enable_mcp_apps",
  "plugins",
  "plugin_hooks",
  "hooks",
  "remote_plugin",
  "skill_mcp_dependency_install",
  "computer_use",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "in_app_browser",
  "in_app_local_automation",
  "remote_control",
  "goals",
] as const;

const encodeEndpoint = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const enabledReviewerTools = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
  reviewerTools,
);

export function reviewerAppServerArgs(endpoint: string) {
  return [
    "mcp_servers={}",
    "mcp_servers.t3-code.url=" + encodeEndpoint(endpoint),
    'mcp_servers.t3-code.bearer_token_env_var="T3_MCP_BEARER_TOKEN"',
    "mcp_servers.t3-code.required=true",
    "mcp_servers.t3-code.enabled_tools=" + enabledReviewerTools,
    "plugins={}",
    'web_search="disabled"',
    "features.unified_exec=false",
    ...disabledReviewerFeatures.map((feature) => "features." + feature + "=false"),
  ].flatMap((setting) => ["-c", setting]);
}

export function isReviewerToolApproval(payload: CodexSchema.McpServerElicitationRequestParams) {
  const meta = payload._meta;
  if (
    payload.mode !== "form" ||
    payload.serverName !== "t3-code" ||
    !isMcpToolApproval(payload) ||
    !meta ||
    typeof meta !== "object" ||
    !("tool_name" in meta) ||
    typeof meta.tool_name !== "string" ||
    !reviewerTools.includes(meta.tool_name)
  )
    return false;
  if (meta.tool_name !== "thread_artifact") return true;
  const params = "tool_params" in meta ? meta.tool_params : null;
  return (
    !!params &&
    typeof params === "object" &&
    "action" in params &&
    (params.action === "list" || params.action === "get")
  );
}

export function checkReviewerInventory(
  servers: CodexSchema.V2ListMcpServerStatusResponse,
  features: CodexSchema.V2ExperimentalFeatureListResponse,
): Effect.Effect<void, ReviewerIsolationError> {
  const server = servers.data[0];
  const states = new Map(features.data.map((feature) => [feature.name, feature]));
  // In Codex 0.177.4 unified_exec is a stable execution backend even when
  // shell_tool=false removes exec_command and write_stdin from model requests.
  // Require the shell gate itself, and reject ambiguous or incomplete reports.
  const backend = states.get("unified_exec");
  if (
    servers.nextCursor != null ||
    servers.data.length !== 1 ||
    server?.name !== "t3-code" ||
    server.pluginId != null ||
    server.runtimeStatus !== "connected" ||
    Object.keys(server.tools).length !== reviewerTools.length ||
    !reviewerTools.every((name) => server.tools[name]?.name === name) ||
    features.nextCursor != null ||
    states.size !== features.data.length ||
    !backend ||
    (backend.enabled && backend.stage !== "stable") ||
    !disabledReviewerFeatures.every((name) => states.get(name)?.enabled === false)
  ) {
    return Effect.fail(
      new ReviewerIsolationError({
        message:
          "Codex could not verify the connected Solla review tools and disabled desktop, shell and delegation capabilities.",
      }),
    );
  }
  return Effect.void;
}
