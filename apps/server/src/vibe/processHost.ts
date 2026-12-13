// @effect-diagnostics nodeBuiltinImport:off - Inspect kernel processes outside the provider's scope.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import type { ResolvedSpawnCommand } from "@t3tools/shared/shell";
import { windowsJobCommand, windowsJobs } from "./windowsJobs.ts";

// eslint-disable-next-line t3code/no-global-process-runtime -- Native job control must match the kernel even in a simulated provider environment.
export const windowsJobHost = process.platform === "win32";

export interface JobProcess {
  pid: number;
  started: string;
  executable: string;
  group: number;
}

export const validToken = (value: string) => /^[a-f0-9]{32}$/u.test(value);
const sessions = new Map<string, string>();
export function bindProcessSession(thread: string, token: string) {
  sessions.set(thread, token);
}
export function forgetProcessSession(thread: string, token: string) {
  if (sessions.get(thread) === token) sessions.delete(thread);
}
export function currentSession(thread: string) {
  return sessions.get(thread);
}
export function ownsProcessSession(thread: string) {
  return sessions.has(thread);
}

// The Effect Node spawner and Claude hook launch isolated POSIX process
// groups. A random session capability follows tools that create new groups.
export function ownedCommand(command: ResolvedSpawnCommand, env: NodeJS.ProcessEnv) {
  const token = sessions.get(env.SOLLA_THREAD_ID ?? "");
  delete env.SOLLA_JOB;
  if (!token) return command;
  env.SOLLA_JOB = token;
  return windowsJobHost ? windowsJobCommand(command, env) : command;
}

export function parseProcesses(raw: string, tokens: ReadonlySet<string>, windows: boolean) {
  const found = new Map<string, JobProcess[]>();
  if (raw.length > 32 * 1024 * 1024) throw Error("Process listing exceeds limit");
  const lines = raw.split(/\r?\n/u, 32769);
  if (lines.length > 32768) throw Error("Process count exceeds limit");
  for (const line of lines) {
    if (!line) continue;
    if (line.length > 1024 * 1024) throw Error("Process listing exceeds limit");
    if (!windows && !line.includes(" SOLLA_JOB=")) continue;
    const match = windows
      ? /^([a-f0-9]{32}) (\d+) (\d+) (.+)$/u.exec(line)
      : /^\s*(\d+)\s+(\d+)\s+([A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})\s+(\S+)/u.exec(
          line,
        );
    if (!match) {
      if (windows) throw Error("Invalid job listing");
      continue;
    }
    const tag = " SOLLA_JOB=";
    const token = windows
      ? match[1]
      : line.slice(line.lastIndexOf(tag) + tag.length).split(" ", 1)[0];
    if (!token || !tokens.has(token)) continue;
    const pid = Number(match[windows ? 2 : 1]),
      group = windows ? 0 : Number(match[2]);
    const started = match[3],
      executable = match[4];
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      pid > 2147483647 ||
      pid === process.pid ||
      !Number.isSafeInteger(group) ||
      group < 0 ||
      group > 2147483647 ||
      !started ||
      !executable ||
      executable.length > 2048
    )
      throw Error("Invalid job identity");
    const list = found.get(token) ?? [];
    list.push({ pid, group, started, executable });
    found.set(token, list);
  }
  return found;
}

export const sameProcess = (a: JobProcess, b: JobProcess) =>
  a.pid === b.pid &&
  a.started === b.started &&
  a.executable === b.executable &&
  a.group === b.group;

export function stopGroups(
  saved: readonly JobProcess[],
  fresh: readonly JobProcess[],
  signal: (pid: number) => void,
) {
  const live = new Map(fresh.map((p) => [p.pid, p]));
  const exact = saved.filter((p) => {
    const current = live.get(p.pid);
    return (
      current &&
      Number.isSafeInteger(p.pid) &&
      p.pid > 1 &&
      p.pid !== process.pid &&
      sameProcess(p, current)
    );
  });
  const groups = new Set(exact.filter((p) => p.group === p.pid && p.pid > 1).map((p) => p.pid));
  for (const group of groups) signal(-group);
  for (const p of exact) if (!groups.has(p.group)) signal(p.pid);
}

async function inspect(
  tokens: readonly string[],
  onlyPids?: readonly number[],
  includeEnvironment = true,
) {
  if (tokens.length === 0) return new Map<string, JobProcess[]>();
  if (tokens.length > 256 || !tokens.every(validToken)) throw Error("Invalid job set");
  const windows = windowsJobHost;
  const raw = windows
    ? await windowsJobs(tokens)
    : await NodeUtil.promisify(NodeChildProcess.execFile)(
        "/bin/ps",
        [
          includeEnvironment ? "eww" : "-ww",
          ...(onlyPids ? ["-p", onlyPids.join(",")] : ["-U", String(process.getuid?.())]),
          "-o",
          "pid=,pgid=,lstart=,ucomm=,command=",
        ],
        { encoding: "utf8", timeout: 5000, maxBuffer: 32 * 1024 * 1024, env: { LC_ALL: "C" } },
      ).then((r) => r.stdout);
  return parseProcesses(raw, new Set(tokens), windows);
}

export const processHost = {
  inspect,
  async stop(token: string, saved: readonly JobProcess[]) {
    if (!validToken(token)) throw Error("Invalid job");
    if (windowsJobHost) {
      // The kernel checks membership on the job handle, never by numeric PID.
      await windowsJobs([token], true);
      return;
    }
    if (!saved.length) return;
    // ps appends the environment to argv. Reject any candidate whose
    // command line alone could have supplied our marker.
    const pids = saved.map((p) => p.pid);
    const argv = (await inspect([token], pids, false)).get(token) ?? [];
    const ambiguous = new Set(argv.map((p) => p.pid));
    const fresh = ((await inspect([token], pids)).get(token) ?? []).filter(
      (p) => !ambiguous.has(p.pid),
    );
    stopGroups(saved, fresh, (pid) => {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    });
  },
};
