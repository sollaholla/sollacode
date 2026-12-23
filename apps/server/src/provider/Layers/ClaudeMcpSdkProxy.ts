import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
  type CallToolResult,
  type ListToolsResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

import packageJson from "../../../package.json" with { type: "json" };
import { T3_BROWSER_CONTROL_POLICY } from "../../browserControlPolicy.ts";
import { toolCallTimeoutMs } from "../../mcp/toolWaits.ts";
import { LOCAL_SERVER_POLICY } from "../sollaThreadTag.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../workspaceStoragePolicy.ts";

export interface ClaudeMcpSdkProxy {
  readonly serverConfig: McpSdkServerConfigWithInstance;
  readonly close: () => Promise<void>;
}

/**
 * A tool answered inside this process instead of by Solla's MCP endpoint: one
 * that only makes sense for this session, and that needs its state.
 */
export interface ClaudeMcpLocalTool {
  readonly definition: Tool;
  readonly call: (args: Record<string, unknown>) => CallToolResult | Promise<CallToolResult>;
}

const ALWAYS_LOAD = "anthropic/alwaysLoad";

/**
 * The tool list Claude Code is given.
 *
 * Forwarded tools are passed through as the server lists them, so Claude Code
 * defers their schemas behind its ToolSearch tool: the agent sees their names,
 * learns what each is for from the server instructions, and loads a schema the
 * first time it needs one. Measured on Claude Code 2.1.322, marking all of them
 * always-load put 34 schemas (about 87 KB, some 22,000 tokens) into every
 * request of every Claude chat, used or not. A forwarded tool can still opt in
 * by carrying the mark itself.
 *
 * A session's own tools stay loaded: they are few, small, and only exist
 * because this session is expected to call them.
 */
const listedTools = (
  result: ListToolsResult,
  localTools: ReadonlyArray<ClaudeMcpLocalTool> = [],
): ListToolsResult => ({
  ...result,
  tools: [
    ...result.tools,
    ...localTools.map(({ definition }) => ({
      ...definition,
      _meta: { ...definition._meta, [ALWAYS_LOAD]: true },
    })),
  ],
});

/**
 * Sends one tool call on to Solla's endpoint, allowing for the wait it asks
 * for, and cancels it there when Claude Code cancels it here. Claude Code puts
 * no short limit of its own on a session's in-process servers.
 */
const forwardToolCall = (
  client: Pick<Client, "callTool">,
  params: CallToolRequest["params"],
  signal: AbortSignal,
) => {
  const timeout = toolCallTimeoutMs(params.name, params.arguments);
  return client.callTool(params, undefined, {
    signal,
    ...(timeout !== undefined ? { timeout } : {}),
  });
};

/**
 * Bridges Solla's credential-scoped HTTP MCP endpoint through the Claude
 * Agent SDK's in-process MCP transport.
 *
 * Claude Code 2.1.221 can advertise HTTP MCP schemas to the model while its
 * local execution registry still omits those tools, producing "No such tool
 * available" when the model calls a schema it was just given. SDK MCP tools
 * use the bidirectional control channel instead, while this proxy preserves
 * the same server-side credential and relationship authorization by
 * forwarding every list/call to Solla's real endpoint.
 */
export async function createClaudeMcpSdkProxy(input: {
  readonly endpoint: string;
  readonly authorizationHeader: string;
  readonly localTools?: ReadonlyArray<ClaudeMcpLocalTool> | undefined;
}): Promise<ClaudeMcpSdkProxy> {
  const localTools = input.localTools ?? [];
  const client = new Client({
    name: "solla-claude-mcp-proxy",
    version: packageJson.version,
  });
  const transport = new StreamableHTTPClientTransport(new URL(input.endpoint), {
    requestInit: {
      headers: {
        Authorization: input.authorizationHeader,
      },
    },
  });

  try {
    // MCP SDK 1.29's transport class and interface disagree under
    // exactOptionalPropertyTypes about the optional sessionId property.
    await client.connect(transport as unknown as Transport);
    // Fail session startup explicitly if the credential or endpoint cannot
    // supply schemas. A connected-but-empty Claude session is misleading and
    // strands side agents without the collaboration tool they were promised.
    const initialTools = listedTools(await client.listTools(), localTools);
    const instructions = withoutBrowserControlPolicy(client.getInstructions());
    const server = new McpServer(
      {
        name: "Solla Code",
        version: packageJson.version,
      },
      {
        capabilities: {
          tools: {},
        },
        ...(instructions !== undefined ? { instructions } : {}),
      },
    );

    server.server.setRequestHandler(ListToolsRequestSchema, async (request) => {
      if (request.params?.cursor === undefined) {
        return initialTools;
      }
      return client.listTools(request.params);
    });
    server.server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
      const local = localTools.find((tool) => tool.definition.name === request.params.name);
      return local
        ? local.call(request.params.arguments ?? {})
        : forwardToolCall(client, request.params, signal);
    });

    let closed = false;
    return {
      serverConfig: {
        type: "sdk",
        name: "Solla Code",
        instance: server,
      },
      close: async () => {
        if (closed) return;
        closed = true;
        await client.close();
      },
    };
  } catch (cause) {
    await client.close().catch(() => undefined);
    throw cause;
  }
}

export const __testing = {
  forwardToolCall,
  listedTools,
};

/**
 * Claude Code keeps only about the first 4,096 characters of a server's
 * instructions, and the browser policy alone used most of that budget, so the
 * action-approval rule after it never reached the model. Claude already has
 * the whole policy in its system prompt (`SOLLA_MCP_AGENT_CONTEXT`).
 */
export function withoutBrowserControlPolicy(instructions: string | undefined): string | undefined {
  if (instructions === undefined) return undefined;
  // The local-server, workspace-storage, and memory rules are in Claude's system prompt too.
  return (
    instructions
      // The Vibe tool already supplies its parameter list. Leave room for the
      // orchestrator and approval rules within Claude's 4096-character limit.
      .replace(
        / \(get_board, get_item_detail, .*?acknowledge_deploy_failure\)/,
        " (see the tool schema)",
      )
      .replace(` ${T3_BROWSER_CONTROL_POLICY}`, "")
      .replace(T3_BROWSER_CONTROL_POLICY, "")
      .replace(` ${LOCAL_SERVER_POLICY}`, "")
      .replace(LOCAL_SERVER_POLICY, "")
      .replace(` ${WORKSPACE_STORAGE_POLICY}`, "")
      .replace(WORKSPACE_STORAGE_POLICY, "")
      .replace(` ${SYSTEM_PROMPT_MEMORY_POLICY}`, "")
      .replace(SYSTEM_PROMPT_MEMORY_POLICY, "")
  );
}
