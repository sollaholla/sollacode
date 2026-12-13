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

/** Short, non-secret reasons shown when reviewer isolation cannot be proven. */
export type ReviewerIsolationReason =
  | "invalid-server-config"
  | "unsupported-server-name"
  | "too-many-servers"
  | "incomplete-server-list"
  | "unexpected-server"
  | "plugin-server"
  | "review-server-not-connected"
  | "review-tools-mismatch"
  | "incomplete-feature-list"
  | "feature-not-disabled";

export const MAX_REVIEWER_MCP_SERVERS = 64;
export const MAX_REVIEWER_MCP_STATUS_PAGES = 8;
// Codex `-c` and thread config paths split on dots and do not accept quoted
// keys, so only names that are valid bare TOML keys can be disabled safely.
const BARE_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/u;

export function reviewerIsolationError(reason: ReviewerIsolationReason) {
  return new ReviewerIsolationError({
    message: `Codex could not verify the connected Solla review tools and disabled desktop, shell and delegation capabilities (${reason}).`,
  });
}

/**
 * `-c mcp_servers={}` is merged into the user's table rather than replacing
 * it, so user, project and plugin servers stay configured. Turn every one of
 * them off for the review thread by name. `config/read` resolves the effective
 * configuration without starting any server.
 */
export function reviewerMcpServerOverrides(
  read: CodexSchema.V2ConfigReadResponse,
): Effect.Effect<Record<string, boolean>, ReviewerIsolationError> {
  const table = read.config["mcp_servers"];
  if (table === undefined || table === null) return Effect.succeed({});
  if (typeof table !== "object" || Array.isArray(table)) {
    return Effect.fail(reviewerIsolationError("invalid-server-config"));
  }
  const names = Object.keys(table).filter((name) => name !== "t3-code");
  if (names.length > MAX_REVIEWER_MCP_SERVERS) {
    return Effect.fail(reviewerIsolationError("too-many-servers"));
  }
  if (!names.every((name) => BARE_SERVER_NAME.test(name))) {
    return Effect.fail(reviewerIsolationError("unsupported-server-name"));
  }
  return Effect.succeed(
    Object.fromEntries(names.map((name) => [`mcp_servers.${name}.enabled`, false])),
  );
}

export function checkReviewerInventory(
  servers: {
    readonly data: ReadonlyArray<CodexSchema.V2ListMcpServerStatusResponse__McpServerStatus>;
    readonly complete: boolean;
  },
  features: CodexSchema.V2ExperimentalFeatureListResponse,
): Effect.Effect<void, ReviewerIsolationError> {
  const reason = reviewerInventoryProblem(servers, features);
  return reason ? Effect.fail(reviewerIsolationError(reason)) : Effect.void;
}

function reviewerInventoryProblem(
  servers: {
    readonly data: ReadonlyArray<CodexSchema.V2ListMcpServerStatusResponse__McpServerStatus>;
    readonly complete: boolean;
  },
  features: CodexSchema.V2ExperimentalFeatureListResponse,
): ReviewerIsolationReason | null {
  if (!servers.complete) return "incomplete-server-list";
  const review = servers.data.filter((server) => server.name === "t3-code");
  if (review.length !== 1) return "unexpected-server";
  for (const server of servers.data) {
    if (server.pluginId != null) return "plugin-server";
    if (server.name === "t3-code") continue;
    // Any other server must be configured off and must expose nothing.
    if (server.runtimeStatus !== "disabled" || Object.keys(server.tools).length > 0) {
      return "unexpected-server";
    }
  }
  const server = review[0]!;
  if (server.runtimeStatus !== "connected") return "review-server-not-connected";
  if (
    Object.keys(server.tools).length !== reviewerTools.length ||
    !reviewerTools.every((name) => server.tools[name]?.name === name)
  ) {
    return "review-tools-mismatch";
  }
  const states = new Map(features.data.map((feature) => [feature.name, feature]));
  if (features.nextCursor != null || states.size !== features.data.length) {
    return "incomplete-feature-list";
  }
  // In Codex 0.177.4 unified_exec is a stable execution backend even when
  // shell_tool=false removes exec_command and write_stdin from model requests.
  // Require the shell gate itself, and reject ambiguous or incomplete reports.
  const backend = states.get("unified_exec");
  if (
    !backend ||
    (backend.enabled && backend.stage !== "stable") ||
    !disabledReviewerFeatures.every((name) => states.get(name)?.enabled === false)
  ) {
    return "feature-not-disabled";
  }
  return null;
}
