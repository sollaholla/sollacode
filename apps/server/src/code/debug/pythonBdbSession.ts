// @effect-diagnostics nodeBuiltinImport:off - Python debugger spawns host python processes directly.
// @effect-diagnostics globalTimers:off globalDate:off - Eval timeout and console timestamps live outside Effect.
import * as NodeChildProcess from "node:child_process";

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

import { scrubServerProcessEnv } from "../../process/scrubServerEnv.ts";
import { processTreeSpawnOptions } from "../../processTree.ts";
import {
  type ActiveDebugSession,
  CDP_REQUEST_TIMEOUT_MS,
  MAX_CONSOLE_ENTRIES,
  terminateDebugChildProcess,
} from "./launchConfigs.ts";
import { PY_EVENT_PREFIX, PYTHON_BDB_BRIDGE } from "./pythonBdbBridge.ts";

/**
 * Python stdlib `bdb` JSON-lines Debugger Session (zero external dependencies).
 */
export class PythonBdbDebugSession implements ActiveDebugSession {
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
      {
        cwd: root,
        env: scrubServerProcessEnv(process.env),
        stdio: ["pipe", "pipe", "pipe"],
        ...processTreeSpawnOptions(),
      },
    );
    this.proc = proc;

    // The debugged program can exit between our check and the write. The exit
    // handler reports it; without this the late pipe error ends the server.
    proc.stdin.on("error", () => undefined);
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
    this.notifyStateChange();
  }
}
