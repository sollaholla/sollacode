/**
 * In-process PortScanner implementation.
 *
 * macOS/Linux: parses `lsof -iTCP -sTCP:LISTEN -P -n -F pcn` (-F output is a
 * stable line-prefixed field format; this is the only `lsof` flag set we rely
 * on).
 *
 * Windows / lsof missing: checks a curated list of common dev ports through
 * the shared Net service.
 *
 * Polling is reference-counted via scoped `retain`. A single layer-scoped fiber
 * polls forever, but each tick is a no-op when the retain count is zero.
 */
import * as NodeOS from "node:os";

import {
  PreviewStopLocalServerError,
  ThreadId,
  type DiscoveredLocalServer,
  type PreviewStopLocalServerInput,
  type PreviewStopLocalServerResult,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Net from "@t3tools/shared/Net";
import { LSOF_LOCAL_HOST_TOKENS } from "@t3tools/shared/preview";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";

import * as ProcessRunner from "../processRunner.ts";
import {
  describeLocalServer,
  parseLaunchctlList,
  parseLsofCwd,
  parsePsArgs,
  parsePsThreadTags,
  parseWindowsCommandLines,
  type LocalServerDetails,
} from "./localServerDetails.ts";

export class PortDiscovery extends Context.Service<
  PortDiscovery,
  {
    readonly scan: () => Effect.Effect<ReadonlyArray<DiscoveredLocalServer>>;
    readonly getLatestOrScan: Effect.Effect<ReadonlyArray<DiscoveredLocalServer>>;
    readonly subscribe: (
      listener: (servers: ReadonlyArray<DiscoveredLocalServer>) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly retain: Effect.Effect<void, never, Scope.Scope>;
    readonly registerTerminalProcesses: (input: {
      readonly threadId: string;
      readonly terminalId: string;
      readonly processIds: ReadonlyArray<number>;
    }) => Effect.Effect<void>;
    readonly unregisterTerminal: (input: {
      readonly threadId: string;
      readonly terminalId: string;
    }) => Effect.Effect<void>;
    /**
     * Stops the process listening on a port, if it is still the one the
     * person saw. Asks politely first and kills it after a few seconds.
     */
    readonly stop: (
      input: PreviewStopLocalServerInput,
    ) => Effect.Effect<PreviewStopLocalServerResult, PreviewStopLocalServerError>;
  }
>()("t3/preview/PortScanner/PortDiscovery") {}

export const COMMON_DEV_PORTS: ReadonlyArray<number> = Object.freeze([
  3000, 3001, 3333, 4173, 4200, 4321, 5000, 5173, 5174, 5175, 5500, 8000, 8080, 8081, 8888, 9000,
]);

const POLL_INTERVAL = Duration.seconds(3);
const DETAILS_TIMEOUT_MS = 5_000;
/** How long a server gets to exit after SIGTERM, and then after SIGKILL. */
const STOP_GRACE_MS = 4_000;
const KILL_GRACE_MS = 2_000;
const STOP_POLL_MS = 150;
const LSOF_TIMEOUT_MS = 5_000;
const WINDOWS_LISTENER_TIMEOUT_MS = 5_000;

type Listener = (servers: ReadonlyArray<DiscoveredLocalServer>) => Effect.Effect<void>;

interface ScannerState {
  readonly lastSnapshot: ReadonlyArray<DiscoveredLocalServer>;
  readonly hasSnapshot: boolean;
  readonly snapshotVersion: number;
  readonly listeners: ReadonlySet<Listener>;
  readonly terminalProcesses: ReadonlyMap<
    string,
    {
      readonly owner: TerminalProcessOwner;
      readonly processIds: ReadonlySet<number>;
    }
  >;
  readonly retainCount: number;
}

interface TerminalProcessOwner {
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

const terminalOwnerKey = (owner: {
  readonly threadId: string;
  readonly terminalId: string;
}): string => `${owner.threadId}\u0000${owner.terminalId}`;

const parseLsofOutput = (
  raw: string,
  terminalByProcessId: ReadonlyMap<number, TerminalProcessOwner> = new Map(),
): ReadonlyArray<DiscoveredLocalServer> => {
  const seen = new Map<string, DiscoveredLocalServer>();
  let pid: number | null = null;
  let processName: string | null = null;

  for (const line of raw.split("\n")) {
    if (line.length === 0) continue;
    const tag = line.charAt(0);
    const value = line.slice(1);
    if (tag === "p") {
      const parsed = Number.parseInt(value, 10);
      pid = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      processName = null;
      continue;
    }
    if (tag === "c") {
      processName = value.trim() || null;
      continue;
    }
    if (tag === "n") {
      const portMatch = parsePortFromLsofName(value);
      if (portMatch == null) continue;
      const url = `http://localhost:${portMatch}`;
      const key = `localhost:${portMatch}`;
      if (seen.has(key)) continue;
      seen.set(key, {
        host: "localhost",
        port: portMatch,
        url,
        processName,
        pid,
        terminal: pid === null ? null : (terminalByProcessId.get(pid) ?? null),
      });
    }
  }

  return Array.from(seen.values()).toSorted((a, b) => a.port - b.port);
};

const parsePortFromLsofName = (name: string): number | null => {
  // Examples: "*:5173", "127.0.0.1:5173", "[::1]:5173", "localhost:5173",
  //           "192.168.1.10:5173 (LISTEN)" — we only care if the host part is local.
  const trimmed = name.split(" ", 1)[0]?.trim() ?? "";
  if (trimmed.length === 0) return null;
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon < 0) return null;
  const hostPart = trimmed.slice(0, lastColon);
  const portPart = trimmed.slice(lastColon + 1);
  if (!LSOF_LOCAL_HOST_TOKENS.has(hostPart)) return null;
  const port = Number.parseInt(portPart, 10);
  if (!Number.isFinite(port) || port <= 0 || port >= 65536) return null;
  return port;
};

const parseWindowsListenerOutput = (
  raw: string,
  terminalByProcessId: ReadonlyMap<number, TerminalProcessOwner> = new Map(),
): ReadonlyArray<DiscoveredLocalServer> => {
  const seen = new Map<number, DiscoveredLocalServer>();
  for (const line of raw.split(/\r?\n/g)) {
    const [hostRaw, portRaw, pidRaw, processNameRaw] = line.trim().split("|", 4);
    const host = hostRaw?.trim() ?? "";
    if (!LSOF_LOCAL_HOST_TOKENS.has(host) && host !== "::") continue;
    const port = Number(portRaw);
    const pid = Number(pidRaw);
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) continue;
    const normalizedPid = Number.isInteger(pid) && pid > 0 ? pid : null;
    if (seen.has(port)) continue;
    seen.set(port, {
      host: "localhost",
      port,
      url: `http://localhost:${port}`,
      processName: processNameRaw?.trim() || null,
      pid: normalizedPid,
      terminal: normalizedPid === null ? null : (terminalByProcessId.get(normalizedPid) ?? null),
    });
  }
  return [...seen.values()].toSorted((left, right) => left.port - right.port);
};

const serversEqual = (
  left: ReadonlyArray<DiscoveredLocalServer>,
  right: ReadonlyArray<DiscoveredLocalServer>,
): boolean => {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (!a || !b) return false;
    if (
      a.host !== b.host ||
      a.port !== b.port ||
      a.url !== b.url ||
      a.processName !== b.processName ||
      a.pid !== b.pid ||
      a.terminal?.threadId !== b.terminal?.threadId ||
      a.terminal?.terminalId !== b.terminal?.terminalId ||
      a.label !== b.label ||
      a.project !== b.project ||
      a.command !== b.command ||
      a.stoppable !== b.stoppable ||
      a.kind !== b.kind ||
      a.startedByThreadId !== b.startedByThreadId
    ) {
      return false;
    }
  }
  return true;
};

export const make = Effect.gen(function* PortDiscoveryMake() {
  const net = yield* Net.NetService;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const hostPlatform = yield* HostProcessPlatform;
  const stateRef = yield* Ref.make<ScannerState>({
    lastSnapshot: [],
    hasSnapshot: false,
    snapshotVersion: 0,
    listeners: new Set(),
    terminalProcesses: new Map(),
    retainCount: 0,
  });
  let nextScanVersion = 0;

  // Solla Code's own server, and the desktop app that started it. Stopping
  // either would close the window the Stop button is in.
  const protectedPids = new Set(
    [process.pid, process.ppid].filter((pid) => Number.isInteger(pid) && pid > 1),
  );
  const home = (() => {
    try {
      return NodeOS.homedir();
    } catch {
      return null;
    }
  })();
  // A process's command line and folder don't change while it runs, so each
  // is read once per process instead of every three seconds.
  const detailsCache = new Map<
    number,
    {
      readonly processName: string | null;
      readonly details: LocalServerDetails;
      readonly startedByThreadId: string | null;
    }
  >();

  const runForText = (command: string, args: ReadonlyArray<string>) =>
    processRunner
      .run({
        command,
        args,
        timeout: Duration.millis(DETAILS_TIMEOUT_MS),
        maxOutputBytes: 1024 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((result) => result.stdout),
        Effect.catchTags({
          ProcessSpawnError: () => Effect.succeed(""),
          ProcessStdinError: () => Effect.succeed(""),
          ProcessOutputLimitError: () => Effect.succeed(""),
          ProcessReadError: () => Effect.succeed(""),
          ProcessTimeoutError: () => Effect.succeed(""),
        }),
      );

  const readDetails = Effect.fn("PortDiscovery.readDetails")(function* (
    processes: ReadonlyArray<{ readonly pid: number; readonly processName: string | null }>,
  ) {
    const pids = processes.map((entry) => entry.pid);
    let commandLines: ReadonlyMap<number, string>;
    let folders: ReadonlyMap<number, string> = new Map();
    // Windows keeps other processes' environments out of reach of a plain
    // query, so its servers are traced only through Solla's terminals.
    let threadTags: ReadonlyMap<number, string> = new Map();
    if (hostPlatform === "win32") {
      const filter = pids.map((pid) => `ProcessId=${pid}`).join(" OR ");
      const raw = yield* runForText("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { Write-Output "$($_.ProcessId)|$($_.CommandLine)" }`,
      ]);
      commandLines = parseWindowsCommandLines(raw);
    } else {
      const list = pids.join(",");
      const [args, cwd, environments] = yield* Effect.all(
        [
          runForText("ps", ["-o", "pid=,args=", "-p", list]),
          runForText("lsof", ["-a", "-d", "cwd", "-p", list, "-F", "pn"]),
          // `e` appends each process's environment. macOS hides it for its
          // own signed programs, which no agent's dev server is.
          runForText("ps", ["eww", "-o", "pid=,command=", "-p", list]),
        ],
        { concurrency: 3 },
      );
      commandLines = parsePsArgs(args);
      folders = parseLsofCwd(cwd);
      threadTags = parsePsThreadTags(environments);
    }
    for (const { pid, processName } of processes) {
      detailsCache.set(pid, {
        processName,
        startedByThreadId: threadTags.get(pid) ?? null,
        details: describeLocalServer({
          processName,
          commandLine: commandLines.get(pid) ?? null,
          cwd: folders.get(pid) ?? null,
          home,
        }),
      });
    }
  });

  const withDetails = Effect.fn("PortDiscovery.withDetails")(function* (
    servers: ReadonlyArray<DiscoveredLocalServer>,
  ) {
    const live = new Map<number, string | null>();
    for (const server of servers) {
      if (server.pid !== null) live.set(server.pid, server.processName);
    }
    for (const pid of detailsCache.keys()) {
      if (!live.has(pid)) detailsCache.delete(pid);
    }
    const missing = [...live]
      .filter(([pid, processName]) => detailsCache.get(pid)?.processName !== processName)
      .map(([pid, processName]) => ({ pid, processName }));
    if (missing.length > 0) yield* readDetails(missing);
    return servers.map((server): DiscoveredLocalServer => {
      if (server.pid === null) return { ...server, stoppable: false };
      const cached = detailsCache.get(server.pid);
      const details = cached?.details;
      // Any installed Solla Code counts, not just this one: a second copy
      // (a test build, another account's) shouldn't offer to stop the app.
      const own = protectedPids.has(server.pid) || server.processName === "Solla Code";
      return {
        ...server,
        label: own ? "Solla Code" : (details?.label ?? null),
        project: own ? null : (details?.project ?? null),
        command: details?.command ?? null,
        // The system's own services restart themselves or take a feature
        // down with them, so they get no Stop button either.
        stoppable: !own && details?.system !== true,
        ...(own ? { kind: "app" as const } : details?.system ? { kind: "system" as const } : {}),
        ...(!own && server.terminal === null && cached?.startedByThreadId
          ? { startedByThreadId: ThreadId.make(cached.startedByThreadId) }
          : {}),
      };
    });
  });

  const probeCommonPorts = Effect.fn("PortDiscovery.probeCommonPorts")(function* () {
    const results = yield* Effect.forEach(
      COMMON_DEV_PORTS,
      (port) =>
        net.isPortAvailableOnLoopback(port).pipe(
          Effect.map((available) => ({
            port,
            listening: !available,
          })),
        ),
      { concurrency: "unbounded" },
    );
    return results
      .filter((result) => result.listening)
      .map<DiscoveredLocalServer>((result) => ({
        host: "localhost",
        port: result.port,
        url: `http://localhost:${result.port}`,
        processName: null,
        pid: null,
        terminal: null,
      }));
  });

  const recoverProcessProbeFailure =
    (probe: "lsof" | "windows-listeners") => (error: ProcessRunner.ProcessRunError) =>
      Effect.logDebug("preview port process probe failed; falling back to common-port probes", {
        cause: error,
        probe,
        platform: hostPlatform,
      }).pipe(Effect.as(null));

  const scanOnce = Effect.fn("PortDiscovery.scan")(function* () {
    const state = yield* Ref.get(stateRef);
    const terminalByProcessId = new Map<number, TerminalProcessOwner>();
    for (const registration of state.terminalProcesses.values()) {
      for (const processId of registration.processIds) {
        terminalByProcessId.set(processId, registration.owner);
      }
    }
    if (hostPlatform === "win32") {
      const recoverWindowsProbeFailure = recoverProcessProbeFailure("windows-listeners");
      const command =
        'Get-NetTCPConnection -State Listen -ErrorAction Stop | ForEach-Object { $processName = (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName; Write-Output "$($_.LocalAddress)|$($_.LocalPort)|$($_.OwningProcess)|$processName" }';
      const listeners = yield* processRunner
        .run({
          command: "powershell.exe",
          args: ["-NoProfile", "-NonInteractive", "-Command", command],
          timeout: Duration.millis(WINDOWS_LISTENER_TIMEOUT_MS),
          maxOutputBytes: 1024 * 1024,
          outputMode: "truncate",
        })
        .pipe(
          Effect.map((result) => parseWindowsListenerOutput(result.stdout, terminalByProcessId)),
          Effect.flatMap(withDetails),
          Effect.catchTags({
            ProcessSpawnError: recoverWindowsProbeFailure,
            ProcessStdinError: recoverWindowsProbeFailure,
            ProcessOutputLimitError: recoverWindowsProbeFailure,
            ProcessReadError: recoverWindowsProbeFailure,
            ProcessTimeoutError: recoverWindowsProbeFailure,
          }),
        );
      if (listeners !== null) return listeners;
      return yield* probeCommonPorts();
    }
    const recoverLsofProbeFailure = recoverProcessProbeFailure("lsof");
    const lsofResult = yield* processRunner
      .run({
        command: "lsof",
        args: ["-iTCP", "-sTCP:LISTEN", "-P", "-n", "-F", "pcn"],
        timeout: Duration.millis(LSOF_TIMEOUT_MS),
        maxOutputBytes: 1024 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((result) => parseLsofOutput(result.stdout, terminalByProcessId)),
        Effect.flatMap(withDetails),
        Effect.catchTags({
          ProcessSpawnError: recoverLsofProbeFailure,
          ProcessStdinError: recoverLsofProbeFailure,
          ProcessOutputLimitError: recoverLsofProbeFailure,
          ProcessReadError: recoverLsofProbeFailure,
          ProcessTimeoutError: recoverLsofProbeFailure,
        }),
      );
    if (lsofResult !== null) return lsofResult;
    return yield* probeCommonPorts();
  });

  const broadcast = Effect.fn("PortDiscovery.broadcast")(function* (
    servers: ReadonlyArray<DiscoveredLocalServer>,
  ) {
    const listeners = (yield* Ref.get(stateRef)).listeners;
    yield* Effect.forEach(listeners, (listener) => listener(servers), { discard: true });
  });

  const scanAndCommit = Effect.fn("PortDiscovery.scanAndCommit")(function* () {
    const version = ++nextScanVersion;
    const next = yield* scanOnce();
    const outcome = yield* Ref.modify(stateRef, (state) => {
      if (version <= state.snapshotVersion) {
        return [{ changed: false, snapshot: state.lastSnapshot }, state];
      }
      const changed = !state.hasSnapshot || !serversEqual(state.lastSnapshot, next);
      return [
        { changed, snapshot: next },
        { ...state, lastSnapshot: next, hasSnapshot: true, snapshotVersion: version },
      ];
    });
    if (outcome.changed) yield* broadcast(outcome.snapshot);
    return outcome.snapshot;
  });

  const pollTick = Effect.fn("PortDiscovery.pollTick")(
    function* () {
      if ((yield* Ref.get(stateRef)).retainCount <= 0) return;
      yield* scanAndCommit();
    },
    Effect.catchCause((cause: Cause.Cause<never>) =>
      Effect.logWarning("preview port scan failed", Cause.pretty(cause)),
    ),
  );

  const getLatestOrScan: PortDiscovery["Service"]["getLatestOrScan"] = Effect.gen(function* () {
    const state = yield* Ref.get(stateRef);
    if (state.hasSnapshot) return state.lastSnapshot;
    return yield* scanAndCommit();
  });

  // Single layer-scoped polling fiber. Ticks are no-ops when no client is
  // currently retained, so the cost is one Ref.get every POLL_INTERVAL.
  yield* Effect.forkScoped(pollTick().pipe(Effect.repeat(Schedule.spaced(POLL_INTERVAL))));

  const acquireRetention = Effect.fn("PortDiscovery.retain")(function* () {
    const wasIdle = yield* Ref.modify(stateRef, (state) => [
      state.retainCount === 0,
      { ...state, retainCount: state.retainCount + 1 },
    ]);
    if (wasIdle) {
      // Run an immediate scan + broadcast so the new retainer doesn't have
      // to wait up to POLL_INTERVAL for the first emission.
      yield* pollTick();
    }
  });

  const retain: PortDiscovery["Service"]["retain"] = Effect.acquireRelease(acquireRetention(), () =>
    Ref.update(stateRef, (state) => ({
      ...state,
      retainCount: Math.max(0, state.retainCount - 1),
    })),
  );

  const subscribe: PortDiscovery["Service"]["subscribe"] = Effect.fn("PortDiscovery.subscribe")(
    (listener) =>
      Effect.acquireRelease(
        Ref.update(stateRef, (state) => ({
          ...state,
          listeners: new Set([...state.listeners, listener]),
        })),
        () =>
          Ref.update(stateRef, (state) => {
            const listeners = new Set(state.listeners);
            listeners.delete(listener);
            return { ...state, listeners };
          }),
      ),
  );

  const registerTerminalProcesses: PortDiscovery["Service"]["registerTerminalProcesses"] =
    Effect.fnUntraced(function* (input) {
      const owner = {
        threadId: ThreadId.make(input.threadId),
        terminalId: input.terminalId,
      };
      const processIds = new Set(
        input.processIds.filter((processId) => Number.isInteger(processId) && processId > 0),
      );
      yield* Ref.update(stateRef, (state) => {
        const key = terminalOwnerKey(owner);
        const current = state.terminalProcesses.get(key);
        if (
          current !== undefined &&
          current.processIds.size === processIds.size &&
          [...processIds].every((processId) => current.processIds.has(processId))
        ) {
          return state;
        }
        if (current === undefined && processIds.size === 0) {
          return state;
        }
        const terminalProcesses = new Map(state.terminalProcesses);
        if (processIds.size === 0) {
          terminalProcesses.delete(key);
        } else {
          terminalProcesses.set(key, { owner, processIds });
        }
        return { ...state, terminalProcesses };
      });
    });

  const unregisterTerminal: PortDiscovery["Service"]["unregisterTerminal"] = Effect.fn(
    "PortDiscovery.unregisterTerminal",
  )(function* (input) {
    yield* Ref.update(stateRef, (state) => {
      const terminalProcesses = new Map(state.terminalProcesses);
      terminalProcesses.delete(terminalOwnerKey(input));
      return { ...state, terminalProcesses };
    });
  });

  const isRunning = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM: it exists but belongs to someone else.
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };

  const waitForExit = (pid: number, ms: number) =>
    Effect.gen(function* () {
      for (let waited = 0; waited < ms; waited += STOP_POLL_MS) {
        if (!isRunning(pid)) return true;
        yield* Effect.sleep(Duration.millis(STOP_POLL_MS));
      }
      return !isRunning(pid);
    });

  /** The user launch agent running `pid` on macOS; Apple's own jobs are left alone. */
  const launchdJobFor = (pid: number) =>
    hostPlatform === "darwin" && typeof process.getuid === "function"
      ? runForText("launchctl", ["list"]).pipe(
          Effect.map((raw) => {
            const label = parseLaunchctlList(raw).get(pid) ?? null;
            return label !== null && !label.startsWith("com.apple.") ? label : null;
          }),
        )
      : Effect.succeed(null);

  const bootOutLaunchdJob = (label: string) =>
    processRunner
      .run({
        command: "launchctl",
        args: ["bootout", `gui/${process.getuid?.() ?? 0}/${label}`],
        timeout: Duration.millis(STOP_GRACE_MS),
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((result) => result.code === 0),
        Effect.catch(() => Effect.succeed(false)),
      );

  const stop: PortDiscovery["Service"]["stop"] = Effect.fn("PortDiscovery.stop")(function* (input) {
    const failWith = (reason: PreviewStopLocalServerError["reason"]) =>
      new PreviewStopLocalServerError({ reason, port: input.port, pid: input.pid });
    if (protectedPids.has(input.pid)) return yield* failWith("protected");
    // Only a process seen listening on that port right now: the list the
    // person tapped may be seconds old, and process ids are reused.
    const current = yield* scanOnce();
    const matched = current.find(
      (server) => server.port === input.port && server.pid === input.pid,
    );
    if (!matched) {
      return yield* failWith("not-listening");
    }
    if (matched.stoppable === false) {
      return yield* failWith("protected");
    }

    const send = (signal: NodeJS.Signals) =>
      Effect.try({
        try: () => {
          process.kill(input.pid, signal);
        },
        catch: (error) => (error as NodeJS.ErrnoException).code ?? "unknown",
      }).pipe(
        Effect.catch((code) =>
          code === "ESRCH"
            ? Effect.void
            : Effect.fail(failWith(code === "EPERM" ? "permission" : "failed")),
        ),
      );

    // A launch agent with KeepAlive comes straight back after a signal, so
    // the Stop button looked dead. Ask launchd to stop the job instead; it
    // stays stopped until the next login loads it again.
    const launchdLabel = yield* launchdJobFor(input.pid);
    if (launchdLabel !== null) {
      const bootedOut = yield* bootOutLaunchdJob(launchdLabel);
      if (bootedOut && (yield* waitForExit(input.pid, STOP_GRACE_MS + KILL_GRACE_MS))) {
        yield* Effect.logInfo("preview local server stopped", {
          port: input.port,
          pid: input.pid,
          forced: false,
          launchdLabel,
        });
        yield* pollTick();
        return { forced: false };
      }
    }

    yield* send("SIGTERM");
    let forced = false;
    if (!(yield* waitForExit(input.pid, STOP_GRACE_MS))) {
      forced = true;
      yield* send("SIGKILL");
      if (!(yield* waitForExit(input.pid, KILL_GRACE_MS))) {
        // A zombie still answers signals; what matters is the port.
        const after = yield* scanOnce();
        if (after.some((server) => server.port === input.port && server.pid === input.pid)) {
          return yield* failWith("still-running");
        }
      }
    }
    yield* Effect.logInfo("preview local server stopped", {
      port: input.port,
      pid: input.pid,
      forced,
    });
    // Show the list without it now rather than at the next poll.
    yield* pollTick();
    return { forced };
  });

  return PortDiscovery.of({
    scan: scanOnce,
    getLatestOrScan,
    subscribe,
    retain,
    registerTerminalProcesses,
    unregisterTerminal,
    stop,
  });
}).pipe(Effect.withSpan("PortDiscovery.make"));

export const layer = Layer.effect(PortDiscovery, make);
