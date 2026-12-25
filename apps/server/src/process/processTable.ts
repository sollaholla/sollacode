import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";

import * as ProcessRunner from "../processRunner.ts";

/** One running process. Command lines are never read: they can hold secrets. */
export interface ProcessTableRow {
  readonly pid: number;
  readonly parentPid: number;
  /** When the process started, to the second on macOS and Linux. */
  readonly startedAtMs: number;
}

/** What tells a process apart from a later one that was given the same number. */
export type ProcessIdentity = Pick<ProcessTableRow, "pid" | "startedAtMs">;

/**
 * Two readings of one start time can differ by a second on Linux, where it is
 * worked out from the time since boot.
 */
const START_TIME_TOLERANCE_MS = 2_000;

export const isSameProcess = (left: ProcessIdentity, right: ProcessIdentity): boolean =>
  left.pid === right.pid &&
  Math.abs(left.startedAtMs - right.startedAtMs) <= START_TIME_TOLERANCE_MS;

export class ProcessTableReadError extends Schema.TaggedErrorClass<ProcessTableReadError>()(
  "ProcessTableReadError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Could not read the running processes: ${this.detail}`;
  }
}

export type ReadProcessTable = Effect.Effect<ReadonlyArray<ProcessTableRow>, ProcessTableReadError>;

const READ_TIMEOUT = Duration.seconds(20);
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
foreach ($p in Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate) {
  if ($null -eq $p.CreationDate) { continue }
  $started = [long]($p.CreationDate.ToUniversalTime() - $epoch).TotalMilliseconds
  '{0} {1} {2}' -f $p.ProcessId, $p.ParentProcessId, $started
}
`.trim();

const toRow = (pid: string, parentPid: string, startedAtMs: number): ProcessTableRow | null => {
  const row = { pid: Number(pid), parentPid: Number(parentPid), startedAtMs };
  return Number.isSafeInteger(row.pid) && row.pid > 0 && Number.isSafeInteger(startedAtMs)
    ? row
    : null;
};

/** `<pid> <parent pid> <start in ms>` lines from the Windows script. */
export function parseWindowsProcessTable(output: string): ReadonlyArray<ProcessTableRow> {
  return output.split(/\r?\n/u).flatMap((line) => {
    const match = /^(\d{1,10}) (\d{1,10}) (\d{1,16})$/u.exec(line.trim());
    const row = match ? toRow(match[1]!, match[2]!, Number(match[3])) : null;
    return row ? [row] : [];
  });
}

/** `ps -axo pid=,ppid=,lstart=` lines, printed in UTC and the C locale. */
export function parsePosixProcessTable(output: string): ReadonlyArray<ProcessTableRow> {
  return output.split("\n").flatMap((line) => {
    const match =
      /^\s*(\d{1,10})\s+(\d{1,10})\s+[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})\s*$/u.exec(
        line,
      );
    if (!match) return [];
    const started = DateTime.make(`${match[4]} ${match[3]} ${match[6]} ${match[5]} GMT`);
    if (Option.isNone(started)) return [];
    const row = toRow(match[1]!, match[2]!, DateTime.toEpochMillis(started.value));
    return row ? [row] : [];
  });
}

/** Reads every running process on this computer with the tool the system ships. */
export const makeReadProcessTable: Effect.Effect<
  ReadProcessTable,
  never,
  ProcessRunner.ProcessRunner
> = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const windows = (yield* HostProcessPlatform) === "win32";
  const command = windows
    ? {
        command: "powershell.exe",
        args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT],
      }
    : {
        command: "ps",
        args: ["-axo", "pid=,ppid=,lstart="],
        env: { ...scrubServerProcessEnv(process.env), LC_ALL: "C", TZ: "UTC0" },
        extendEnv: false,
      };
  return Effect.gen(function* () {
    const result = yield* runner
      .run({ ...command, timeout: READ_TIMEOUT, maxOutputBytes: MAX_OUTPUT_BYTES })
      .pipe(
        Effect.mapError((cause) => new ProcessTableReadError({ detail: cause.message, cause })),
      );
    const rows =
      result.code === 0
        ? (windows ? parseWindowsProcessTable : parsePosixProcessTable)(result.stdout)
        : [];
    // This server is always in the list, so an empty one was not understood.
    // Taking it for the truth would report every process as ended.
    if (rows.length === 0) {
      return yield* new ProcessTableReadError({
        detail: `the system's list was empty or unreadable (exit code ${result.code})`,
      });
    }
    return rows;
  });
});
