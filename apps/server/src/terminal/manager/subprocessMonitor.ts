import { TerminalWriteError, type TerminalEvent } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import type * as ProcessRunner from "../../processRunner.ts";
import type * as PtyAdapter from "../PtyAdapter.ts";
import {
  AGENT_CLI_RESTORE_MAX_WAIT_MS,
  AGENT_CLI_RESTORE_MIN_DELAY_MS,
  AGENT_CLI_RESTORE_POLL_MS,
  agentCliCommandFromProcess,
  agentCliResumeShellInput,
  claudeActiveSessionFileName,
  claudeProjectDirectoryName,
  historyLooksLikeShellPrompt,
  isAgentCliCommand,
  normalizeChildCommandName,
  parseClaudeActiveSession,
  parseGrokActiveSessions,
  parseLsofNameLines,
  selectClaudeSessionId,
  sessionIdFromClaudeActiveSessions,
  sessionIdFromClaudeTranscriptPath,
  sessionIdFromGrokActiveSessions,
  sessionIdFromOpenFiles,
  sessionIdFromProcessArgs,
  shouldMarkAgentResumeOnRestore,
  shouldTypeAgentCliResume,
  type AgentCliResumeState,
  type ClaudeActiveSessionEntry,
} from "../agentCliResume.ts";
import {
  codexSessionForProcesses,
  parseCodexSessionOwners,
  windowsCodexSessionOwnersCommand,
  type CodexSessionOwner,
} from "../windowsCodexSessions.ts";
import {
  inspectWindowsSubprocessFromRows,
  parseWindowsCimProcessOutput,
  windowsProcessSnapshotCommand,
  type WindowsCimProcessRow,
  type WindowsSubprocessInspectResult,
} from "../windowsSubprocess.ts";
import {
  QUIET_SUBPROCESS_SNAPSHOT_EVERY_TICKS,
  TerminalSubprocessCheckError,
  advanceEventSequence,
  nowMillis,
  resolveHomeDir,
  sampleSessionWorking,
  terminalWireLabel,
  toSessionKey,
  truncateTerminalWireLabel,
  type TerminalManagerOptions,
  type TerminalManagerState,
  type TerminalSessionState,
  type TerminalSubprocessInspectResult,
} from "./sessionState.ts";

export interface PosixProcessRow {
  readonly pid: number;
  readonly parentPid: number;
  readonly command: string;
  readonly args: string;
}

export function parsePosixProcessSnapshot(stdout: string): ReadonlyArray<PosixProcessRow> {
  const rows: PosixProcessRow[] = [];
  for (const line of stdout.split(/\r?\n/g)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parentPid)) continue;
    rows.push({ pid, parentPid, command: match[3] ?? "", args: match[4] ?? "" });
  }
  return rows;
}

export function inspectPosixSubprocessFromRows(
  terminalPid: number,
  rows: ReadonlyArray<PosixProcessRow>,
): TerminalSubprocessInspectResult {
  const rowByPid = new Map(rows.map((row) => [row.pid, row] as const));
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    const children = childrenByParent.get(row.parentPid) ?? [];
    children.push(row.pid);
    childrenByParent.set(row.parentPid, children);
  }

  const firstChildPid = childrenByParent.get(terminalPid)?.[0];
  if (firstChildPid === undefined) {
    return { hasRunningSubprocess: false, childCommand: null, processIds: [] };
  }

  const processIds = new Set<number>([terminalPid]);
  const pending = [terminalPid];
  while (pending.length > 0) {
    const parentPid = pending.pop();
    if (parentPid === undefined) continue;
    for (const childPid of childrenByParent.get(parentPid) ?? []) {
      if (processIds.has(childPid)) continue;
      processIds.add(childPid);
      pending.push(childPid);
    }
  }

  const firstChild = rowByPid.get(firstChildPid);
  const firstCommand = firstChild ? normalizeChildCommandName(firstChild.command) : null;
  const firstArgs = firstChild?.args ?? "";
  let agentCommand = agentCliCommandFromProcess(firstCommand, firstArgs);
  let agentArgs = firstArgs.length > 0 ? firstArgs : null;
  if (agentCommand === null) {
    for (const processId of processIds) {
      if (processId === terminalPid || processId === firstChildPid) continue;
      const row = rowByPid.get(processId);
      if (!row) continue;
      const detected = agentCliCommandFromProcess(normalizeChildCommandName(row.command), row.args);
      if (!detected) continue;
      agentCommand = detected;
      agentArgs = row.args.length > 0 ? row.args : null;
      break;
    }
  }

  return {
    hasRunningSubprocess: true,
    childCommand: agentCommand ?? (firstCommand ? truncateTerminalWireLabel(firstCommand) : null),
    processIds: [...processIds],
    processArgs: agentArgs,
  };
}

function truncateWindowsInspectResult(
  result: WindowsSubprocessInspectResult,
): TerminalSubprocessInspectResult {
  return {
    hasRunningSubprocess: result.hasRunningSubprocess,
    childCommand: result.childCommand ? truncateTerminalWireLabel(result.childCommand) : null,
    processIds: result.processIds,
    processArgs: result.processArgs,
  };
}

function captureWindowsProcessSnapshot(
  processRunner: ProcessRunner.ProcessRunner["Service"],
  rootPids: readonly number[],
): Effect.Effect<ReadonlyArray<WindowsCimProcessRow>, TerminalSubprocessCheckError> {
  const roots = rootPids.filter((pid) => Number.isInteger(pid) && pid > 0);
  if (roots.length === 0) {
    return Effect.succeed([]);
  }
  return processRunner
    .run({
      // powershell.exe is a real executable — never spawn it through cmd.exe
      // shell mode, which would re-tokenize the `-Command` payload (pipes,
      // semicolons) before PowerShell ever sees it.
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", windowsProcessSnapshotCommand(roots)],
      timeout: "1500 millis",
      maxOutputBytes: 262_144,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      // A timed-out or failed snapshot is UNKNOWN, not "no children". Mapping
      // it to zero rows demoted every live agent pane at once (losing their
      // resume-on-restore marks) whenever the box was slow enough for the
      // 1.5s PowerShell budget to lapse.
      Effect.mapError(
        (cause) =>
          new TerminalSubprocessCheckError({
            cause,
            terminalPid: roots[0] ?? 0,
            command: "powershell",
          }),
      ),
      Effect.flatMap((result) =>
        result.code === 0
          ? Effect.succeed(parseWindowsCimProcessOutput(result.stdout))
          : Effect.fail(
              new TerminalSubprocessCheckError({
                cause: `powershell process snapshot exited with code ${String(result.code)}`,
                terminalPid: roots[0] ?? 0,
                command: "powershell",
              }),
            ),
      ),
    );
}

function windowsInspectSubprocess(
  processRunner: ProcessRunner.ProcessRunner["Service"],
  terminalPid: number,
  _platform: NodeJS.Platform,
): Effect.Effect<TerminalSubprocessInspectResult, TerminalSubprocessCheckError> {
  return captureWindowsProcessSnapshot(processRunner, [terminalPid]).pipe(
    Effect.map((rows) =>
      truncateWindowsInspectResult(inspectWindowsSubprocessFromRows(terminalPid, rows)),
    ),
  );
}

const capturePosixProcessSnapshot = Effect.fnUntraced(function* (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  terminalPid: number,
): Effect.fn.Return<ReadonlyArray<PosixProcessRow>, TerminalSubprocessCheckError> {
  const result = yield* processRunner
    .run({
      command: "ps",
      args: ["-axo", "pid=,ppid=,comm=,args="],
      timeout: "1 second",
      maxOutputBytes: 1024 * 1024,
      outputMode: "truncate",
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new TerminalSubprocessCheckError({
            cause,
            terminalPid,
            command: "ps",
          }),
      ),
    );
  if (result.code !== 0 || result.timedOut) {
    return yield* new TerminalSubprocessCheckError({
      cause: `ps process snapshot exited with code ${String(result.code)}`,
      terminalPid,
      command: "ps",
    });
  }
  return parsePosixProcessSnapshot(result.stdout);
});

const posixInspectSubprocess = Effect.fnUntraced(function* (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  terminalPid: number,
  _platform: NodeJS.Platform,
) {
  const rows = yield* capturePosixProcessSnapshot(processRunner, terminalPid);
  return inspectPosixSubprocessFromRows(terminalPid, rows);
});

function defaultSubprocessInspectorForPlatform(
  processRunner: ProcessRunner.ProcessRunner["Service"],
  platform: NodeJS.Platform,
) {
  return Effect.fnUntraced(function* (terminalPid: number) {
    if (!Number.isInteger(terminalPid) || terminalPid <= 0) {
      return { hasRunningSubprocess: false, childCommand: null, processIds: [] };
    }
    if (platform === "win32") {
      return yield* windowsInspectSubprocess(processRunner, terminalPid, platform);
    }
    return yield* posixInspectSubprocess(processRunner, terminalPid, platform);
  });
}

export interface SubprocessMonitorDeps {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly processRunner: ProcessRunner.ProcessRunner["Service"];
  readonly options: Pick<
    TerminalManagerOptions,
    "subprocessInspector" | "resolveAgentCliSessionId"
  >;
  readonly readManagerState: Effect.Effect<TerminalManagerState>;
  readonly modifyManagerState: <A>(
    f: (state: TerminalManagerState) => readonly [A, TerminalManagerState],
  ) => Effect.Effect<A>;
  readonly getSession: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<Option.Option<TerminalSessionState>>;
  readonly publishEvent: (event: TerminalEvent) => Effect.Effect<void>;
  readonly readAgentCliResumeState: (
    threadId: string,
    terminalId: string,
  ) => Effect.Effect<AgentCliResumeState | null>;
  readonly persistAgentCliResumeState: (
    threadId: string,
    terminalId: string,
    state: AgentCliResumeState,
  ) => Effect.Effect<void>;
  readonly clearSessionHistory: (session: TerminalSessionState) => Effect.Effect<void>;
  readonly registerTerminalProcesses: (input: {
    readonly threadId: string;
    readonly terminalId: string;
    readonly processIds: ReadonlyArray<number>;
  }) => Effect.Effect<void>;
  readonly touchTerminalAgentMcpCredential: (providerSessionId: string) => Effect.Effect<void>;
}

export function makeSubprocessMonitor(deps: SubprocessMonitorDeps) {
  const {
    fileSystem,
    path,
    platform,
    baseEnv,
    processRunner,
    options,
    readManagerState,
    modifyManagerState,
    getSession,
    publishEvent,
    readAgentCliResumeState,
    persistAgentCliResumeState,
    clearSessionHistory,
    registerTerminalProcesses,
    touchTerminalAgentMcpCredential,
  } = deps;

  const subprocessInspector =
    options.subprocessInspector ?? defaultSubprocessInspectorForPlatform(processRunner, platform);

  const listOpenFiles = Effect.fn("terminal.listOpenFiles")(function* (
    processIds: ReadonlyArray<number>,
  ): Effect.fn.Return<ReadonlyArray<string>> {
    const pids = processIds.filter((pid) => Number.isInteger(pid) && pid > 0);
    if (pids.length === 0 || platform === "win32") {
      return [];
    }
    const result = yield* processRunner
      .run({
        command: "lsof",
        args: ["-Fn", "-p", pids.join(",")],
        timeout: "1 second",
        maxOutputBytes: 262_144,
        outputMode: "truncate",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (result === null || result.code !== 0) {
      return [];
    }
    return parseLsofNameLines(result.stdout);
  });

  const defaultResolveAgentCliSessionId = Effect.fn("terminal.defaultResolveAgentCliSessionId")(
    function* (input: {
      readonly command: string;
      readonly processIds: ReadonlyArray<number>;
      readonly processArgs: string | null;
      readonly preferredSessionId?: string | null;
    }): Effect.fn.Return<string | null> {
      const fromArgs = sessionIdFromProcessArgs(input.command, input.processArgs);
      if (fromArgs) {
        return fromArgs;
      }
      const command = input.command.trim().toLowerCase();
      const homeDir = resolveHomeDir(baseEnv);
      if (command === "grok") {
        const grokHome =
          (baseEnv.GROK_HOME ?? "").trim() || (homeDir ? path.join(homeDir, ".grok") : "");
        if (grokHome.length > 0) {
          const raw = yield* fileSystem
            .readFileString(path.join(grokHome, "active_sessions.json"))
            .pipe(Effect.catch(() => Effect.succeed("")));
          const fromActive = sessionIdFromGrokActiveSessions(
            input.processIds,
            parseGrokActiveSessions(raw),
          );
          if (fromActive) {
            return fromActive;
          }
        }
      }
      if (command === "claude") {
        // Claude 2.1 no longer keeps the jsonl transcript as an open fd, so
        // lsof never sees a session id. It does write ~/.claude/sessions/<pid>.json
        // for each live process — the analog of Grok's active_sessions.json.
        const claudeHome =
          (baseEnv.CLAUDE_CONFIG_DIR ?? "").trim() ||
          (homeDir.length > 0 ? path.join(homeDir, ".claude") : "");
        if (claudeHome.length > 0) {
          const entries = yield* Effect.forEach(
            input.processIds.filter((pid) => Number.isInteger(pid) && pid > 0),
            (pid) =>
              fileSystem
                .readFileString(path.join(claudeHome, "sessions", claudeActiveSessionFileName(pid)))
                .pipe(
                  Effect.map(parseClaudeActiveSession),
                  Effect.catch(() => Effect.succeed(null)),
                ),
            { concurrency: "unbounded" },
          );
          const fromActive = sessionIdFromClaudeActiveSessions(
            input.processIds,
            entries.filter((entry): entry is ClaudeActiveSessionEntry => entry !== null),
          );
          if (fromActive) {
            return fromActive;
          }
        }
      }
      const openFiles = yield* listOpenFiles(input.processIds);
      if (command === "claude") {
        const transcripts = yield* Effect.forEach(
          openFiles.filter((filePath) => sessionIdFromClaudeTranscriptPath(filePath) !== null),
          (filePath) =>
            fileSystem.stat(filePath).pipe(
              Effect.map((info) => ({ path: filePath, bytes: Number(info.size) })),
              Effect.catch(() => Effect.succeed({ path: filePath, bytes: 0 })),
            ),
          { concurrency: "unbounded" },
        );
        return selectClaudeSessionId({
          ...(input.preferredSessionId !== undefined
            ? { preferredSessionId: input.preferredSessionId }
            : {}),
          transcripts,
        });
      }
      return sessionIdFromOpenFiles(command, openFiles, input.preferredSessionId);
    },
  );
  const resolveAgentCliSessionId =
    options.resolveAgentCliSessionId ?? defaultResolveAgentCliSessionId;

  const abandonAgentCliResume = Effect.fn("terminal.abandonAgentCliResume")(function* (
    session: TerminalSessionState,
    state: AgentCliResumeState,
  ) {
    yield* persistAgentCliResumeState(session.threadId, session.terminalId, {
      command: state.command,
      sessionId: state.sessionId,
      resumeOnRestore: false,
    });
    if (session.history.length > 0) {
      yield* clearSessionHistory(session);
    }
  });

  const resolveClaudeSessionIdFromProject = Effect.fn("terminal.resolveClaudeSessionIdFromProject")(
    function* (cwd: string, preferredSessionId?: string | null): Effect.fn.Return<string | null> {
      const homeDir = resolveHomeDir(baseEnv);
      const claudeHome =
        (baseEnv.CLAUDE_CONFIG_DIR ?? "").trim() ||
        (homeDir.length > 0 ? path.join(homeDir, ".claude") : "");
      const projectName = claudeProjectDirectoryName(cwd);
      if (claudeHome.length === 0 || projectName.length === 0) {
        return preferredSessionId?.trim() ? preferredSessionId.trim() : null;
      }
      const projectDir = path.join(claudeHome, "projects", projectName);
      const names = yield* fileSystem
        .readDirectory(projectDir)
        .pipe(Effect.catch(() => Effect.succeed([])));
      const transcriptPaths = names
        .map((name) => path.join(projectDir, name))
        .filter((filePath) => sessionIdFromClaudeTranscriptPath(filePath) !== null);
      const transcripts = yield* Effect.forEach(
        transcriptPaths,
        (filePath) =>
          fileSystem.stat(filePath).pipe(
            Effect.map((info) => ({ path: filePath, bytes: Number(info.size) })),
            Effect.catch(() => Effect.succeed({ path: filePath, bytes: 0 })),
          ),
        { concurrency: "unbounded" },
      );
      return selectClaudeSessionId({
        ...(preferredSessionId !== undefined ? { preferredSessionId } : {}),
        transcripts,
      });
    },
  );

  const restoreAgentCliAfterStart = Effect.fn("terminal.restoreAgentCliAfterStart")(function* (
    session: TerminalSessionState,
  ) {
    const state = yield* readAgentCliResumeState(session.threadId, session.terminalId);
    if (!state?.resumeOnRestore) {
      return;
    }
    let sessionId = state.sessionId;
    if (
      state.command.trim().toLowerCase() === "claude" &&
      (sessionId === null || sessionId.length === 0)
    ) {
      sessionId = yield* resolveClaudeSessionIdFromProject(session.cwd, state.sessionId);
    }
    const input = agentCliResumeShellInput(state.command, sessionId);
    if (input === null) {
      yield* abandonAgentCliResume(session, state);
      return;
    }

    let elapsedMs = 0;
    let live = session;
    while (elapsedMs < AGENT_CLI_RESTORE_MAX_WAIT_MS) {
      yield* Effect.sleep(`${AGENT_CLI_RESTORE_POLL_MS} millis`);
      elapsedMs += AGENT_CLI_RESTORE_POLL_MS;
      const current = yield* getSession(session.threadId, session.terminalId);
      if (Option.isNone(current) || current.value.status !== "running" || !current.value.process) {
        yield* abandonAgentCliResume(session, state);
        return;
      }
      live = current.value;
      if (
        !shouldTypeAgentCliResume({
          targetCommand: state.command,
          runningCommand: live.childCommandLabel,
        })
      ) {
        yield* persistAgentCliResumeState(session.threadId, session.terminalId, {
          command: state.command,
          sessionId: state.sessionId,
          resumeOnRestore: false,
        });
        return;
      }
      if (elapsedMs < AGENT_CLI_RESTORE_MIN_DELAY_MS) {
        continue;
      }
      if (historyLooksLikeShellPrompt(live.history) || elapsedMs >= AGENT_CLI_RESTORE_MAX_WAIT_MS) {
        break;
      }
    }

    if (Option.isNone(yield* getSession(session.threadId, session.terminalId))) {
      yield* abandonAgentCliResume(session, state);
      return;
    }
    if (live.status !== "running" || !live.process) {
      yield* abandonAgentCliResume(live, state);
      return;
    }

    const process = live.process;
    const written = yield* Effect.try({
      try: () => {
        process.write(input);
        return true;
      },
      catch: (cause) =>
        new TerminalWriteError({
          threadId: session.threadId,
          terminalId: session.terminalId,
          terminalPid: process.pid,
          cause,
        }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to restore agent CLI in terminal", {
          threadId: session.threadId,
          terminalId: session.terminalId,
          command: state.command,
          error,
        }).pipe(Effect.as(false)),
      ),
    );
    if (!written) {
      yield* abandonAgentCliResume(live, state);
      return;
    }
    yield* persistAgentCliResumeState(session.threadId, session.terminalId, {
      command: state.command,
      sessionId: state.sessionId,
      resumeOnRestore: false,
    });
  });

  let windowsCodexOwnerCache: { key: string; owners: ReadonlyArray<CodexSessionOwner> } | null =
    null;
  let windowsCodexOwnerAttemptAt = -Infinity;
  const readWindowsCodexOwners = Effect.fn("terminal.readWindowsCodexOwners")(function* (
    processIds: ReadonlyArray<number>,
    force = false,
  ) {
    if (processIds.length === 0) return [] as ReadonlyArray<CodexSessionOwner>;
    const home = (baseEnv.CODEX_HOME ?? "").trim() || path.join(resolveHomeDir(baseEnv), ".codex");
    const directory = path.join(home, "thread-writer-locks");
    const names = yield* fileSystem
      .readDirectory(directory)
      .pipe(Effect.catch(() => Effect.succeed([] as string[])));
    const key =
      names
        .filter((name) => /^[\da-f-]+\.lock$/i.test(name))
        .sort()
        .join(",") +
      ":" +
      [...processIds].sort((a, b) => a - b).join(",");
    const cachedOwners = windowsCodexOwnerCache;
    if (
      cachedOwners?.key === key &&
      processIds.every((pid) => cachedOwners.owners.some((owner) => owner.pid === pid))
    )
      return cachedOwners.owners;
    const now = yield* nowMillis;
    if (!force && now - windowsCodexOwnerAttemptAt < 3_000)
      return [] as ReadonlyArray<CodexSessionOwner>;
    windowsCodexOwnerAttemptAt = now;
    const result = yield* processRunner
      .run({
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          windowsCodexSessionOwnersCommand(directory),
        ],
        timeout: "3 seconds",
        maxOutputBytes: 65_536,
        outputMode: "truncate",
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (result?.code !== 0) return [] as ReadonlyArray<CodexSessionOwner>;
    const owners = parseCodexSessionOwners(result.stdout);
    windowsCodexOwnerCache = { key, owners };
    return owners;
  });

  // An idle shell's process table does not change, yet the snapshot spawned
  // `ps` (or a CIM query on Windows) every second for as long as a terminal
  // was open. A session is quiet once two snapshots in a row saw no child and
  // no output or events in between; the same PTY process guards against a
  // restarted shell inheriting the state.
  const quietSessions = new WeakMap<
    TerminalSessionState,
    { readonly process: PtyAdapter.PtyProcess | null; readonly mark: string; readonly idle: number }
  >();
  let skippedQuietTicks = 0;
  const terminalActivityMark = (session: TerminalSessionState) =>
    `${session.eventSequence}:${session.lastDataAtMs ?? ""}`;
  const isQuietSession = (session: TerminalSessionState) => {
    const quiet = quietSessions.get(session);
    return (
      quiet !== undefined &&
      quiet.idle >= 2 &&
      quiet.process === session.process &&
      quiet.mark === terminalActivityMark(session) &&
      !session.hasRunningSubprocess &&
      !session.working
    );
  };
  const recordQuietSessions = (
    before: ReadonlyArray<{
      readonly session: TerminalSessionState;
      readonly process: PtyAdapter.PtyProcess | null;
      readonly mark: string;
    }>,
  ) => {
    for (const { session, process, mark } of before) {
      const previous = quietSessions.get(session);
      if (
        session.status !== "running" ||
        session.process !== process ||
        session.hasRunningSubprocess ||
        terminalActivityMark(session) !== mark
      ) {
        quietSessions.delete(session);
        continue;
      }
      const continues = previous?.process === process && previous.mark === mark;
      quietSessions.set(session, { process, mark, idle: (continues ? previous.idle : 0) + 1 });
    }
  };

  const pollSubprocessActivity = Effect.fn("terminal.pollSubprocessActivity")(function* (
    force = false,
  ) {
    const state = yield* readManagerState;
    const runningSessions = [...state.sessions.values()].filter(
      (session): session is TerminalSessionState & { pid: number } =>
        session.status === "running" && Number.isInteger(session.pid),
    );

    if (runningSessions.length === 0) {
      return;
    }

    yield* Effect.forEach(
      runningSessions,
      (session) =>
        session.agentMcpProviderSessionId
          ? touchTerminalAgentMcpCredential(session.agentMcpProviderSessionId)
          : Effect.void,
      { discard: true },
    );

    const applySubprocessInspect = Effect.fn("terminal.applySubprocessInspect")(function* (
      session: TerminalSessionState & { pid: number },
      inspectResult: Option.Option<TerminalSubprocessInspectResult>,
      windowsSessionId?: string | null,
    ) {
      if (Option.isNone(inspectResult)) {
        return;
      }

      const terminalPid = session.pid;
      const next = inspectResult.value;
      const previousAgentCommand = isAgentCliCommand(session.childCommandLabel)
        ? session.childCommandLabel
        : null;
      const previousWasRunningAgent = session.hasRunningSubprocess && previousAgentCommand !== null;
      yield* registerTerminalProcesses({
        threadId: session.threadId,
        terminalId: session.terminalId,
        processIds: next.processIds,
      });
      const nextChildLabel = next.hasRunningSubprocess ? next.childCommand : null;
      const inspectNowMs = yield* nowMillis;
      const event = yield* modifyManagerState((state) => {
        const liveSession: Option.Option<TerminalSessionState> = Option.fromNullishOr(
          state.sessions.get(toSessionKey(session.threadId, session.terminalId)),
        );
        if (
          Option.isNone(liveSession) ||
          liveSession.value.status !== "running" ||
          liveSession.value.pid !== terminalPid ||
          (liveSession.value.hasRunningSubprocess === next.hasRunningSubprocess &&
            liveSession.value.childCommandLabel === nextChildLabel &&
            !sampleSessionWorking(liveSession.value, inspectNowMs))
        ) {
          return [Option.none(), state] as const;
        }

        liveSession.value.hasRunningSubprocess = next.hasRunningSubprocess;
        liveSession.value.childCommandLabel = nextChildLabel;
        sampleSessionWorking(liveSession.value, inspectNowMs);
        const eventStamp = advanceEventSequence(liveSession.value);

        return [
          Option.some({
            type: "activity" as const,
            threadId: liveSession.value.threadId,
            terminalId: liveSession.value.terminalId,
            sequence: eventStamp.sequence,
            hasRunningSubprocess: next.hasRunningSubprocess,
            label: terminalWireLabel(liveSession.value),
          }),
          state,
        ] as const;
      });

      if (Option.isSome(event)) {
        yield* publishEvent(event.value);
      }

      const nextIsAgent = next.hasRunningSubprocess && isAgentCliCommand(next.childCommand);
      const previousSessionId = session.agentCliSessionId;
      const sessionId = nextIsAgent
        ? (windowsSessionId ??
          (yield* resolveAgentCliSessionId({
            command: next.childCommand,
            processIds: next.processIds,
            processArgs: next.processArgs ?? null,
            preferredSessionId: previousSessionId,
          })) ??
          previousSessionId)
        : null;
      if (
        nextIsAgent &&
        (next.childCommand !== previousAgentCommand || sessionId !== previousSessionId)
      ) {
        session.agentCliSessionId = sessionId;
        yield* persistAgentCliResumeState(session.threadId, session.terminalId, {
          command: next.childCommand,
          sessionId,
          resumeOnRestore: shouldMarkAgentResumeOnRestore(next.childCommand, sessionId),
        });
      } else if (previousWasRunningAgent && !next.hasRunningSubprocess) {
        yield* persistAgentCliResumeState(session.threadId, session.terminalId, {
          command: previousAgentCommand,
          sessionId: previousSessionId,
          resumeOnRestore: false,
        });
      }
    });

    const checkSubprocessActivity = Effect.fn("terminal.checkSubprocessActivity")(function* (
      session: TerminalSessionState & { pid: number },
    ) {
      const inspectResult = yield* subprocessInspector(session.pid).pipe(
        Effect.map(Option.some),
        Effect.catch((reason) =>
          Effect.logWarning("failed to check terminal subprocess activity", {
            threadId: session.threadId,
            terminalId: session.terminalId,
            terminalPid: session.pid,
            reason,
          }).pipe(Effect.as(Option.none<TerminalSubprocessInspectResult>())),
        ),
      );
      yield* applySubprocessInspect(session, inspectResult);
    });

    if (options.subprocessInspector === undefined) {
      if (
        !force &&
        runningSessions.every(isQuietSession) &&
        skippedQuietTicks < QUIET_SUBPROCESS_SNAPSHOT_EVERY_TICKS - 1
      ) {
        skippedQuietTicks += 1;
        return;
      }
      skippedQuietTicks = 0;
    }
    const beforeSnapshot = runningSessions.map((session) => ({
      session,
      process: session.process,
      mark: terminalActivityMark(session),
    }));

    if (platform === "win32" && options.subprocessInspector === undefined) {
      const snapshot = yield* captureWindowsProcessSnapshot(
        processRunner,
        runningSessions.map((session) => session.pid),
      ).pipe(
        Effect.map(Option.some),
        Effect.catch((reason) =>
          Effect.logWarning("failed to snapshot Windows terminal processes", { reason }).pipe(
            Effect.as(Option.none<ReadonlyArray<WindowsCimProcessRow>>()),
          ),
        ),
      );
      if (Option.isNone(snapshot)) {
        return;
      }
      const inspected = runningSessions.map((session) => ({
        session,
        result: truncateWindowsInspectResult(
          inspectWindowsSubprocessFromRows(session.pid, snapshot.value),
        ),
      }));
      const codexPids = snapshot.value
        .filter(
          (row) =>
            agentCliCommandFromProcess(normalizeChildCommandName(row.name), row.commandLine) ===
            "codex",
        )
        .map((row) => row.pid);
      const codexOwners = yield* readWindowsCodexOwners(codexPids, force);
      yield* Effect.forEach(
        inspected,
        ({ session, result }) =>
          applySubprocessInspect(
            session,
            Option.some(result),
            result.childCommand === "codex"
              ? codexSessionForProcesses(codexOwners, result.processIds)
              : null,
          ),
        { concurrency: "unbounded", discard: true },
      );
      recordQuietSessions(beforeSnapshot);
      return;
    }

    if (options.subprocessInspector === undefined) {
      const snapshot = yield* capturePosixProcessSnapshot(
        processRunner,
        runningSessions[0]?.pid ?? 0,
      ).pipe(
        Effect.map(Option.some),
        Effect.catch((reason) =>
          Effect.logWarning("failed to snapshot terminal processes", { reason }).pipe(
            Effect.as(Option.none<ReadonlyArray<PosixProcessRow>>()),
          ),
        ),
      );
      if (Option.isNone(snapshot)) {
        return;
      }
      yield* Effect.forEach(
        runningSessions,
        (session) =>
          applySubprocessInspect(
            session,
            Option.some(inspectPosixSubprocessFromRows(session.pid, snapshot.value)),
          ),
        { concurrency: "unbounded", discard: true },
      );
      recordQuietSessions(beforeSnapshot);
      return;
    }

    yield* Effect.forEach(runningSessions, checkSubprocessActivity, {
      concurrency: "unbounded",
      discard: true,
    });
  });

  const hasRunningSessions = readManagerState.pipe(
    Effect.map((state) =>
      [...state.sessions.values()].some((session) => session.status === "running"),
    ),
  );

  return {
    pollSubprocessActivity,
    hasRunningSessions,
    restoreAgentCliAfterStart,
  };
}

export type TerminalSubprocessMonitor = ReturnType<typeof makeSubprocessMonitor>;
