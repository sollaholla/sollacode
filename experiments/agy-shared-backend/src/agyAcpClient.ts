import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type {
  AcpStepUsageRecord,
  AcpToolCallRecord,
  AcpUsageSnapshot,
  BackendTelemetry,
} from "./types.ts";

export const FORBIDDEN_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "swarm",
  "run_workflow",
]);

interface PendingRpc {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
}

export interface AcpMcpServerConfig {
  readonly type: "http";
  readonly name: string;
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export interface AgyAcpSessionOptions {
  readonly cwd: string;
  readonly binaryPath?: string;
  readonly binaryArgsPrefix?: ReadonlyArray<string>;
  readonly modelFamily: string;
  readonly effort: "low" | "medium" | "high" | "xhigh";
  readonly mode?: "auto" | "accept-edits" | "default" | "plan";
  readonly mcpServers: ReadonlyArray<AcpMcpServerConfig>;
  readonly systemPromptAppend?: string;
  readonly disableSubagents?: boolean;
  readonly rpcTimeoutMs?: number;
  readonly onAssistantText?: (delta: string) => void;
  readonly onToolCall?: (record: AcpToolCallRecord) => void;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegative(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/**
 * Installs a workspace-scoped AGY `PreToolUse` hook inside `<sandboxDir>/.agents/hooks.json`
 * that hard-denies all sub-agent, swarm, and workflow delegation tools at runtime.
 */
export function installNoSubagentHook(sandboxDir: string): string {
  const agentsDir = NodePath.join(sandboxDir, ".agents");
  NodeFS.mkdirSync(agentsDir, { recursive: true });
  const hookScriptPath = NodePath.join(agentsDir, "deny-subagents.mjs");
  const hooksJsonPath = NodePath.join(agentsDir, "hooks.json");

  NodeFS.writeFileSync(
    hookScriptPath,
    [
      'const payload = { decision: "deny", reason: "Sub-agent delegation is disabled for this shared-backend experiment." };',
      "process.stdout.write(JSON.stringify(payload));",
      "",
    ].join("\n"),
    "utf8",
  );

  const matcher = [...FORBIDDEN_SUBAGENT_TOOLS].join("|");
  NodeFS.writeFileSync(
    hooksJsonPath,
    JSON.stringify(
      {
        "forbid-subagents": {
          PreToolUse: [
            {
              matcher,
              hooks: [
                {
                  type: "command",
                  command: `node "${hookScriptPath}"`,
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  return hooksJsonPath;
}

/**
 * Persistent JSON-RPC 2.0 client for a single `agy acp --stdio` backend session.
 * Tracks per-step and cumulative token/cache usage and audits every tool call.
 */
export class AgyAcpClient {
  private readonly options: AgyAcpSessionOptions;
  private proc: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = "";
  private stderrLines: string[] = [];
  private nextRpcId = 0;
  private readonly pendingRpcs = new Map<number, PendingRpc>();

  private sessionId = "";
  private resolvedModel?: string;
  private resolvedEffort?: string;
  private turnsSent = 0;
  private stepSeq = 0;

  private peakContextUsed = 0;
  private contextWindowSize = 0;
  private cumulativeInputTokens = 0;
  private cumulativeOutputTokens = 0;
  private cumulativeCachedReadTokens = 0;
  private cumulativeCachedWriteTokens = 0;
  private cumulativeThoughtTokens = 0;
  private cumulativeTotalTokens = 0;

  private readonly stepUsageSamples: AcpStepUsageRecord[] = [];
  private readonly toolCallsById = new Map<string, AcpToolCallRecord>();
  private readonly toolCallOrder: string[] = [];
  private closed = false;

  constructor(options: AgyAcpSessionOptions) {
    this.options = options;
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  public getStderrTail(): string {
    return this.stderrLines.slice(-30).join("\n");
  }

  public async start(): Promise<{
    readonly sessionId: string;
    readonly resolvedModel?: string;
    readonly resolvedEffort?: string;
  }> {
    if (this.options.disableSubagents !== false) {
      installNoSubagentHook(this.options.cwd);
    }

    const binary = this.options.binaryPath ?? "agy";
    const args = this.options.binaryArgsPrefix
      ? [...this.options.binaryArgsPrefix]
      : [
          "acp",
          "--stdio",
          "--dangerously-skip-permissions",
          "--include-default-customizations=false",
          "--log-file",
          "/dev/stderr",
        ];

    const child = NodeChildProcess.spawn(binary, args, {
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.proc = child;

    child.stdout.on("data", (chunk: Buffer) => {
      this.stdoutBuffer += chunk.toString("utf8");
      let newlineIdx: number;
      while ((newlineIdx = this.stdoutBuffer.indexOf("\n")) !== -1) {
        const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          this.handleStdoutLine(line);
        }
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const lines = chunk.toString("utf8").split("\n").filter(Boolean);
      this.stderrLines.push(...lines);
      if (this.stderrLines.length > 200) {
        this.stderrLines = this.stderrLines.slice(-200);
      }
    });

    child.on("exit", (code, signal) => {
      const reason = new Error(
        `agy acp process exited (code=${String(code)}, signal=${String(signal)}).`,
      );
      for (const pending of this.pendingRpcs.values()) {
        pending.reject(reason);
      }
      this.pendingRpcs.clear();
    });

    await this.rpc("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "solla-shared-backend-experiment", version: "0.1.0" },
    });

    const sessionNewParams: Record<string, unknown> = {
      cwd: this.options.cwd,
      mcpServers: this.options.mcpServers,
    };
    if (this.options.systemPromptAppend) {
      sessionNewParams._meta = {
        antigravity: {
          systemPrompt: {
            append: this.options.systemPromptAppend,
          },
        },
      };
    }

    const sessionRes = asRecord(await this.rpc("session/new", sessionNewParams));
    const sid = asString(sessionRes?.sessionId);
    if (!sid) {
      throw new Error("agy acp session/new did not return a sessionId.");
    }
    this.sessionId = sid;
    this.captureConfigOptions(sessionRes?.configOptions);

    // Configure model family, effort (thought_level), and mode.
    const modelRes = asRecord(
      await this.rpc("session/set_config_option", {
        sessionId: this.sessionId,
        configId: "model",
        value: this.options.modelFamily,
      }),
    );
    this.captureConfigOptions(modelRes?.configOptions);

    const effortRes = asRecord(
      await this.rpc("session/set_config_option", {
        sessionId: this.sessionId,
        configId: "thought_level",
        value: this.options.effort,
      }),
    );
    this.captureConfigOptions(effortRes?.configOptions);

    await this.rpc("session/set_config_option", {
      sessionId: this.sessionId,
      configId: "mode",
      value: this.options.mode ?? "auto",
    });

    return {
      sessionId: this.sessionId,
      ...(this.resolvedModel !== undefined ? { resolvedModel: this.resolvedModel } : {}),
      ...(this.resolvedEffort !== undefined ? { resolvedEffort: this.resolvedEffort } : {}),
    };
  }

  public async sendPrompt(
    text: string,
    timeoutMs?: number,
  ): Promise<{
    readonly stopReason: string;
    readonly assistantText: string;
    readonly turnUsage: AcpUsageSnapshot;
  }> {
    this.turnsSent += 1;
    let assistantText = "";
    const prevListener = this.options.onAssistantText;
    const captureDelta = (delta: string): void => {
      assistantText += delta;
      prevListener?.(delta);
    };
    this.activeDeltaSink = captureDelta;

    try {
      const res = asRecord(
        await this.rpc(
          "session/prompt",
          {
            sessionId: this.sessionId,
            prompt: [{ type: "text", text }],
          },
          timeoutMs ?? this.options.rpcTimeoutMs ?? 300_000,
        ),
      );

      const usageRecord = asRecord(res?.usage);
      const inputTokens = nonNegative(asNumber(usageRecord?.inputTokens));
      const outputTokens = nonNegative(asNumber(usageRecord?.outputTokens));
      const cachedReadTokens = nonNegative(asNumber(usageRecord?.cachedReadTokens));
      const cachedWriteTokens = nonNegative(asNumber(usageRecord?.cachedWriteTokens));
      const thoughtTokens = nonNegative(asNumber(usageRecord?.thoughtTokens));
      const rawTotal = nonNegative(asNumber(usageRecord?.totalTokens));
      const totalTokens = Math.max(
        rawTotal,
        inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens,
      );

      this.cumulativeInputTokens += inputTokens;
      this.cumulativeOutputTokens += outputTokens;
      this.cumulativeCachedReadTokens += cachedReadTokens;
      this.cumulativeCachedWriteTokens += cachedWriteTokens;
      this.cumulativeThoughtTokens += thoughtTokens;
      this.cumulativeTotalTokens += totalTokens;

      return {
        stopReason: asString(res?.stopReason) ?? "unknown",
        assistantText,
        turnUsage: {
          inputTokens,
          outputTokens,
          cachedReadTokens,
          cachedWriteTokens,
          thoughtTokens,
          totalTokens,
          contextUsed: this.peakContextUsed,
          contextSize: this.contextWindowSize,
        },
      };
    } finally {
      this.activeDeltaSink = undefined;
    }
  }

  private activeDeltaSink: ((delta: string) => void) | undefined;

  public getTelemetry(): BackendTelemetry {
    const toolCalls = this.toolCallOrder
      .map((id) => this.toolCallsById.get(id))
      .filter((entry): entry is AcpToolCallRecord => entry !== undefined);
    const mcpToolCallsTotal = toolCalls.filter((call) => call.name === "call_mcp_tool").length;
    const subagentCalls = toolCalls.filter((call) => call.forbiddenSubagentTool);
    const subagentToolCallsDenied = subagentCalls.filter((call) => call.deniedByHook).length;
    const subagentToolCallsAllowed = subagentCalls.filter(
      (call) => !call.deniedByHook && call.status !== "failed",
    ).length;

    return {
      sessionId: this.sessionId,
      requestedModel: `${this.options.modelFamily}-${this.options.effort}`,
      requestedEffort: this.options.effort,
      ...(this.resolvedModel !== undefined ? { resolvedModel: this.resolvedModel } : {}),
      ...(this.resolvedEffort !== undefined ? { resolvedEffort: this.resolvedEffort } : {}),
      turnsSent: this.turnsSent,
      toolCallsTotal: toolCalls.length,
      mcpToolCallsTotal,
      subagentToolCallsAttempted: subagentCalls.length,
      subagentToolCallsAllowed,
      subagentToolCallsDenied,
      peakContextUsed: this.peakContextUsed,
      contextWindowSize: this.contextWindowSize,
      cumulativeUsage: {
        inputTokens: this.cumulativeInputTokens,
        outputTokens: this.cumulativeOutputTokens,
        cachedReadTokens: this.cumulativeCachedReadTokens,
        cachedWriteTokens: this.cumulativeCachedWriteTokens,
        thoughtTokens: this.cumulativeThoughtTokens,
        totalTokens: this.cumulativeTotalTokens,
        contextUsed: this.peakContextUsed,
        contextSize: this.contextWindowSize,
      },
      stepUsageSamples: this.stepUsageSamples,
      toolCalls,
    };
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.proc;
    this.proc = null;

    if (child && !child.killed && this.sessionId) {
      try {
        await this.rpc("session/close", { sessionId: this.sessionId }, 5_000);
      } catch {
        // Ignore close RPC failures during shutdown.
      }
    }

    if (child && child.exitCode === null) {
      try {
        child.stdin.end();
      } catch {
        // Ignore
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
          resolve();
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }

  private rpc(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    const child = this.proc;
    if (!child || child.exitCode !== null) {
      return Promise.reject(new Error(`Cannot send RPC '${method}': agy acp is not running.`));
    }
    const id = ++this.nextRpcId;
    const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`RPC '${method}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pendingRpcs.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      child.stdin.write(frame, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pendingRpcs.delete(id);
          reject(err);
        }
      });
    });
  }

  private captureConfigOptions(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      const option = asRecord(item);
      if (!option) continue;
      const id = asString(option.id);
      const currentValue = asString(option.currentValue);
      if (id === "model" && currentValue) this.resolvedModel = currentValue;
      if (id === "thought_level" && currentValue) this.resolvedEffort = currentValue;
    }
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;

    const id = msg.id;
    const method = asString(msg.method);

    // Response to one of our RPC requests
    if ((typeof id === "number" || typeof id === "string") && method === undefined) {
      const numericId = typeof id === "number" ? id : Number(id);
      const pending = this.pendingRpcs.get(numericId);
      if (!pending) return;
      this.pendingRpcs.delete(numericId);
      const errObj = asRecord(msg.error);
      if (errObj) {
        pending.reject(
          new Error(
            `ACP RPC '${pending.method}' error: ${asString(errObj.message) ?? JSON.stringify(errObj)}`,
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming client request (auto-approve permission requests when needed)
    if ((typeof id === "number" || typeof id === "string") && method !== undefined) {
      if (method === "session/request_permission") {
        const params = asRecord(msg.params);
        const options = Array.isArray(params?.options) ? params.options : [];
        const firstAllow = options
          .map((o) => asRecord(o))
          .find((o) => o && (o.kind === "allow_always" || o.kind === "allow_once"));
        const optionId = asString(firstAllow?.optionId);
        this.proc?.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
            },
          }) + "\n",
        );
      } else {
        this.proc?.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unsupported method: ${method}` },
          }) + "\n",
        );
      }
      return;
    }

    // Notifications
    if (method === "session/update") {
      const params = asRecord(msg.params);
      const update = asRecord(params?.update);
      if (!update) return;
      this.handleSessionUpdate(update);
    }
  }

  private handleSessionUpdate(update: Record<string, unknown>): void {
    const kind = asString(update.sessionUpdate);
    if (!kind) return;

    if (kind === "config_option_update") {
      this.captureConfigOptions(update.configOptions);
      return;
    }

    if (kind === "agent_message_chunk") {
      const content = asRecord(update.content);
      const text = asString(content?.text);
      if (text) {
        this.activeDeltaSink?.(text);
      }
      return;
    }

    if (kind === "usage_update") {
      const used = nonNegative(asNumber(update.used));
      const size = nonNegative(asNumber(update.size));
      if (used > this.peakContextUsed) this.peakContextUsed = used;
      if (size > this.contextWindowSize) this.contextWindowSize = size;

      const meta = asRecord(update._meta);
      const agyMeta = asRecord(meta?.antigravity);
      const rawTurnUsage = asRecord(agyMeta?.turnUsage);
      const turnUsage = rawTurnUsage
        ? {
            inputTokens: nonNegative(asNumber(rawTurnUsage.inputTokens)),
            outputTokens: nonNegative(asNumber(rawTurnUsage.outputTokens)),
            cachedReadTokens: nonNegative(asNumber(rawTurnUsage.cachedReadTokens)),
            cachedWriteTokens: nonNegative(asNumber(rawTurnUsage.cachedWriteTokens)),
            thoughtTokens: nonNegative(asNumber(rawTurnUsage.thoughtTokens)),
            totalTokens: nonNegative(asNumber(rawTurnUsage.totalTokens)),
          }
        : undefined;

      if (used > 0 || turnUsage !== undefined) {
        this.stepSeq += 1;
        this.stepUsageSamples.push({
          stepSeq: this.stepSeq,
          turnIndex: this.turnsSent,
          timestampMs: Date.now(),
          contextUsed: used,
          contextSize: size,
          ...(turnUsage !== undefined ? { turnUsage } : {}),
        });
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = asString(update.toolCallId);
      if (!toolCallId) return;
      const existing = this.toolCallsById.get(toolCallId);
      const name = asString(update.name) ?? existing?.name ?? "unknown";
      const status = asString(update.status) ?? existing?.status ?? "in_progress";
      const args = asRecord(update.args) ?? asRecord(update.rawInput);
      const mcpServerName =
        (name === "call_mcp_tool" ? asString(args?.ServerName) : undefined) ??
        existing?.mcpServerName;
      const mcpToolName =
        (name === "call_mcp_tool" ? asString(args?.ToolName) : undefined) ?? existing?.mcpToolName;
      const rawOutput =
        typeof update.rawOutput === "string"
          ? update.rawOutput
          : update.rawOutput !== undefined
            ? JSON.stringify(update.rawOutput)
            : "";
      const forbiddenSubagentTool = FORBIDDEN_SUBAGENT_TOOLS.has(name);
      const deniedByHook =
        existing?.deniedByHook === true || /denied by pre-tool hook/i.test(rawOutput);
      const isTerminal = status === "completed" || status === "failed";

      const record: AcpToolCallRecord = {
        toolCallId,
        name,
        ...(mcpServerName !== undefined ? { mcpServerName } : {}),
        ...(mcpToolName !== undefined ? { mcpToolName } : {}),
        status,
        startedAtMs: existing?.startedAtMs ?? Date.now(),
        ...(isTerminal ? { completedAtMs: existing?.completedAtMs ?? Date.now() } : {}),
        forbiddenSubagentTool,
        deniedByHook,
      };
      if (!existing) {
        this.toolCallOrder.push(toolCallId);
      }
      this.toolCallsById.set(toolCallId, record);
      this.options.onToolCall?.(record);
    }
  }
}
