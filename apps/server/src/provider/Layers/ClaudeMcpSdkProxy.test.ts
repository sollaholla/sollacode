import { assert, describe, it } from "@effect/vitest";
import { ORCHESTRATOR_THREAD_ID, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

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
