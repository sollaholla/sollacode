/**
 * How Antigravity (`agy`) reports its tools, turned into the fields the work
 * log reads.
 *
 * AGY names tools its own way (`run_command`, `read_file`, `manage_task`),
 * passes arguments under PascalCase keys (`CommandLine`, `Path`) and wraps a
 * command's output in a small report (`Created At`, `Command exited with
 * code 0.`, `Command output:`). Shown as it arrives, a command reads as
 * "Run_command" followed by timestamps. This module is the one place that
 * knows those shapes; the server uses it when it records a tool call, and the
 * clients use it for rows an older build stored raw.
 *
 * Everything here reads provider output, so nothing throws and nothing is
 * trusted: an unrecognised shape comes back unchanged.
 *
 * @module antigravityTools
 */
import type { ToolLifecycleItemType } from "@t3tools/contracts";

import { isRasterImagePath } from "./filePreview.ts";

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

/** Most output kept on a work-log row; matches the adapter's own cap. */
export const ANTIGRAVITY_TOOL_OUTPUT_MAX_CHARS = 16_384;

export interface AntigravityToolOutput {
  /** The tool's own output, with AGY's report lines removed. */
  readonly text: string;
  /** A command's exit code, when the report states one. */
  readonly exitCode: number | null;
  /** AGY kept only the start and end of a long output. */
  readonly truncated: boolean;
}

const TRUNCATION_PREAMBLE =
  /^The tool's output was truncated due to being too long\.[^\r\n]*\r?\n(?:[ \t]*\r?\n)*Here is a preview with the middle of the output truncated:\r?\n/;
const REPORT_TIMESTAMPS = /^Created At: [^\r\n]*\r?\n(?:Completed At: [^\r\n]*(?:\r?\n|$))?/;
const EXIT_REPORT =
  /^Command exited with code (-?\d{1,6})\.(?:(?:\r?\n)+Command output:(?:\r?\n|$))?(?:\r?\n)*/;

/**
 * Split AGY's report from the output it wraps. Idempotent, so a row the
 * server already cleaned reads the same when a client cleans it again.
 */
export function parseAntigravityToolOutput(raw: string): AntigravityToolOutput {
  let rest = raw;
  const preamble = TRUNCATION_PREAMBLE.exec(rest);
  if (preamble) rest = rest.slice(preamble[0].length);
  const timestamps = REPORT_TIMESTAMPS.exec(rest);
  if (timestamps) rest = rest.slice(timestamps[0].length);
  const exit = EXIT_REPORT.exec(rest);
  let exitCode: number | null = null;
  if (exit) {
    exitCode = Number(exit[1]);
    rest = rest.slice(exit[0].length);
  }
  return { text: rest.trimEnd(), exitCode, truncated: preamble !== null };
}

/** The tool AGY calls every connected MCP server through. */
export const ANTIGRAVITY_MCP_TOOL = "call_mcp_tool";

/**
 * The name Solla's server has in one chat's AGY session: `t3-code-` and twelve
 * hex digits. For showing a row only. A name of this shape proves nothing, so
 * approvals compare the exact name that was handed to the process.
 */
const SOLLA_SERVER_NAME = /^t3-code-[0-9a-f]{12}$/;

/**
 * A call to one of Solla's own tools made without a connection. When AGY could
 * not connect to Solla it runs a small helper script from its shell:
 * `… '<userdata>/mcp-tools/thread-<id>.cjs' call <tool> '<json>'`. Left as a
 * command, every such call is a long line of quoted paths; this reads the
 * tool's name and arguments back out so the row can say what was called.
 */
export interface AntigravitySollaToolCall {
  readonly tool: string;
  readonly arguments: unknown;
  /**
   * What the command printed is not the tool's reply alone: the reply went
   * through a pipe or into a file, or a lookup printed in front of it.
   */
  readonly filtered: boolean;
}

const SOLLA_TOOL_HELPER =
  /mcp-tools[/\\]thread-[A-Za-z0-9_:-]{1,128}\.cjs['"]?\s+call\s+([A-Za-z0-9_.:-]{1,128})(?:\s+([\s\S]*))?$/;
// Steps that only set the scene for the call: AGY is told to name the project
// folder, so most calls open with `cd <dir> &&`.
const SETUP_STEP = /^(?:cd|mkdir\s+-p)\s+\S/;
const SOLLA_TOOL_LOOKUP =
  /mcp-tools[/\\]thread-[A-Za-z0-9_:-]{1,128}\.cjs['"]?\s+(?:describe\s+[A-Za-z0-9_.:-]{1,128}|list)$/;
// Folding stderr into the reply, or dropping it, changes nothing about the call.
const STDERR_REDIRECT = /\s+2>(?:&1|\/dev\/null)\s*$/;

interface ShellStep {
  /** The step up to its first pipe or redirect. */
  readonly head: string;
  readonly filtered: boolean;
}

/**
 * The steps of a command line, split at `&&`, `;` and line ends outside
 * quotes. Null for anything this cannot read with confidence: an unclosed
 * quote, `||`, a here-document, a subshell or command substitution.
 */
function shellSteps(commandLine: string): ReadonlyArray<ShellStep> | null {
  const steps: ShellStep[] = [];
  let head = "";
  let filtered = false;
  let quote: "'" | '"' | null = null;
  const endStep = () => {
    const text = head.trim();
    if (text.length > 0) steps.push({ head: text, filtered });
    head = "";
    filtered = false;
  };
  for (let index = 0; index < commandLine.length; index += 1) {
    const char = commandLine[index]!;
    const next = commandLine[index + 1];
    if (quote !== null) {
      // Inside double quotes the shell still runs `$(…)` and backticks.
      if (quote === '"' && (char === "`" || (char === "$" && next === "("))) return null;
      if (!filtered) head += char;
      if (quote === '"' && char === "\\" && next !== undefined) {
        if (!filtered) head += next;
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      if (!filtered) head += char;
      continue;
    }
    if (char === "\\" && next !== undefined) {
      // A line continuation, or an escaped character such as the `\'` in
      // `'it'\''s'`: either way the next character is not syntax.
      index += 1;
      if (!filtered) head += next === "\n" ? " " : char + next;
      continue;
    }
    if (char === "\n" || char === ";") {
      endStep();
      continue;
    }
    if (char === "&" && next === "&") {
      endStep();
      index += 1;
      continue;
    }
    if (char === "|") {
      if (next === "|") return null;
      filtered = true;
      continue;
    }
    if (char === "<" || char === "`" || char === "(" || (char === "$" && next === "(")) return null;
    if (char === ">") {
      // `2>&1` and `2>/dev/null` stay part of the step; any other redirect
      // sends the reply somewhere else.
      const redirect = /^(?:>&1|>\/dev\/null)(?=\s|$)/.exec(commandLine.slice(index));
      if (redirect && head.endsWith("2")) {
        if (!filtered) head += redirect[0];
        index += redirect[0].length - 1;
        continue;
      }
      filtered = true;
      continue;
    }
    if (char === "&") return null;
    if (!filtered) head += char;
  }
  // A stored command line can be cut short mid-argument and end in "…": the
  // call is still readable, its arguments are just incomplete.
  if (quote !== null && !commandLine.endsWith("…")) return null;
  endStep();
  return steps;
}

export function parseAntigravitySollaToolCall(
  commandLine: string,
): AntigravitySollaToolCall | null {
  if (commandLine.length > 32_768 || !commandLine.includes("mcp-tools")) return null;
  const steps = shellSteps(commandLine);
  if (steps === null) return null;
  // Exactly one thing happens besides setting the scene, and it is the call.
  // Two calls, or a call beside another command, is a script and stays one.
  // Looking a tool up before calling it (`describe`, `list`) is part of the
  // same call, though what it prints lands in front of the reply.
  const lookups = steps.filter((step) => !step.filtered && SOLLA_TOOL_LOOKUP.test(step.head));
  const work = steps.filter(
    (step) => step.filtered || !(SETUP_STEP.test(step.head) || SOLLA_TOOL_LOOKUP.test(step.head)),
  );
  if (work.length !== 1) return null;
  const step = work[0]!;
  const match = SOLLA_TOOL_HELPER.exec(step.head.replace(STDERR_REDIRECT, ""));
  if (!match) return null;
  const tool = match[1]!;
  const rawArguments = match[2]?.trim();
  const filtered = step.filtered || lookups.length > 0;
  if (!rawArguments) return { tool, arguments: undefined, filtered };
  const unquoted =
    rawArguments.length >= 2 && rawArguments.startsWith("'") && rawArguments.endsWith("'")
      ? rawArguments.slice(1, -1).replaceAll("'\\''", "'")
      : rawArguments.replace(/^'/, "");
  let parsed: unknown = unquoted;
  try {
    parsed = JSON.parse(unquoted);
  } catch {
    // Arguments that are not JSON are shown as written.
  }
  return { tool, arguments: parsed, filtered };
}

/**
 * The readable result of a Solla tool call. The helper prints the tool's raw
 * reply, `{"content":[{"type":"text","text":"…"}]}`, and the text inside is
 * usually JSON again; this returns that text, indented when it is JSON. A
 * reply AGY cut short no longer parses and comes back as it was.
 */
export function readSollaToolResult(output: string): {
  readonly text: string;
  readonly isError: boolean;
} {
  const parsed = parseJson(output);
  const content = asRecord(parsed)?.content;
  if (!Array.isArray(content)) return { text: output, isError: false };
  const texts: string[] = [];
  for (const block of content) {
    const text = asRecord(block)?.text;
    if (typeof text !== "string") continue;
    texts.push(readableReply(text));
  }
  return {
    text: texts.length > 0 ? texts.join("\n\n") : output,
    isError: asRecord(parsed)?.isError === true,
  };
}

/** A tool's reply text, indented when it is JSON. */
function readableReply(text: string): string {
  const inner = parseJson(text);
  if (typeof inner === "string") return inner;
  return inner !== undefined && inner !== null && typeof inner === "object"
    ? JSON.stringify(inner, null, 2)
    : text;
}

function parseJson(value: string): unknown {
  const trimmed = value.trim();
  const first = trimmed[0];
  if (first !== "{" && first !== "[" && first !== '"') return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

type AntigravityToolKind =
  | { readonly kind: "command" }
  | { readonly kind: "read"; readonly pathKeys: ReadonlyArray<string> }
  | { readonly kind: "change"; readonly title: string }
  | { readonly kind: "search"; readonly title: string; readonly queryKeys: ReadonlyArray<string> }
  | { readonly kind: "task" }
  | { readonly kind: "subagents" }
  | { readonly kind: "mcp" };

const ANTIGRAVITY_TOOLS: Readonly<Record<string, AntigravityToolKind>> = {
  run_command: { kind: "command" },
  read_file: { kind: "read", pathKeys: ["Path", "AbsolutePath"] },
  view_file: { kind: "read", pathKeys: ["AbsolutePath", "Path"] },
  edit_file: { kind: "change", title: "Edit file" },
  write_file: { kind: "change", title: "Write file" },
  grep_search: { kind: "search", title: "Search files", queryKeys: ["Query"] },
  find_by_name: { kind: "search", title: "Find files", queryKeys: ["Pattern"] },
  list_dir: { kind: "search", title: "List folder", queryKeys: ["DirectoryPath"] },
  manage_task: { kind: "task" },
  manage_subagents: { kind: "subagents" },
  [ANTIGRAVITY_MCP_TOOL]: { kind: "mcp" },
};

/** Whether a tool call is one of AGY's, by the name it was recorded under. */
export function isAntigravityToolName(name: unknown): name is string {
  return typeof name === "string" && Object.hasOwn(ANTIGRAVITY_TOOLS, name);
}

function firstString(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  for (const key of keys) {
    const value = asTrimmedString(record?.[key]);
    if (value) return value;
  }
  return undefined;
}

function taskTitle(action: string | undefined): string {
  switch (action?.toLowerCase()) {
    case "status":
      return "Check background task";
    case "kill":
      return "Stop background task";
    case "list":
      return "List background tasks";
    default:
      return "Background task";
  }
}

/** The work-log fields this module sets on a tool payload. */
export interface AntigravityToolFields {
  readonly itemType?: ToolLifecycleItemType;
  readonly title?: string;
  readonly detail?: string;
  readonly status?: "failed";
  readonly data?: Record<string, unknown>;
}

/**
 * Rewrite one AGY tool payload into the shape the work log reads: a command
 * with its command line and clean output, a file read or change with its
 * path, a search with its query, an MCP or Solla tool call by its name.
 * Anything that is not an AGY tool call is returned as it came.
 */
export function normalizeAntigravityToolPayload<T extends { readonly data?: unknown }>(
  payload: T,
): T | (Omit<T, keyof AntigravityToolFields> & AntigravityToolFields) {
  const data = asRecord(payload.data);
  if (!data || !isAntigravityToolName(data.name)) return payload;
  const tool = ANTIGRAVITY_TOOLS[data.name]!;
  const args = asRecord(data.arguments);
  const output =
    typeof data.output === "string" ? parseAntigravityToolOutput(data.output) : undefined;
  const command = tool.kind === "command" ? asTrimmedString(args?.CommandLine) : undefined;
  const sollaTool = command ? parseAntigravitySollaToolCall(command) : null;
  // A row the server already rewrote carries `item`; its result is read once.
  const sollaResult =
    sollaTool && !sollaTool.filtered && output && !output.truncated && data.item === undefined
      ? readSollaToolResult(output.text)
      : undefined;
  const reply =
    sollaResult?.text ??
    (tool.kind === "mcp" && output && !output.truncated
      ? readableReply(output.text)
      : output?.text);
  const text = reply?.slice(0, ANTIGRAVITY_TOOL_OUTPUT_MAX_CHARS);
  const fields = (
    title: string,
    extra: Record<string, unknown>,
    more: Pick<AntigravityToolFields, "itemType" | "status"> = {},
  ): Omit<T, keyof AntigravityToolFields> & AntigravityToolFields => ({
    ...payload,
    ...more,
    title,
    ...(text ? { detail: text } : {}),
    data: {
      ...data,
      ...extra,
      ...(text !== undefined ? { output: text } : {}),
      ...(output?.truncated ? { outputTruncated: true } : {}),
    },
  });

  switch (tool.kind) {
    case "command": {
      const exitCode = output?.exitCode ?? null;
      const failed =
        (exitCode !== null && exitCode !== 0) || sollaResult?.isError
          ? { status: "failed" as const }
          : {};
      if (sollaTool) {
        // The title every provider's Solla tool call carries.
        return fields(
          `t3-code · ${sollaTool.tool}`,
          {
            item: {
              server: "t3-code",
              tool: sollaTool.tool,
              ...(sollaTool.arguments !== undefined ? { arguments: sollaTool.arguments } : {}),
            },
          },
          { itemType: "mcp_tool_call", ...failed },
        );
      }
      return fields(
        "Run command",
        { ...(command ? { command } : {}), ...(exitCode !== null ? { exitCode } : {}) },
        { ...(command ? { itemType: "command_execution" as const } : {}), ...failed },
      );
    }
    case "read": {
      const path = firstString(args, tool.pathKeys);
      // Gemini looks at pictures with the same tool it reads text with. An
      // image read is an image view, as it is for every other provider, so
      // each client shows the picture in the row instead of a path.
      return path && isRasterImagePath(path)
        ? fields("Read image", { kind: "read", path }, { itemType: "image_view" })
        : fields("Read file", { kind: "read", ...(path ? { path } : {}) });
    }
    case "change": {
      const path = firstString(args, ["Path", "AbsolutePath", "TargetFile"]);
      return fields(
        tool.title,
        { kind: "edit", ...(path ? { changes: [{ path }] } : {}) },
        { itemType: "file_change" },
      );
    }
    case "search": {
      const query = firstString(args, tool.queryKeys);
      return fields(tool.title, { kind: "search", ...(query ? { rawInput: { query } } : {}) });
    }
    case "task":
      return fields(taskTitle(asTrimmedString(args?.Action)), {});
    case "subagents":
      return fields("Subagents", {});
    case "mcp": {
      const serverName = asTrimmedString(args?.ServerName);
      const toolName = asTrimmedString(args?.ToolName);
      if (!serverName || !toolName) return fields("MCP tool", {}, { itemType: "mcp_tool_call" });
      const server = SOLLA_SERVER_NAME.test(serverName) ? "t3-code" : serverName;
      return fields(
        `${server} · ${toolName}`,
        {
          item: {
            server,
            tool: toolName,
            ...(args?.Arguments !== undefined ? { arguments: args.Arguments } : {}),
          },
        },
        { itemType: "mcp_tool_call" },
      );
    }
  }
}

/** Longest live tail published for a command that is still running. */
export const ANTIGRAVITY_LIVE_OUTPUT_MAX_CHARS = 2_000;
const LIVE_OUTPUT_MAX_LINES = 14;

// Terminal escape sequences: colours and cursor moves (CSI), and titles or links (OSC).
// eslint-disable-next-line no-control-regex
const TERMINAL_ESCAPES = /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;
// Control characters other than tab, which would be drawn as boxes.
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u0008\u000B-\u001F\u007F]/g;

/**
 * The readable end of a running command's log: the last few lines, with
 * terminal colour codes removed and a progress bar that redraws itself with
 * carriage returns reduced to what it last drew. `bytes` is the tail of the
 * file, so its first line may start mid-line (or mid-character) and is
 * dropped when the read did not begin at the start of the file.
 */
export function antigravityLiveOutputTail(bytes: string, readFromStart: boolean): string {
  const lines = bytes.replace(TERMINAL_ESCAPES, "").split("\n");
  if (!readFromStart) lines.shift();
  const drawn: string[] = [];
  for (const line of lines) {
    const withoutReturn = line.endsWith("\r") ? line.slice(0, -1) : line;
    const lastDraw = withoutReturn.slice(withoutReturn.lastIndexOf("\r") + 1);
    drawn.push(lastDraw.replace(UNPRINTABLE, "").trimEnd());
  }
  while (drawn.length > 0 && drawn.at(-1) === "") drawn.pop();
  const tail = drawn.slice(-LIVE_OUTPUT_MAX_LINES).join("\n");
  return tail.length > ANTIGRAVITY_LIVE_OUTPUT_MAX_CHARS
    ? tail.slice(-ANTIGRAVITY_LIVE_OUTPUT_MAX_CHARS)
    : tail;
}

/** One thought read back from AGY's transcript. */
export interface AntigravityTranscriptThought {
  readonly stepIndex: number;
  readonly text: string;
  /** When the step began, as an ISO time with milliseconds, or null. */
  readonly createdAt: string | null;
}

const TRANSCRIPT_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/;

/**
 * The thinking on one line of AGY's transcript, or null when the line is not
 * a model response that carries any. AGY writes one JSON object per finished
 * step to `brain/<conversation>/.system_generated/logs/transcript_full.jsonl`;
 * a `PLANNER_RESPONSE` holds the model's thinking for that step, which the
 * stream itself never sends (agy 1.5.12).
 */
export function parseAntigravityTranscriptThought(
  line: string,
): AntigravityTranscriptThought | null {
  // Cheap rejection first: most lines are tool results, some very long.
  if (!line.includes('"PLANNER_RESPONSE"') || !line.includes('"thinking"')) return null;
  const record = asRecord(parseJson(line));
  if (!record || record.type !== "PLANNER_RESPONSE") return null;
  const stepIndex = record.step_index;
  const text = asTrimmedString(record.thinking);
  if (typeof stepIndex !== "number" || !Number.isSafeInteger(stepIndex) || stepIndex < 0) {
    return null;
  }
  if (!text) return null;
  const time =
    typeof record.created_at === "string" ? TRANSCRIPT_TIME.exec(record.created_at) : null;
  // The transcript keeps whole seconds. Written out to the millisecond, the
  // thought sorts ahead of everything else that step went on to produce.
  return { stepIndex, text, createdAt: time ? `${time[1]}.000Z` : null };
}
