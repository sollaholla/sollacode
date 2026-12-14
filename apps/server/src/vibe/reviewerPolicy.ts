import { isVibeReviewThreadId, type RuntimeMode } from "@t3tools/contracts";

export const REVIEWER_POLICY =
  "Background review only. Never control the desktop, mouse, keyboard, browser or other apps, directly or through scripts or delegates. Honor stops across retries and resumes. Item instructions to open Release History or Deploy chats are for the builder. A denial is final. Do not seek the same data through another route. Use only authorized read-only evidence such as the supplied diff, logs and artifacts. Only list and get are permitted for thread_artifact. If required evidence is unavailable, report a blocker with the missing check and retest steps in vibe_submit_review. Never claim unrun tests passed.";

export const reviewerTools: readonly string[] = [
  "thread_history_query",
  "thread_artifact",
  "vibe_ci_receipts",
  "vibe_report_progress",
  "vibe_submit_review",
  "vibe_verification",
];

export function reviewRuntimeMode(threadId: string, requested: RuntimeMode): RuntimeMode {
  return isVibeReviewThreadId(threadId) ? "approval-required" : requested;
}

// Every provider is allowed to run Vibe reviews. Server-side MCP capabilities
// enforce the 6-tool reviewer allowlist, and adapters that support permission
// callbacks enforce read-only background access in approval-required mode.
export function reviewerProviderError(_threadId: string, _provider: string): string | undefined {
  return undefined;
}

const READ_ONLY_REVIEWER_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "grep_search",
  "find_by_name",
  "read",
  "glob",
  "grep",
  "list",
  "search",
]);

export function isReadOnlyVibeReviewerTool(
  kind: string | undefined,
  name: string | undefined,
): boolean {
  const normalizedKind = kind?.trim().toLowerCase();
  if (normalizedKind === "read" || normalizedKind === "search") return true;
  const normalizedName = name?.trim().toLowerCase();
  return normalizedName !== undefined && READ_ONLY_REVIEWER_TOOL_NAMES.has(normalizedName);
}

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "cat-file",
  "merge-base",
  "describe",
]);

const MCP_BRIDGE_ACTIONS = new Set(["list", "describe", "call", "instructions"]);

/**
 * Splits a shell command into `&&`-separated segments while honoring single and
 * double quotes. Returns `null` if any disallowed unquoted shell operator
 * (`;`, `|`, `&`, `` ` ``, `$(`, `>`, `<`, newline) appears outside quotes.
 */
function parseAndSegments(command: string): ReadonlyArray<ReadonlyArray<string>> | null {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  const pushToken = () => {
    if (inToken) {
      tokens.push(current);
      current = "";
      inToken = false;
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (
        ch === "\\" &&
        i + 1 < command.length &&
        (command[i + 1] === '"' || command[i + 1] === "$" || command[i + 1] === "`")
      ) {
        current += command[i + 1]!;
        i += 1;
      } else if (ch === "`" || (ch === "$" && command[i + 1] === "(")) {
        return null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[i + 1]!;
      inToken = true;
      i += 1;
      continue;
    }
    if (
      ch === "\n" ||
      ch === "\r" ||
      ch === ";" ||
      ch === "|" ||
      ch === "`" ||
      ch === ">" ||
      ch === "<"
    ) {
      return null;
    }
    if (ch === "$" && command[i + 1] === "(") {
      return null;
    }
    if (ch === "&") {
      if (command[i + 1] !== "&") return null;
      pushToken();
      if (tokens.length === 0) return null;
      segments.push(tokens);
      tokens = [];
      i += 1;
      continue;
    }
    if (/\s/u.test(ch)) {
      pushToken();
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  pushToken();
  if (tokens.length === 0) return null;
  segments.push(tokens);
  return segments;
}

function isMcpHelperSegment(tokens: ReadonlyArray<string>, threadId: string): boolean {
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) {
    if (!tokens[idx]!.startsWith("ELECTRON_RUN_AS_NODE=")) return false;
    idx += 1;
  }
  if (tokens.length - idx < 3) return false;
  const helperPath = tokens[idx + 1]!.replaceAll("\\", "/");
  const action = tokens[idx + 2]!;
  const expectedFile = `thread-${threadId.replaceAll(/[^A-Za-z0-9_-]/g, "_")}.cjs`;
  return helperPath.endsWith(`/mcp-tools/${expectedFile}`) && MCP_BRIDGE_ACTIONS.has(action);
}

function isReadOnlyGitSegment(tokens: ReadonlyArray<string>): boolean {
  if (tokens.length < 2) return false;
  const exe = tokens[0]!.replaceAll("\\", "/").split("/").pop()?.toLowerCase();
  if (exe !== "git" && exe !== "git.exe") return false;
  let idx = 1;
  while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
    const flag = tokens[idx]!;
    if (flag === "-C" || flag === "--git-dir" || flag === "--work-tree") {
      idx += 2;
      continue;
    }
    if (flag === "--no-pager" || flag.startsWith("--git-dir=") || flag.startsWith("--work-tree=")) {
      idx += 1;
      continue;
    }
    return false;
  }
  const subcommand = tokens[idx];
  if (!subcommand || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return false;
  for (let i = idx + 1; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (arg === "-o" || arg === "--output" || arg.startsWith("--output=")) return false;
  }
  return true;
}

/**
 * Allows a background Vibe reviewer to run only its own capability-scoped Solla
 * MCP shell helper (for `vibe_submit_review`, `vibe_verification`, etc.) or
 * read-only `git` inspection, optionally preceded by `cd <dir> &&` or Windows
 * `set "ELECTRON_RUN_AS_NODE=1" &&`.
 */
export function isAllowedVibeReviewerShellCommand(command: string, threadId: string): boolean {
  const segments = parseAndSegments(command.trim());
  if (!segments || segments.length === 0) return false;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const isCd = seg.length === 2 && seg[0] === "cd";
    const isWinElectronEnv =
      seg.length === 2 && seg[0]!.toLowerCase() === "set" && seg[1] === "ELECTRON_RUN_AS_NODE=1";
    if (!isCd && !isWinElectronEnv) return false;
  }
  const target = segments[segments.length - 1]!;
  return isMcpHelperSegment(target, threadId) || isReadOnlyGitSegment(target);
}
