// @effect-diagnostics nodeBuiltinImport:off - Inspect kernel processes outside the provider's scope.
import { jobMarker, posixJobs, type JobOwner, type ScanMetrics } from "./posixJobs.ts";
import type { ResolvedSpawnCommand } from "@t3tools/shared/shell";
import { windowsJobCommand, windowsJobs } from "./windowsJobs.ts";

// eslint-disable-next-line t3code/no-global-process-runtime -- Native job control must match the kernel even in a simulated provider environment.
export const windowsJobHost = process.platform === "win32";

export interface JobProcess {
  pid: number;
  started: string;
  executable: string;
  group: number;
  session?: number;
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
  env.SOLLA_JOB = windowsJobHost
    ? token
    : jobMarker({ token, thread_id: env.SOLLA_THREAD_ID ?? "" });
  return windowsJobHost ? windowsJobCommand(command, env) : command;
}

export function parseWindowsJobs(raw: string, tokens: ReadonlySet<string>, includeSelf = false) {
  const found = new Map<string, JobProcess[]>();
  if (raw.length > 32 * 1024 * 1024) throw Error("Process listing exceeds limit");
  const lines = raw.split(/\r?\n/u, 32769);
  if (lines.length > 32768) throw Error("Process count exceeds limit");
  for (const line of lines) {
    if (!line) continue;
    if (line.length > 1024 * 1024) throw Error("Process listing exceeds limit");
    const match = /^([a-f0-9]{32}) (\d+) (\d+) (.+)$/u.exec(line);
    if (!match) throw Error("Invalid job listing");
    const token = match[1];
    if (!token || !tokens.has(token)) continue;
    const pid = Number(match[2]);
    const started = match[3],
      executable = match[4];
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      pid > 2147483647 ||
      (!includeSelf && pid === process.pid) ||
      !started ||
      !executable ||
      executable.length > 2048
    )
      throw Error("Invalid job identity");
    const list = found.get(token) ?? [];
    list.push({ pid, group: 0, started, executable });
    found.set(token, list);
  }
  return found;
}

export const sameProcess = (a: JobProcess, b: JobProcess) =>
  a.pid === b.pid &&
  a.started === b.started &&
  a.executable === b.executable &&
  a.group === b.group &&
  a.session === b.session;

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
  // Other sessions cannot join this group. A worker that only leads a
  // group within a shared session gets an individual signal instead.
  const groups = new Set(
    exact.filter((p) => p.group === p.pid && p.session === p.pid && p.pid > 1).map((p) => p.pid),
  );
  for (const group of groups) signal(-group);
  for (const p of exact) if (!groups.has(p.group)) signal(p.pid);
}

async function inspect(
  owners: readonly JobOwner[],
  onlyPids?: readonly number[],
  metrics?: ScanMetrics,
) {
  if (!owners.length) return new Map<string, JobProcess[]>();
  if (
    owners.length > 256 ||
    owners.some((o) => !validToken(o.token) || !o.thread_id || o.thread_id.length > 512)
  )
    throw Error("Invalid job set");
  if (!windowsJobHost) return posixJobs(owners, onlyPids, metrics);
  const tokens = owners.map((o) => o.token);
  const listing = await windowsJobs(tokens);
  if (metrics) {
    metrics.scans++;
    metrics.bytes += Buffer.byteLength(listing);
  }
  return parseWindowsJobs(listing, new Set(tokens), onlyPids?.includes(process.pid));
}

function signalProcess(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export const processHost = {
  inspect,
  async stop(owner: JobOwner, saved: readonly JobProcess[], signal = signalProcess) {
    if (!validToken(owner.token) || !saved.length) return;
    if (windowsJobHost) {
      await windowsJobs([owner.token], saved[0]);
      return;
    }
    const fresh = await inspect(
      [owner],
      saved.map((p) => p.pid),
    );
    stopGroups(saved, fresh.get(owner.token) ?? [], signal);
  },
};
