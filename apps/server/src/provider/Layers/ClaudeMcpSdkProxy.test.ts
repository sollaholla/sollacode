import { assert, describe, it } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { ORCHESTRATOR_THREAD_ID, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { vi } from "vite-plus/test";

import { T3_BROWSER_CONTROL_POLICY } from "../../browserControlPolicy.ts";
import {
  mcpServerInstructionsForThread,
  SOLLA_MCP_SERVER_INSTRUCTIONS,
} from "../../mcp/McpServerInstructions.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../workspaceStoragePolicy.ts";
import { __testing, withoutBrowserControlPolicy } from "./ClaudeMcpSdkProxy.ts";

describe("ClaudeMcpSdkProxy", () => {
  it("forwards tools as the server lists them, so their schemas load on demand", () => {
    const result = __testing.listedTools({
      tools: [
        {
          name: "thread_collaboration",
          description: "Coordinate related Solla chats.",
          inputSchema: {
            type: "object",
            properties: {},
          },
          _meta: {
            "solla/source": "credential-scoped-http",
          },
        },
        {
          // A tool the server itself marks stays marked.
          name: "request_action_approval",
          inputSchema: { type: "object", properties: {} },
          _meta: { "anthropic/alwaysLoad": true },
        },
      ],
    });

    assert.deepEqual(result.tools[0]?._meta, { "solla/source": "credential-scoped-http" });
    assert.deepEqual(result.tools[1]?._meta, { "anthropic/alwaysLoad": true });
  });

  it("lists a session's own tools after the forwarded ones, always loaded", () => {
    const result = __testing.listedTools(
      {
        tools: [{ name: "thread_collaboration", inputSchema: { type: "object", properties: {} } }],
      },
      [
        {
          definition: {
            name: "set_effort",
            description: "Choose the reasoning effort for the following turns.",
            inputSchema: { type: "object", properties: {} },
          },
          call: () => ({ content: [] }),
        },
      ],
    );

    assert.deepEqual(
      result.tools.map((tool) => tool.name),
      ["thread_collaboration", "set_effort"],
    );
    assert.isUndefined(result.tools[0]?._meta);
    assert.deepEqual(result.tools[1]?._meta, { "anthropic/alwaysLoad": true });
  });

  describe("a call whose tool takes 200 seconds to answer", () => {
    const connected = async () => {
      const server = new McpServer({ name: "slow", version: "1" }, { capabilities: { tools: {} } });
      const cancelled: Array<string> = [];
      server.server.setRequestHandler(CallToolRequestSchema, (request, { signal }) => {
        signal.addEventListener("abort", () => cancelled.push(request.params.name));
        return new Promise((resolve) =>
          // @effect-diagnostics-next-line globalTimers:off - The SDK's own timeout runs on these timers.
          setTimeout(() => resolve({ content: [{ type: "text", text: "passed" }] }), 200_000),
        );
      });
      const client = new Client({ name: "proxy", version: "1" });
      const [near, far] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(far), client.connect(near)]);
      return { client, cancelled };
    };
    const outcome = (call: Promise<unknown>) =>
      call.then(
        (result) => JSON.stringify(result),
        (error: Error) => error.message,
      );

    it("returns its result when it asked to wait, and still fails at 60 seconds when it did not", async () => {
      vi.useFakeTimers();
      try {
        const { client } = await connected();
        const { signal } = new AbortController();
        const waited = outcome(
          __testing.forwardToolCall(
            client,
            {
              name: "vibe_verification",
              arguments: { action: "run", argv: ["node"], waitSeconds: 240 },
            },
            signal,
          ),
        );
        const hung = outcome(
          __testing.forwardToolCall(client, { name: "preview_open", arguments: {} }, signal),
        );
        await vi.advanceTimersByTimeAsync(60_000);
        assert.match(await hung, /Request timed out/u);
        await vi.advanceTimersByTimeAsync(140_000);
        assert.include(await waited, "passed");
      } finally {
        vi.useRealTimers();
      }
    });

    it("is cancelled at the server when Claude Code cancels it", async () => {
      vi.useFakeTimers();
      try {
        const { client, cancelled } = await connected();
        const turn = new AbortController();
        const call = outcome(
          __testing.forwardToolCall(
            client,
            { name: "vibe_verification", arguments: { action: "get", waitSeconds: 240 } },
            turn.signal,
          ),
        );
        await vi.advanceTimersByTimeAsync(1_000);
        turn.abort("stopped");
        // Past the call's own limit, so a call that ignored the stop ends too, as a timeout.
        await vi.advanceTimersByTimeAsync(300_000);
        assert.match(await call, /stopped/u);
        assert.deepEqual(cancelled, ["vibe_verification"]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("fits regular and orchestrator server instructions inside Claude Code's 4,096-character budget", () => {
    // Claude already has the browser policy in its system prompt; with it the
    // instructions were cut before the action-approval rule.
    const trimmed = withoutBrowserControlPolicy(SOLLA_MCP_SERVER_INSTRUCTIONS) ?? "";
    assert.notInclude(trimmed, T3_BROWSER_CONTROL_POLICY);
    assert.notInclude(trimmed, WORKSPACE_STORAGE_POLICY);
    assert.notInclude(trimmed, SYSTEM_PROMPT_MEMORY_POLICY);
    assert.isBelow(trimmed.length, 4_096);
    assert.include(trimmed, "thread_artifact");
    assert.include(trimmed, "call request_action_approval");

    const orchestratorTrimmed =
      withoutBrowserControlPolicy(
        mcpServerInstructionsForThread(
          ThreadId.make(ORCHESTRATOR_THREAD_ID),
          ProviderInstanceId.make("claudeAgent"),
        ),
      ) ?? "";
    assert.notInclude(orchestratorTrimmed, T3_BROWSER_CONTROL_POLICY);
    assert.notInclude(orchestratorTrimmed, WORKSPACE_STORAGE_POLICY);
    assert.notInclude(orchestratorTrimmed, SYSTEM_PROMPT_MEMORY_POLICY);
    assert.isBelow(orchestratorTrimmed.length, 4_096);
    assert.include(orchestratorTrimmed, "write in this chat.");
    assert.isUndefined(withoutBrowserControlPolicy(undefined));
  });
});
