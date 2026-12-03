/**
 * Pure background-task, subagent, and reactive-wakeup helpers for Antigravity (`agy acp`).
 *
 * Antigravity launches four kinds of asynchronous work:
 * - Background shell commands (`run_command` with `IsDaemon: true` or outliving `WaitMsBeforeAsync`) -> `local_bash`
 * - Scheduled one-shot timers and crons (`schedule`) -> `local_monitor`
 * - Background workflows (`run_workflow`) -> `local_agent`
 * - Subagents (`invoke_subagent`) -> `local_agent`
 *
 * `agy acp` reports `tool_call` / `tool_call_update` over JSON-RPC (including after
 * `session/prompt` finishes) and persists structured step records in
 * `<home>/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`.
 * This module parses those records without throwing and matches child command process
 * groups for targeted `stopTask` termination on POSIX hosts.
 *
 * @module provider/antigravityBackgroundTasks
 */

export type AntigravityBackgroundTaskKind = "command" | "schedule" | "workflow" | "subagent";

export type AntigravityBackgroundTaskType = "local_bash" | "local_monitor" | "local_agent";

export function antigravityTaskTypeForKind(
  kind: AntigravityBackgroundTaskKind,
): AntigravityBackgroundTaskType {
  switch (kind) {
    case "command":
      return "local_bash";
    case "schedule":
      return "local_monitor";
    case "workflow":
    case "subagent":
      return "local_agent";
  }
}

export const antigravityToolTaskId = (toolCallId: string): string => `agy-task:${toolCallId}`;
export const antigravityNativeTaskId = (nativeTaskId: string): string => `agy-task:${nativeTaskId}`;
export const antigravitySubagentTaskId = (conversationId: string): string =>
  `agy-subagent:${conversationId}`;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function truncateTitle(text: string, maxChars = 120): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Human-readable title for a backgrounded AGY tool call. */
export function describeAntigravityBackgroundTool(input: {
  readonly name: string | undefined;
  readonly args: unknown;
  readonly fallbackTitle?: string | undefined;
}): {
  readonly kind: AntigravityBackgroundTaskKind | null;
  readonly description: string;
  readonly immediate: boolean;
  readonly commandLine?: string;
} {
  const args = asRecord(input.args);
  switch (input.name) {
    case "run_command": {
      const commandLine = asTrimmedString(args?.CommandLine);
      const summary = asTrimmedString(args?.toolSummary);
      const isDaemon = args?.IsDaemon === true;
      return {
        kind: "command",
        description: truncateTitle(
          summary ?? commandLine ?? input.fallbackTitle ?? "Background command",
        ),
        immediate: isDaemon,
        ...(commandLine !== undefined ? { commandLine } : {}),
      };
    }
    case "schedule": {
      const prompt = asTrimmedString(args?.Prompt);
      const durationSeconds = asFiniteNumber(args?.DurationSeconds);
      const cron = asTrimmedString(args?.CronExpression);
      const prefix =
        durationSeconds !== undefined
          ? `Timer (${durationSeconds}s)`
          : cron !== undefined
            ? `Schedule (${cron})`
            : "Scheduled task";
      return {
        kind: "schedule",
        description: truncateTitle(prompt ? `${prefix}: ${prompt}` : prefix),
        immediate: true,
      };
    }
    case "run_workflow": {
      const desc = asTrimmedString(args?.Description) ?? asTrimmedString(args?.ScriptPath);
      return {
        kind: "workflow",
        description: truncateTitle(desc ?? input.fallbackTitle ?? "Background workflow"),
        immediate: false,
      };
    }
    case "invoke_subagent": {
      const role = asTrimmedString(args?.Role);
      const typeName = asTrimmedString(args?.TypeName);
      const desc =
        role && typeName && !role.toLowerCase().includes(typeName.toLowerCase())
          ? `${role} (${typeName})`
          : (role ?? typeName ?? "Sub-agent");
      return {
        kind: "subagent",
        description: truncateTitle(desc),
        immediate: false,
      };
    }
    default:
      return {
        kind: null,
        description: truncateTitle(input.fallbackTitle ?? input.name ?? "Background task"),
        immediate: false,
      };
  }
}

/** Extracts a subagent conversationId from an `invoke_subagent` output string. */
export function extractSubagentConversationId(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = /"conversationId"\s*:\s*"([A-Za-z0-9][A-Za-z0-9_-]{0,63})"/.exec(text);
  return match?.[1];
}

export interface AntigravityTranscriptStepUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
}

export type AntigravityParentTranscriptEvent =
  | {
      readonly kind: "task_backgrounded";
      readonly nativeTaskId: string;
      readonly stepIndex: number | null;
      readonly description: string | undefined;
      readonly createdAt: string | null;
    }
  | {
      readonly kind: "task_progress";
      readonly nativeTaskId: string;
      readonly stepIndex: number | null;
      readonly summary: string | undefined;
      readonly fullOutput?: string | undefined;
      readonly createdAt: string | null;
    }
  | {
      readonly kind: "task_finished";
      readonly nativeTaskId: string;
      readonly stepIndex: number | null;
      readonly failed: boolean;
      readonly summary: string | undefined;
      readonly fullOutput?: string | undefined;
      readonly createdAt: string | null;
    }
  | {
      readonly kind: "subagent_created";
      readonly conversationId: string;
      readonly stepIndex: number | null;
      readonly createdAt: string | null;
    }
  | {
      readonly kind: "subagent_message";
      readonly conversationId: string;
      readonly stepIndex: number | null;
      readonly summary: string | undefined;
      readonly fullOutput?: string | undefined;
      readonly createdAt: string | null;
    }
  | {
      readonly kind: "system_message";
      readonly stepIndex: number | null;
      readonly createdAt: string | null;
    }
  | {
      readonly kind: "planner_response";
      readonly stepIndex: number | null;
      readonly hasToolCalls: boolean;
      readonly hasContent: boolean;
      readonly usage: AntigravityTranscriptStepUsage | null;
      readonly createdAt: string | null;
    }
  | {
      readonly kind: "tool_result";
      readonly stepIndex: number | null;
      readonly createdAt: string | null;
    };

const BACKGROUND_TASK_ID_PATTERN =
  /^(?:Created At: [^\r\n]*\r?\n(?:Completed At: [^\r\n]*\r?\n)?)?Tool is running as a background task with task id:\s*([A-Za-z0-9_.:/-]+)/;
const TASK_DESCRIPTION_PATTERN = /Task Description:\s*([^\n]+)/;
const TASK_LOG_STEP_PATTERN = /tasks[/\\]task-(\d+)\.log/;
const SYSTEM_MESSAGE_HEADER_PATTERN =
  /\[Message\][^\n]*?\bsender=([^\s]+)[^\n]*?\bcontent=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/;
const TASK_FINISHED_EXIT_CODE_PATTERN = /Command exited with code (-?\d+)\./;
const NATIVE_TASK_SENDER_PATTERN = /^([A-Za-z0-9_-]{1,64})\/task-(\d+)$/;
const SUBAGENT_UUID_SENDER_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns true when an id matches Antigravity's UUID subagent conversation id shape. */
export function isAntigravitySubagentConversationId(id: string): boolean {
  return SUBAGENT_UUID_SENDER_PATTERN.test(id);
}

/** Strips Antigravity system-message wrapper prefixes while preserving the full output body. */
export function cleanAntigravityResultContent(content: string | undefined): string | undefined {
  if (!content) return undefined;
  const cleaned = content
    .replace(/^Task id "[^"]+" finished with result:\s*/i, "")
    .replace(/^The tool's output was truncated[\s\S]*?Command output:\s*/i, "")
    .replace(/^Command exited with code -?\d+\.\s*(?:Command output:\s*)?/i, "")
    .trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function stripInlineMarkdownForPreview(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function summarizeResultContent(content: string): string | undefined {
  const cleaned = cleanAntigravityResultContent(content);
  if (!cleaned) return undefined;
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const last = lines.at(-1) ?? cleaned;
  return truncateTitle(last, 200);
}

/**
 * Produces a concise one-line preview for a subagent reply from its opening
 * summary line (with inline markdown stripped), while callers retain the full
 * markdown body separately.
 */
export function summarizeAntigravitySubagentResult(content: string): string | undefined {
  const cleaned = cleanAntigravityResultContent(content);
  if (!cleaned) return undefined;
  const first =
    cleaned
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !/^(?:```|---+$|\*\*\*+$|===+$)/.test(line)) ?? cleaned;
  const plain = stripInlineMarkdownForPreview(first) || first;
  return truncateTitle(plain, 200);
}

/**
 * Produces a concise outcome summary for a finished Antigravity background task
 * from the tail of its output (where timeout/crash/error lines appear) and
 * prefixes a non-zero exit code when the task failed.
 */
export function summarizeAntigravityBackgroundTaskOutcome(input: {
  readonly status: "completed" | "failed" | "stopped";
  readonly detail: string | undefined;
  readonly exitCode?: number | undefined;
}): string | undefined {
  const exitPrefix =
    input.status === "failed" &&
    typeof input.exitCode === "number" &&
    Number.isFinite(input.exitCode) &&
    input.exitCode !== 0
      ? `Exit ${input.exitCode}`
      : undefined;

  const cleaned = input.detail
    ? input.detail
        .replace(/^Task id "[^"]+" finished with result:\s*/i, "")
        .replace(/^The tool's output was truncated[\s\S]*?Command output:\s*/i, "")
        .replace(/^Command exited with code -?\d+\.\s*(?:Command output:\s*)?/i, "")
        .trim()
    : "";

  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return exitPrefix;
  }

  // Keep the last 2 meaningful lines when the final line is brief (e.g. a
  // PowerShell parameter/stack-hint line below the actual exception message).
  const last = lines.at(-1)!;
  const prev = lines.length >= 2 ? lines.at(-2) : undefined;
  const tail =
    prev && last.length < 90 && prev.length + last.length + 3 <= 185 ? `${prev} · ${last}` : last;
  const formatted = exitPrefix ? `${exitPrefix}: ${tail}` : tail;
  return truncateTitle(formatted, 200);
}

function parseTranscriptStepUsage(
  record: Record<string, unknown>,
): AntigravityTranscriptStepUsage | null {
  const nonNegative = (value: unknown): number => {
    const n = asFiniteNumber(value);
    return n !== undefined && n > 0 ? Math.round(n) : 0;
  };
  const inputTokens = nonNegative(record.input_tokens);
  const outputTokens = nonNegative(record.output_tokens);
  const thinkingTokens = nonNegative(record.thinking_tokens);
  const cacheReadTokens = nonNegative(record.cache_read_tokens);
  const cacheWriteTokens = nonNegative(record.cache_write_tokens);
  const sum = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (sum + thinkingTokens === 0) return null;
  const totalTokens = Math.max(nonNegative(record.total_tokens), sum);
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
  };
}

/** Parses one JSONL line from the parent conversation's `transcript_full.jsonl` for background task events. */
export function parseAntigravityParentTranscriptEvent(
  line: string,
): AntigravityParentTranscriptEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (!record) return null;
  const type = asTrimmedString(record.type);
  const content = typeof record.content === "string" ? record.content : undefined;
  const createdAt = asTrimmedString(record.created_at) ?? null;
  const rawStepIndex = asFiniteNumber(record.step_index);
  const stepIndex =
    rawStepIndex !== undefined && Number.isSafeInteger(rawStepIndex) && rawStepIndex >= 0
      ? rawStepIndex
      : null;

  if (type === "PLANNER_RESPONSE" && record.status === "DONE") {
    const hasToolCalls = Array.isArray(record.tool_calls) && record.tool_calls.length > 0;
    const hasContent = typeof content === "string" && content.trim().length > 0;
    return {
      kind: "planner_response",
      stepIndex,
      hasToolCalls,
      hasContent,
      usage: parseTranscriptStepUsage(record),
      createdAt,
    };
  }

  if (type === "GENERIC") {
    if (content) {
      const bgMatch = BACKGROUND_TASK_ID_PATTERN.exec(content);
      if (bgMatch?.[1]) {
        const nativeTaskId = bgMatch[1];
        const descMatch = TASK_DESCRIPTION_PATTERN.exec(content);
        const logStepMatch = TASK_LOG_STEP_PATTERN.exec(content);
        const senderStepMatch = NATIVE_TASK_SENDER_PATTERN.exec(nativeTaskId);
        const stepNum = Number(logStepMatch?.[1] ?? senderStepMatch?.[2] ?? record.step_index);
        return {
          kind: "task_backgrounded",
          nativeTaskId,
          stepIndex: Number.isSafeInteger(stepNum) && stepNum >= 0 ? stepNum : null,
          description: descMatch?.[1]?.trim() || undefined,
          createdAt,
        };
      }

      if (content.includes("Created the following subagent:")) {
        const conversationId = extractSubagentConversationId(content);
        if (conversationId) {
          return { kind: "subagent_created", conversationId, stepIndex, createdAt };
        }
      }
    }
    const status = asTrimmedString(record.status)?.toUpperCase();
    if (status === "DONE" || status === "ERROR" || status === "FAILED" || status === "CANCELLED") {
      return { kind: "tool_result", stepIndex, createdAt };
    }
    return null;
  }

  if (type === "SYSTEM_MESSAGE") {
    if (content) {
      const msgMatch = SYSTEM_MESSAGE_HEADER_PATTERN.exec(content);
      if (msgMatch?.[1]) {
        const sender = msgMatch[1].trim();
        const body = msgMatch[2]?.trim() ?? "";

        if (NATIVE_TASK_SENDER_PATTERN.test(sender)) {
          const exitMatch = TASK_FINISHED_EXIT_CODE_PATTERN.exec(body);
          const explicitFinish =
            /^Task id "[^"]+" finished\b/i.test(body) ||
            exitMatch !== null ||
            /\bfailed with error\b|\bkilled\b/i.test(body.slice(0, 200));
          const fullOutput = cleanAntigravityResultContent(body);
          if (!explicitFinish) {
            const summary = summarizeResultContent(body);
            return {
              kind: "task_progress",
              nativeTaskId: sender,
              stepIndex,
              summary,
              ...(fullOutput && fullOutput !== summary ? { fullOutput } : {}),
              createdAt,
            };
          }
          const exitCode = exitMatch ? Number(exitMatch[1]) : 0;
          // An explicit exit code from the shell runner is authoritative: stdout
          // mentioning "killed" or "failed with error" must not flip exit 0 to failed.
          const failed = exitMatch
            ? Number.isFinite(exitCode) && exitCode !== 0
            : /\bfailed with error\b|\bkilled\b/i.test(body.slice(0, 200));
          const summary = summarizeAntigravityBackgroundTaskOutcome({
            status: failed ? "failed" : "completed",
            detail: body,
            exitCode: exitMatch ? exitCode : undefined,
          });
          return {
            kind: "task_finished",
            nativeTaskId: sender,
            stepIndex,
            failed,
            summary,
            ...(fullOutput && fullOutput !== summary ? { fullOutput } : {}),
            createdAt,
          };
        }

        if (SUBAGENT_UUID_SENDER_PATTERN.test(sender)) {
          const summary = summarizeAntigravitySubagentResult(body);
          const fullOutput = cleanAntigravityResultContent(body);
          return {
            kind: "subagent_message",
            conversationId: sender,
            stepIndex,
            summary,
            ...(fullOutput && fullOutput !== summary ? { fullOutput } : {}),
            createdAt,
          };
        }
      }
    }
    return { kind: "system_message", stepIndex, createdAt };
  }

  return null;
}

export interface AntigravitySubagentTranscriptDelta {
  readonly stepIndex: number | null;
  readonly toolUsesDelta: number;
  readonly tokensDelta: number;
  readonly lastToolName: string | undefined;
  readonly summary: string | undefined;
  /** Full text of a `send_message` reply or terminal planner response when present. */
  readonly replyOutput?: string | undefined;
  readonly sendMessageRecipients: ReadonlyArray<string>;
  readonly hasBackgroundableToolCall: boolean;
  readonly woken: boolean;
  readonly wokenBySender: string | undefined;
  readonly plannerEnded: boolean;
}

const SUBAGENT_BACKGROUNDABLE_TOOL_NAMES = new Set([
  "run_command",
  "schedule",
  "run_workflow",
  "invoke_subagent",
]);

/** Parses one JSONL line from a subagent's `transcript_full.jsonl` for live progress and token counts. */
export function parseAntigravitySubagentTranscriptLine(
  line: string,
): AntigravitySubagentTranscriptDelta | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const record = asRecord(parsed);
  if (!record) return null;

  const rawStepIndex = asFiniteNumber(record.step_index);
  const stepIndex =
    rawStepIndex !== undefined && Number.isSafeInteger(rawStepIndex) && rawStepIndex >= 0
      ? rawStepIndex
      : null;

  if (record.type === "SYSTEM_MESSAGE") {
    const content = typeof record.content === "string" ? record.content : undefined;
    const msgMatch = content ? SYSTEM_MESSAGE_HEADER_PATTERN.exec(content) : null;
    const wokenBySender = msgMatch?.[1]?.trim() || undefined;
    return {
      stepIndex,
      toolUsesDelta: 0,
      tokensDelta: 0,
      lastToolName: undefined,
      summary: undefined,
      sendMessageRecipients: [],
      hasBackgroundableToolCall: false,
      woken: true,
      wokenBySender,
      plannerEnded: false,
    };
  }

  if (record.type !== "PLANNER_RESPONSE") return null;

  const inputTokens = Math.max(0, Math.round(asFiniteNumber(record.input_tokens) ?? 0));
  const cacheReadTokens = Math.max(0, Math.round(asFiniteNumber(record.cache_read_tokens) ?? 0));
  const outputTokens = Math.max(0, Math.round(asFiniteNumber(record.output_tokens) ?? 0));
  const tokensDelta = inputTokens + cacheReadTokens + outputTokens;

  let toolUsesDelta = 0;
  let lastToolName: string | undefined;
  let summary: string | undefined;
  let replyOutput: string | undefined;
  const sendMessageRecipients: string[] = [];
  let hasBackgroundableToolCall = false;

  if (Array.isArray(record.tool_calls)) {
    for (const entry of record.tool_calls) {
      const call = asRecord(entry);
      const name = asTrimmedString(call?.name);
      if (!name) continue;
      toolUsesDelta += 1;
      lastToolName = name;
      const args = asRecord(call?.args);
      if (name === "send_message") {
        sendMessageRecipients.push(asTrimmedString(args?.Recipient) ?? "");
        const messageBody = asTrimmedString(args?.Message);
        if (messageBody) {
          replyOutput = messageBody;
        }
      } else if (SUBAGENT_BACKGROUNDABLE_TOOL_NAMES.has(name)) {
        hasBackgroundableToolCall = true;
      }
      const detail =
        asTrimmedString(args?.toolSummary) ??
        asTrimmedString(args?.CommandLine) ??
        asTrimmedString(args?.Path) ??
        asTrimmedString(args?.Query) ??
        asTrimmedString(args?.Pattern);
      summary = detail ? truncateTitle(`${name}: ${detail}`, 140) : `Running ${name}`;
    }
  }

  const plannerEnded = record.status === "DONE" && toolUsesDelta === 0;
  const content = asTrimmedString(record.content);
  if (!summary && content) {
    summary = truncateTitle(content, 160);
  }

  if (toolUsesDelta === 0 && tokensDelta === 0 && !lastToolName && !summary && !plannerEnded) {
    return null;
  }

  return {
    stepIndex,
    toolUsesDelta,
    tokensDelta,
    lastToolName,
    summary,
    ...(replyOutput ? { replyOutput } : {}),
    sendMessageRecipients,
    hasBackgroundableToolCall,
    woken: false,
    wokenBySender: undefined,
    plannerEnded,
  };
}

interface PsProcessRow {
  readonly pid: number;
  readonly parentPid: number;
  readonly processGroupId: number;
  readonly command: string;
}

/**
 * Finds the process group id of a specific background shell command spawned
 * under `rootPid` without touching `rootPid`, `protectedPid`, or unrelated
 * background commands.
 */
export function matchDescendantCommandProcessGroup(input: {
  readonly rootPid: number;
  readonly protectedPid: number;
  readonly commandLine: string;
  readonly psOutput: string;
}): number | null {
  const needle = input.commandLine.trim();
  if (!needle) return null;

  const rows: PsProcessRow[] = [];
  for (const line of input.psOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const processGroupId = Number(match[3]);
    const command = match[4]?.trim() ?? "";
    if (
      Number.isSafeInteger(pid) &&
      Number.isSafeInteger(parentPid) &&
      Number.isSafeInteger(processGroupId) &&
      command.length > 0
    ) {
      rows.push({ pid, parentPid, processGroupId, command });
    }
  }

  const descendants = new Set<number>([input.rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!descendants.has(row.parentPid) || descendants.has(row.pid)) continue;
      descendants.add(row.pid);
      changed = true;
    }
  }

  const rootPgid = rows.find((row) => row.pid === input.rootPid)?.processGroupId;
  const protectedPgid = rows.find((row) => row.pid === input.protectedPid)?.processGroupId;

  const matchedPgids = new Set<number>();
  for (const row of rows) {
    if (row.pid === input.rootPid || !descendants.has(row.pid)) continue;
    if (
      row.processGroupId <= 0 ||
      row.processGroupId === input.rootPid ||
      row.processGroupId === rootPgid ||
      row.processGroupId === protectedPgid
    ) {
      continue;
    }
    if (row.command.includes(needle)) {
      matchedPgids.add(row.processGroupId);
    }
  }

  // Only perform a targeted process-group kill when the command maps cleanly
  // to one process group.
  return matchedPgids.size === 1 ? ([...matchedPgids][0] ?? null) : null;
}

/**
 * How often a running background task vouches for the provider while a turn
 * waits on it. Solla restarts a provider whose turn has been silent for
 * 15 minutes. AGY reports a background command only when its log grows, and a
 * quiet one (a Unity batch run, anything piped through `| tail`) can say
 * nothing for longer than that. The restart then killed the command it was
 * waiting for, mid-run.
 */
export const ANTIGRAVITY_BACKGROUND_LIVENESS_INTERVAL_MS = 60_000;

/**
 * A background task stops vouching after this long. A command still running
 * after two hours with a turn waiting on it is more likely a wedged process
 * than real work, and the silence restart is what recovers from that.
 */
export const ANTIGRAVITY_BACKGROUND_LIVENESS_MAX_MS = 2 * 60 * 60_000;

/**
 * The running task to send a liveness heartbeat for now, or null when none is
 * due. Picks the most recently started task, so the newest work is what keeps
 * the provider alive.
 */
export function antigravityLivenessHeartbeatTask<
  T extends {
    readonly status: string;
    readonly startedAtMillis: number;
  },
>(
  tasks: Iterable<T>,
  input: { readonly nowMillis: number; readonly lastHeartbeatAtMillis: number },
): T | null {
  if (input.nowMillis - input.lastHeartbeatAtMillis < ANTIGRAVITY_BACKGROUND_LIVENESS_INTERVAL_MS) {
    return null;
  }
  let newest: T | null = null;
  for (const task of tasks) {
    if (task.status !== "running") continue;
    if (input.nowMillis - task.startedAtMillis > ANTIGRAVITY_BACKGROUND_LIVENESS_MAX_MS) continue;
    if (newest === null || task.startedAtMillis > newest.startedAtMillis) newest = task;
  }
  return newest;
}
