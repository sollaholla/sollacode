const SCRUBBED_SERVER_ENV_KEYS = new Set<string>([
  "LD_PRELOAD",
  "LD_AUDIT",
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
  "APPIMAGE",
  "APPDIR",
  "ARGV0",
  "OWD",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
]);

const SCRUBBED_SERVER_ENV_PREFIXES = [
  "T3CODE_",
  "SOLLA_",
  "T3_MCP_",
  "VITE_",
  "DYLD_",
  "PXPIPE_",
] as const;

/**
 * Returns true when an environment variable belongs to Solla/T3 server internals,
 * dev tooling, or dynamic-loader / shell startup hooks that should not leak from
 * the host process's `process.env` into spawned child processes.
 */
export function isScrubbedServerEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  for (const prefix of SCRUBBED_SERVER_ENV_PREFIXES) {
    if (upper.startsWith(prefix)) return true;
  }
  return SCRUBBED_SERVER_ENV_KEYS.has(upper);
}

/**
 * Returns a copy of a process environment with internal Solla/T3 credentials,
 * dev-server settings, and dynamic-loader/AppImage variables stripped before
 * spawning child processes.
 */
export function scrubServerProcessEnv(sourceEnv: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (isScrubbedServerEnvKey(key)) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}
