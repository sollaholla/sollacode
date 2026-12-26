/**
 * How one `agy` process reaches Solla's own tools: through Solla's MCP server,
 * handed over in `session/new` or `session/resume`, or through the shell client
 * when that server isn't supported or didn't connect.
 *
 * `agy` 1.6.4 answers `session/new` the same way whether or not a server
 * connected, so the proof comes from Solla's side: the endpoint records that
 * this process's credential was given the tool list.
 *
 * @module antigravityAdapter/hostTools
 */
import * as NodeCrypto from "node:crypto";

import type { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as McpProviderSession from "../../../mcp/McpProviderSession.ts";
import * as McpSessionRegistry from "../../../mcp/McpSessionRegistry.ts";
import { ANTIGRAVITY_TOOL_CALL_LIMIT_MS, toolCallLimitHeaders } from "../../../mcp/toolWaits.ts";
import type { LiveProcess } from "./adapterContext.ts";

export interface NativeHostTools {
  readonly serverName: string;
  /** The credential's id, never the credential. */
  readonly providerSessionId: string;
  /** Removes this process's credential from text `agy` printed. */
  readonly redact: (text: string) => string;
}

/**
 * The name of Solla's server in one chat. A plain `t3-code` would lose to a
 * server of that name in the person's or project's own configuration: `agy`
 * keeps theirs and renames ours. It also keeps tool schemas in one folder per
 * name, so chats must not share one.
 */
export function antigravityHostServerName(threadId: ThreadId): string {
  const digest = NodeCrypto.createHash("sha256").update(threadId).digest("hex");
  return `t3-code-${digest.slice(0, 12)}`;
}

/** Where `agy` writes the tool schemas of that server. */
export function antigravityHostServerFolder(
  path: Path.Path,
  input: { readonly home: string; readonly threadId: ThreadId },
): string {
  return path.join(
    input.home,
    ".gemini",
    "antigravity-cli",
    "mcp",
    antigravityHostServerName(input.threadId),
  );
}

/**
 * The `mcpServers` value for this process, or an empty list for a session
 * without Solla's tools. The process gets a credential of its own that ends
 * with it, so replacing the chat's credential mid-turn can't cut it off.
 */
export const openNativeHostTools = Effect.fn("AntigravityAdapter.openNativeHostTools")(function* (
  proc: LiveProcess,
  providerInstanceId: ProviderInstanceId,
) {
  const session = McpProviderSession.readMcpProviderSession(proc.threadId);
  if (!session) return [];
  const issued = yield* McpSessionRegistry.issueActiveMcpCredential({
    threadId: proc.threadId,
    providerInstanceId,
    ...(session.capabilities ? { capabilities: session.capabilities } : {}),
  }).pipe(
    Effect.tap((credential) =>
      credential
        ? Scope.addFinalizer(
            proc.scope,
            McpSessionRegistry.revokeActiveMcpProviderSession(credential.config.providerSessionId),
          )
        : Effect.void,
    ),
    Effect.uninterruptible,
  );
  if (!issued) return [];
  const { authorizationHeader, endpoint, providerSessionId } = issued.config;
  const token = authorizationHeader.replace(/^Bearer /u, "");
  const serverName = antigravityHostServerName(proc.threadId);
  proc.hostTools = {
    serverName,
    providerSessionId,
    redact: (text) => text.replaceAll(token, "[redacted]"),
  };
  const headers = {
    Authorization: authorizationHeader,
    ...toolCallLimitHeaders({ limitMs: ANTIGRAVITY_TOOL_CALL_LIMIT_MS }),
  };
  return [
    {
      type: "http" as const,
      name: serverName,
      url: endpoint,
      headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
    },
  ];
});

/**
 * One line of `agy` output without this process's credential. Applied before
 * anything reads the line, so it can't reach an error, a log or a chat row.
 */
export const redactHostToolsCredential = (proc: LiveProcess, line: string): string =>
  proc.hostTools ? proc.hostTools.redact(line) : line;

/** The server this process is really connected to, if it is. */
export const connectedHostServer = (proc: LiveProcess): Effect.Effect<string | undefined> => {
  const hostTools = proc.hostTools;
  return hostTools
    ? McpSessionRegistry.activeMcpProviderSessionListedTools(hostTools.providerSessionId).pipe(
        Effect.map((connected) => (connected ? hostTools.serverName : undefined)),
      )
    : Effect.sync(() => undefined);
};

const HOST_TOOLS_CLOSE = "[/Solla host tools]";

const nativeHostToolsText = (serverName: string) => `[Solla host tools]
This thread's Solla tools (named t3-code in Solla's other instructions) are connected as the MCP server \`${serverName}\`. Check a tool's schema, then call it with \`call_mcp_tool\` and ServerName \`${serverName}\`. This replaces the shell client and its \`list\`, \`describe\` and \`call\` commands. Tool permissions and approvals still apply.
${HOST_TOOLS_CLOSE}`;

const SANDBOX_NOTE =
  'Antigravity runs `run_command` in a sandbox that blocks this client, so set `BypassSandbox: true` on each `run_command` that runs it, and only on those. Errors such as "Not logged in", "Access is denied" or "operation not permitted" can come from that sandbox and not from the tool or an account.';

/** The shell-client text for a process that runs commands in Antigravity's sandbox. */
const sandboxedHelperText = (helper: string) =>
  helper.endsWith(HOST_TOOLS_CLOSE)
    ? `${helper.slice(0, -HOST_TOOLS_CLOSE.length)}${SANDBOX_NOTE}\n${HOST_TOOLS_CLOSE}`
    : `${helper}\n\n${SANDBOX_NOTE}`;

/**
 * The prompt with its shell-client text replaced by what is true for `proc`. A
 * connected process gets the server's name. Otherwise the text stays, and names
 * `BypassSandbox` when the process was started below Full access: at Full access
 * `run_command` has no such parameter. A prompt without that text, such as a
 * slash command, is unchanged.
 */
export const routeHostTools = Effect.fn("AntigravityAdapter.routeHostTools")(function* (
  proc: LiveProcess,
  promptBlocks: ReadonlyArray<Record<string, unknown>>,
) {
  const helper = McpProviderSession.readMcpProviderSession(proc.threadId)?.shellBridgeInstructions;
  if (!helper) return promptBlocks;
  const serverName = yield* connectedHostServer(proc);
  if (serverName === undefined && proc.config.skipPermissions) return promptBlocks;
  const replacement =
    serverName === undefined ? sandboxedHelperText(helper) : nativeHostToolsText(serverName);
  return promptBlocks.map((block) => {
    if (typeof block.text !== "string") return block;
    const at = block.text.lastIndexOf(helper);
    return at === -1
      ? block
      : {
          ...block,
          text: `${block.text.slice(0, at)}${replacement}${block.text.slice(at + helper.length)}`,
        };
  });
});
