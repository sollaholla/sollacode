import { describe, expect, it } from "vite-plus/test";

import {
  antigravityLiveOutputTail,
  normalizeAntigravityToolPayload,
  parseAntigravitySollaToolCall,
  parseAntigravityTranscriptThought,
  parseAntigravityToolOutput,
} from "./antigravityTools.ts";

const REPORT = "Created At: 2026-01-02T10:00:00-05:00\nCompleted At: 2026-01-02T10:00:03-05:00\n";

describe("parseAntigravityToolOutput", () => {
  it("removes the report around a command's output", () => {
    expect(
      parseAntigravityToolOutput(
        `${REPORT}Command exited with code 0.\n\nCommand output:\nbuilt 3 files\ndone\n`,
      ),
    ).toEqual({ text: "built 3 files\ndone", exitCode: 0, truncated: false });
  });

  it("reads the older report that has no timestamps, and a failing exit", () => {
    expect(
      parseAntigravityToolOutput("Command exited with code 2.\n\nCommand output:\nno such file\n"),
    ).toEqual({ text: "no such file", exitCode: 2, truncated: false });
  });

  it("drops the truncation notice and says the output was cut", () => {
    const raw =
      "The tool's output was truncated due to being too long. You can find the full output in a file at file:///Users/me/.gemini/antigravity-cli/brain/abc/.system_generated/steps/2/output.txt.\n\n" +
      `Here is a preview with the middle of the output truncated:\n${REPORT}Command exited with code 0.\n\nCommand output:\nfirst\n<truncated 40 lines>\nlast`;
    expect(parseAntigravityToolOutput(raw)).toEqual({
      text: "first\n<truncated 40 lines>\nlast",
      exitCode: 0,
      truncated: true,
    });
  });

  it("keeps a tool's own text when only the timestamps wrap it", () => {
    expect(parseAntigravityToolOutput(`${REPORT}Task "abc/task-4" cancelled.`)).toEqual({
      text: 'Task "abc/task-4" cancelled.',
      exitCode: null,
      truncated: false,
    });
  });

  it("handles a command that printed nothing", () => {
    expect(
      parseAntigravityToolOutput(`${REPORT}Command exited with code 0.\n\nCommand output:\n`),
    ).toEqual({ text: "", exitCode: 0, truncated: false });
  });

  it("parses Windows CRLF command reports cleanly", () => {
    expect(
      parseAntigravityToolOutput(
        "Created At: 2026-01-02T10:00:00-05:00\r\nCompleted At: 2026-01-02T10:00:03-05:00\r\nCommand exited with code 0.\r\n\r\nCommand output:\r\nall green\r\n",
      ),
    ).toEqual({ text: "all green", exitCode: 0, truncated: false });
  });

  it("leaves output it does not recognise alone, and is idempotent", () => {
    const plain = "444 lines, 26145 bytes";
    expect(parseAntigravityToolOutput(plain).text).toBe(plain);
    const once = parseAntigravityToolOutput(
      `${REPORT}Command exited with code 0.\n\nCommand output:\nok`,
    );
    expect(parseAntigravityToolOutput(once.text).text).toBe("ok");
  });
});

describe("parseAntigravitySollaToolCall", () => {
  const helper =
    "ELECTRON_RUN_AS_NODE=1 '/Applications/Solla Code.app/Contents/MacOS/Solla Code' '/Users/me/.solla-code/userdata/mcp-tools/thread-11111111-2222-3333-4444-555555555555.cjs'";

  it("reads the tool and its JSON arguments, shell quoting included", () => {
    expect(
      parseAntigravitySollaToolCall(
        `${helper} call preview_open '{"url":"https://example.com/a?b=1&&c|d;e","note":"it'\\''s (fine)"}'`,
      ),
    ).toEqual({
      tool: "preview_open",
      arguments: { url: "https://example.com/a?b=1&&c|d;e", note: "it's (fine)" },
      filtered: false,
    });
  });

  it("reads a call with no arguments, and one whose stderr is folded in", () => {
    expect(parseAntigravitySollaToolCall(`${helper} call preview_status`)).toEqual({
      tool: "preview_status",
      arguments: undefined,
      filtered: false,
    });
    expect(parseAntigravitySollaToolCall(`${helper} call preview_status '{}' 2>&1`)).toEqual({
      tool: "preview_status",
      arguments: {},
      filtered: false,
    });
  });

  it("looks past the steps that only set the scene", () => {
    // AGY is told to name the project folder, so this is the usual shape.
    expect(
      parseAntigravitySollaToolCall(
        `cd /Users/me/project && ${helper} call thread_history_query '{"pageSize":5}'`,
      ),
    ).toEqual({ tool: "thread_history_query", arguments: { pageSize: 5 }, filtered: false });
    expect(
      parseAntigravitySollaToolCall(
        `mkdir -p /tmp/shots\n${helper} call preview_navigate '{"url":"http://127.0.0.1:8080/"}'`,
      ),
    ).toMatchObject({ tool: "preview_navigate", filtered: false });
  });

  it("says when the reply was piped, redirected, or follows a lookup", () => {
    expect(
      parseAntigravitySollaToolCall(
        `cd /Users/me/project && ${helper} call workspace_consult '{"action":"list_threads"}' | python3 -c "import sys,json; print(json.load(sys.stdin)['content'][0]['text'])"`,
      ),
    ).toEqual({ tool: "workspace_consult", arguments: { action: "list_threads" }, filtered: true });
    expect(
      parseAntigravitySollaToolCall(`${helper} call thread_history_query '{}' > /tmp/history.json`),
    ).toMatchObject({ tool: "thread_history_query", filtered: true });
    expect(
      parseAntigravitySollaToolCall(
        `${helper} describe preview_status && ${helper} call preview_status '{}'`,
      ),
    ).toMatchObject({ tool: "preview_status", filtered: true });
  });

  it("reads a stored command line that was cut short mid-argument", () => {
    expect(
      parseAntigravitySollaToolCall(
        `${helper} call workspace_consult '{"action":"ask","question":"Ready for review (two files…`,
      ),
    ).toEqual({
      tool: "workspace_consult",
      arguments: '{"action":"ask","question":"Ready for review (two files…',
      filtered: false,
    });
  });

  it("leaves scripts, lookups on their own, and anything it cannot read as commands", () => {
    for (const command of [
      "git status",
      `${helper} list`,
      `${helper} describe preview_open`,
      `git show --stat HEAD && ${helper} call thread_history_query '{}'`,
      `${helper} call a '{}'\n${helper} call b '{}'`,
      `${helper} call a '{}' || echo failed`,
      `${helper} call a "$(cat /tmp/args.json)"`,
      `python3 - <<'PY'\nprint("mcp-tools/thread-abc.cjs call a")\nPY`,
      `${helper} call a '{"unclosed":`,
      `${helper} call a '{}' &`,
    ]) {
      expect(parseAntigravitySollaToolCall(command), command).toBeNull();
    }
  });
});

describe("normalizeAntigravityToolPayload", () => {
  it("shows a command by its command line, with clean output", () => {
    expect(
      normalizeAntigravityToolPayload({
        title: "run_command",
        data: {
          name: "run_command",
          arguments: { CommandLine: "pnpm test" },
          output: `${REPORT}Command exited with code 0.\n\nCommand output:\n12 passed\n`,
        },
      }),
    ).toMatchObject({
      itemType: "command_execution",
      title: "Run command",
      detail: "12 passed",
      data: { command: "pnpm test", output: "12 passed", exitCode: 0 },
    });
  });

  it("marks a command that exited non-zero as failed", () => {
    expect(
      normalizeAntigravityToolPayload({
        data: {
          name: "run_command",
          arguments: { CommandLine: "false" },
          output: "Command exited with code 1.\n\nCommand output:\n",
        },
      }),
    ).toMatchObject({ status: "failed", data: { exitCode: 1 } });
  });

  it("leaves a running command's status and missing output alone", () => {
    const normalized = normalizeAntigravityToolPayload({
      status: "inProgress",
      data: { name: "run_command", arguments: { CommandLine: "sleep 5" } },
    });
    expect(normalized).toMatchObject({ status: "inProgress", data: { command: "sleep 5" } });
    expect(normalized).not.toHaveProperty("detail");
  });

  it("turns a Solla tool helper call into that tool's row", () => {
    expect(
      normalizeAntigravityToolPayload({
        data: {
          name: "run_command",
          arguments: {
            CommandLine:
              "'/Users/me/.solla-code/userdata/mcp-tools/thread-abc.cjs' call thread_history_query '{\"pageSize\":5}'",
          },
          output:
            'Command exited with code 0.\n\nCommand output:\n{"content":[{"type":"text","text":"{\\"entries\\":[],\\"hasMore\\":false}"}]}',
        },
      }),
    ).toMatchObject({
      itemType: "mcp_tool_call",
      title: "t3-code · thread_history_query",
      detail: '{\n  "entries": [],\n  "hasMore": false\n}',
      data: {
        item: { server: "t3-code", tool: "thread_history_query", arguments: { pageSize: 5 } },
      },
    });
  });

  it("names an MCP call by its server and tool, with Solla's own server under its usual name", () => {
    const call = (ServerName: string, output = '{"entries":[]}') =>
      normalizeAntigravityToolPayload({
        data: {
          name: "call_mcp_tool",
          arguments: { ServerName, ToolName: "thread_history_query", Arguments: { pageSize: 5 } },
          output: `${REPORT}${output}`,
        },
      });
    const row = (server: string) => ({
      itemType: "mcp_tool_call",
      title: `${server} · thread_history_query`,
      detail: '{\n  "entries": []\n}',
      data: { item: { server, tool: "thread_history_query", arguments: { pageSize: 5 } } },
    });
    const solla = call("t3-code-0123456789ab");
    expect(solla).toMatchObject(row("t3-code"));
    expect(normalizeAntigravityToolPayload(solla)).toEqual(solla);
    // Anyone's server can have a similar name, so it is shown as it is.
    for (const other of ["github", "t3-code", "t3-code-0123456789ab_1a2b3c4d", "t3-code-other"]) {
      expect(call(other)).toMatchObject(row(other));
    }
    expect(call("github", "3 issues")).toMatchObject({ detail: "3 issues" });
  });

  it("shows an MCP call whose arguments it cannot read", () => {
    for (const args of [undefined, "text", {}, { ServerName: 1, ToolName: "x" }]) {
      expect(
        normalizeAntigravityToolPayload({ data: { name: "call_mcp_tool", arguments: args } }),
      ).toMatchObject({ itemType: "mcp_tool_call", title: "MCP tool" });
    }
  });

  it("keeps a piped Solla tool call's output as the filter wrote it", () => {
    expect(
      normalizeAntigravityToolPayload({
        data: {
          name: "run_command",
          arguments: {
            CommandLine:
              "cd /Users/me/project && '/Users/me/mcp-tools/thread-abc.cjs' call workspace_consult '{\"action\":\"list_threads\"}' | head -c 200",
          },
          output: 'Command exited with code 0.\n\nCommand output:\n{"content":[{"type":"text","te',
        },
      }),
    ).toMatchObject({
      itemType: "mcp_tool_call",
      title: "t3-code · workspace_consult",
      detail: '{"content":[{"type":"text","te',
    });
  });

  it("reads a Solla tool's plain-text reply, an error reply, and leaves a cut-off one alone", () => {
    const call = (output: string) =>
      normalizeAntigravityToolPayload({
        data: {
          name: "run_command",
          arguments: { CommandLine: "'/Users/me/mcp-tools/thread-abc.cjs' call preview_status" },
          output,
        },
      });
    expect(
      call(
        'Command exited with code 0.\n\nCommand output:\n{"content":[{"type":"text","text":"Tab opened."}]}',
      ),
    ).toMatchObject({ detail: "Tab opened." });
    expect(
      call(
        'Command exited with code 0.\n\nCommand output:\n{"content":[{"type":"text","text":"No such tab"}],"isError":true}',
      ),
    ).toMatchObject({ detail: "No such tab", status: "failed" });
    const cutOff =
      '{"content":[{"type":"text","text":"{\\"entries\\":[{\\"id\\":\n<truncated 12 lines>\n]}';
    expect(call(`Command exited with code 0.\n\nCommand output:\n${cutOff}`)).toMatchObject({
      detail: cutOff,
    });
  });

  it.each([
    [
      "read_file",
      { Path: "/Users/me/project/a.ts", StartLine: 1 },
      "Read file",
      { path: "/Users/me/project/a.ts" },
    ],
    [
      "view_file",
      { AbsolutePath: "/Users/me/project/b.ts" },
      "Read file",
      { path: "/Users/me/project/b.ts" },
    ],
    [
      "grep_search",
      { Query: "needle", SearchPath: "/Users/me/project" },
      "Search files",
      { rawInput: { query: "needle" } },
    ],
    [
      "find_by_name",
      { Pattern: "*.md", SearchDirectory: "/Users/me" },
      "Find files",
      { rawInput: { query: "*.md" } },
    ],
    [
      "list_dir",
      { DirectoryPath: "/Users/me/project" },
      "List folder",
      { rawInput: { query: "/Users/me/project" } },
    ],
  ])("names %s and exposes what it looked at", (name, args, title, data) => {
    expect(normalizeAntigravityToolPayload({ data: { name, arguments: args } })).toMatchObject({
      title,
      data,
    });
  });

  it.each([
    ["edit_file", "Edit file"],
    ["write_file", "Write file"],
  ])("records %s as a file change with its path", (name, title) => {
    expect(
      normalizeAntigravityToolPayload({
        data: { name, arguments: { Path: "/Users/me/project/c.ts" } },
      }),
    ).toMatchObject({
      itemType: "file_change",
      title,
      data: { changes: [{ path: "/Users/me/project/c.ts" }] },
    });
  });

  it.each([
    ["status", "Check background task"],
    ["kill", "Stop background task"],
    ["list", "List background tasks"],
  ])("titles manage_task %s", (action, title) => {
    expect(
      normalizeAntigravityToolPayload({
        data: {
          name: "manage_task",
          arguments: { Action: action },
          output: `${REPORT}Status: RUNNING`,
        },
      }),
    ).toMatchObject({ title, detail: "Status: RUNNING" });
  });

  it("reads a picture as an image view, so every client shows it in the row", () => {
    const read = (name: string, args: Record<string, string>) =>
      normalizeAntigravityToolPayload({ data: { name, arguments: args } });
    expect(read("read_file", { Path: "/Users/me/site/out/crops.png" })).toMatchObject({
      itemType: "image_view",
      title: "Read image",
      data: { kind: "read", path: "/Users/me/site/out/crops.png" },
    });
    expect(read("view_file", { AbsolutePath: "C:\\work\\shot.JPEG" })).toMatchObject({
      itemType: "image_view",
      data: { path: "C:\\work\\shot.JPEG" },
    });
    // Text, and an SVG (markup, not a raster), stay ordinary reads.
    for (const path of ["/Users/me/site/src/app.ts", "/Users/me/site/logo.svg", "/tmp/png"]) {
      const row = read("read_file", { Path: path });
      expect(row).toMatchObject({ title: "Read file", data: { kind: "read", path } });
      expect(row).not.toHaveProperty("itemType", "image_view");
    }
    // The same answer for a row already read once, as stored rows are.
    const once = read("read_file", { Path: "/Users/me/a.webp" });
    expect(normalizeAntigravityToolPayload(once)).toEqual(once);
  });

  it("returns other providers' payloads, and hostile shapes, untouched", () => {
    for (const payload of [
      { data: { tool: "bash", state: {} } },
      { data: { name: "Bash", arguments: { command: "ls" } } },
      { data: { name: "constructor", arguments: {} } },
      { data: null },
      { data: "run_command" },
      {},
    ]) {
      expect(normalizeAntigravityToolPayload(payload)).toBe(payload);
    }
  });

  it("is idempotent, so stored rows read the same on every client", () => {
    const once = normalizeAntigravityToolPayload({
      data: {
        name: "run_command",
        arguments: { CommandLine: "make" },
        output: `${REPORT}Command exited with code 3.\n\nCommand output:\nfailed`,
      },
    });
    const twice = normalizeAntigravityToolPayload(once);
    expect(twice).toMatchObject({
      title: "Run command",
      detail: "failed",
      data: { command: "make" },
    });
  });
});

describe("antigravityLiveOutputTail", () => {
  it("keeps the last lines and drops a first line cut by the read", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n");
    const tail = antigravityLiveOutputTail(`rtial line\n${lines}\n`, false);
    expect(tail.split("\n")).toHaveLength(14);
    expect(tail.endsWith("line 40")).toBe(true);
    expect(tail).not.toContain("rtial");
    expect(antigravityLiveOutputTail("only line", true)).toBe("only line");
  });

  it("removes colour codes and keeps what a redrawn progress line last showed", () => {
    expect(
      antigravityLiveOutputTail(
        "\u001B[32mok\u001B[0m build\n 10%\r 55%\r 90%\r\nBaked 2\r\n",
        true,
      ),
    ).toBe("ok build\n 90%\nBaked 2");
  });

  it("bounds a single enormous line", () => {
    expect(antigravityLiveOutputTail("x".repeat(50_000), true).length).toBe(2_000);
  });
});

describe("parseAntigravityTranscriptThought", () => {
  const line = (record: Record<string, unknown>) => JSON.stringify(record);

  it("reads the thinking on a model response, timed to sort ahead of the step's output", () => {
    expect(
      parseAntigravityTranscriptThought(
        line({
          step_index: 12,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-01-02T10:00:03Z",
          thinking: "  The build fails in the linker, so check the flags first.  ",
          tool_calls: [{ name: "run_command" }],
        }),
      ),
    ).toEqual({
      stepIndex: 12,
      text: "The build fails in the linker, so check the flags first.",
      createdAt: "2026-01-02T10:00:03.000Z",
    });
  });

  it("returns nothing for other steps, empty thinking, and lines it cannot trust", () => {
    for (const text of [
      line({
        step_index: 3,
        type: "GENERIC",
        content: 'mentions "PLANNER_RESPONSE" and "thinking"',
      }),
      line({ step_index: 4, type: "PLANNER_RESPONSE", thinking: "   " }),
      line({ step_index: 5, type: "PLANNER_RESPONSE" }),
      line({ step_index: -1, type: "PLANNER_RESPONSE", thinking: "x" }),
      line({ step_index: "6", type: "PLANNER_RESPONSE", thinking: "x" }),
      '{"step_index":7,"type":"PLANNER_RESPONSE","thinking":"cut off',
      "",
      "[]",
    ]) {
      expect(parseAntigravityTranscriptThought(text), text).toBeNull();
    }
  });

  it("keeps the thought when the time is missing or odd", () => {
    expect(
      parseAntigravityTranscriptThought(
        line({ step_index: 8, type: "PLANNER_RESPONSE", thinking: "ok", created_at: "yesterday" }),
      ),
    ).toEqual({ stepIndex: 8, text: "ok", createdAt: null });
  });
});
