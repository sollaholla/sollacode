// @effect-diagnostics nodeBuiltinImport:off - Claude Code hook callbacks are plain async functions.
import * as NodeChildProcess from "node:child_process";

import type { ThreadId } from "@t3tools/contracts";

/**
 * The project action marked "Check before finishing", resolved for one
 * thread. ProviderService sets it before a session starts; Claude turns it
 * into a native Stop hook while ProjectCheckReactor runs it for other
 * providers after a completed turn that edited files.
 */
export const PROJECT_CHECK_FAILED_WORKLOG_SUMMARY =
  "A check failed before finishing, so the agent kept working.";

export interface ProjectCheck {
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

const checksByThread = new Map<ThreadId, ProjectCheck>();

export function setProjectCheck(threadId: ThreadId, check: ProjectCheck | null): void {
  if (check) checksByThread.set(threadId, check);
  else checksByThread.delete(threadId);
}

export function readProjectCheck(threadId: ThreadId): ProjectCheck | undefined {
  return checksByThread.get(threadId);
}

/** Tools whose use means the turn changed files and the check must run. */
export const PROJECT_CHECK_EDIT_TOOLS = "Edit|MultiEdit|Write|NotebookEdit";

/** Failures in a row the model is sent back for before the turn may end anyway. */
export const PROJECT_CHECK_MAX_ATTEMPTS = 3;
const PROJECT_CHECK_TIMEOUT_MS = 10 * 60_000;
const PROJECT_CHECK_OUTPUT_CHARS = 4_000;

export interface ProjectCheckResult {
  readonly exitCode: number | null;
  readonly output: string;
  readonly timedOut: boolean;
}

export function runProjectCheck(
  check: ProjectCheck,
  options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
): Promise<ProjectCheckResult> {
  return new Promise((resolve) => {
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-PROJECT_CHECK_OUTPUT_CHARS * 2);
    };
    const timeoutMs = options.timeoutMs ?? PROJECT_CHECK_TIMEOUT_MS;
    const child = NodeChildProcess.spawn(check.command, {
      cwd: check.cwd,
      env: { ...process.env, ...check.env },
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    let settled = false;
    const finish = (exitCode: number | null, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, output: output.slice(-PROJECT_CHECK_OUTPUT_CHARS), timedOut });
    };
    child.once("error", (error) => {
      output += `\n${error.message}`;
      finish(null, false);
    });
    // The spawn timeout and an abort are the only things that signal it.
    child.once("close", (code, signal) =>
      finish(code, signal !== null && options.signal?.aborted !== true),
    );
  });
}

export function projectCheckFailureReason(check: ProjectCheck, result: ProjectCheckResult): string {
  const status = result.timedOut
    ? "timed out"
    : result.exitCode === null
      ? "could not run"
      : `exited with ${result.exitCode}`;
  return [
    `The project check "${check.name}" (\`${check.command}\`) ${status}. Fix the cause and run it again before you finish. If the failure is unrelated to your change, say so in your reply.`,
    result.output.trim() ? `Last output:\n${result.output.trim()}` : "It printed nothing.",
  ].join("\n\n");
}

/**
 * Per-session state for the Stop hook: the check runs only after a turn used
 * an editing tool, and gives up after a few failures in a row so a broken
 * check cannot trap the agent.
 */
export function makeProjectCheckGate(
  check: ProjectCheck,
  run: typeof runProjectCheck = runProjectCheck,
) {
  let edited = false;
  let failures = 0;
  return {
    noteEdit: () => {
      edited = true;
    },
    beforeStop: async (
      signal?: AbortSignal,
    ): Promise<
      | { readonly block: false; readonly notice?: string }
      | { readonly block: true; readonly reason: string }
    > => {
      if (!edited) return { block: false };
      const result = await run(check, signal ? { signal } : {});
      if (signal?.aborted) {
        return { block: false };
      }
      if (result.exitCode === 0 && !result.timedOut) {
        edited = false;
        failures = 0;
        return { block: false };
      }
      failures += 1;
      if (failures >= PROJECT_CHECK_MAX_ATTEMPTS) {
        edited = false;
        failures = 0;
        return {
          block: false,
          notice: `The project check "${check.name}" still fails after ${PROJECT_CHECK_MAX_ATTEMPTS} attempts.`,
        };
      }
      return { block: true, reason: projectCheckFailureReason(check, result) };
    },
  };
}

/** Claude Code hooks for one session's project check. */
export function projectCheckHooks(
  check: ProjectCheck,
  run: typeof runProjectCheck = runProjectCheck,
) {
  const gate = makeProjectCheckGate(check, run);
  return {
    PostToolUse: [
      {
        matcher: PROJECT_CHECK_EDIT_TOOLS,
        hooks: [
          async () => {
            gate.noteEdit();
            return {};
          },
        ],
      },
    ],
    Stop: [
      {
        timeout: PROJECT_CHECK_TIMEOUT_MS / 1000 + 30,
        hooks: [
          async (
            _input: unknown,
            _toolUseId: string | undefined,
            options: { signal: AbortSignal },
          ) => {
            const outcome = await gate.beforeStop(options.signal);
            if (outcome.block) return { decision: "block" as const, reason: outcome.reason };
            return outcome.notice ? { systemMessage: outcome.notice } : {};
          },
        ],
      },
    ],
  };
}
