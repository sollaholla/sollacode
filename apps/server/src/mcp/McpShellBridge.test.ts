// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { appendMcpShellBridgeInstructions } from "./McpProviderSession.ts";
import { describe, expect, it } from "vite-plus/test";
import {
  createMcpShellBridge,
  mcpShellBridgePath,
  removeMcpShellBridge,
  resolveWindowsConsoleNodePath,
} from "./McpShellBridge.ts";
import { readToolCallLimits, type ToolCallLimits } from "./toolWaits.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
describe("provider-independent MCP shell bridge", () => {
  it("preserves native slash commands and annotates ordinary prompts", () => {
    for (const input of [undefined, "/compact", "/model opus", "/mcp list"])
      expect(appendMcpShellBridgeInstructions(input, "host tools")).toBe(input);
    expect(
      appendMcpShellBridgeInstructions("/Users/example/file.ts needs a fix", "host tools"),
    ).toContain("host tools");
    expect(appendMcpShellBridgeInstructions("Read history", "host tools")).toBe(
      "Read history\n\nhost tools",
    );
  });
  it("discovers and calls tools with each thread's own credential without exposing it in prompts", async () => {
    const calls: Array<{ authorization: string | undefined; method: string }> = [];
    const server = NodeHttp.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const message = JSON.parse(Buffer.concat(chunks).toString()) as {
        method: string;
        id?: number;
      };
      calls.push({ authorization: request.headers.authorization, method: message.method });
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1" },
              instructions: "Use thread_artifact for thread previews.",
            }
          : message.method === "tools/list"
            ? {
                tools: [
                  {
                    name: "thread_history_query",
                    description: "Read history",
                    inputSchema: { type: "object" },
                  },
                ],
              }
            : {
                content: [
                  {
                    type: "text",
                    text:
                      request.headers.authorization === "Bearer first-thread"
                        ? "first history"
                        : "second history",
                  },
                ],
              };
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-mcp-bridge-test-"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      for (const thread of ["first", "second"]) {
        const config = {
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make(thread),
          providerInstanceId: ProviderInstanceId.make("new-provider"),
          providerSessionId: thread,
          endpoint: `http://127.0.0.1:${address.port}/mcp`,
          authorizationHeader: `Bearer ${thread}-thread`,
        };
        const instructions = await createMcpShellBridge(config, dir, "linux");
        expect(instructions).not.toContain(`Bearer ${thread}-thread`);
        expect(instructions).toContain("thread_artifact");
        expect(instructions).toContain("describe thread_history_query");
        const file = NodePath.join(dir, "mcp-tools", `thread-${thread}.cjs`);
        expect(instructions).toContain(file);
        expect((await NodeFSP.stat(file)).mode & 0o777).toBe(0o600);
        const serverInstructions = await exec(process.execPath, [file, "instructions"]);
        expect(serverInstructions.stdout.trim()).toBe("Use thread_artifact for thread previews.");
        const list = await exec(process.execPath, [file, "list"]);
        expect(JSON.parse(list.stdout)[0].name).toBe("thread_history_query");
        const result = await exec(process.execPath, [file, "call", "thread_history_query", "{}"]);
        expect(JSON.parse(result.stdout).content[0].text).toBe(`${thread} history`);
        const base64Result = await exec(process.execPath, [
          file,
          "call-base64",
          "thread_history_query",
          Buffer.from("{}", "utf8").toString("base64"),
        ]);
        expect(JSON.parse(base64Result.stdout).content[0].text).toBe(`${thread} history`);
        await expect(
          exec(process.execPath, [file, "call", "thread_history_query", "{action:list}"]),
        ).rejects.toThrow(/PowerShell 5\.1|call-base64/u);
        await removeMcpShellBridge(config, dir);
        await expect(NodeFSP.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
        await removeMcpShellBridge(config, dir);
      }
      expect(
        calls.filter((call) => call.method === "tools/call").map((call) => call.authorization),
      ).toEqual([
        "Bearer first-thread",
        "Bearer first-thread",
        "Bearer second-thread",
        "Bearer second-thread",
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("tells Solla its limits on every request, and outlasts the longest wait", async () => {
    const seen: Array<readonly [method: string, limits: ToolCallLimits]> = [];
    const server = NodeHttp.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const { method, id } = JSON.parse(Buffer.concat(chunks).toString()) as {
        method: string;
        id?: number;
      };
      seen.push([method, readToolCallLimits(request.headers as Record<string, string>)]);
      response
        .writeHead(id === undefined ? 202 : 200, { "Content-Type": "application/json" })
        .end(id === undefined ? undefined : JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    });
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-mcp-bridge-limits-"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const config = {
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("limits"),
        providerInstanceId: ProviderInstanceId.make("new-provider"),
        providerSessionId: "limits",
        endpoint: `http://127.0.0.1:${address.port}/mcp`,
        authorizationHeader: "Bearer limits",
      };
      const file = mcpShellBridgePath(config, dir);
      for (const shellCommandLimitMs of [undefined, 120_000]) {
        seen.length = 0;
        await createMcpShellBridge(config, dir, "linux", { shellCommandLimitMs });
        await exec(process.execPath, [file, "call", "vibe_verification", "{}"]);
        const limits = { limitMs: shellCommandLimitMs, usualMs: 180_000 };
        expect(seen).toEqual([
          ["initialize", limits],
          ["notifications/initialized", limits],
          ["tools/call", limits],
        ]);
      }
      // A waiting tool call may take 285 seconds; every other request still ends at 180.
      expect(await NodeFSP.readFile(file, "utf8")).toContain(
        "AbortSignal.timeout(method === 'tools/call' ? 285000 : 180000)",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps one helper path per thread across sessions", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-mcp-bridge-path-"));
    try {
      const config = (session: string) => ({
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("delegation-worker:abc"),
        providerInstanceId: ProviderInstanceId.make("new-provider"),
        providerSessionId: session,
        endpoint: "http://127.0.0.1:1/mcp",
        authorizationHeader: `Bearer ${session}`,
      });
      const first = await createMcpShellBridge(config("session-1"), dir, "linux");
      const second = await createMcpShellBridge(config("session-2"), dir, "linux");
      expect(second).toBe(first);
      expect(mcpShellBridgePath(config("session-2"), dir)).toBe(
        NodePath.join(dir, "mcp-tools", "thread-delegation-worker_abc.cjs"),
      );
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("uses console node.exe on Windows Electron when available and falls back to Out-String otherwise", async () => {
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "solla-mcp-bridge-win-"));
    try {
      const config = {
        environmentId: EnvironmentId.make("test"),
        threadId: ThreadId.make("vibe-review:item-123"),
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        providerSessionId: "session-1",
        endpoint: "http://127.0.0.1:1/mcp",
        authorizationHeader: "Bearer test",
      };
      const withNode = await createMcpShellBridge(config, dir, "win32", {
        execPath: "C:\\Users\\me\\AppData\\Local\\Programs\\solla-code\\Solla Code.exe",
        isElectron: true,
        windowsConsoleNodePath: "C:\\Program Files\\nodejs\\node.exe",
      });
      expect(withNode).toContain('& "C:\\Program Files\\nodejs\\node.exe"');
      expect(withNode).not.toContain("ELECTRON_RUN_AS_NODE");
      expect(withNode).not.toContain("| Out-String");
      expect(withNode).toContain('call vibe_verification \'{\\"action\\":\\"list\\"}\'');
      expect(withNode).toContain("read-only vibe_board inspection");
      expect(withNode).toContain("call-base64");

      const withoutNode = await createMcpShellBridge(config, dir, "win32", {
        execPath: "C:\\Users\\me\\AppData\\Local\\Programs\\solla-code\\Solla Code.exe",
        isElectron: true,
        windowsConsoleNodePath: null,
      });
      expect(withoutNode).toContain("$env:ELECTRON_RUN_AS_NODE='1'; &");
      expect(withoutNode).toContain("| Out-String");

      const resolved = await resolveWindowsConsoleNodePath(
        {
          ProgramW6432: "C:\\Program Files",
          PATH: ".;C:\\Custom\\node",
        },
        (candidate) => candidate === "C:\\Custom\\node\\node.exe",
        async () => true,
      );
      expect(resolved).toBe("C:\\Custom\\node\\node.exe");
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
