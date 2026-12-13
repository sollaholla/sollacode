import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as ProcessRunner from "../../../processRunner.ts";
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
    'web_search="disabled"',
    "features.unified_exec=false",
    ...disabledReviewerFeatures.map((feature) => "features." + feature + "=false"),
    "mcp_servers.t3-code.url=" + encodeEndpoint(endpoint),
    'mcp_servers.t3-code.bearer_token_env_var="T3_MCP_BEARER_TOKEN"',
    "mcp_servers.t3-code.required=true",
    "mcp_servers.t3-code.enabled_tools=" + enabledReviewerTools,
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

// Keep the marker through ProviderAdapterProcessError and persisted startup failures.
// Reasons must be local constants, never subprocess output, server names or cursors.
export const reviewerIsolationError = (reason: string) =>
  new ReviewerIsolationError({
    message: "ReviewerIsolationError: Codex could not verify " + reason + ".",
  });

const maxOtherServers = 128;
const decodeServers = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ name: Schema.String, enabled: Schema.Boolean })).check(
      Schema.isMaxLength(maxOtherServers),
    ),
  ),
);

// An empty TOML table merges with lower layers. Ask Codex for the effective
// names without starting a thread, with plugin loading already disabled.
// Keeping the same home preserves account selection, refresh and old rollouts.
export const reviewerServerOverrides = Effect.fn("reviewerServerOverrides")(function* (
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const runner = yield* ProcessRunner.make();
  const result = yield* runner
    .run({
      command,
      cwd,
      env,
      extendEnv: false,
      // The management CLI accepts fewer -c keys than app-server. It only
      // needs the gates that can affect discovery, and never opens a thread.
      args: [
        "mcp",
        "list",
        "--json",
        "-c",
        "features.plugins=false",
        "-c",
        "features.apps=false",
        "-c",
        "features.hooks=false",
        "-c",
        "features.remote_plugin=false",
      ],
      maxOutputBytes: 512 * 1024,
      outputMode: "error",
      timeout: "10 seconds",
    })
    .pipe(Effect.mapError(() => reviewerIsolationError("MCP discovery within process limits")));
  if (result.code !== 0) return yield* reviewerIsolationError("MCP discovery exit status");
  const entries = yield* decodeServers(result.stdout).pipe(
    Effect.mapError(() => reviewerIsolationError("MCP discovery response or server count")),
  );
  const names = new Set<string>();
  for (const { name } of entries) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(name) || names.has(name))
      return yield* reviewerIsolationError("unique, safe MCP override names");
    // Never merge user transport settings or headers into our authenticated endpoint.
    if (name === "t3-code") return yield* reviewerIsolationError("exclusive ownership of t3-code");
    names.add(name);
  }
  return Array.from(names).flatMap((name) => ["-c", "mcp_servers." + name + ".enabled=false"]);
});

// Recheck the app server's own effective configuration before thread/start or
// thread/resume can start a transport. A project layer may have changed since discovery.
const decodeConfig = Schema.decodeUnknownEffect(
  Schema.Struct({
    config: Schema.Struct({
      features: Schema.Struct({
        plugins: Schema.Literal(false),
        remote_plugin: Schema.Literal(false),
      }),
      mcp_servers: Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.Boolean })),
    }),
  }),
);

export const checkReviewerConfig = Effect.fn("checkReviewerConfig")(function* (raw: unknown) {
  const { config } = yield* decodeConfig(raw).pipe(
    Effect.mapError(() => reviewerIsolationError("effective MCP and plugin configuration")),
  );
  const servers = Object.entries(config.mcp_servers);
  if (
    servers.length > maxOtherServers + 1 ||
    config.mcp_servers["t3-code"]?.enabled !== true ||
    servers.some(([name, server]) => server.enabled && name !== "t3-code")
  )
    return yield* reviewerIsolationError("exclusive t3-code configuration before thread open");
});

export const reviewerPages = Effect.fn("reviewerPages")(function* <A, E>(
  label: "MCP" | "feature",
  fetch: (page: {
    limit: number;
    cursor?: string;
  }) => Effect.Effect<{ data: readonly A[]; nextCursor?: string | null }, E>,
) {
  const data: A[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  const limit = label === "feature" ? 512 : 64;
  for (let i = 0; i < 16; i++) {
    const page = yield* fetch({ limit, ...(cursor ? { cursor } : {}) }).pipe(
      Effect.mapError(() => reviewerIsolationError(label + " inventory response")),
    );
    if (page.data.length > limit) return yield* reviewerIsolationError(label + " page size");
    data.push(...page.data);
    if (page.nextCursor == null) return { data };
    cursor = page.nextCursor;
    if (!cursor || cursor.length > 1024 || seen.has(cursor))
      return yield* reviewerIsolationError(label + " pagination cursor");
    seen.add(cursor);
  }
  return yield* reviewerIsolationError(label + " inventory within page limit");
});

export function checkReviewerInventory(
  servers: CodexSchema.V2ListMcpServerStatusResponse,
  features: CodexSchema.V2ExperimentalFeatureListResponse,
): Effect.Effect<void, ReviewerIsolationError> {
  const reject = (reason: string) => Effect.fail(reviewerIsolationError(reason));
  if (servers.nextCursor != null || features.nextCursor != null)
    return reject("complete inventory");
  const names = new Set<string>();
  for (const server of servers.data) {
    if (names.has(server.name)) return reject("unique MCP servers");
    names.add(server.name);
    if (server.pluginId != null) return reject("absence of plugin MCP servers");
    const tools = Object.keys(server.tools);
    if (server.name !== "t3-code") {
      if (
        server.runtimeStatus !== "disabled" ||
        tools.length ||
        server.serverInfo != null ||
        server.resources.length ||
        server.resourceTemplates.length
      )
        return reject("disabled, unused secondary MCP servers");
      continue;
    }
    if (server.runtimeStatus !== "connected") return reject("t3-code connection");
    if (
      tools.length !== reviewerTools.length ||
      !reviewerTools.every((name) => server.tools[name]?.name === name)
    )
      return reject("exact t3-code reviewer tool set");
  }
  if (!names.has("t3-code")) return reject("t3-code presence");
  const states = new Map(features.data.map((feature) => [feature.name, feature]));
  if (states.size !== features.data.length) return reject("unique feature reports");
  // Both 0.177.3 and 0.177.4 report every gate. The stable execution backend
  // may remain enabled when shell_tool=false removes the model's shell tools.
  const backend = states.get("unified_exec");
  if (!backend || (backend.enabled && backend.stage !== "stable"))
    return reject("unified_exec backend");
  for (const name of disabledReviewerFeatures) {
    if (states.get(name)?.enabled !== false) return reject("disabled feature " + name);
  }
  return Effect.void;
}
