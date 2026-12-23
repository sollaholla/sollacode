// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Process-tree deadlines run outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { lowerJobPriority } from "../../process/processPriority.ts";
import { isWindows, systemRoot } from "./files.ts";

const TAIL_BYTES = 16 * 1024;

export interface ProcessOutcome {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly timedOut: boolean;
  readonly outputLimit: boolean;
  /** Something the command started was still running after it exited. */
  readonly survivors: boolean;
  /** The guard's reason, when it stopped the run. */
  readonly stoppedBy?: string;
  readonly durationMs: number;
}

export interface ProcessRequest {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  /** Combined limit for stdout and stderr; exceeding it stops the command. */
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
  /** A project's own command, which must not slow Solla's checks around it. */
  readonly job?: boolean;
  /** Checked every two seconds; a returned reason stops the run. */
  readonly guard?: () => string | undefined;
}

function killTree(pid: number) {
  if (isWindows) {
    // MXC ends the sandboxed tree with codex; this stops codex itself.
    const system = systemRoot();
    NodeChildProcess.spawn(
      NodePath.join(system, "System32", "taskkill.exe"),
      ["/T", "/F", "/PID", String(pid)],
      { stdio: "ignore", windowsHide: true },
    ).on("error", () => undefined);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

function groupAlive(pid: number) {
  if (isWindows) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

const DRAIN_MS = 2_000;
const GUARD_INTERVAL_MS = 500;

/**
 * Runs one process with a time limit and bounded output and stops its whole
 * tree on timeout, overflow, abort or a failed guard. Nothing is inherited
 * but the three standard streams, and stdin is closed. The run ends when the
 * process exits: a descendant still holding its output gets a short drain and
 * is then cut off, so it cannot hold the runner open.
 */
export function runProcess(request: ProcessRequest): Promise<ProcessOutcome> {
  if (request.signal?.aborted)
    return Promise.resolve({
      exitCode: null,
      signal: "aborted",
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      timedOut: false,
      outputLimit: false,
      survivors: false,
      durationMs: 0,
    });
  return new Promise((resolve) => {
    const started = Date.now();
    const child = NodeChildProcess.spawn(request.program, [...request.args], {
      cwd: request.cwd,
      env: { ...request.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWindows,
      windowsHide: true,
    });
    if (request.job) lowerJobPriority({ command: request.program }, child.pid);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let total = 0;
    let timedOut = false;
    let outputLimit = false;
    let guardStop: string | undefined;
    let finished = false;
    let exit: { code: number | null; signal: string | null } | undefined;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (child.pid !== undefined) killTree(child.pid);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, request.timeoutMs);
    const guard = request.guard
      ? setInterval(() => {
          const problem = request.guard?.();
          if (problem && !guardStop) {
            guardStop = problem;
            stop();
          }
        }, GUARD_INTERVAL_MS)
      : undefined;
    const onAbort = () => stop();
    request.signal?.addEventListener("abort", onAbort, { once: true });
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      total += chunk.length;
      if (total > request.maxOutputBytes) {
        if (!outputLimit) {
          outputLimit = true;
          stop();
        }
        return;
      }
      into.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (drain) clearTimeout(drain);
      if (guard) clearInterval(guard);
      request.signal?.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      const survivors = child.pid !== undefined && groupAlive(child.pid);
      // Whatever is left of the group goes either way.
      stop();
      resolve({
        exitCode: exit?.code ?? null,
        signal: exit?.signal ?? (exit ? null : "spawn-failed"),
        ...(guardStop ? { stoppedBy: guardStop } : {}),
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        timedOut,
        outputLimit,
        survivors,
        durationMs: Date.now() - started,
      });
    };
    child.on("error", finish);
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      drain = setTimeout(finish, DRAIN_MS);
    });
    child.on("close", finish);
  });
}

/** The last bytes of a stream, as text, for receipts and the reviewer. */
export const tail = (data: Buffer) =>
  data.subarray(Math.max(0, data.length - TAIL_BYTES)).toString("utf8");

export interface UnittestSummary {
  readonly ran: number;
  readonly failures: number;
  readonly errors: number;
  readonly skipped: number;
  readonly expectedFailures: number;
  readonly unexpectedSuccesses: number;
  readonly ok: boolean;
}

/**
 * Python unittest's closing lines, from the end of its stderr: `Ran N tests`
 * then `OK` or `FAILED`, with optional counts in parentheses. Undefined when
 * the output does not end that way.
 */
export function parseUnittestSummary(stderr: Buffer): UnittestSummary | undefined {
  const lines = tail(stderr).trimEnd().split(/\r?\n/u).slice(-4);
  const ran = lines.map((line) => /^Ran (\d+) tests? in [\d.]+s$/u.exec(line)).find(Boolean);
  const result = /^(OK|FAILED)(?: \(([a-z_]+=\d+(?:, [a-z_]+=\d+)*)\))?$/u.exec(lines.at(-1) ?? "");
  if (!ran || !result) return undefined;
  // Counts come from the command's own output; anything past a plausible
  // size is refused rather than rounded or turned into Infinity.
  const count = (digits: string | undefined) =>
    digits !== undefined && /^\d{1,9}$/u.test(digits) ? Number(digits) : undefined;
  const pairs = (result[2] ?? "")
    .split(", ")
    .filter(Boolean)
    .map((pair) => pair.split("=") as [string, string]);
  const counts = new Map(pairs.map(([key, value]) => [key, count(value)] as const));
  const total = count(ran[1]);
  if (total === undefined || [...counts.values()].some((value) => value === undefined))
    return undefined;
  return {
    ran: total,
    failures: counts.get("failures") ?? 0,
    errors: counts.get("errors") ?? 0,
    skipped: counts.get("skipped") ?? 0,
    expectedFailures: counts.get("expected_failures") ?? 0,
    unexpectedSuccesses: counts.get("unexpected_successes") ?? 0,
    ok: result[1] === "OK",
  };
}
