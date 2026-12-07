// @effect-diagnostics nodeBuiltinImport:off - Node debugger spawns host node processes directly.
// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off - CDP WebSocket/HTTP attach and timeout guards live outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import {
  type CodeDebugBreakpointSpec,
  type CodeDebugCallFrame,
  type CodeDebugConsoleEntry,
  type CodeDebugControlInput,
  type CodeDebugEvaluateResult,
  type CodeDebugScope,
  type CodeDebugSessionSnapshot,
  type CodeDebugSessionStatus,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { processTreeSpawnOptions } from "../../processTree.ts";
import {
  type ActiveDebugSession,
  buildNodeDebugSpawnEnv,
  CDP_REQUEST_TIMEOUT_MS,
  escapeRegExp,
  MAX_CONSOLE_ENTRIES,
  terminateDebugChildProcess,
  toWorkspaceRelativePath,
} from "./launchConfigs.ts";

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

/**
 * Node.js / TypeScript V8 Inspector (CDP) Debugger Session.
 * Uses Node's built-in `--inspect-brk=127.0.0.1:0` and native WebSocket client.
 */
export class NodeCdpDebugSession implements ActiveDebugSession {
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
      ...processTreeSpawnOptions(),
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

  private setStatus(status: CodeDebugSessionStatus): void {
    this.status = status;
    this.notifyStateChange();
  }

  private async attachToPort(port: number): Promise<void> {
    try {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        this.errorMessage = "Attach port must be between 1 and 65535.";
        this.appendConsole("stderr", this.errorMessage);
        this.setStatus("error");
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
        this.errorMessage = `No inspectable V8 target found on port ${port}.`;
        this.appendConsole("stderr", this.errorMessage);
        this.setStatus("error");
        return;
      }
      const parsedWs = new URL(wsUrl);
      const isLoopback =
        parsedWs.protocol === "ws:" &&
        (parsedWs.hostname === "127.0.0.1" ||
          parsedWs.hostname === "localhost" ||
          parsedWs.hostname === "[::1]");
      if (!isLoopback) {
        this.errorMessage = "Refusing to attach to non-loopback inspector endpoint.";
        this.appendConsole("stderr", this.errorMessage);
        this.setStatus("error");
        return;
      }
      await this.connectWebSocket(wsUrl);
    } catch (err) {
      if (this.disposed) return;
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.appendConsole("stderr", `Attach failed: ${this.errorMessage}`);
      this.setStatus("error");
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
        if (this.ws === ws) {
          this.closeWs();
        }
        if (!this.disposed && this.status !== "stopped" && this.status !== "error") {
          this.setStatus("stopped");
        }
      });

      await this.sendCdp("Runtime.enable");
      await this.sendCdp("Debugger.enable");
      await this.applyBreakpoints(this.currentBreakpoints);
      if (this.disposed) {
        this.closeWs();
        return;
      }
      this.setStatus("running");
      await this.sendCdp("Runtime.runIfWaitingForDebugger");
    } catch (err) {
      if (this.disposed) return;
      this.errorMessage = err instanceof Error ? err.message : String(err);
      this.appendConsole("stderr", `Inspector connection error: ${this.errorMessage}`);
      this.setStatus("error");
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
      try {
        ws.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        this.cdpPending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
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
    const ws = this.ws;
    this.ws = null;
    for (const entry of this.cdpPending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Debugger disconnected"));
    }
    this.cdpPending.clear();
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      try {
        ws.close();
      } catch {
        // ignore
      }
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
    this.callFrames = [];
    this.scopes = [];
    this.scriptUrls.clear();
    this.closeWs();
    terminateDebugChildProcess(this.proc);
    this.proc = null;
    this.setStatus("stopped");
  }
}
