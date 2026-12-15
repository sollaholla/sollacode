import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_DYNAMIC_SCALE_SCHEDULE,
  parseScaleSchedule,
  runSharedBackendExperiment,
} from "./harness.ts";

/**
 * Writes a tiny mock ACP stdio server script that speaks the exact `agy acp`
 * JSON-RPC protocol, calls our real Streamable HTTP MCP server for all 20
 * threads (including reading per-thread sandbox fixture files), and emits
 * realistic usage_update + tool_call notifications.
 */
function writeMockAcpServerScript(dir: string): string {
  const scriptPath = NodePath.join(dir, "mock-agy-acp.mjs");
  const source = `
import * as readline from "node:readline";
import * as fs from "node:fs";

const rl = readline.createInterface({ input: process.stdin });
let mcpUrl = "";
let mcpAuth = "";
let model = "gemini-4-neon";
let effort = "medium";
let rpcCounter = 0;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

async function callMcp(toolName, args) {
  const callId = "call_" + (++rpcCounter);
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "mock-sess-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: callId,
        name: "call_mcp_tool",
        args: { ServerName: "shared-backend-mux", ToolName: toolName, Arguments: args },
        status: "in_progress",
      },
    },
  });
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: mcpAuth },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcCounter,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const data = await res.json();
  const payload = JSON.parse(data.result.content[0].text);
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "mock-sess-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        name: "call_mcp_tool",
        status: "completed",
      },
    },
  });
  return payload;
}

const ANSWERS = {
  "thread-01": "payments-api sum is 430 (ISO-T01-94C2)",
  "thread-02": "gateway-edge upstream port 8443 (ISO-T02-71E8)",
  "thread-03": "smart_routing appears 3 times (ISO-T03-5A19)",
  "thread-04": "acme-cache version 2.4.1 (ISO-T04-3D8B)",
  "thread-05": "Hex 2A7, binary 1010100111 (ISO-T05-82F4)",
  "thread-06": "3 intervals including [1, 10] (ISO-T06-1C6A)",
  "thread-07": "Weighted average is 30 (ISO-T07-4E91)",
  "thread-08": "Order: db -> cache -> api -> web (ISO-T08-6B3D)",
  "thread-09": "Returns undefined out of bounds; use length - 1 (ISO-T09-9F12)",
  "thread-10": "Use IS NULL instead of = NULL (ISO-T10-2A55)",
  "thread-11": "Use Promise.allSettled (ISO-T11-7C04)",
  "thread-12": "Represent currency as integer cents (ISO-T12-5D48)",
  "thread-13": "1000, 2000, 4000, 8000 ms (ISO-T13-8E21)",
  "thread-14": "400 non-retryable; 429 and 503 retryable (ISO-T14-3B77)",
  "thread-15": "Idempotency-Key conflict returns HTTP 409 (ISO-T15-6F30)",
  "thread-16": "Combine LRU eviction with TTL expiry (ISO-T16-1D9E)",
  "thread-17": "Highest region north with 375 (ISO-T17-4A83)",
  "thread-18": "5 errors = 12.5% (ISO-T18-9C46)",
  "thread-19": "Runs at minute 15 hour 9 every Monday (ISO-T19-2E65)",
  "thread-20": "Added priority, removed legacyTag (ISO-T20-7F0C)",
};

rl.on("line", async (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    const srv = msg.params.mcpServers[0];
    if (srv) {
      mcpUrl = srv.url;
      mcpAuth = (srv.headers.find((h) => h.name === "Authorization") || {}).value || "";
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "mock-sess-1",
        configOptions: [
          { id: "model", currentValue: model },
          { id: "thought_level", currentValue: effort },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") model = msg.params.value;
    if (msg.params.configId === "thought_level") effort = msg.params.value;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [
          { id: "model", currentValue: model },
          { id: "thought_level", currentValue: effort },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/prompt") {
    let batch = (await callMcp("mux_list_active_threads", {})).activeThreads;
    let steps = 0;
    while (batch.length > 0) {
      steps += 1;
      // Process up to all active threads in this batch
      const current = batch.shift();
      if (current.sandboxFilePath) {
        fs.readFileSync(current.sandboxFilePath, "utf8");
      }
      await callMcp("mux_post_update", { threadId: current.threadId, progress: "Processing" });
      const done = await callMcp("mux_complete_thread", {
        threadId: current.threadId,
        response: ANSWERS[current.threadId],
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "mock-sess-1",
          update: {
            sessionUpdate: "usage_update",
            used: 10000 + steps * 400,
            size: 1048576,
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 10000 + steps * 250,
                  outputTokens: steps * 90,
                  cachedReadTokens: Math.max(0, (steps - 1) * 9500),
                  cachedWriteTokens: 0,
                  thoughtTokens: steps * 30,
                  totalTokens: 10000 + steps * 9840,
                },
              },
            },
          },
        },
      });
      if (done.newlyAdmitted && done.newlyAdmitted.length > 0) {
        batch.push(...done.newlyAdmitted);
      }
      if (batch.length === 0 && !done.allDone) {
        batch = (await callMcp("mux_list_active_threads", {})).activeThreads;
      }
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens: 15000,
          outputTokens: 1800,
          cachedReadTokens: 180500,
          cachedWriteTokens: 0,
          thoughtTokens: 600,
          totalTokens: 197300,
        },
      },
    });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
});
`;
  NodeFS.writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

describe("runSharedBackendExperiment (mock ACP end-to-end)", () => {
  it("parses dynamic scale schedule specs cleanly", () => {
    expect(parseScaleSchedule("4:6,12:2,16:4")).toEqual([
      { afterCompleted: 4, maxActiveThreads: 6, reason: "schedule@completed=4" },
      { afterCompleted: 12, maxActiveThreads: 2, reason: "schedule@completed=12" },
      { afterCompleted: 16, maxActiveThreads: 4, reason: "schedule@completed=16" },
    ]);
    expect(parseScaleSchedule("none")).toEqual([]);
  });

  it("multiplexes all 20 threads with dynamic scale up/down, 0 orphans, 0 cross-contamination, and 0 subagents", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agy-harness-test-"));
    try {
      const mockScript = writeMockAcpServerScript(tmpDir);
      const sandboxDir = NodePath.join(tmpDir, "sandbox");
      const report = await runSharedBackendExperiment({
        threadCount: 20,
        initialConcurrency: 2,
        scaleSchedule: DEFAULT_DYNAMIC_SCALE_SCHEDULE,
        sandboxDir,
        keepSandbox: true,
        binaryPath: process.execPath,
        binaryArgsPrefix: [mockScript],
        logger: () => {},
      });

      // Verify PreToolUse no-subagent hook was materialized in sandbox
      const hooksPath = NodePath.join(sandboxDir, ".agents", "hooks.json");
      expect(NodeFS.existsSync(hooksPath)).toBe(true);
      const hooksConfig = JSON.parse(NodeFS.readFileSync(hooksPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(hooksConfig["forbid-subagents"]).toBeDefined();

      expect(report.audit.passed).toBe(true);
      expect(report.audit.completedThreads).toBe(20);
      expect(report.audit.orphanedThreads).toBe(0);
      expect(report.audit.routingChecks.crossContaminationCount).toBe(0);
      expect(report.audit.concurrencyChecks.scaleUpCount).toBe(2);
      expect(report.audit.concurrencyChecks.scaleDownCount).toBe(1);
      expect(report.audit.concurrencyChecks.gracefulDrainsObserved).toBe(1);
      expect(report.audit.concurrencyChecks.peakActiveObserved).toBe(6);
      expect(report.audit.concurrencyChecks.ceilingViolations).toBe(0);
      expect(report.backend.subagentToolCallsAttempted).toBe(0);
      expect(report.backend.subagentToolCallsAllowed).toBe(0);
      expect(report.backend.resolvedModel).toBe("gemini-4-neon");
      expect(report.backend.resolvedEffort).toBe("medium");
      expect(report.backend.mcpToolCallsTotal).toBeGreaterThanOrEqual(41);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
