import { describe, expect, it } from "vite-plus/test";
import { AGENT_FALLBACK_ANSWER, automaticAnswerText } from "@t3tools/shared/agentModeAnswer";
import {
  ANTIGRAVITY_AUTH_RETRY_MAX_ATTEMPTS,
  ANTIGRAVITY_INSUFFICIENT_CREDITS_MESSAGE,
  acpUsageTotalTokens,
  allowOnceForAntigravityMcpServer,
  antigravityAcpModeForTurn,
  antigravityAcpTurnUsage,
  antigravityAuthExhaustedMessage,
  antigravityAuthRetryDelayMs,
  antigravitySupportsHttpMcp,
  buildAntigravityAcpArgs,
  buildAntigravityElicitationContent,
  ANTIGRAVITY_NETWORK_ERROR_MESSAGE,
  classifyAntigravityAssistantChunk,
  isAntigravityNativeLogLine,
  isAntigravityUnauthenticatedErrorText,
  normalizeAntigravityAcpToolCall,
  parseAntigravityAcpLine,
  parseAntigravityAcpPromptUsage,
  parseAntigravityAcpSessionMetadata,
  parseAntigravityAcpToolCallUpdate,
  parseAntigravityElicitationRequest,
  parseAntigravityPermissionRequest,
  selectAntigravityPermissionOptionId,
  splitAntigravityAcpModel,
  sumAntigravityAcpUsage,
} from "./antigravityAcp.ts";

describe("antigravityAcp helpers", () => {
  it("builds ACP stdio args with optional permission skip and stderr log redirection", () => {
    expect(buildAntigravityAcpArgs({ skipPermissions: false, redirectLogToStderr: false })).toEqual(
      ["acp", "--stdio"],
    );
    expect(buildAntigravityAcpArgs({ skipPermissions: true, redirectLogToStderr: true })).toEqual([
      "acp",
      "--stdio",
      "--dangerously-skip-permissions",
      "--log-file",
      "/dev/stderr",
    ]);
  });

  it("splits model slugs across low, medium, high, and xhigh effort levels", () => {
    expect(splitAntigravityAcpModel("gemini-4-neon-xhigh")).toEqual({
      family: "gemini-4-neon",
      effort: "xhigh",
    });
    expect(splitAntigravityAcpModel("gemini-3.8-flash-low")).toEqual({
      family: "gemini-3.8-flash",
      effort: "low",
    });
    expect(splitAntigravityAcpModel("gemini-pro-orchestrator")).toEqual({
      family: "gemini-pro-orchestrator",
      effort: undefined,
    });
  });

  it("maps Solla interaction and runtime modes onto ACP modes", () => {
    expect(antigravityAcpModeForTurn({ interactionMode: "plan", runtimeMode: "full-access" })).toBe(
      "plan",
    );
    expect(
      antigravityAcpModeForTurn({ interactionMode: "default", runtimeMode: "approval-required" }),
    ).toBe("default");
    expect(
      antigravityAcpModeForTurn({ interactionMode: "default", runtimeMode: "auto-accept-edits" }),
    ).toBe("accept-edits");
    expect(antigravityAcpModeForTurn({ interactionMode: "agent", runtimeMode: "auto" })).toBe(
      "auto",
    );
    expect(
      antigravityAcpModeForTurn({ interactionMode: "agent", runtimeMode: "full-access" }),
    ).toBe("auto");
  });

  it("parses JSON-RPC responses, requests, notifications, and malformed lines", () => {
    expect(parseAntigravityAcpLine("   ")).toBeNull();
    expect(parseAntigravityAcpLine("{broken")).toEqual({ kind: "malformed", line: "{broken" });
    expect(
      parseAntigravityAcpLine(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { ok: true } })),
    ).toEqual({ kind: "response", id: 2, result: { ok: true } });
    expect(
      parseAntigravityAcpLine(
        JSON.stringify({ jsonrpc: "2.0", id: 3, error: { code: -32603, message: "boom" } }),
      ),
    ).toEqual({ kind: "response", id: 3, error: { code: -32603, message: "boom" } });
    expect(
      parseAntigravityAcpLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "1",
          method: "session/request_permission",
          params: { sessionId: "s1" },
        }),
      ),
    ).toEqual({
      kind: "request",
      id: "1",
      method: "session/request_permission",
      params: { sessionId: "s1" },
    });
    expect(
      parseAntigravityAcpLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "s1", update: { sessionUpdate: "usage_update", used: 100 } },
        }),
      ),
    ).toMatchObject({ kind: "notification", method: "session/update" });
  });

  it("extracts session metadata and config options from session/new and session/resume", () => {
    const meta = parseAntigravityAcpSessionMetadata({
      sessionId: "abc-123",
      models: {
        currentModelId: "gemini-4-neon-high",
        availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-xhigh" }],
      },
      modes: {
        currentModeId: "default",
        availableModes: [{ id: "default" }, { id: "plan" }],
      },
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon",
          options: [{ value: "gemini-4-neon" }, { value: "gemini-3.8-flash" }],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "high",
          options: [{ value: "low" }, { value: "high" }, { value: "xhigh" }],
        },
      ],
    });
    expect(meta.sessionId).toBe("abc-123");
    expect(meta.currentModelId).toBe("gemini-4-neon-high");
    expect([...meta.availableModelIds]).toEqual(["gemini-4-neon-high", "gemini-4-neon-xhigh"]);
    expect([...meta.availableModeIds]).toEqual(["default", "plan"]);
    expect(meta.configOptions).toHaveLength(2);
  });

  it("normalizes AGY ACP tool calls through antigravityTools", () => {
    const parsed = parseAntigravityAcpToolCallUpdate({
      toolCallId: "call_1",
      name: "run_command",
      args: { CommandLine: "echo hi" },
      status: "completed",
      kind: "execute",
      rawOutput: {
        output:
          "Created At: 2026-11-20T10:00:00Z\nCompleted At: 2026-11-20T10:00:01Z\nCommand exited with code 0.\n\nCommand output:\nhi\n",
        exit_code: 0,
      },
    });
    expect(parsed).not.toBeNull();
    const normalized = normalizeAntigravityAcpToolCall({
      itemId: "turn:tool:call_1",
      merged: parsed!,
    });
    expect(normalized).toMatchObject({
      itemType: "command_execution",
      status: "completed",
      title: "Run command",
      detail: "hi",
      data: { command: "echo hi", exitCode: 0, output: "hi" },
    });
  });

  it("sums and converts ACP prompt usage accurately", () => {
    const u1 = parseAntigravityAcpPromptUsage({
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 500,
      cachedWriteTokens: 0,
      thoughtTokens: 150,
      totalTokens: 1700,
    });
    const u2 = parseAntigravityAcpPromptUsage({
      inputTokens: 300,
      outputTokens: 50,
      cachedReadTokens: 1200,
      cachedWriteTokens: 10,
      thoughtTokens: 20,
      totalTokens: 1560,
    });
    const total = sumAntigravityAcpUsage(u1, u2);
    expect(total).not.toBeNull();
    expect(acpUsageTotalTokens(total!)).toBe(3260);
    expect(antigravityAcpTurnUsage(total!, "gemini-3.8-flash-medium")).toEqual({
      inputTokens: 1300,
      cachedInputTokens: 1700,
      cacheWriteTokens: 10,
      outputTokens: 250,
      reasoningTokens: 170,
      model: "gemini-3.8-flash-medium",
    });
  });

  it("parses permission requests and picks matching option ids", () => {
    const req = parseAntigravityPermissionRequest({
      sessionId: "s1",
      toolCall: {
        toolCallId: "call_1",
        name: "run_command",
        args: { CommandLine: "git status" },
        kind: "execute",
        title: "git status",
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    expect(req.requestType).toBe("exec_command_approval");
    expect(req.detail).toBe("git status");
    expect(selectAntigravityPermissionOptionId(req.options, "accept")).toBe("allow");
    expect(selectAntigravityPermissionOptionId(req.options, "acceptForSession")).toBe("allow");
    expect(selectAntigravityPermissionOptionId(req.options, "decline")).toBe("deny");
    expect(selectAntigravityPermissionOptionId(req.options, "cancel")).toBeUndefined();
  });

  it("reads HTTP MCP support only from a plain true", () => {
    const reply = (http: unknown) => ({ agentCapabilities: { mcpCapabilities: { http } } });
    expect(antigravitySupportsHttpMcp(reply(true))).toBe(true);
    for (const other of [reply(false), reply("true"), { agentCapabilities: {} }, null, "text"]) {
      expect(antigravitySupportsHttpMcp(other)).toBe(false);
    }
  });

  it("allows a tool once, and only on exactly the given server", () => {
    const once = { optionId: "allow", name: "Allow", kind: "allow_once" };
    const always = { optionId: "allow-all", name: "Always allow", kind: "allow_always" };
    const args = { ServerName: "t3-code-0123456789ab", ToolName: "ping_tool", Arguments: {} };
    const ask = (toolCall: Record<string, unknown>, options: ReadonlyArray<unknown> = [once]) =>
      allowOnceForAntigravityMcpServer(
        { sessionId: "s-1", toolCall: { name: "call_mcp_tool", ...toolCall }, options },
        "t3-code-0123456789ab",
      );
    expect(ask({ args, rawInput: args }, [always, once])).toBe("allow");
    expect(ask({ rawInput: args, _meta: { antigravity: {} } })).toBe("allow");

    expect(ask({ args }, [always])).toBeUndefined();
    expect(ask({ args }, [])).toBeUndefined();
    expect(ask({})).toBeUndefined();
    expect(ask({ args, name: "run_command" })).toBeUndefined();
    expect(ask({ args, rawInput: { ...args, ServerName: "other" } })).toBeUndefined();
    for (const ServerName of ["t3-code", "t3-code-0123456789ab ", "T3-CODE-0123456789AB", 1]) {
      expect(ask({ args: { ...args, ServerName }, title: args.ServerName })).toBeUndefined();
    }
  });

  it("preserves ACP diff content blocks on edit tool calls", () => {
    const parsed = parseAntigravityAcpToolCallUpdate({
      toolCallId: "call_diff_1",
      name: "edit_file",
      args: { Path: "/Users/me/repo/src/actions.rs" },
      status: "completed",
      kind: "edit",
      content: [
        {
          type: "diff",
          path: "/Users/me/repo/src/actions.rs",
          oldText: "fn old() {}\n",
          newText: "fn next() {}\n",
        },
      ],
    });
    expect(parsed?.diffBlocks).toEqual([
      {
        type: "diff",
        path: "/Users/me/repo/src/actions.rs",
        oldText: "fn old() {}\n",
        newText: "fn next() {}\n",
      },
    ]);
    const normalized = normalizeAntigravityAcpToolCall({
      itemId: "turn:tool:call_diff_1",
      merged: parsed!,
    });
    expect(normalized.itemType).toBe("file_change");
    expect(normalized.data.content).toEqual(parsed?.diffBlocks);
  });

  it("recognizes agy's network notice only behind its warning marker", () => {
    const notice = `\n⚠ ${ANTIGRAVITY_NETWORK_ERROR_MESSAGE}`;
    for (let length = notice.indexOf("⚠") + 1; length < notice.length; length++) {
      expect(classifyAntigravityAssistantChunk(notice.slice(0, length))).toBe("prefix");
    }
    expect(classifyAntigravityAssistantChunk(notice)).toBe("network-error");
    expect(classifyAntigravityAssistantChunk(`${notice}\n`)).toBe("network-error");
    expect(classifyAntigravityAssistantChunk(ANTIGRAVITY_NETWORK_ERROR_MESSAGE)).toBe("none");
    expect(
      classifyAntigravityAssistantChunk("⚠ There was a network issue in the test fixture."),
    ).toBe("none");
  });

  it("classifies agy CLI API warnings, split prefixes, retryability, and non-matching prose", () => {
    const notFound = "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n";
    const notFoundColonEnd = notFound.indexOf(":") + 1;
    for (let length = notFound.indexOf("⚠") + 1; length <= notFoundColonEnd; length++) {
      expect(classifyAntigravityAssistantChunk(notFound.slice(0, length))).toBe(
        length === notFoundColonEnd ? "retryable-api-error" : "prefix",
      );
    }
    expect(classifyAntigravityAssistantChunk(notFound)).toBe("retryable-api-error");
    expect(
      classifyAntigravityAssistantChunk("⚠️ NOT_FOUND (code 404): Requested entity was not found."),
    ).toBe("retryable-api-error");

    for (const retryableNotice of [
      "⚠ NOT_FOUND (code 404): Requested entity was not found.",
      "⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded.",
      "⚠ INTERNAL (code 500): Internal error encountered.",
      "⚠ BAD_GATEWAY (code 502): Upstream reset.",
      "⚠ UNAVAILABLE (code 503): The service is currently unavailable.",
      "⚠ DEADLINE_EXCEEDED (code 504): Deadline exceeded.",
      "⚠ ABORTED (code 409): Operation aborted.",
      "⚠ request failed (code 404): Not Found",
      "⚠ request failed (code 429): Too Many Requests",
      "⚠ request failed (code 500): Internal Server Error",
      "⚠ request failed (code 502): Bad Gateway",
      "⚠ request failed (code 503): Service Unavailable",
      "⚠ request failed (code 504): Gateway Timeout",
      "⚠ request failed with empty body (code 404)",
      "⚠ request failed with empty body (code 429)",
      "⚠ request failed with empty body (code 500)",
      "⚠ request failed with empty body (code 502)",
      "⚠ request failed with empty body (code 503)\n",
      "⚠ request failed with empty body (code 504).\nCarried on.",
    ]) {
      expect(classifyAntigravityAssistantChunk(retryableNotice)).toBe("retryable-api-error");
    }

    for (const fatalNotice of [
      "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
      "⚠ PERMISSION_DENIED (code 403): The caller does not have permission.",
      "⚠ FAILED_PRECONDITION (code 400): Precondition failed.",
      "⚠ ALREADY_EXISTS (code 409): Resource already exists.",
      "⚠ request failed (code 400): Bad Request",
      "⚠ request failed (code 403): Forbidden",
      "⚠ request failed with empty body (code 400)",
      "⚠ request failed with empty body (code 403)",
    ]) {
      expect(classifyAntigravityAssistantChunk(fatalNotice)).toBe("fatal-api-error");
    }

    const requestFailed = "\n⚠ request failed (code 502): Bad Gateway";
    const requestFailedColonEnd = requestFailed.indexOf(":") + 1;
    for (let length = requestFailed.indexOf("⚠") + 1; length <= requestFailedColonEnd; length++) {
      expect(classifyAntigravityAssistantChunk(requestFailed.slice(0, length))).toBe(
        length === requestFailedColonEnd ? "retryable-api-error" : "prefix",
      );
    }

    const emptyBody = "\n⚠ request failed with empty body (code 503)";
    const emptyBodyCloseEnd = emptyBody.indexOf(")") + 1;
    for (let length = emptyBody.indexOf("⚠") + 1; length <= emptyBodyCloseEnd; length++) {
      expect(classifyAntigravityAssistantChunk(emptyBody.slice(0, length))).toBe(
        length === emptyBodyCloseEnd ? "retryable-api-error" : "prefix",
      );
    }

    // Precedence: 401 stays on the auth-error path even with the warning icon.
    expect(
      classifyAntigravityAssistantChunk(
        "⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
      ),
    ).toBe("auth-error");

    // False-positive protection: missing icon, ordinary warnings, malformed codes, newline bridging.
    for (const ordinaryProse of [
      "NOT_FOUND (code 404): Requested entity was not found.",
      "The API returned NOT_FOUND (code 404)",
      "request failed (code 503): Service Unavailable",
      "request failed with empty body (code 503)",
      "⚠ Warning: tests failed",
      "⚠ TODO: fix cache key",
      "⚠ A warning message",
      "⚠ NOT_FOUND (code 4): short code",
      "⚠ NOT_FOUND (code 40): two digits",
      "⚠ NOT_FOUND (code 4044): four digits",
      "⚠ request failed because the server closed early",
      "⚠ request failed with empty body (code 503) in the test fixture",
      "⚠\nNOT_FOUND (code 404): Requested entity was not found.",
      "⚠ NOT_FOUND\n(code 404): newline before paren",
      "⚠\n",
      `⚠ ${"A".repeat(41)}`,
    ]) {
      expect(classifyAntigravityAssistantChunk(ordinaryProse)).toBe("none");
    }
  });

  it("holds split native credits warnings without turning normal prose into errors", () => {
    const warning = `\n⚠️ ${ANTIGRAVITY_INSUFFICIENT_CREDITS_MESSAGE}`;
    for (let length = warning.indexOf("⚠") + 1; length < warning.length; length++) {
      expect(classifyAntigravityAssistantChunk(warning.slice(0, length))).toBe("prefix");
    }
    expect(classifyAntigravityAssistantChunk(warning)).toBe("usage-error");
    expect(classifyAntigravityAssistantChunk(ANTIGRAVITY_INSUFFICIENT_CREDITS_MESSAGE)).toBe(
      "none",
    );
    expect(
      classifyAntigravityAssistantChunk("⚠ Your AI credits balance is shown in settings."),
    ).toBe("none");
  });

  it("recognizes the native individual quota warning with or without a warning marker", () => {
    const message =
      "Individual quota reached. Please upgrade your subscription to increase your limits.";
    expect(classifyAntigravityAssistantChunk("⚠ Individual quota reached.")).toBe("prefix");
    expect(classifyAntigravityAssistantChunk(`⚠ ${message} Resets in 64h58m45s.`)).toBe(
      "usage-error",
    );
    expect(classifyAntigravityAssistantChunk(message)).toBe("usage-error");
    expect(classifyAntigravityAssistantChunk("The individual quota was reached earlier.")).toBe(
      "none",
    );
  });

  it("classifies Antigravity 401 UNAUTHENTICATED chunks, prefixes, RPC errors, and exponential backoff", () => {
    expect(
      classifyAntigravityAssistantChunk(
        "⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.",
      ),
    ).toBe("auth-error");
    expect(classifyAntigravityAssistantChunk("⚠️ UNAUTHENTICATED (code 401): expired")).toBe(
      "auth-error",
    );
    expect(classifyAntigravityAssistantChunk("UNAUTHENTICATED (code 401): expired")).toBe(
      "auth-error",
    );
    expect(classifyAntigravityAssistantChunk("⚠ ")).toBe("prefix");
    expect(classifyAntigravityAssistantChunk("⚠ UNAUTH")).toBe("prefix");
    expect(classifyAntigravityAssistantChunk("UNAUTHENTICATED (code 401) ")).toBe("prefix");
    expect(classifyAntigravityAssistantChunk("UNAUTHENTICATED(code 401)")).toBe("prefix");
    expect(classifyAntigravityAssistantChunk("UNAUTHENTICATED (code 401) : expired")).toBe(
      "auth-error",
    );
    expect(classifyAntigravityAssistantChunk("⚠ Warning: tests failed")).toBe("none");
    expect(classifyAntigravityAssistantChunk("Updating the login handler")).toBe("none");
    expect(
      classifyAntigravityAssistantChunk("The API returned UNAUTHENTICATED (code 401) earlier."),
    ).toBe("none");

    expect(
      isAntigravityUnauthenticatedErrorText(
        "Run: attempt 1 failed (UNAUTHENTICATED (code 401): Request had invalid authentication credentials.)",
      ),
    ).toBe(true);
    expect(
      isAntigravityUnauthenticatedErrorText(
        "HTTP 401: Request had invalid authentication credentials.",
      ),
    ).toBe(true);
    expect(isAntigravityUnauthenticatedErrorText("RESOURCE_EXHAUSTED (code 429)")).toBe(false);

    expect([1, 2, 3, 4, 5, 6].map(antigravityAuthRetryDelayMs)).toEqual([
      2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ]);
    expect(antigravityAuthExhaustedMessage(0)).toBe(
      "Antigravity authentication failed (UNAUTHENTICATED 401). Sign in to Antigravity again before retrying.",
    );
    expect(antigravityAuthExhaustedMessage(1)).toContain("after 1 retry attempt.");
    expect(antigravityAuthExhaustedMessage(ANTIGRAVITY_AUTH_RETRY_MAX_ATTEMPTS)).toContain(
      "after 5 retry attempts",
    );

    expect(
      isAntigravityNativeLogLine(
        "I1214 22:50:40.639150       1 serve.go:30] Starting ACP server (pid 40400)",
      ),
    ).toBe(true);
    expect(
      isAntigravityNativeLogLine(
        "I1214 22:50:40.730983      26 auth.go:322] applyAuthResult: email=work@example.com, authMethod=consumer, quotaProject=",
      ),
    ).toBe(true);
    expect(
      isAntigravityNativeLogLine(
        'I1214 22:50:40.639472      25 auth_handlers.go:64] Sending initialize response: {"protocolVersion":1}',
      ),
    ).toBe(true);
    expect(
      isAntigravityNativeLogLine("ERROR: logging before google.Init: I0909 run.go:371] info"),
    ).toBe(true);
    expect(isAntigravityNativeLogLine("unexpected ACP child crash")).toBe(false);
    expect(
      isAntigravityNativeLogLine(
        "UNAUTHENTICATED (code 401): Request had invalid authentication credentials.",
      ),
    ).toBe(false);
  });

  it("parses AGY elicitation/create ask_question schemas and maps answers back to const and *_other", () => {
    const parsed = parseAntigravityElicitationRequest({
      sessionId: "conv-1",
      toolCallId: "call_1",
      mode: "form",
      message: "The agent has 2 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Which workstream should this chat tackle next?",
            oneOf: [
              { const: "1", title: "(Recommended) Keep building feature A" },
              { const: "2", title: "Fix bug B first" },
            ],
          },
          q1_other: {
            type: "string",
            title: "Other",
            description: "Optional free-form answer",
          },
          q2: {
            type: "array",
            title: "Which checks should run?",
            items: {
              anyOf: [
                { const: "1", title: "Unit tests" },
                { const: "2", title: "Lint" },
              ],
            },
          },
          q2_other: {
            type: "string",
            title: "Other",
          },
          q3: {
            type: "string",
            title: "Optional note",
          },
        },
      },
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.fields.map((field) => field.question)).toEqual([
      {
        id: "q1",
        header: "Question",
        question: "Which workstream should this chat tackle next?",
        options: [
          {
            label: "(Recommended) Keep building feature A",
            description: "(Recommended) Keep building feature A",
          },
          { label: "Fix bug B first", description: "Fix bug B first" },
        ],
        multiSelect: false,
      },
      {
        id: "q2",
        header: "Question",
        question: "Which checks should run?",
        options: [
          { label: "Unit tests", description: "Unit tests" },
          { label: "Lint", description: "Lint" },
        ],
        multiSelect: true,
      },
      {
        id: "q3",
        header: "Question",
        question: "Optional note",
        options: [],
        multiSelect: false,
      },
    ]);

    expect(
      buildAntigravityElicitationContent(parsed!, {
        q1: "(Recommended) Keep building feature A",
        q2: ["Unit tests", "Lint"],
        q3: "Ship today",
      }),
    ).toEqual({
      q1: "1",
      q2: ["1", "2"],
      q3: "Ship today",
    });

    expect(
      buildAntigravityElicitationContent(parsed!, {
        q1: "Do something else entirely",
        q2: ["Unit tests", "(Please ask me fewer questions from here on.)"],
      }),
    ).toEqual({
      q1_other: "Do something else entirely",
      q2: ["1"],
      q2_other: "(Please ask me fewer questions from here on.)",
    });

    const recommended = "(Recommended) Keep building feature A";
    expect(
      buildAntigravityElicitationContent(
        parsed!,
        { q1: recommended, q2: ["Unit tests"], q3: AGENT_FALLBACK_ANSWER },
        { automatic: true },
      ),
    ).toEqual({
      q1: "1",
      q1_other: automaticAnswerText(recommended),
      q2: ["1"],
      q2_other: automaticAnswerText(["Unit tests"]),
      q3: automaticAnswerText(AGENT_FALLBACK_ANSWER),
    });

    expect(
      buildAntigravityElicitationContent(parsed!, {
        q1: "Fix bug B first\n\n(Please ask me fewer questions from here on.)",
      }),
    ).toEqual({
      q1: "2",
      q1_other: "(Please ask me fewer questions from here on.)",
    });

    expect(
      parseAntigravityElicitationRequest({
        mode: "url",
        url: "https://example.com/auth",
      }),
    ).toBeNull();
  });
});
