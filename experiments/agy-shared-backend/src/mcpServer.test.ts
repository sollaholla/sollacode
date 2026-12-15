import { describe, expect, it } from "vite-plus/test";
import { MUX_MCP_TOOLS, startMuxMcpServer } from "./mcpServer.ts";
import { SharedThreadMultiplexer } from "./multiplexer.ts";

async function mcpPost(
  url: string,
  authHeader: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: authHeader,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

describe("startMuxMcpServer", () => {
  it("serves Streamable HTTP MCP protocol, enforces bearer auth, and supports live dynamic scaling", async () => {
    const mux = new SharedThreadMultiplexer({ initialMaxActiveThreads: 1 });
    mux.submitThreads([
      {
        threadId: "thread-01",
        title: "First",
        category: "test",
        prompt: "Answer 42 with ISO-T01-1111",
        isolationToken: "ISO-T01-1111",
        expectedSubstrings: ["42"],
      },
      {
        threadId: "thread-02",
        title: "Second",
        category: "test",
        prompt: "Answer 99 with ISO-T02-2222",
        isolationToken: "ISO-T02-2222",
        expectedSubstrings: ["99"],
      },
      {
        threadId: "thread-03",
        title: "Third",
        category: "test",
        prompt: "Answer 77 with ISO-T03-3333",
        isolationToken: "ISO-T03-3333",
        expectedSubstrings: ["77"],
      },
    ]);

    const server = await startMuxMcpServer({ multiplexer: mux });
    try {
      // Unauthenticated request rejected
      const unauth = await fetch(server.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      expect(unauth.status).toBe(401);

      // Initialize + tools/list
      const initRes = await mcpPost(server.url, server.authorizationHeader, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      });
      expect(initRes.status).toBe(200);

      const listRes = await mcpPost(server.url, server.authorizationHeader, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      });
      const tools = (listRes.json.result as { tools: unknown[] }).tools;
      expect(tools).toHaveLength(MUX_MCP_TOOLS.length);

      // List active -> only thread-01 admitted initially
      const activeRes = await mcpPost(server.url, server.authorizationHeader, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "mux_list_active_threads", arguments: {} },
      });
      const activePayload = JSON.parse(
        (activeRes.json.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { activeThreads: Array<{ threadId: string }> };
      expect(activePayload.activeThreads.map((t) => t.threadId)).toEqual(["thread-01"]);

      // Live HTTP scale UP 1 -> 3 via /control/concurrency
      const scaleUp = await fetch(`${server.controlUrl}/concurrency`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: server.authorizationHeader,
        },
        body: JSON.stringify({ maxActiveThreads: 3, reason: "live_test_scale_up" }),
      });
      expect(scaleUp.status).toBe(200);
      const scaleBody = (await scaleUp.json()) as {
        snapshot: { activeCount: number; maxActiveThreads: number };
      };
      expect(scaleBody.snapshot.maxActiveThreads).toBe(3);
      expect(scaleBody.snapshot.activeCount).toBe(3);

      // Next MCP status call delivers newlyAdmitted threads 02 and 03
      const statusRes = await mcpPost(server.url, server.authorizationHeader, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "mux_get_status", arguments: {} },
      });
      const statusPayload = JSON.parse(
        (statusRes.json.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { newlyAdmitted: Array<{ threadId: string }> };
      expect(statusPayload.newlyAdmitted.map((t) => t.threadId)).toEqual([
        "thread-02",
        "thread-03",
      ]);

      // Complete all three via MCP
      for (const [id, ans, tok] of [
        ["thread-01", "42", "ISO-T01-1111"],
        ["thread-02", "99", "ISO-T02-2222"],
        ["thread-03", "77", "ISO-T03-3333"],
      ] as const) {
        const done = await mcpPost(server.url, server.authorizationHeader, {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "mux_complete_thread",
            arguments: { threadId: id, response: `Result: ${ans} (${tok})` },
          },
        });
        expect((done.json.result as { isError: boolean }).isError).toBe(false);
      }

      const audit = mux.audit();
      expect(audit.passed).toBe(true);
      expect(audit.orphanedThreads).toBe(0);
    } finally {
      await server.close();
    }
  });
});
