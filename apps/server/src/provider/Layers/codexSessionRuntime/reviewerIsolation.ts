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
  "sleep_tool",
  "view_image",
  "image_generation",
] as const;

const encodeEndpoint = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const enabledReviewerTools = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
  reviewerTools,
);

/**
 * App-server settings for a review session. `modelCatalog` is the reviewer
 * copy of the model catalog (see `writeReviewerModelCatalog`): the cached
 * entries also add delegation, messaging and clock tools that no feature flag
 * removes. The code-mode host stays on because code-mode-only models reach
 * every tool, the review tools included, through its `exec` wrapper.
 */
export function reviewerAppServerArgs(endpoint: string, modelCatalog: string) {
  return [
    "model_catalog_json=" + encodeEndpoint(modelCatalog),
    'cli_auth_credentials_store="ephemeral"',
    "mcp_servers.t3-code.url=" + encodeEndpoint(endpoint),
    'mcp_servers.t3-code.bearer_token_env_var="T3_MCP_BEARER_TOKEN"',
    "mcp_servers.t3-code.required=true",
    "mcp_servers.t3-code.enabled_tools=" + enabledReviewerTools,
    'web_search="disabled"',
    // A background review never reaches the person.
    "tools.experimental_request_user_input.enabled=false",
    "features.unified_exec=false",
    // Code-mode-only models reach every tool, the review tools included,
    // through this host; a user config that switched it off is overridden.
    "features.code_mode_host=true",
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
  | "bound-account"
  | "private-home"
  | "thread-open"
  | "initialization"
  | "invalid-server-config"
  | "project-config"
  | "reserved-server-name"
  | "unsupported-server-name"
  | "too-many-servers"
  | "server-added-after-start"
  | "incomplete-server-list"
  | "unexpected-server"
  | "plugin-server"
  | "review-server-not-connected"
  | "review-tools-mismatch"
  | "incomplete-feature-list"
  | "feature-not-disabled"
  | "code-mode-host"
  | "model-catalog";

export const MAX_REVIEWER_MCP_SERVERS = 64;
const MAX_REVIEWER_CONFIG_LAYERS = 32;
// Transport caps in UTF-16 code units. Discovery is small even when the
// resumed thread history needs a much larger frame.
export const REVIEWER_DISCOVERY_LIMIT = 512 * 1024;
export const REVIEWER_MAX_INCOMING_MESSAGE_LENGTH = 32 * 1024 * 1024;
export const MAX_REVIEWER_MCP_STATUS_PAGES = 8;
/** Every reviewer catalog entry carries this, so `model/list` proves the catalog is in use. */
export const REVIEWER_CATALOG_DESCRIPTION = "Solla background review";
/** Page size for `model/list`; the reviewer catalog never holds more models. */
export const MAX_REVIEWER_MODELS = 128;
// Codex `-c` and thread config paths split on dots and do not accept quoted
// keys, so only names that are valid bare TOML keys can be disabled safely.
const BARE_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/u;

export function reviewerIsolationError(reason: ReviewerIsolationReason) {
  return new ReviewerIsolationError({
    message: `Codex could not verify the connected Solla review tools and disabled desktop, shell and delegation capabilities (${reason}).`,
  });
}

// The fields `reviewerAppServerArgs` sets on the review server, and the
// defaults Codex reports for it. Anything else that is set came from a user or
// project layer (a header helper, stdio command, env, disabled flag) and would
// run or alter the connection before any check.
const REVIEW_SERVER_KEYS = new Set(["url", "bearer_token_env_var", "required", "enabled_tools"]);
const REVIEW_SERVER_DEFAULTS: Readonly<Record<string, unknown>> = {
  environment_id: "local",
  enabled: true,
};
const isReviewServerField = ([key, value]: readonly [string, unknown]) =>
  REVIEW_SERVER_KEYS.has(key) ||
  (key in REVIEW_SERVER_DEFAULTS ? REVIEW_SERVER_DEFAULTS[key] === value : value === null);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Inspect the private home before opening a thread. System configuration
 * can still contribute servers. Stop at the first invalid or excess key.
 */
export function reviewerUserServerNames(
  read: unknown,
): Effect.Effect<ReadonlyArray<string>, ReviewerIsolationError> {
  if (!isRecord(read) || !isRecord(read["config"]) || !Array.isArray(read["layers"])) {
    return Effect.fail(reviewerIsolationError("invalid-server-config"));
  }
  // Codex also loads `.codex/config.toml` from the review directory's
  // ancestors. Any active project layer means review configuration may come
  // from a checkout, so refuse it rather than reason about its contents.
  const layers: ReadonlyArray<unknown> = read["layers"];
  if (layers.length > MAX_REVIEWER_CONFIG_LAYERS) {
    return Effect.fail(reviewerIsolationError("invalid-server-config"));
  }
  for (const layer of layers) {
    if (!isRecord(layer) || !isRecord(layer["name"])) {
      return Effect.fail(reviewerIsolationError("invalid-server-config"));
    }
    if (layer["name"]["type"] === "project" && layer["disabledReason"] == null) {
      return Effect.fail(reviewerIsolationError("project-config"));
    }
  }
  const table = read["config"]["mcp_servers"];
  if (table === undefined || table === null) {
    return Effect.fail(reviewerIsolationError("invalid-server-config"));
  }
  if (!isRecord(table)) return Effect.fail(reviewerIsolationError("invalid-server-config"));
  const others: string[] = [];
  for (const name in table) {
    if (!Object.hasOwn(table, name) || name === "t3-code") continue;
    if (others.length >= MAX_REVIEWER_MCP_SERVERS)
      return Effect.fail(reviewerIsolationError("too-many-servers"));
    if (!BARE_SERVER_NAME.test(name))
      return Effect.fail(reviewerIsolationError("unsupported-server-name"));
    others.push(name);
  }
  const review = table["t3-code"];
  if (!isRecord(review)) return Effect.fail(reviewerIsolationError("reserved-server-name"));
  let fields = 0;
  for (const key in review) {
    if (!Object.hasOwn(review, key)) continue;
    if (++fields > 64 || !isReviewServerField([key, review[key]]))
      return Effect.fail(reviewerIsolationError("reserved-server-name"));
  }
  return Effect.succeed(others);
}

/** Thread-scoped config that switches each named server off. */
export function reviewerMcpServerOverrides(names: ReadonlyArray<string>): Record<string, boolean> {
  return Object.fromEntries(names.map((name) => [`mcp_servers.${name}.enabled`, false]));
}

/**
 * Status requests reload configuration and connect to any server they find,
 * so a server added after the thread started would be launched by the check
 * itself. Re-read the configuration (which launches nothing) first and refuse
 * any server that was not switched off when the thread opened.
 */
export function checkReviewerServerNamesUnchanged(
  read: unknown,
  disabled: ReadonlySet<string>,
): Effect.Effect<void, ReviewerIsolationError> {
  return reviewerUserServerNames(read).pipe(
    Effect.flatMap((names) =>
      names.every((name) => disabled.has(name))
        ? Effect.void
        : Effect.fail(reviewerIsolationError("server-added-after-start")),
    ),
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
  if (
    servers.data.length > MAX_REVIEWER_MCP_SERVERS + 1 ||
    new Set(servers.data.map((s) => s.name)).size !== servers.data.length
  )
    return "unexpected-server";
  const review = servers.data.filter((server) => server.name === "t3-code");
  if (review.length !== 1) return "unexpected-server";
  for (const server of servers.data) {
    if (server.pluginId != null) return "plugin-server";
    // Codex always offers its MCP resource helpers; they must find nothing to read.
    if (server.resources.length > 0 || server.resourceTemplates.length > 0)
      return "unexpected-server";
    if (server.name === "t3-code") continue;
    // Any other server must be configured off and must expose nothing.
    if (
      server.runtimeStatus !== "disabled" ||
      server.serverInfo != null ||
      Object.keys(server.tools).length > 0
    ) {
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
  if (states.get("code_mode_host")?.enabled !== true) return "code-mode-host";
  return null;
}

/**
 * Fails unless a raw `model/list` result shows only reviewer catalog entries
 * with delegation off, which proves the session did not fall back to the
 * cached or remote catalog and its extra tools.
 */
export function checkReviewerModels(list: unknown): Effect.Effect<void, ReviewerIsolationError> {
  const ok =
    isRecord(list) &&
    list["nextCursor"] == null &&
    Array.isArray(list["data"]) &&
    list["data"].length > 0 &&
    list["data"].length <= MAX_REVIEWER_MODELS &&
    list["data"].every(
      (model) =>
        isRecord(model) &&
        model["description"] === REVIEWER_CATALOG_DESCRIPTION &&
        (model["multiAgentVersion"] == null || model["multiAgentVersion"] === "disabled"),
    );
  return ok ? Effect.void : Effect.fail(reviewerIsolationError("model-catalog"));
}
