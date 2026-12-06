import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type { McpProviderSessionConfig } from "../../mcp/McpProviderSession.ts";
import { isScrubbedServerEnvKey } from "../../process/scrubServerEnv.ts";
import * as PtyAdapter from "../PtyAdapter.ts";
import {
  GROK_TERMINAL_MCP_OVERLAY,
  POSIX_TERMINAL_AGENT_LAUNCHER,
  TERMINAL_AGENT_PROVIDERS,
  WINDOWS_TERMINAL_AGENT_LAUNCHER,
  injectTerminalAgentAwareness,
  windowsTerminalAgentCommandLauncher,
} from "../agentAwareness.ts";
import type { ShellCandidate, TerminalSessionState } from "./sessionState.ts";

const TERMINAL_ENV_BLOCKLIST = new Set([
  "PORT",
  "ELECTRON_RENDERER_PORT",
  "ELECTRON_RUN_AS_NODE",
  // macOS Terminal/iTerm assign this so /etc/zshrc_Apple_Terminal can save and
  // restore that exact GUI session. Inherited into a T3 PTY, zsh sources the
  // parent's ~/.zsh_sessions/<id>.session and `rm`s it — which races the
  // keystrokes we type to relaunch an agent CLI.
  "TERM_SESSION_ID",
]);

export function defaultShellResolver(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (platform === "win32") {
    return "pwsh.exe";
  }
  return env.SHELL ?? "bash";
}

function normalizeShellCommand(
  value: string | undefined,
  platform: NodeJS.Platform,
): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  if (platform === "win32") {
    return trimmed;
  }

  const firstToken = trimmed.split(/\s+/g)[0]?.trim();
  if (!firstToken) return null;
  return firstToken.replace(/^['"]|['"]$/g, "");
}

function basenameForPlatform(command: string, platform: NodeJS.Platform): string {
  const normalized =
    platform === "win32" ? command.replaceAll("/", "\\") : command.replaceAll("\\", "/");
  const parts = normalized
    .split(platform === "win32" ? /\\+/ : /\/+/)
    .filter((part) => part.length > 0);
  return parts.at(-1) ?? normalized;
}

function joinWindowsPath(...parts: ReadonlyArray<string>): string {
  return parts
    .map((part, index) => {
      if (index === 0) return part.replace(/[\\/]+$/g, "");
      return part.replace(/^[\\/]+|[\\/]+$/g, "");
    })
    .filter((part) => part.length > 0)
    .join("\\");
}

function shellCandidateFromCommand(
  command: string | null,
  platform: NodeJS.Platform,
): ShellCandidate | null {
  if (!command || command.length === 0) return null;
  const shellName = basenameForPlatform(command, platform).toLowerCase();
  if (platform === "win32" && (shellName === "pwsh.exe" || shellName === "powershell.exe")) {
    return { shell: command, args: ["-NoLogo"] };
  }
  if (platform !== "win32" && shellName === "zsh") {
    return { shell: command, args: ["-o", "nopromptsp"] };
  }
  return { shell: command };
}

function windowsSystemRoot(env: NodeJS.ProcessEnv): string {
  return env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
}

function windowsPowerShellPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(
    windowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

function windowsCmdPath(env: NodeJS.ProcessEnv): string {
  return joinWindowsPath(windowsSystemRoot(env), "System32", "cmd.exe");
}

export function formatShellCandidate(candidate: ShellCandidate): string {
  if (!candidate.args || candidate.args.length === 0) return candidate.shell;
  return `${candidate.shell} ${candidate.args.join(" ")}`;
}

function uniqueShellCandidates(candidates: Array<ShellCandidate | null>): ShellCandidate[] {
  const seen = new Set<string>();
  const ordered: ShellCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = formatShellCandidate(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(candidate);
  }
  return ordered;
}

export function resolveShellCandidates(
  shellResolver: () => string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ShellCandidate[] {
  const requested = shellCandidateFromCommand(
    normalizeShellCommand(shellResolver(), platform),
    platform,
  );

  if (platform === "win32") {
    return uniqueShellCandidates([
      requested,
      shellCandidateFromCommand("pwsh.exe", platform),
      shellCandidateFromCommand(windowsPowerShellPath(env), platform),
      shellCandidateFromCommand("powershell.exe", platform),
      shellCandidateFromCommand(env.ComSpec ?? null, platform),
      shellCandidateFromCommand(windowsCmdPath(env), platform),
      shellCandidateFromCommand("cmd.exe", platform),
    ]);
  }

  return uniqueShellCandidates([
    requested,
    shellCandidateFromCommand(normalizeShellCommand(env.SHELL, platform), platform),
    shellCandidateFromCommand("/bin/zsh", platform),
    shellCandidateFromCommand("/bin/bash", platform),
    shellCandidateFromCommand("/bin/sh", platform),
    shellCandidateFromCommand("zsh", platform),
    shellCandidateFromCommand("bash", platform),
    shellCandidateFromCommand("sh", platform),
  ]);
}

export function isRetryableShellSpawnError(error: PtyAdapter.PtySpawnError): boolean {
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  const messages: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (typeof current === "string") {
      messages.push(current);
      continue;
    }

    if (current instanceof Error) {
      messages.push(current.message);
      if (current.cause) {
        queue.push(current.cause);
      }
      continue;
    }

    if (typeof current === "object") {
      const value = current as { message?: unknown; cause?: unknown };
      if (typeof value.message === "string") {
        messages.push(value.message);
      }
      if (value.cause) {
        queue.push(value.cause);
      }
    }
  }

  const message = messages.join(" ").toLowerCase();
  return (
    message.includes("posix_spawnp failed") ||
    message.includes("enoent") ||
    message.includes("not found") ||
    message.includes("file not found") ||
    message.includes("no such file")
  );
}

function shouldExcludeTerminalEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  // Keep AppImage marker keys until `stripAppImageRuntimeEnv` cleans mount
  // segments out of PATH/LD_LIBRARY_PATH and removes the markers itself.
  if (
    normalizedKey === "APPIMAGE" ||
    normalizedKey === "APPDIR" ||
    normalizedKey === "ARGV0" ||
    normalizedKey === "OWD"
  ) {
    return false;
  }
  // Preserve interactive shell hooks the user's own desktop session configured.
  if (
    normalizedKey === "BASH_ENV" ||
    normalizedKey === "ENV" ||
    normalizedKey === "PROMPT_COMMAND"
  ) {
    return false;
  }
  if (isScrubbedServerEnvKey(normalizedKey)) {
    return true;
  }
  return TERMINAL_ENV_BLOCKLIST.has(normalizedKey);
}

// Marker variables the AppImage runtime injects into the process it launches.
// They describe the AppImage itself, not the user's session, so terminals must
// not inherit them.
const APPIMAGE_RUNTIME_ENV_KEYS = ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] as const;
// Colon-separated search-path variables the AppImage runtime points at its
// temporary mount (e.g. /tmp/.mount_T3-XXXX/usr/bin, the bundled glib schemas,
// and an $APPDIR/usr/share XDG data entry). Only the mount segments are
// dropped; the user's real entries are preserved. When nothing but mount
// segments remain the variable is removed entirely so consumers fall back to
// their platform default (e.g. gsettings finds the host schemas instead of
// reporting "No schemas installed"). See issues #1699 and #5059.
const APPIMAGE_PATH_LIKE_ENV_KEYS = [
  "PATH",
  "LD_LIBRARY_PATH",
  "XDG_DATA_DIRS",
  "GSETTINGS_SCHEMA_DIR",
] as const;

function isPathSegmentUnderAppDir(segment: string, appDir: string): boolean {
  return segment === appDir || segment.startsWith(`${appDir}/`);
}

// On Linux AppImage builds the runtime mounts the app under a temporary dir and
// injects APPIMAGE/APPDIR/ARGV0/OWD plus mount entries on PATH/LD_LIBRARY_PATH.
// The integrated terminal inherits the server process environment, so without
// this scrub those leak into the PTY and tools resolve against the AppImage
// mount instead of the user's real environment (e.g. `php` reporting
// PHP_BINARY as the AppImage path). See issue #1699. The scrub is gated on an
// actual AppImage launch so non-AppImage environments are left untouched.
function stripAppImageRuntimeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.APPIMAGE === undefined && env.APPDIR === undefined) return env;

  const scrubbed: NodeJS.ProcessEnv = { ...env };
  for (const key of APPIMAGE_RUNTIME_ENV_KEYS) {
    delete scrubbed[key];
  }

  const appDir = env.APPDIR?.replace(/\/+$/, "");
  if (appDir) {
    for (const key of APPIMAGE_PATH_LIKE_ENV_KEYS) {
      const value = scrubbed[key];
      if (value === undefined) continue;
      const kept = value
        .split(":")
        .filter((segment) => segment.length > 0 && !isPathSegmentUnderAppDir(segment, appDir));
      if (kept.length > 0) {
        scrubbed[key] = kept.join(":");
      } else {
        delete scrubbed[key];
      }
    }
  }

  return scrubbed;
}

export function createTerminalSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeEnv?: Record<string, string> | null,
): NodeJS.ProcessEnv {
  const spawnEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
    spawnEnv[key] = value;
  }
  if (runtimeEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      const upper = key.toUpperCase();
      if (upper.startsWith("SOLLA_TERMINAL_") || upper.startsWith("SOLLA_ASKPASS_")) continue;
      spawnEnv[key] = value;
    }
  }
  // Claude Code's default inline renderer appends a repaint frame to
  // scrollback on every resize, which stacks garbled frames in shared-PTY
  // panes. Its fullscreen (alt-screen) renderer repaints in place, so default
  // any claude launched from a t3 terminal into it; a user-provided value
  // (project runtime env or shell profile) wins.
  if (spawnEnv["CLAUDE_CODE_NO_FLICKER"] === undefined) {
    spawnEnv["CLAUDE_CODE_NO_FLICKER"] = "1";
  }
  // Integrated PTYs are not macOS Terminal windows. Apple's zsh session
  // restore would otherwise print "Restored session:" and steal input.
  if (spawnEnv["SHELL_SESSIONS_DISABLE"] === undefined) {
    spawnEnv["SHELL_SESSIONS_DISABLE"] = "1";
  }
  if (spawnEnv["COLORTERM"] === undefined) {
    spawnEnv["COLORTERM"] = "truecolor";
  }
  // node-pty only exports its `name` option as TERM on POSIX; a ConPTY
  // (Windows) shell inherits whatever the desktop app was launched with,
  // which for a GUI launch is nothing. TUIs probing an unset/limited TERM
  // pick degraded renderers (claude falls back to the frame-stacking inline
  // renderer), so advertise the surface we actually render with.
  if (spawnEnv["TERM"] === undefined) {
    spawnEnv["TERM"] = "xterm-256color";
  }
  if (spawnEnv["COLORFGBG"] === undefined) {
    // xterm.js does not answer OSC 11, so TUIs that auto-detect light/dark
    // fall back to a washed-out palette. 15;0 is white-on-black.
    spawnEnv["COLORFGBG"] = "15;0";
  }
  return stripAppImageRuntimeEnv(spawnEnv);
}

export function normalizedRuntimeEnv(
  env: Record<string, string> | undefined,
): Record<string, string> | null {
  if (!env) return null;
  const entries = Object.entries(env).filter(([key]) => {
    const upper = key.toUpperCase();
    return !upper.startsWith("SOLLA_TERMINAL_") && !upper.startsWith("SOLLA_ASKPASS_");
  });
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)));
}

export const prepareTerminalAgentLaunchers = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly terminalAgentLauncherDirectory: string;
  readonly grokTerminalConfigPath: string;
}) {
  const { fileSystem, path, platform, terminalAgentLauncherDirectory, grokTerminalConfigPath } =
    input;
  let terminalAgentLaunchersReady = false;
  yield* Effect.gen(function* () {
    yield* fileSystem.makeDirectory(terminalAgentLauncherDirectory, { recursive: true });
    yield* fileSystem.writeFileString(grokTerminalConfigPath, GROK_TERMINAL_MCP_OVERLAY);
    if (platform === "win32") {
      yield* fileSystem.writeFileString(
        path.join(terminalAgentLauncherDirectory, "solla-agent-launch.ps1"),
        WINDOWS_TERMINAL_AGENT_LAUNCHER,
      );
      yield* Effect.forEach(
        TERMINAL_AGENT_PROVIDERS,
        (provider) =>
          fileSystem.writeFileString(
            path.join(terminalAgentLauncherDirectory, `${provider}.cmd`),
            windowsTerminalAgentCommandLauncher(provider),
          ),
        { discard: true },
      );
    } else {
      yield* Effect.forEach(
        TERMINAL_AGENT_PROVIDERS,
        (provider) => {
          const launcherPath = path.join(terminalAgentLauncherDirectory, provider);
          return fileSystem
            .writeFileString(launcherPath, POSIX_TERMINAL_AGENT_LAUNCHER)
            .pipe(Effect.andThen(fileSystem.chmod(launcherPath, 0o700)));
        },
        { discard: true },
      );
      yield* fileSystem.chmod(terminalAgentLauncherDirectory, 0o700);
    }
    terminalAgentLaunchersReady = true;
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("failed to prepare terminal agent launchers", { error }),
    ),
  );
  return terminalAgentLaunchersReady;
});

export interface ShellSpawnerDeps {
  readonly platform: NodeJS.Platform;
  readonly baseEnv: NodeJS.ProcessEnv;
  readonly ptyAdapter: PtyAdapter.PtyAdapter["Service"];
  readonly resolveProviderEnvironment?:
    | ((
        environment: NodeJS.ProcessEnv,
      ) => Effect.Effect<NodeJS.ProcessEnv, PtyAdapter.PtySpawnError>)
    | undefined;
  readonly terminalAgentLaunchersReady: boolean;
  readonly terminalAgentLauncherDirectory: string;
  readonly grokTerminalConfigPath: string;
  readonly issueTerminalAgentMcpCredential: (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) => Effect.Effect<McpProviderSessionConfig | null>;
  readonly revokeTerminalAgentMcpCredential: (providerSessionId: string) => Effect.Effect<void>;
}

export function makeShellSpawner(deps: ShellSpawnerDeps) {
  const {
    platform,
    baseEnv,
    ptyAdapter,
    resolveProviderEnvironment,
    terminalAgentLaunchersReady,
    terminalAgentLauncherDirectory,
    grokTerminalConfigPath,
    issueTerminalAgentMcpCredential,
    revokeTerminalAgentMcpCredential,
  } = deps;

  const trySpawn = Effect.fn("terminal.trySpawn")(function* (
    shellCandidates: ReadonlyArray<ShellCandidate>,
    spawnEnv: NodeJS.ProcessEnv,
    session: TerminalSessionState,
    index = 0,
    lastError: PtyAdapter.PtySpawnError | null = null,
  ): Effect.fn.Return<
    { process: PtyAdapter.PtyProcess; shellLabel: string },
    PtyAdapter.PtySpawnError
  > {
    if (index >= shellCandidates.length) {
      return yield* new PtyAdapter.PtySpawnError({
        adapter: "terminal-manager",
        attemptedShells: shellCandidates.map((candidate) => formatShellCandidate(candidate)),
        ...(lastError ? { cause: lastError } : {}),
      });
    }

    const candidate = shellCandidates[index];
    if (!candidate) {
      return yield* (
        lastError ??
          new PtyAdapter.PtySpawnError({
            adapter: "terminal-manager",
            attemptedShells: [],
          })
      );
    }

    const attempt = yield* Effect.result(
      ptyAdapter.spawn({
        shell: candidate.shell,
        ...(candidate.args ? { args: candidate.args } : {}),
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        env: spawnEnv,
      }),
    );

    if (attempt._tag === "Success") {
      return {
        process: attempt.success,
        shellLabel: formatShellCandidate(candidate),
      };
    }

    const spawnError = attempt.failure;
    if (!isRetryableShellSpawnError(spawnError)) {
      return yield* spawnError;
    }

    return yield* trySpawn(shellCandidates, spawnEnv, session, index + 1, spawnError);
  });

  const createAgentAwareSpawnEnv = Effect.fn("terminal.createAgentAwareSpawnEnv")(function* (
    session: TerminalSessionState,
  ) {
    const baseTerminalEnv = createTerminalSpawnEnv(baseEnv, session.runtimeEnv);
    const terminalEnv = resolveProviderEnvironment
      ? yield* resolveProviderEnvironment(baseTerminalEnv)
      : baseTerminalEnv;
    if (!terminalAgentLaunchersReady) {
      return terminalEnv;
    }

    const credential = yield* issueTerminalAgentMcpCredential({
      threadId: session.threadId,
      terminalId: session.terminalId,
    });
    if (!credential) {
      return terminalEnv;
    }
    const bearerToken = credential.authorizationHeader.startsWith("Bearer ")
      ? credential.authorizationHeader.slice("Bearer ".length).trim()
      : "";
    if (bearerToken.length === 0) {
      yield* revokeTerminalAgentMcpCredential(credential.providerSessionId);
      yield* Effect.logWarning(
        "terminal agent MCP credential had an invalid authorization header",
        {
          threadId: session.threadId,
          terminalId: session.terminalId,
        },
      );
      return terminalEnv;
    }

    session.agentMcpProviderSessionId = credential.providerSessionId;
    return injectTerminalAgentAwareness({
      environment: terminalEnv,
      platform,
      launcherDirectory: terminalAgentLauncherDirectory,
      grokConfigPath: grokTerminalConfigPath,
      endpoint: credential.endpoint,
      bearerToken,
      threadId: session.threadId,
      terminalId: session.terminalId,
    });
  });

  return {
    trySpawn,
    createAgentAwareSpawnEnv,
  };
}
