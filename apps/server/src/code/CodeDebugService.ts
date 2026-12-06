// @effect-diagnostics nodeBuiltinImport:off - Debugger spawns host node/python processes and resolves paths asynchronously.
// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off - CDP WebSocket/HTTP attach and stdio timeout guards live outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { isPathWithinCanonicalRoot } from "@t3tools/shared/fileView";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { scrubServerProcessEnv } from "../process/scrubServerEnv.ts";

import {
  type CodeDebugBreakpointSpec,
  type CodeDebugCallFrame,
  type CodeDebugConsoleEntry,
  type CodeDebugControlInput,
  type CodeDebugDetectConfigsInput,
  type CodeDebugDetectConfigsResult,
  type CodeDebugEvaluateInput,
  type CodeDebugEvaluateResult,
  type CodeDebugGetStateInput,
  type CodeDebugLaunchConfig,
  type CodeDebugRuntimeKind,
  type CodeDebugScope,
  type CodeDebugSessionSnapshot,
  type CodeDebugSessionStatus,
  type CodeDebugSetBreakpointsInput,
  type CodeDebugStartInput,
  CodeIdeError,
} from "@t3tools/contracts";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const MAX_CONSOLE_ENTRIES = 400;
const MAX_ACTIVE_SESSIONS = 4;
const CDP_REQUEST_TIMEOUT_MS = 5_000;

export class CodeDebugService extends Context.Service<
  CodeDebugService,
  {
    readonly detectConfigs: (
      input: CodeDebugDetectConfigsInput,
    ) => Effect.Effect<CodeDebugDetectConfigsResult, CodeIdeError>;
    readonly start: (
      input: CodeDebugStartInput,
    ) => Effect.Effect<CodeDebugSessionSnapshot, CodeIdeError>;
    readonly control: (
      input: CodeDebugControlInput,
    ) => Effect.Effect<CodeDebugSessionSnapshot, CodeIdeError>;
    readonly setBreakpoints: (
      input: CodeDebugSetBreakpointsInput,
    ) => Effect.Effect<{ readonly ok: true }, CodeIdeError>;
    readonly evaluate: (
      input: CodeDebugEvaluateInput,
    ) => Effect.Effect<CodeDebugEvaluateResult, CodeIdeError>;
    readonly getState: (
      input: CodeDebugGetStateInput,
    ) => Effect.Effect<CodeDebugSessionSnapshot, CodeIdeError>;
    readonly waitForState: (input: {
      readonly sessionId: string;
      readonly predicate: (snapshot: CodeDebugSessionSnapshot) => boolean;
      readonly timeoutMs?: number;
    }) => Effect.Effect<CodeDebugSessionSnapshot, CodeIdeError>;
  }
>()("t3/code/CodeDebugService") {}

async function findExecutable(
  names: ReadonlyArray<string>,
  platform: string,
): Promise<string | null> {
  const isWin = platform === "win32";
  const exts = isWin ? [".exe", ".cmd", ""] : [""];
  const dirs = (process.env.PATH ?? "").split(NodePath.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = NodePath.join(dir, `${name}${ext}`);
        try {
          await NodeFSP.access(candidate, NodeFS.constants.X_OK);
          return candidate;
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function safeRealpathAsync(p: string): Promise<string> {
  try {
    return await NodeFSP.realpath(p);
  } catch {
    return NodePath.resolve(p);
  }
}

function toWorkspaceRelativePath(canonicalRoot: string, fileUrlOrPath: string): string | null {
  try {
    const absPath = fileUrlOrPath.startsWith("file://")
      ? NodeURL.fileURLToPath(fileUrlOrPath)
      : fileUrlOrPath;
    const normalizedRoot = NodePath.resolve(canonicalRoot);
    const normalizedAbs = NodePath.resolve(absPath);
    const rel = NodePath.relative(normalizedRoot, normalizedAbs);
    if (!rel || rel.startsWith("..") || NodePath.isAbsolute(rel)) return null;
    return rel.replaceAll("\\", "/");
  } catch {
    return null;
  }
}

interface ActiveDebugSession {
  readonly sessionId: string;
  readonly runtime: CodeDebugRuntimeKind;
  readonly root: string;
  readonly program: string;
  snapshot(): CodeDebugSessionSnapshot;
  waitForState(
    predicate: (snapshot: CodeDebugSessionSnapshot) => boolean,
    timeoutMs?: number,
  ): Promise<CodeDebugSessionSnapshot>;
  control(action: CodeDebugControlInput["action"]): Promise<CodeDebugSessionSnapshot>;
  setBreakpoints(breakpoints: ReadonlyArray<CodeDebugBreakpointSpec>): Promise<void>;
  evaluate(expression: string, callFrameId?: string): Promise<CodeDebugEvaluateResult>;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Node.js / TypeScript V8 Inspector (CDP) Debugger Session
// Uses Node's built-in --inspect-brk=127.0.0.1:0 and native WebSocket client.
// ---------------------------------------------------------------------------

interface CdpRemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  unserializableValue?: string;
  objectId?: string;
}

function formatCdpObject(obj: CdpRemoteObject | undefined): {
  value: string;
  type?: string | undefined;
} {
  if (!obj) return { value: "undefined", type: "undefined" };
  if (obj.unserializableValue) return { value: obj.unserializableValue, type: obj.type };
  if (obj.type === "string") return { value: JSON.stringify(obj.value ?? ""), type: "string" };
  if (obj.type === "undefined") return { value: "undefined", type: "undefined" };
  if (obj.subtype === "null") return { value: "null", type: "null" };
  if (obj.value !== undefined) return { value: String(obj.value), type: obj.type };
  return { value: obj.description ?? `[${obj.type ?? "object"}]`, type: obj.subtype ?? obj.type };
}

const DEBUG_CHILD_SIGKILL_GRACE_MS = 2_000;

export function buildNodeDebugSpawnEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  nodeBin?: string,
): NodeJS.ProcessEnv {
  const scrubbed = scrubServerProcessEnv(baseEnv);
  if (nodeBin === undefined || nodeBin === process.execPath) {
    scrubbed.ELECTRON_RUN_AS_NODE = "1";
  }
  return scrubbed;
}

/**
 * Gracefully stops a debuggee child process with SIGTERM and escalates to
 * SIGKILL via an unref'd timer if the process ignores SIGTERM.
 */
export function terminateDebugChildProcess(
  proc: NodeChildProcess.ChildProcess | null,
  graceMs = DEBUG_CHILD_SIGKILL_GRACE_MS,
): void {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }
  }, graceMs);
  killTimer.unref();
  proc.once("exit", () => clearTimeout(killTimer));
}

class NodeCdpDebugSession implements ActiveDebugSession {
  readonly sessionId: string;
  readonly runtime = "node" as const;
  readonly root: string;
  readonly program: string;

  private proc: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  private ws: WebSocket | null = null;
  private disposed = false;
  private pauseGeneration = 0;
  private status: CodeDebugSessionStatus = "starting";
  private stopReason: string | undefined;
  private errorMessage: string | undefined;
  private callFrames: CodeDebugCallFrame[] = [];
  private scopes: CodeDebugScope[] = [];
  private consoleEntries: CodeDebugConsoleEntry[] = [];
  private nextConsoleId = 1;
  private nextCdpId = 1;
  private readonly cdpPending = new Map<
    number,
    {
      resolve: (result: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly scriptUrls = new Map<string, string>();
  private activeBreakpointIds: string[] = [];
  private currentBreakpoints: ReadonlyArray<CodeDebugBreakpointSpec>;

  constructor(
    sessionId: string,
    root: string,
    program: string,
    absProgram: string,
    args: ReadonlyArray<string>,
    breakpoints: ReadonlyArray<CodeDebugBreakpointSpec>,
    nodeBin: string,
    attachPort?: number,
  ) {
    this.sessionId = sessionId;
    this.root = root;
    this.program = program;
    this.currentBreakpoints = breakpoints;

    if (attachPort !== undefined) {
      this.appendConsole("system", `Attaching to local V8 Inspector on port ${attachPort}…`);
      void this.attachToPort(attachPort);
      return;
    }

    const isTs = /\.(?:ts|mts|cts|tsx)$/i.test(program);
    const nodeArgs = [
      "--inspect-brk=127.0.0.1:0",
      ...(isTs ? ["--experimental-strip-types"] : []),
      "--",
      absProgram,
      ...args,
    ];

    this.appendConsole("system", `Launching ${NodePath.basename(nodeBin)} debugger for ${program}`);
    const proc = NodeChildProcess.spawn(nodeBin, nodeArgs, {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildNodeDebugSpawnEnv(process.env, nodeBin),
    });
    this.proc = proc;

    let inspectorConnected = false;
    let inspectorBannerBuffer = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      this.appendConsole("stdout", chunk.toString("utf8"));
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (!inspectorConnected) {
        inspectorBannerBuffer = (inspectorBannerBuffer + text).slice(-2048);
        const wsMatch = /Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(
          inspectorBannerBuffer,
        );
        if (wsMatch) {
          inspectorConnected = true;
          inspectorBannerBuffer = "";
          void this.connectWebSocket(wsMatch[1]!);
          return;
        }
      }
      if (
        text.includes("For help, see: https://nodejs.org/en/docs/inspector") ||
        text.includes("Debugger attached.")
      ) {
        return;
      }
      this.appendConsole("stderr", text);
    });
    proc.on("exit", (code, signal) => {
      this.status = "stopped";
      this.callFrames = [];
      this.scopes = [];
      this.appendConsole(
        "system",
        `Process exited (${signal ? `signal ${signal}` : `code ${code ?? 0}`}).`,
      );
      this.closeWs();
      this.notifyStateChange();
    });
    proc.on("error", (err) => {
      this.status = "error";
      this.errorMessage = err.message;
      this.appendConsole("stderr", `Launch failed: ${err.message}`);
      this.notifyStateChange();
    });
  }

  private readonly stateListeners = new Set<(snap: CodeDebugSessionSnapshot) => void>();

  private notifyStateChange(): void {
    if (this.stateListeners.size === 0) return;
    const snap = this.snapshot();
    for (const listener of Array.from(this.stateListeners)) {
      listener(snap);
    }
  }

  waitForState(
    predicate: (snapshot: CodeDebugSessionSnapshot) => boolean,
    timeoutMs = 5_000,
  ): Promise<CodeDebugSessionSnapshot> {
    const initial = this.snapshot();
    if (predicate(initial)) return Promise.resolve(initial);
    return new Promise<CodeDebugSessionSnapshot>((resolve) => {
      const listener = (snap: CodeDebugSessionSnapshot) => {
        if (!predicate(snap)) return;
        clearTimeout(timer);
        this.stateListeners.delete(listener);
        resolve(snap);
      };
      const timer = setTimeout(() => {
        this.stateListeners.delete(listener);
        resolve(this.snapshot());
      }, timeoutMs);
      this.stateListeners.add(listener);
    });
  }

  private async attachToPort(port: number): Promise<void> {
    try {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        this.status = "error";
        this.errorMessage = "Attach port must be between 1 and 65535.";
        this.appendConsole("stderr", this.errorMessage);
        return;
      }
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (this.disposed) return;
      const targets = (await response.json()) as Array<{ webSocketDebuggerUrl?: string }>;
      if (this.disposed) return;
      const wsUrl = targets.find(
        (t) => typeof t.webSocketDebuggerUrl === "string",
      )?.webSocketDebuggerUrl;
      if (!wsUrl) {
        this.status = "error";
        this.errorMessage = `No inspectable V8 target found on port ${port}.`;
        this.appendConsole("stderr", this.errorMessage);
        return;
      }
      const parsedWs = new URL(wsUrl);
      const isLoopback =
        parsedWs.protocol === "ws:" &&
        (parsedWs.hostname === "127.0.0.1" ||
          parsedWs.hostname === "localhost" ||
          parsedWs.hostname === "[::1]");
      if (!isLoopback) {
        this.status = "error";
        this.errorMessage = "Refusing to attach to non-loopback inspector endpoint.";
        this.appendConsole("stderr", this.errorMessage);
        return;
      }
      await this.connectWebSocket(wsUrl);
    } catch (err) {
      if (this.disposed) return;
      this.status = "error";
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.appendConsole("stderr", `Attach failed: ${this.errorMessage}`);
    }
  }

  private async connectWebSocket(wsUrl: string): Promise<void> {
    if (this.disposed) return;
    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error("WebSocket connection timed out"));
        }, 5_000);
        ws.addEventListener(
          "open",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
        ws.addEventListener(
          "error",
          () => {
            clearTimeout(timer);
            reject(new Error("WebSocket connection failed"));
          },
          { once: true },
        );
      });
      if (this.disposed) {
        this.closeWs();
        return;
      }

      ws.addEventListener("message", (event) => {
        if (this.disposed) return;
        try {
          const msg = JSON.parse(String(event.data)) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: { message?: string };
          };
          this.handleCdpMessage(msg);
        } catch {
          // ignore malformed CDP packet
        }
      });

      ws.addEventListener("close", () => {
        if (!this.disposed && this.status !== "stopped" && this.status !== "error") {
          this.status = "stopped";
        }
      });

      await this.sendCdp("Runtime.enable");
      await this.sendCdp("Debugger.enable");
      await this.applyBreakpoints(this.currentBreakpoints);
      if (this.disposed) {
        this.closeWs();
        return;
      }
      this.status = "running";
      await this.sendCdp("Runtime.runIfWaitingForDebugger");
    } catch (err) {
      if (this.disposed) return;
      this.status = "error";
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.appendConsole("stderr", `Inspector connection error: ${this.errorMessage}`);
    }
  }

  private handleCdpMessage(msg: {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: { message?: string };
  }): void {
    if (typeof msg.id === "number") {
      const pending = this.cdpPending.get(msg.id);
      if (!pending) return;
      this.cdpPending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(msg.error.message ?? "CDP error"));
      else pending.resolve(msg.result);
      return;
    }

    if (msg.method === "Debugger.scriptParsed" && msg.params) {
      const scriptId = typeof msg.params.scriptId === "string" ? msg.params.scriptId : "";
      const url = typeof msg.params.url === "string" ? msg.params.url : "";
      if (scriptId && url) {
        if (this.scriptUrls.has(scriptId)) {
          this.scriptUrls.delete(scriptId);
        }
        while (this.scriptUrls.size >= 4_096) {
          const oldestId = this.scriptUrls.keys().next().value;
          if (oldestId === undefined) break;
          this.scriptUrls.delete(oldestId);
        }
        this.scriptUrls.set(scriptId, url);
      }
      return;
    }

    if (msg.method === "Debugger.resumed") {
      this.pauseGeneration += 1;
      this.status = "running";
      this.stopReason = undefined;
      this.callFrames = [];
      this.scopes = [];
      this.notifyStateChange();
      return;
    }

    if (msg.method === "Debugger.paused" && msg.params) {
      this.pauseGeneration += 1;
      const gen = this.pauseGeneration;
      this.status = "paused";
      this.stopReason = typeof msg.params.reason === "string" ? msg.params.reason : "paused";
      const rawFrames = Array.isArray(msg.params.callFrames) ? msg.params.callFrames : [];
      this.callFrames = rawFrames.slice(0, 40).map((frame, index) => {
        const f = frame as {
          callFrameId?: string;
          functionName?: string;
          url?: string;
          location?: { scriptId?: string; lineNumber?: number; columnNumber?: number };
        };
        const url =
          f.url || (f.location?.scriptId ? this.scriptUrls.get(f.location.scriptId) : "") || "";
        return {
          id: f.callFrameId?.trim() || `frame-${index}`,
          name: f.functionName || "(anonymous)",
          relativePath: url ? toWorkspaceRelativePath(this.root, url) : null,
          line: Math.max(1, (f.location?.lineNumber ?? 0) + 1),
          column: Math.max(1, (f.location?.columnNumber ?? 0) + 1),
        };
      });
      this.notifyStateChange();
      const topFrame = rawFrames[0] as
        | {
            scopeChain?: Array<{ type?: string; name?: string; object?: { objectId?: string } }>;
          }
        | undefined;
      void this.refreshScopes(topFrame?.scopeChain ?? [], gen);
    }
  }

  private async refreshScopes(
    scopeChain: ReadonlyArray<{ type?: string; name?: string; object?: { objectId?: string } }>,
    pauseGen: number,
  ): Promise<void> {
    const nextScopes: CodeDebugScope[] = [];
    for (const scope of scopeChain) {
      if (this.disposed || this.pauseGeneration !== pauseGen) return;
      if (scope.type === "global" || !scope.object?.objectId) continue;
      const label = scope.name ? `${scope.type} (${scope.name})` : (scope.type ?? "scope");
      const props = (await this.sendCdp("Runtime.getProperties", {
        objectId: scope.object.objectId,
        ownProperties: true,
        generatePreview: true,
      }).catch(() => null)) as {
        result?: Array<{ name?: string; value?: CdpRemoteObject }>;
      } | null;
      if (this.disposed || this.pauseGeneration !== pauseGen) return;

      const variables = (props?.result ?? []).slice(0, 60).map((prop) => {
        const formatted = formatCdpObject(prop.value);
        return {
          name: prop.name ?? "?",
          value: formatted.value,
          ...(formatted.type ? { type: formatted.type } : {}),
        };
      });
      nextScopes.push({ name: label, variables });
      if (nextScopes.length >= 6) break;
    }
    if (!this.disposed && this.pauseGeneration === pauseGen) {
      this.scopes = nextScopes;
      this.notifyStateChange();
    }
  }

  private sendCdp(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Debugger WebSocket is not open"));
    }
    const id = this.nextCdpId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cdpPending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, CDP_REQUEST_TIMEOUT_MS);
      this.cdpPending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
    });
  }

  private async applyBreakpoints(
    breakpoints: ReadonlyArray<CodeDebugBreakpointSpec>,
  ): Promise<void> {
    this.currentBreakpoints = breakpoints;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    for (const bpId of this.activeBreakpointIds) {
      await this.sendCdp("Debugger.removeBreakpoint", { breakpointId: bpId }).catch(
        () => undefined,
      );
    }
    this.activeBreakpointIds = [];
    for (const bp of breakpoints) {
      const absPath = NodePath.resolve(this.root, bp.relativePath);
      if (toWorkspaceRelativePath(this.root, absPath) === null) continue;
      const urlRegex = `.*${escapeRegExp(absPath.replaceAll("\\", "/"))}|.*${escapeRegExp(bp.relativePath)}`;
      const res = (await this.sendCdp("Debugger.setBreakpointByUrl", {
        lineNumber: Math.max(0, bp.line - 1),
        urlRegex,
        ...(bp.condition ? { condition: bp.condition } : {}),
      }).catch(() => null)) as { breakpointId?: string } | null;
      if (res?.breakpointId) this.activeBreakpointIds.push(res.breakpointId);
    }
  }

  private appendConsole(stream: CodeDebugConsoleEntry["stream"], text: string): void {
    const trimmed = text.replace(/\r\n/g, "\n");
    if (!trimmed) return;
    this.consoleEntries.push({
      id: this.nextConsoleId++,
      stream,
      text: trimmed.length > 4_000 ? `${trimmed.slice(0, 4_000)}…` : trimmed,
      timestampIso: new Date().toISOString(),
    });
    if (this.consoleEntries.length > MAX_CONSOLE_ENTRIES) {
      this.consoleEntries = this.consoleEntries.slice(-MAX_CONSOLE_ENTRIES);
    }
  }

  private closeWs(): void {
    for (const entry of this.cdpPending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Debugger disconnected"));
    }
    this.cdpPending.clear();
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }

  snapshot(): CodeDebugSessionSnapshot {
    return {
      sessionId: this.sessionId,
      runtime: this.runtime,
      program: this.program,
      status: this.status,
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      callFrames: this.callFrames,
      scopes: this.scopes,
      consoleEntries: this.consoleEntries,
      ...(this.errorMessage ? { errorMessage: this.errorMessage } : {}),
    };
  }

  async control(action: CodeDebugControlInput["action"]): Promise<CodeDebugSessionSnapshot> {
    if (action === "stop") {
      this.dispose();
      return this.snapshot();
    }
    const methodMap = {
      continue: "Debugger.resume",
      pause: "Debugger.pause",
      stepOver: "Debugger.stepOver",
      stepInto: "Debugger.stepInto",
      stepOut: "Debugger.stepOut",
    } as const;
    await this.sendCdp(methodMap[action]).catch((error) => {
      Effect.runSync(
        Effect.logWarning("code-debug CDP control command failed", {
          action,
          method: methodMap[action],
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    });
    return this.snapshot();
  }

  async setBreakpoints(breakpoints: ReadonlyArray<CodeDebugBreakpointSpec>): Promise<void> {
    await this.applyBreakpoints(breakpoints);
  }

  async evaluate(expression: string, callFrameId?: string): Promise<CodeDebugEvaluateResult> {
    const targetFrameId = callFrameId ?? this.callFrames[0]?.id;
    try {
      const raw = (
        targetFrameId
          ? await this.sendCdp("Debugger.evaluateOnCallFrame", {
              callFrameId: targetFrameId,
              expression,
              returnByValue: false,
            })
          : await this.sendCdp("Runtime.evaluate", {
              expression,
              returnByValue: false,
            })
      ) as { result?: CdpRemoteObject; exceptionDetails?: { text?: string } };

      const formatted = formatCdpObject(raw.result);
      const isError = Boolean(raw.exceptionDetails);
      const text = isError ? raw.exceptionDetails?.text || formatted.value : formatted.value;
      this.appendConsole("eval", `> ${expression}\n${text}`);
      return {
        result: text,
        ...(formatted.type ? { type: formatted.type } : {}),
        isError,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendConsole("stderr", `> ${expression}\n${msg}`);
      return { result: msg, isError: true };
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pauseGeneration += 1;
    this.status = "stopped";
    this.callFrames = [];
    this.scopes = [];
    this.scriptUrls.clear();
    this.closeWs();
    terminateDebugChildProcess(this.proc);
    this.proc = null;
  }
}

// ---------------------------------------------------------------------------
// Python Stdlib bdb JSON-lines Debugger Session (ZERO external dependencies!)
// ---------------------------------------------------------------------------

const PYTHON_BDB_BRIDGE = String.raw`
import bdb, json, os, sys, traceback

EVENT_PREFIX = "__SOLLA_DBG__:"
def emit(obj):
    sys.__stderr__.write(EVENT_PREFIX + json.dumps(obj) + "\n")
    sys.__stderr__.flush()

class SollaDebugger(bdb.Bdb):
    def __init__(self, root):
        super().__init__()
        self.root = os.path.abspath(root)
        self.wait_entry = True

    def safe_join(self, rel_path):
        try:
            real_root = os.path.realpath(self.root)
            full = os.path.realpath(os.path.join(real_root, rel_path))
            if os.path.commonpath([real_root, full]) != real_root:
                return None
            return full
        except Exception:
            return None

    def relpath(self, filename):
        try:
            abs_p = os.path.realpath(filename)
            rel = os.path.relpath(abs_p, os.path.realpath(self.root))
            if rel.startswith("..") or os.path.isabs(rel):
                return None
            return rel.replace("\\", "/")
        except Exception:
            return None

    def send_pause(self, frame, reason):
        frames = []
        f = frame
        idx = 0
        while f is not None and idx < 40:
            fname = f.f_code.co_filename
            if fname != "<string>" and "bdb.py" not in fname:
                frames.append({
                    "id": str(idx),
                    "name": f.f_code.co_name,
                    "relativePath": self.relpath(fname),
                    "line": max(1, f.f_lineno),
                    "column": 1,
                })
            f = f.f_back
            idx += 1
        local_vars = []
        for k, v in list(frame.f_locals.items())[:60]:
            if k.startswith("__") and k.endswith("__"):
                continue
            try:
                val = repr(v)[:200]
            except Exception:
                val = "<unprintable>"
            local_vars.append({"name": str(k), "value": val, "type": type(v).__name__})
        emit({
            "type": "paused",
            "reason": reason,
            "callFrames": frames,
            "scopes": [{"name": "Locals", "variables": local_vars}],
        })

    def wait_command(self, frame):
        while True:
            line = sys.__stdin__.readline()
            if not line:
                self.set_quit()
                return
            try:
                cmd = json.loads(line)
            except Exception:
                continue
            action = cmd.get("action")
            if action == "continue":
                emit({"type": "resumed"})
                self.set_continue()
                return
            elif action == "stepOver":
                emit({"type": "resumed"})
                self.set_next(frame)
                return
            elif action == "stepInto":
                emit({"type": "resumed"})
                self.set_step()
                return
            elif action == "stepOut":
                emit({"type": "resumed"})
                self.set_return(frame)
                return
            elif action == "stop":
                self.set_quit()
                return
            elif action == "setBreakpoints":
                self.clear_all_breaks()
                for bp in cmd.get("breakpoints", []):
                    full = self.safe_join(bp["relativePath"])
                    if full:
                        self.set_break(full, int(bp["line"]), cond=bp.get("condition") or None)
                emit({"type": "ack", "id": cmd.get("id")})
            elif action == "eval":
                expr = cmd.get("expression", "")
                try:
                    res = eval(expr, frame.f_globals, frame.f_locals)
                    emit({"type": "eval", "id": cmd.get("id"), "result": repr(res)[:1000], "valueType": type(res).__name__, "isError": False})
                except Exception as exc:
                    emit({"type": "eval", "id": cmd.get("id"), "result": str(exc), "isError": True})

    def user_line(self, frame):
        if frame.f_code.co_filename == "<string>" or "bdb.py" in frame.f_code.co_filename:
            return
        reason = "entry" if self.wait_entry else "breakpoint"
        self.wait_entry = False
        self.send_pause(frame, reason)
        self.wait_command(frame)

    def user_exception(self, frame, exc_info):
        self.send_pause(frame, f"exception: {exc_info[0].__name__}")
        self.wait_command(frame)

root_dir = os.path.realpath(sys.argv[1])
dbg = SollaDebugger(root_dir)
target_file = dbg.safe_join(sys.argv[2])
if not target_file:
    sys.stderr.write("Target program resolves outside workspace root.\n")
    emit({"type": "exited"})
    sys.exit(1)
init_bps = json.loads(sys.argv[3])
sys.argv = [target_file] + sys.argv[4:]
sys.path.insert(0, os.path.dirname(target_file))
for bp in init_bps:
    full_bp = dbg.safe_join(bp["relativePath"])
    if full_bp:
        dbg.set_break(full_bp, int(bp["line"]), cond=bp.get("condition") or None)
emit({"type": "ready"})
with open(target_file, "r", encoding="utf-8") as fh:
    code = compile(fh.read(), target_file, "exec")
try:
    dbg.run(code, {"__name__": "__main__", "__file__": target_file})
except bdb.BdbQuit:
    pass
except Exception:
    traceback.print_exc()
emit({"type": "exited"})
`;

const PY_EVENT_PREFIX = "__SOLLA_DBG__:";

class PythonBdbDebugSession implements ActiveDebugSession {
  readonly sessionId: string;
  readonly runtime = "python" as const;
  readonly root: string;
  readonly program: string;

  private proc: NodeChildProcess.ChildProcessWithoutNullStreams | null = null;
  private status: CodeDebugSessionStatus = "starting";
  private stopReason: string | undefined;
  private errorMessage: string | undefined;
  private callFrames: CodeDebugCallFrame[] = [];
  private scopes: CodeDebugScope[] = [];
  private consoleEntries: CodeDebugConsoleEntry[] = [];
  private nextConsoleId = 1;
  private nextCmdId = 1;
  private readonly pendingEvals = new Map<
    number,
    { resolve: (res: CodeDebugEvaluateResult) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private stderrLineBuffer = "";

  constructor(
    sessionId: string,
    root: string,
    program: string,
    args: ReadonlyArray<string>,
    breakpoints: ReadonlyArray<CodeDebugBreakpointSpec>,
    pyBin: string | null,
  ) {
    this.sessionId = sessionId;
    this.root = root;
    this.program = program;

    if (!pyBin) {
      this.status = "error";
      this.errorMessage = "python3 was not found on PATH.";
      this.appendConsole("stderr", this.errorMessage);
      return;
    }

    this.appendConsole("system", `Launching Python debugger for ${program}`);
    const proc = NodeChildProcess.spawn(
      pyBin,
      ["-u", "-c", PYTHON_BDB_BRIDGE, root, program, JSON.stringify(breakpoints), ...args],
      { cwd: root, env: scrubServerProcessEnv(process.env), stdio: ["pipe", "pipe", "pipe"] },
    );
    this.proc = proc;

    proc.stdout.on("data", (chunk: Buffer) => {
      this.appendConsole("stdout", chunk.toString("utf8"));
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrLineBuffer += chunk.toString("utf8");
      const lines = this.stderrLineBuffer.split("\n");
      this.stderrLineBuffer = lines.pop() ?? "";
      if (this.stderrLineBuffer.length > 16_384) {
        this.appendConsole("stderr", this.stderrLineBuffer.slice(0, 4_000));
        this.stderrLineBuffer = "";
      }
      for (const line of lines) {
        if (line.startsWith(PY_EVENT_PREFIX)) {
          this.handleBridgeEvent(line.slice(PY_EVENT_PREFIX.length));
        } else if (line.length > 0) {
          this.appendConsole("stderr", `${line}\n`);
        }
      }
    });
    proc.on("exit", (code) => {
      this.status = "stopped";
      this.callFrames = [];
      this.scopes = [];
      this.settlePendingEvals("Python debugger exited.");
      this.appendConsole("system", `Python process exited (code ${code ?? 0}).`);
      this.notifyStateChange();
    });
    proc.on("error", (err) => {
      this.status = "error";
      this.errorMessage = err.message;
      this.settlePendingEvals(`Python debugger error: ${err.message}`);
      this.appendConsole("stderr", `Python debugger error: ${err.message}`);
      this.notifyStateChange();
    });
  }

  private readonly stateListeners = new Set<(snap: CodeDebugSessionSnapshot) => void>();

  private notifyStateChange(): void {
    if (this.stateListeners.size === 0) return;
    const snap = this.snapshot();
    for (const listener of Array.from(this.stateListeners)) {
      listener(snap);
    }
  }

  waitForState(
    predicate: (snapshot: CodeDebugSessionSnapshot) => boolean,
    timeoutMs = 5_000,
  ): Promise<CodeDebugSessionSnapshot> {
    const initial = this.snapshot();
    if (predicate(initial)) return Promise.resolve(initial);
    return new Promise<CodeDebugSessionSnapshot>((resolve) => {
      const listener = (snap: CodeDebugSessionSnapshot) => {
        if (!predicate(snap)) return;
        clearTimeout(timer);
        this.stateListeners.delete(listener);
        resolve(snap);
      };
      const timer = setTimeout(() => {
        this.stateListeners.delete(listener);
        resolve(this.snapshot());
      }, timeoutMs);
      this.stateListeners.add(listener);
    });
  }

  private settlePendingEvals(message: string): void {
    for (const entry of this.pendingEvals.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ result: message, isError: true });
    }
    this.pendingEvals.clear();
  }

  private handleBridgeEvent(jsonLine: string): void {
    try {
      const event = JSON.parse(jsonLine) as {
        type?: string;
        id?: number;
        reason?: string;
        callFrames?: CodeDebugCallFrame[];
        scopes?: CodeDebugScope[];
        result?: string;
        valueType?: string;
        isError?: boolean;
      };
      if (event.type === "ready") {
        this.status = "running";
        this.notifyStateChange();
      } else if (event.type === "resumed") {
        this.status = "running";
        this.stopReason = undefined;
        this.callFrames = [];
        this.scopes = [];
        this.notifyStateChange();
      } else if (event.type === "paused") {
        this.status = "paused";
        this.stopReason = event.reason ?? "paused";
        this.callFrames = event.callFrames ?? [];
        this.scopes = event.scopes ?? [];
        this.notifyStateChange();
      } else if (event.type === "exited") {
        this.status = "stopped";
        this.callFrames = [];
        this.scopes = [];
        this.notifyStateChange();
      } else if (event.type === "eval" && typeof event.id === "number") {
        const entry = this.pendingEvals.get(event.id);
        if (entry) {
          this.pendingEvals.delete(event.id);
          clearTimeout(entry.timer);
          entry.resolve({
            result: event.result ?? "",
            ...(event.valueType ? { type: event.valueType } : {}),
            isError: Boolean(event.isError),
          });
        }
      }
    } catch {
      // ignore malformed bridge event
    }
  }

  private sendCommand(payload: Record<string, unknown>): void {
    if (!this.proc || this.proc.killed) return;
    try {
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // ignore closed pipe
    }
  }

  private appendConsole(stream: CodeDebugConsoleEntry["stream"], text: string): void {
    if (!text) return;
    this.consoleEntries.push({
      id: this.nextConsoleId++,
      stream,
      text: text.length > 4_000 ? `${text.slice(0, 4_000)}…` : text,
      timestampIso: new Date().toISOString(),
    });
    if (this.consoleEntries.length > MAX_CONSOLE_ENTRIES) {
      this.consoleEntries = this.consoleEntries.slice(-MAX_CONSOLE_ENTRIES);
    }
  }

  snapshot(): CodeDebugSessionSnapshot {
    return {
      sessionId: this.sessionId,
      runtime: this.runtime,
      program: this.program,
      status: this.status,
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      callFrames: this.callFrames,
      scopes: this.scopes,
      consoleEntries: this.consoleEntries,
      ...(this.errorMessage ? { errorMessage: this.errorMessage } : {}),
    };
  }

  async control(action: CodeDebugControlInput["action"]): Promise<CodeDebugSessionSnapshot> {
    if (action === "stop") {
      this.dispose();
      return this.snapshot();
    }
    this.sendCommand({ action });
    return this.snapshot();
  }

  async setBreakpoints(breakpoints: ReadonlyArray<CodeDebugBreakpointSpec>): Promise<void> {
    this.sendCommand({ id: this.nextCmdId++, action: "setBreakpoints", breakpoints });
  }

  async evaluate(expression: string): Promise<CodeDebugEvaluateResult> {
    if (this.status !== "paused") {
      return { result: "Pause execution at a breakpoint to evaluate expressions.", isError: true };
    }
    const id = this.nextCmdId++;
    const result = await new Promise<CodeDebugEvaluateResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingEvals.delete(id);
        resolve({ result: "Evaluation timed out.", isError: true });
      }, CDP_REQUEST_TIMEOUT_MS);
      this.pendingEvals.set(id, { resolve, timer });
      this.sendCommand({ id, action: "eval", expression });
    });
    this.appendConsole(result.isError ? "stderr" : "eval", `> ${expression}\n${result.result}`);
    return result;
  }

  dispose(): void {
    this.status = "stopped";
    this.callFrames = [];
    this.scopes = [];
    this.settlePendingEvals("Session stopped.");
    terminateDebugChildProcess(this.proc);
    this.proc = null;
  }
}

function stripJsonComments(source: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      if (i < source.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

export async function discoverDebugLaunchConfigs(
  root: string,
  activeFilePath?: string,
): Promise<ReadonlyArray<CodeDebugLaunchConfig>> {
  const configs: CodeDebugLaunchConfig[] = [];

  if (activeFilePath) {
    if (/\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(activeFilePath)) {
      configs.push({
        id: `active-node:${activeFilePath}`,
        name: `Debug ${NodePath.basename(activeFilePath)} (Node)`,
        runtime: "node",
        program: activeFilePath,
        args: [],
        source: "active-file",
      });
    } else if (/\.py$/i.test(activeFilePath)) {
      configs.push({
        id: `active-python:${activeFilePath}`,
        name: `Debug ${NodePath.basename(activeFilePath)} (Python)`,
        runtime: "python",
        program: activeFilePath,
        args: [],
        source: "active-file",
      });
    }
  }

  const MAX_LAUNCH_JSON_BYTES = 256 * 1024;
  const launchJsonPath = NodePath.join(root, ".vscode", "launch.json");
  try {
    const [canonicalRoot, canonicalLaunch] = await Promise.all([
      NodeFSP.realpath(root),
      NodeFSP.realpath(launchJsonPath),
    ]);
    if (!isPathWithinCanonicalRoot(canonicalLaunch, canonicalRoot)) {
      return configs;
    }
    const stat = await NodeFSP.stat(canonicalLaunch);
    if (!stat.isFile() || stat.size > MAX_LAUNCH_JSON_BYTES) {
      return configs;
    }
    const fileText = await NodeFSP.readFile(canonicalLaunch, "utf8");
    const raw = stripJsonComments(fileText);
    const parsed = JSON.parse(raw) as {
      configurations?: Array<{
        name?: string;
        type?: string;
        program?: string;
        args?: string[];
      }>;
    };
    for (const cfg of parsed.configurations ?? []) {
      const trimmedName = typeof cfg.name === "string" ? cfg.name.trim() : "";
      const rawProgram = typeof cfg.program === "string" ? cfg.program : "";
      const cleanedProgram = rawProgram
        .replace("${workspaceFolder}/", "")
        .replace("${workspaceFolder}\\", "")
        .trim();
      if (!trimmedName || !cleanedProgram) continue;
      const runtime: CodeDebugRuntimeKind | null =
        cfg.type === "python" || cfg.type === "debugpy"
          ? "python"
          : cfg.type === "node" || cfg.type === "pwa-node"
            ? "node"
            : null;
      if (!runtime) continue;
      configs.push({
        id: `launch:${trimmedName}`,
        name: trimmedName,
        runtime,
        program: cleanedProgram,
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        source: "launch-json",
      });
    }
  } catch {
    // ignore missing or invalid launch.json
  }

  return configs;
}

export const make = Effect.gen(function* () {
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const platform = yield* HostProcessPlatform;
  const sessions = new Map<string, ActiveDebugSession>();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const session of sessions.values()) {
        session.dispose();
      }
      sessions.clear();
    }),
  );

  const detectConfigs = Effect.fn("CodeDebugService.detectConfigs")(function* (
    input: CodeDebugDetectConfigsInput,
  ) {
    const root = yield* workspacePaths
      .normalizeWorkspaceRoot(input.cwd)
      .pipe(
        Effect.mapError(
          (cause) => new CodeIdeError({ operation: "debugDetect", detail: cause.message, cause }),
        ),
      );
    const [configs, nodeBin, pythonBin] = yield* Effect.promise(() =>
      Promise.all([
        discoverDebugLaunchConfigs(root, input.activeFilePath),
        findExecutable(["node"], platform),
        findExecutable(["python3", "python"], platform),
      ]),
    );
    return {
      configs,
      runtimes: {
        node: nodeBin !== null || Boolean(process.execPath),
        python: pythonBin !== null,
      },
    } satisfies CodeDebugDetectConfigsResult;
  });

  const sanitizeBreakpoints = Effect.fn("CodeDebugService.sanitizeBreakpoints")(function* (
    root: string,
    breakpoints: ReadonlyArray<CodeDebugBreakpointSpec>,
  ) {
    const safe: CodeDebugBreakpointSpec[] = [];
    for (const bp of breakpoints) {
      const resolved = yield* workspacePaths
        .resolveRelativePathWithinRoot({ workspaceRoot: root, relativePath: bp.relativePath })
        .pipe(Effect.option);
      if (resolved._tag === "Some") {
        safe.push({
          relativePath: resolved.value.relativePath,
          line: bp.line,
          ...(bp.condition !== undefined ? { condition: bp.condition } : {}),
        });
      }
    }
    return safe;
  });

  const start = Effect.fn("CodeDebugService.start")(function* (input: CodeDebugStartInput) {
    const root = yield* workspacePaths
      .normalizeWorkspaceRoot(input.cwd)
      .pipe(
        Effect.mapError(
          (cause) => new CodeIdeError({ operation: "debugStart", detail: cause.message, cause }),
        ),
      );

    if (input.attachPort !== undefined) {
      if (input.runtime === "python") {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: "Attaching to a V8 inspector port is only supported for the Node runtime.",
        });
      }
      if (input.attachPort < 1 || input.attachPort > 65535) {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: "Attach port must be between 1 and 65535.",
        });
      }
    }

    const canonicalRoot = yield* Effect.promise(() => safeRealpathAsync(root));
    let program = input.program ?? "";
    let absProgram = "";
    if (input.attachPort === undefined) {
      if (!program) {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: "Specify a workspace program path or an attach port.",
        });
      }
      const resolved = yield* workspacePaths
        .resolveRelativePathWithinRoot({ workspaceRoot: root, relativePath: program })
        .pipe(
          Effect.mapError(
            (cause) => new CodeIdeError({ operation: "debugStart", detail: cause.message, cause }),
          ),
        );
      const stat = yield* Effect.tryPromise({
        try: () => NodeFSP.stat(resolved.absolutePath),
        catch: () =>
          new CodeIdeError({
            operation: "debugStart",
            detail: `Program file not found: ${resolved.relativePath}`,
          }),
      });
      if (!stat.isFile()) {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: `Program path is not a regular file: ${resolved.relativePath}`,
        });
      }
      const canonicalProgram = yield* Effect.promise(() =>
        safeRealpathAsync(resolved.absolutePath),
      );
      if (toWorkspaceRelativePath(canonicalRoot, canonicalProgram) === null) {
        return yield* new CodeIdeError({
          operation: "debugStart",
          detail: `Program path resolves outside workspace root: ${resolved.relativePath}`,
        });
      }
      program = resolved.relativePath;
      absProgram = canonicalProgram;
    }

    const safeBreakpoints = yield* sanitizeBreakpoints(root, input.breakpoints);

    // Evict oldest stopped session or enforce active session cap
    for (const [id, existing] of sessions.entries()) {
      if (existing.snapshot().status === "stopped") {
        existing.dispose();
        sessions.delete(id);
      }
    }
    if (sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey) {
        sessions.get(oldestKey)?.dispose();
        sessions.delete(oldestKey);
      }
    }

    const sessionId = `dbg-${NodeCrypto.randomUUID().slice(0, 8)}`;
    let session: ActiveDebugSession;
    if (input.runtime === "python") {
      const pyBin = yield* Effect.promise(() => findExecutable(["python3", "python"], platform));
      session = new PythonBdbDebugSession(
        sessionId,
        canonicalRoot,
        program,
        input.args ?? [],
        safeBreakpoints,
        pyBin,
      );
    } else {
      const nodeBin =
        (yield* Effect.promise(() => findExecutable(["node"], platform))) ?? process.execPath;
      session = new NodeCdpDebugSession(
        sessionId,
        canonicalRoot,
        program,
        absProgram,
        input.args ?? [],
        safeBreakpoints,
        nodeBin,
        input.attachPort,
      );
    }
    sessions.set(sessionId, session);
    return session.snapshot();
  });

  const requireSession = (sessionId: string) => {
    const session = sessions.get(sessionId);
    if (!session) {
      return Effect.fail(
        new CodeIdeError({
          operation: "debugSession",
          detail: `Debug session ${sessionId} not found.`,
        }),
      );
    }
    return Effect.succeed(session);
  };

  const control = Effect.fn("CodeDebugService.control")(function* (input: CodeDebugControlInput) {
    const session = yield* requireSession(input.sessionId);
    const snap = yield* Effect.promise(() => session.control(input.action));
    if (input.action === "stop") {
      sessions.delete(input.sessionId);
    }
    return snap;
  });

  const setBreakpoints = Effect.fn("CodeDebugService.setBreakpoints")(function* (
    input: CodeDebugSetBreakpointsInput,
  ) {
    const session = yield* requireSession(input.sessionId);
    const safeBreakpoints = yield* sanitizeBreakpoints(session.root, input.breakpoints);
    yield* Effect.promise(() => session.setBreakpoints(safeBreakpoints));
    return { ok: true as const };
  });

  const evaluate = Effect.fn("CodeDebugService.evaluate")(function* (
    input: CodeDebugEvaluateInput,
  ) {
    const session = yield* requireSession(input.sessionId);
    return yield* Effect.promise(() => session.evaluate(input.expression, input.callFrameId));
  });

  const getState = Effect.fn("CodeDebugService.getState")(function* (
    input: CodeDebugGetStateInput,
  ) {
    const session = yield* requireSession(input.sessionId);
    return session.snapshot();
  });

  const waitForState = Effect.fn("CodeDebugService.waitForState")(function* (input: {
    readonly sessionId: string;
    readonly predicate: (snapshot: CodeDebugSessionSnapshot) => boolean;
    readonly timeoutMs?: number;
  }) {
    const session = yield* requireSession(input.sessionId);
    return yield* Effect.promise(() => session.waitForState(input.predicate, input.timeoutMs));
  });

  return CodeDebugService.of({
    detectConfigs,
    start,
    control,
    setBreakpoints,
    evaluate,
    getState,
    waitForState,
  });
});

export const layer = Layer.effect(CodeDebugService, make);
