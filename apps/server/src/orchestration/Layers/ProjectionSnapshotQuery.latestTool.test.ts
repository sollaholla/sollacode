import { describe, expect, it } from "vite-plus/test";

import { formatLatestToolSummary } from "./ProjectionSnapshotQuery.ts";

describe("formatLatestToolSummary", () => {
  it("describes a Solla tool call instead of printing the MCP transport", () => {
    expect(
      formatLatestToolSummary(
        "MCP tool call",
        JSON.stringify({
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          detail:
            'mcp__t3-code__workspace_consult: {"action":"ask","threadId":"t","question":"Ready?"}',
          data: {
            toolName: "mcp__t3-code__workspace_consult",
            input: { action: "ask", threadId: "t", question: "Ready?" },
          },
        }),
      ),
    ).toBe("Messaged another chat: Ready?");
    expect(
      formatLatestToolSummary(
        "t3-code · preview_snapshot",
        JSON.stringify({ itemType: "mcp_tool_call", title: "t3-code · preview_snapshot" }),
      ),
    ).toBe("Looked at the page");
  });

  it("describes Claude's started frame, which has only the detail line", () => {
    expect(
      formatLatestToolSummary(
        "MCP tool call started",
        JSON.stringify({
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          status: "inProgress",
          detail: "mcp__t3-code__preview_evaluate: {}",
        }),
      ),
    ).toBe("Ran a script on the page");
    expect(
      formatLatestToolSummary(
        "Subagent task started",
        JSON.stringify({
          itemType: "collab_agent_tool_call",
          title: "Subagent task",
          detail: "mcp__t3-code__agent_workspace: {}",
        }),
      ),
    ).not.toContain("mcp__");
  });

  it("keeps other tools as they were", () => {
    expect(
      formatLatestToolSummary(
        "Command run",
        JSON.stringify({ title: "Command run", detail: "Bash: ls -la" }),
      ),
    ).toBe("Command run: Bash: ls -la");
    // A started frame before its input arrives.
    expect(
      formatLatestToolSummary(
        "Command run",
        JSON.stringify({ title: "Command run", detail: "Bash: {}" }),
      ),
    ).toBe("Command run");
  });
});
