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

/**
 * Returns a copy of the server's process environment with internal Solla/T3
 * credentials, dev-server settings, and dynamic-loader/AppImage variables
 * stripped before spawning host shell subprocesses.
 */
export function scrubServerProcessEnv(sourceEnv: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper.startsWith("T3CODE_") ||
      upper.startsWith("SOLLA_") ||
      upper.startsWith("T3_MCP_") ||
      upper.startsWith("VITE_") ||
      upper.startsWith("DYLD_") ||
      SCRUBBED_SERVER_ENV_KEYS.has(upper)
    ) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}
