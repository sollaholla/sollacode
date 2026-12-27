// @effect-diagnostics nodeBuiltinImport:off - This session-scoped helper runs in providers' shell tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { isVibeReviewThreadId, type ThreadId } from "@t3tools/contracts";
import type { McpProviderSessionConfig } from "./McpProviderSession.ts";
import {
  MAX_TOOL_CALL_TIMEOUT_MS,
  SHELL_BRIDGE_REQUEST_TIMEOUT_MS,
  toolCallLimitHeaders,
} from "./toolWaits.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

export interface McpShellBridgeOptions {
  readonly execPath?: string;
  readonly isElectron?: boolean;
  readonly windowsConsoleNodePath?: string | null;
  /** How long the provider's shell tool lets one command run, when it ends it for good. */
  readonly shellCommandLimitMs?: number | undefined;
}

let cachedWindowsConsoleNodePath: string | null | undefined;

async function isSupportedConsoleNode(executable: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(executable, ["-p", "process.versions.node"], {
      timeout: 5_000,
      windowsHide: true,
    });
    const major = Number.parseInt(stdout.trim().split(".")[0] ?? "", 10);
    return Number.isFinite(major) && major >= 18;
  } catch {
    return false;
  }
}

/**
 * On Windows desktop, Electron's `Solla Code.exe` is a GUI-subsystem PE binary:
 * PowerShell does not attach console stdout or wait for it unless piped, so
 * shell-invoked MCP helper commands return empty output. Prefer a system
 * console-subsystem `node.exe` when available, resolving only absolute paths
 * (never relative CWD entries).
 */
export async function resolveWindowsConsoleNodePath(
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (filePath: string) => boolean = NodeFS.existsSync,
  checkSupported: (executable: string) => Promise<boolean> = isSupportedConsoleNode,
): Promise<string | null> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (candidate: string | undefined) => {
    if (!candidate) return;
    const key = candidate.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  for (const root of [env.ProgramW6432, env.ProgramFiles, "C:\\Program Files"]) {
    if (root && NodePath.win32.isAbsolute(root)) {
      addCandidate(NodePath.win32.join(root, "nodejs", "node.exe"));
    }
  }
  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const rawDir of pathEnv.split(";")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/u, "$1");
    if (!dir || !NodePath.win32.isAbsolute(dir)) continue;
    addCandidate(NodePath.win32.join(dir, "node.exe"));
  }

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (await checkSupported(candidate)) return candidate;
  }
  return null;
}

async function getWindowsConsoleNodePath(options?: McpShellBridgeOptions): Promise<string | null> {
  if (options?.windowsConsoleNodePath !== undefined) {
    return options.windowsConsoleNodePath;
  }
  if (cachedWindowsConsoleNodePath !== undefined) {
    return cachedWindowsConsoleNodePath;
  }
  cachedWindowsConsoleNodePath = await resolveWindowsConsoleNodePath();
  return cachedWindowsConsoleNodePath;
}

/** A standard MCP client for runtimes whose native transport is missing or broken. */
export async function createMcpShellBridge(
  config: McpProviderSessionConfig,
  stateDir: string,
  platform: NodeJS.Platform,
  options?: McpShellBridgeOptions,
): Promise<string> {
  const directory = NodePath.join(stateDir, "mcp-tools");
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = mcpShellBridgePath(config, stateDir);
  const source = `const endpoint = ${JSON.stringify(config.endpoint)};
const headers = ${JSON.stringify({
    Authorization: config.authorizationHeader,
    ...toolCallLimitHeaders({
      limitMs: options?.shellCommandLimitMs,
      usualMs: SHELL_BRIDGE_REQUEST_TIMEOUT_MS,
    }),
  })};
let sessionId;
let counter = 0;
async function request(method, params, notification = false) {
 const response = await fetch(endpoint, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sessionId ? {'Mcp-Session-Id':sessionId} : {}) }, body: JSON.stringify({jsonrpc:'2.0', ...(notification ? {} : {id:++counter}), method, params}), signal: AbortSignal.timeout(method === 'tools/call' ? ${MAX_TOOL_CALL_TIMEOUT_MS} : ${SHELL_BRIDGE_REQUEST_TIMEOUT_MS}) });
 if (!response.ok) throw new Error('Host MCP request failed (HTTP '+response.status+'). Ask Solla to refresh this session if the credential expired.');
 sessionId = response.headers.get('mcp-session-id') || sessionId;
 if (notification || response.status === 202) return;
 const text = await response.text();
 const frames = response.headers.get('content-type')?.includes('text/event-stream') ? text.split(/\\r?\\n/).filter(line=>line.startsWith('data:')).map(line=>JSON.parse(line.slice(5).trim())) : [JSON.parse(text)];
 const reply = frames.find(frame=>frame.id === counter);
 if (!reply) throw new Error('Host MCP did not return a matching response.');
 if (reply.error) throw new Error(reply.error.message || 'Host MCP tool failed');
 return reply.result;
}
function parseCallArguments(action, name, json) {
 const raw = action === 'call-base64' ? Buffer.from(json || '', 'base64').toString('utf8') : (json || '{}');
 try { return JSON.parse(raw); }
 catch (error) { throw new Error('Invalid JSON arguments for ' + name + ' (' + error.message + '). On Windows PowerShell 5.1, escape double quotes inside single quotes (e.g. \\'{\\\\"action\\\\":\\\\"list\\\\"}\\') or pass UTF-8 base64 with: call-base64 ' + name + ' <base64-json>.'); }
}
(async () => {
 const initialized = await request('initialize', { protocolVersion:'2025-03-26', capabilities:{}, clientInfo:{name:'solla-provider-tools',version:'1'} });
 await request('notifications/initialized', {}, true);
 const [action, name, json] = process.argv.slice(2);
 if (action === 'instructions') {
   console.log(initialized?.instructions || '');
 } else if (action === 'call' || action === 'call-base64') {
   if (!name) throw new Error('Usage: call tool_name JSON_arguments');
   console.log(JSON.stringify(await request('tools/call', {name, arguments:parseCallArguments(action, name, json)})));
 } else {
   let tools = [], cursor;
   do { const page = await request('tools/list', cursor ? {cursor} : {}); tools.push(...page.tools); cursor = page.nextCursor; } while(cursor);
   if (action === 'describe') { const tool = tools.find(tool=>tool.name === name); if(!tool) throw new Error('Unknown tool '+name); console.log(JSON.stringify(tool)); }
   else console.log(JSON.stringify(tools.map(tool=>({name:tool.name, description:tool.description?.slice(0,500)}))));
 }
})().catch(error=>{console.error(error.message);process.exitCode=1;});
`;
  await NodeFSP.writeFile(file, source, { mode: 0o600 });
  const quote = (value: string) =>
    platform === "win32"
      ? `"${value.replaceAll('"', '""')}"`
      : `'${value.replaceAll("'", "'\\''")}'`;
  const execPath = options?.execPath ?? process.execPath;
  const isElectron = options?.isElectron ?? Boolean(process.versions.electron);
  let command: string;
  let windowsSuffix = "";
  let windowsNote = "";
  if (platform === "win32") {
    const consoleNode = isElectron ? await getWindowsConsoleNodePath(options) : execPath;
    if (consoleNode) {
      command = `& ${quote(consoleNode)} ${quote(file)}`;
    } else {
      // Fallback when no console node.exe is installed: piping to Out-String
      // forces PowerShell to attach stdout and wait for GUI-subsystem Electron.
      command = `$env:ELECTRON_RUN_AS_NODE='1'; & ${quote(execPath)} ${quote(file)}`;
      windowsSuffix = " | Out-String";
    }
    windowsNote =
      ' In PowerShell 5.1, escape double quotes inside single quotes (e.g. \'{\\"action\\":\\"list\\"}\') or use `call-base64 <tool> <base64-utf8-json>` for complex JSON payloads (omit the leading `&` if running under cmd.exe).';
  } else {
    command = `ELECTRON_RUN_AS_NODE=1 ${quote(execPath)} ${quote(file)}`;
  }
  const verifyCallArg =
    platform === "win32" ? `'{\\"action\\":\\"list\\"}'` : `'{"action":"list"}'`;
  if (isVibeReviewThreadId(config.threadId)) {
    return `[Solla host tools]
You have access to this review thread's MCP tools, including review tools (vibe_submit_review, vibe_verification, vibe_report_progress, vibe_ci_receipts), read-only vibe_board inspection, artifacts (thread_artifact list/get), persisted history, workspace consultation, collaboration, terminal and preview tools. Prefer the native t3-code tools when present. If your provider does not expose them natively, use your shell tool to run this session-scoped MCP client:
${command} list${windowsSuffix}
${command} describe vibe_submit_review${windowsSuffix}
${command} call vibe_verification ${verifyCallArg}${windowsSuffix}
For other tools, describe the tool first, then call it with one JSON object argument (run \`instructions\` for Solla's full tool rules).${windowsNote} The client uses your existing thread credential; do not read, copy or print the helper's source.
[/Solla host tools]`;
  }
  return `[Solla host tools]
You have access to this thread's MCP tools, including artifacts (thread_artifact), persisted history, workspace consultation (messaging other chats and custom agents), collaboration, terminal and preview tools. Prefer the native t3-code tools when present. If your provider does not expose them natively, use your shell tool to run this session-scoped MCP client:
${command} list${windowsSuffix}
${command} describe thread_history_query${windowsSuffix}
${command} call thread_history_query '{}'${windowsSuffix}
For other tools, describe the tool first, then call it with one JSON object argument (run \`instructions\` for Solla's full tool rules).${windowsNote} The client uses your existing thread credential; do not read, copy or print the helper's source. Do not claim history or host tools are unavailable without trying this client. Tool permissions and approvals still apply.
[/Solla host tools]`;
}

/**
 * The short form of `createMcpShellBridge`'s text for an agent that already holds the full
 * one from any chat: this chat's own command and how to use it. `rules` is the full text
 * without the command, so equal rules mean the short form will do.
 */
export function briefMcpShellBridgeInstructions(
  full: string,
): { readonly rules: string; readonly text: string } | undefined {
  const [open, , listLine] = full.split("\n", 3);
  const [, command, suffix = ""] = /^(.+) list( \| Out-String)?$/u.exec(listLine ?? "") ?? [];
  if (open !== "[Solla host tools]" || !command) return undefined;
  return {
    rules: full.replaceAll(command, "<client>"),
    text: `[Solla host tools]
This chat's own MCP client, under the rules already given for it in this conversation (if you no longer have them, run \`instructions\`). Without native t3-code tools, run it in your shell with \`list\`, \`describe <tool>\` (before a tool's first call) or \`call <tool> '<json>'\`:
${command} list${suffix}
[/Solla host tools]`,
  };
}

/**
 * One path per thread, rewritten with each session's credential, so the
 * instructions a provider already holds keep working after its session is
 * replaced and repeat as identical text.
 */
export function mcpShellBridgePathForThread(threadId: ThreadId, stateDir: string): string {
  return NodePath.join(
    stateDir,
    "mcp-tools",
    `thread-${threadId.replaceAll(/[^A-Za-z0-9_-]/g, "_")}.cjs`,
  );
}

export function mcpShellBridgePath(config: McpProviderSessionConfig, stateDir: string): string {
  return mcpShellBridgePathForThread(config.threadId, stateDir);
}

export async function removeMcpShellBridgeForThread(
  threadId: ThreadId,
  stateDir: string,
): Promise<void> {
  await NodeFSP.rm(mcpShellBridgePathForThread(threadId, stateDir), { force: true });
}

export async function removeMcpShellBridge(
  config: McpProviderSessionConfig,
  stateDir: string,
): Promise<void> {
  await removeMcpShellBridgeForThread(config.threadId, stateDir);
}
