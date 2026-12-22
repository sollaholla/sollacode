import { describe, expect, it } from "vite-plus/test";

import {
  describeSollaToolCall,
  mergeSollaToolSentMessages,
  parseSollaToolResult,
  recognizeSollaToolCall,
  SOLLA_MCP_TOOL_NAMES,
  sollaToolChatTarget,
  sollaToolSentMessage,
  type SollaToolCall,
} from "./sollaToolCall.ts";

describe("recognizeSollaToolCall", () => {
  it("reads Claude's SDK tool name and input", () => {
    expect(
      recognizeSollaToolCall({
        title: "MCP tool call",
        data: {
          toolName: "mcp__t3-code__workspace_consult",
          input: { action: "search_threads", query: "release notes" },
          result: { type: "tool_result", content: "{}" },
        },
      }),
    ).toEqual({
      tool: "workspace_consult",
      args: { action: "search_threads", query: "release notes" },
    });
  });

  it("recognizes Claude calls made inside a subagent task", () => {
    expect(
      recognizeSollaToolCall({
        title: "Subagent task",
        data: { toolName: "mcp__t3-code__thread_history_query", input: { query: "plan" } },
      })?.tool,
    ).toBe("thread_history_query");
  });

  it("reads Codex's mcpToolCall item, with arguments as an object or a JSON string", () => {
    expect(
      recognizeSollaToolCall({
        title: "t3-code · agent_workspace",
        data: {
          item: {
            server: "t3-code",
            tool: "agent_workspace",
            arguments: { action: "create_task", title: "Morning check" },
          },
        },
      }),
    ).toEqual({ tool: "agent_workspace", args: { action: "create_task", title: "Morning check" } });
    expect(
      recognizeSollaToolCall({
        data: {
          item: { server: "t3-code", tool: "thread_artifact", arguments: '{"action":"list"}' },
        },
      }),
    ).toEqual({ tool: "thread_artifact", args: { action: "list" } });
  });

  it("reads Antigravity's arguments from the command line it runs", () => {
    expect(
      recognizeSollaToolCall({
        title: "t3-code · workspace_consult",
        data: {
          name: "run_command",
          arguments: {
            CommandLine:
              'ELECTRON_RUN_AS_NODE=1 \'/Applications/Example.app/Contents/MacOS/Example\' \'/tmp/mcp-tools/thread-1.cjs\' call workspace_consult \'{"action":"read_thread","threadId":"thread-2","limit":25}\' | node -e "…"',
          },
        },
      }),
    ).toEqual({
      tool: "workspace_consult",
      args: { action: "read_thread", threadId: "thread-2", limit: 25 },
    });
  });

  it("reads a raw MCP name with its arguments in the title, with or without a space", () => {
    expect(
      recognizeSollaToolCall({ title: 'mcp__t3-code__preview_navigate: {"url":"example.com"}' }),
    ).toEqual({ tool: "preview_navigate", args: { url: "example.com" } });
    expect(
      recognizeSollaToolCall({ title: 'mcp__t3-code__preview_press:{"key":"Enter"}' }),
    ).toEqual({ tool: "preview_press", args: { key: "Enter" } });
  });

  it("falls back to the detail line, which is all Claude's started frame has", () => {
    expect(
      recognizeSollaToolCall({
        title: "MCP tool call",
        detail: 'mcp__t3-code__preview_navigate: {"url":"example.com"}',
      }),
    ).toEqual({ tool: "preview_navigate", args: { url: "example.com" } });
    // A command that only mentions the tool is still not a call to it.
    expect(
      recognizeSollaToolCall({
        title: "Command run",
        detail: "Bash: grep -rn mcp__t3-code__workspace_consult src",
      }),
    ).toBeNull();
  });

  it("keeps the tool when the arguments are missing, cut short or unreadable", () => {
    expect(recognizeSollaToolCall({ title: "t3-code · app_update" })).toEqual({
      tool: "app_update",
      args: null,
    });
    expect(
      recognizeSollaToolCall({ title: 'mcp__t3-code__reply_to_message: {"text":"Sure, I wi' }),
    ).toEqual({ tool: "reply_to_message", args: null });
  });

  it("ignores anything that only mentions a Solla tool", () => {
    // A shell command naming the tool is not a call to it.
    expect(
      recognizeSollaToolCall({
        title: "Command run",
        data: { toolName: "Bash", input: { command: "grep -rn workspace_consult src" } },
      }),
    ).toBeNull();
    // Another MCP server's tool of the same name is not Solla's.
    expect(
      recognizeSollaToolCall({
        data: { item: { server: "other-server", tool: "workspace_consult", arguments: {} } },
      }),
    ).toBeNull();
    expect(recognizeSollaToolCall({ title: "mcp__t3-code__not_a_solla_tool" })).toBeNull();
    // A bare name in Claude's tool field is a local tool, not the MCP one.
    expect(
      recognizeSollaToolCall({ data: { toolName: "reply_to_message", input: {} } }),
    ).toBeNull();
  });
});

describe("describeSollaToolCall", () => {
  const call = (tool: SollaToolCall["tool"], args: Record<string, unknown> | null) => ({
    tool,
    args,
  });

  it("names the chat a call acted on when the client knows it", () => {
    const read = call("workspace_consult", {
      action: "read_thread",
      threadId: "thread-2",
      environmentId: "env-2",
    });
    expect(sollaToolChatTarget(read)).toEqual({ threadId: "thread-2", environmentId: "env-2" });
    expect(describeSollaToolCall(read, { chatTitle: "Atlas" })).toEqual({
      icon: "chat-read",
      heading: "Read Atlas",
    });
    expect(describeSollaToolCall(read).heading).toBe("Read another chat");
  });

  it("shows what a message said, cut to one line", () => {
    const question = `Can you check ${"the build ".repeat(30)}?`;
    const described = describeSollaToolCall(
      call("workspace_consult", { action: "ask", threadId: "t", question }),
      { chatTitle: "Release chat" },
    );
    expect(described.heading).toBe("Messaged Release chat");
    expect(described.icon).toBe("send");
    expect(described.detail?.length).toBeLessThanOrEqual(140);
    expect(described.detail?.endsWith("…")).toBe(true);
  });

  it("describes browser work by what happened on the page", () => {
    expect(
      describeSollaToolCall(call("preview_open", { url: "https://example.com/docs" })),
    ).toEqual({ icon: "browser", heading: "Opened example.com/docs" });
    expect(describeSollaToolCall(call("preview_press", { key: "Enter" })).heading).toBe(
      "Pressed Enter",
    );
    expect(describeSollaToolCall(call("preview_snapshot", {})).heading).toBe("Looked at the page");
  });

  it("falls back to a plain sentence for missing arguments and unknown actions", () => {
    for (const tool of SOLLA_MCP_TOOL_NAMES) {
      for (const args of [null, {}, { action: "something_new" }]) {
        const described = describeSollaToolCall(call(tool, args));
        expect(described.heading.length).toBeGreaterThan(0);
        expect(described.heading).not.toMatch(/mcp__|t3-code|_/u);
      }
    }
  });

  it("gives every action of every tool its own sentence", () => {
    const actions: Record<string, ReadonlyArray<string>> = {
      agent_builder: [
        "list_agents",
        "get_agent",
        "create_agent",
        "configure_agent_chat",
        "create_task",
        "update_task",
        "delete_task",
        "run_task_now",
        "set_notification_preferences",
        "define_artifact",
        "start_agent",
        "stop_agent",
        "set_voice",
        "rename_agent",
        "delete_agent",
      ],
      agent_collaboration: [
        "list_agents",
        "delegate",
        "list_work",
        "read_work",
        "send_message",
        "cancel",
      ],
      agent_workspace: [
        "list_tasks",
        "propose_task",
        "create_task",
        "update_task",
        "complete_task",
        "delete_task",
        "notify_user",
        "report_blocker",
        "resolve_blocker",
        "call_user",
        "send_text",
        "read_texts",
        "search_texts",
        "list_chats",
        "define_artifact",
        "update_artifact",
        "set_icon",
      ],
      thread_artifact: ["list", "get", "publish", "archive", "restore", "delete"],
      thread_collaboration: [
        "set_model",
        "create_side_chat",
        "list_related_chats",
        "query_related_chat",
        "message_related_chat",
      ],
      thread_terminals: ["list_terminals", "read_terminal", "write_to_terminal"],
      workspace_consult: ["list_projects", "list_threads", "ask", "read_thread", "search_threads"],
      workspace_orchestration: [
        "list_threads",
        "describe_thread",
        "send_to_thread",
        "interrupt_thread",
        "close_side_chat",
        "list_terminals",
        "read_terminal",
        "write_to_terminal",
        "call_user",
        "provider_usage",
        "set_thread_model",
        "settle_threads",
        "unsettle_threads",
      ],
      vibe_board: ["list_boards", "get_board", "check_verification_config"],
      project_actions: ["list", "add", "update"],
      project_chat: ["start", "list"],
      recommend_contact_change: ["add", "update"],
    };
    for (const [tool, toolActions] of Object.entries(actions)) {
      const fallback = describeSollaToolCall(
        call(tool as SollaToolCall["tool"], { action: "unknown" }),
      ).heading;
      const headings = toolActions.map(
        (action) => describeSollaToolCall(call(tool as SollaToolCall["tool"], { action })).heading,
      );
      for (const [index, heading] of headings.entries()) {
        // These tools have no other action to fall back to, so their default
        // sentence is the sentence of their main action.
        const sharesFallback = new Set([
          "project_actions list",
          "project_chat start",
          "recommend_contact_change update",
        ]);
        if (sharesFallback.has(`${tool} ${toolActions[index]}`)) continue;
        expect(heading, `${tool} ${toolActions[index]}`).not.toBe(fallback);
      }
    }
  });
});

describe("Claude agent tools", () => {
  it("recognizes them only from Claude's exact tool name", () => {
    expect(
      recognizeSollaToolCall({
        title: "Tool call",
        data: {
          toolName: "SendMessage",
          input: { to: "a9c4f01fa5added00", summary: "Resume the spec", message: "Please resume" },
        },
      }),
    ).toEqual({
      tool: "SendMessage",
      args: { to: "a9c4f01fa5added00", summary: "Resume the spec", message: "Please resume" },
    });
    // A title or command that mentions it is not a call.
    expect(recognizeSollaToolCall({ title: "SendMessage" })).toBeNull();
    expect(
      recognizeSollaToolCall({
        data: { toolName: "Bash", input: { command: "echo SendMessage" } },
      }),
    ).toBeNull();
  });

  it("describes each one in plain words", () => {
    const describe = (tool: SollaToolCall["tool"], args: Record<string, unknown> | null) =>
      describeSollaToolCall({ tool, args });
    expect(
      describe("SendMessage", { to: "a9c4f01fa5added00", summary: "Resume the spec" }),
    ).toEqual({ icon: "send", heading: "Messaged a subagent", detail: "Resume the spec" });
    expect(describe("SendMessage", { to: "researcher", message: "Go" }).heading).toBe(
      "Messaged researcher",
    );
    expect(describe("TaskStop", { task_id: "b1" }).heading).toBe("Stopped a background task");
    expect(describe("Monitor", { description: "build log" })).toEqual({
      icon: "wait",
      heading: "Watched a background task",
      detail: "build log",
    });
    expect(describe("ScheduleWakeup", { delaySeconds: 1200, reason: "CI" }).heading).toBe(
      "Scheduled a check-in in 20 min",
    );
    expect(describe("ToolSearch", { query: "select:Monitor" }).heading).toBe(
      "Loaded tool definitions",
    );
    expect(describe("WebFetch", { url: "https://example.com/a" }).heading).toBe(
      "Fetched example.com/a",
    );
    expect(describe("AskUserQuestion", { questions: [{ question: "Which one?" }] })).toMatchObject({
      heading: "Asked you a question",
      detail: "Which one?",
    });
    for (const tool of ["Skill", "advisor", "PushNotification"] as const) {
      expect(describe(tool, null).heading.length).toBeGreaterThan(0);
    }
  });
});

describe("sollaToolSentMessage", () => {
  it("extracts multiline body and target chat from thread_collaboration message_related_chat", () => {
    const parsed = parseSollaToolResult({
      result: JSON.stringify({
        ok: true,
        targetThreadId: "side-42",
        targetTitle: "NPC behavior pass",
      }),
    });
    expect(parsed).toEqual({
      ok: true,
      targetThreadId: "side-42",
      targetTitle: "NPC behavior pass",
    });

    const msg = sollaToolSentMessage(
      {
        tool: "thread_collaboration",
        args: {
          action: "message_related_chat",
          threadId: "side-42",
          message: "Line 1\n\n- Check pathfinding\n- Verify steering",
        },
      },
      {
        result: JSON.stringify({
          ok: true,
          targetThreadId: "side-42",
          targetTitle: "NPC behavior pass",
        }),
      },
    );
    expect(msg).toEqual({
      body: "Line 1\n\n- Check pathfinding\n- Verify steering",
      fallbackTargetTitle: "NPC behavior pass",
      target: {
        threadId: "side-42",
      },
    });
  });

  it("extracts body, target, and reply from workspace_consult ask", () => {
    const msg = sollaToolSentMessage(
      {
        tool: "workspace_consult",
        args: {
          action: "ask",
          threadId: "peer-9",
          question: "Did the benchmark pass?",
        },
      },
      {
        result: {
          title: "Benchmark runner",
          answer: "All 42 checks passed.",
        },
      },
    );
    expect(msg).toEqual({
      body: "Did the benchmark pass?",
      reply: "All 42 checks passed.",
      fallbackTargetTitle: "Benchmark runner",
      target: {
        threadId: "peer-9",
      },
    });
  });

  it("merges started args with completed result fields cleanly", () => {
    const started = sollaToolSentMessage({
      tool: "thread_collaboration",
      args: { action: "create_side_chat", title: "Audit", task: "Inspect logs" },
    });
    const completed = sollaToolSentMessage(
      {
        tool: "thread_collaboration",
        args: { action: "create_side_chat", task: "Inspect logs" },
      },
      {
        result: JSON.stringify({
          sideChat: { threadId: "side-99", title: "Audit" },
        }),
      },
    );
    expect(mergeSollaToolSentMessages(started, completed)).toEqual({
      body: "Inspect logs",
      fallbackTargetTitle: "Audit",
      target: {
        threadId: "side-99",
      },
    });
  });
});
