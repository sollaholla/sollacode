type Environment = Record<string, string | undefined>;

// The config folder the app had before Solla pointed a Claude CLI at one
// account's folder. Empty when the app had none.
const AMBIENT_CONFIG_DIR_TAG = "T3CODE_CLAUDE_AMBIENT_CONFIG_DIR";

// Set by Claude Code on the processes it starts. Each one belongs to that
// session alone: a relaunched app that keeps them hands every new Claude
// session a dead session id, messaging socket and child-session flags.
const CLAUDE_SESSION_KEYS = [
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
] as const;

// Names the chat whose agent started the process (see sollaThreadTag.ts).
const SOLLA_THREAD_KEY = "SOLLA_THREAD_ID";

/**
 * Environment for a Claude CLI that Solla points at a config folder other than
 * the app's own (a Claude account). Tags it with the app's folder so a Solla
 * launched from inside that session (an agent installing an update) gets its
 * own folder back instead of one account's.
 */
export function claudeConfigDirEnvironment(env: Environment, configDir: string) {
  return {
    CLAUDE_CONFIG_DIR: configDir,
    [AMBIENT_CONFIG_DIR_TAG]: env[AMBIENT_CONFIG_DIR_TAG] ?? env.CLAUDE_CONFIG_DIR ?? "",
  };
}

/**
 * Undo what a Claude session put in the environment of a Solla process it
 * launched: its relay endpoint, its account folder and its session handles.
 * Reported 2026-12-08: every agent-run update relaunched Solla with that
 * agent's account folder as the shared Claude folder, so the account it ran
 * on failed to load ("unknown provider instance") and the other accounts
 * re-linked their shared files into it, looping them through each other.
 */
export function restoreInheritedClaudeEnvironment(env: Environment): void {
  const inheritedClaudeSession =
    env.CLAUDECODE === "1" ||
    env.CLAUDE_CODE_ENTRYPOINT !== undefined ||
    env.CLAUDE_CODE_SESSION_ID !== undefined;
  const ambientConfigDir = env[AMBIENT_CONFIG_DIR_TAG];
  if (ambientConfigDir !== undefined) {
    if (ambientConfigDir) env.CLAUDE_CONFIG_DIR = ambientConfigDir;
    else delete env.CLAUDE_CONFIG_DIR;
    delete env[AMBIENT_CONFIG_DIR_TAG];
  }
  if (inheritedClaudeSession) {
    for (const key of CLAUDE_SESSION_KEYS) delete env[key];
    // Solla turns the CLI's own retries off for the sessions it runs. A
    // relaunched app passing that on would bake it into every provider.
    if (env[SOLLA_THREAD_KEY] !== undefined && env.CLAUDE_CODE_MAX_RETRIES === "0") {
      delete env.CLAUDE_CODE_MAX_RETRIES;
    }
  }
  delete env[SOLLA_THREAD_KEY];
  const sessionProxy = env.T3CODE_CLAUDE_PROXY_BASE_URL;
  const inheritedEndpoint = env.ANTHROPIC_BASE_URL;
  if (sessionProxy && inheritedEndpoint === sessionProxy) {
    const upstream = env.T3CODE_CLAUDE_PROXY_UPSTREAM;
    if (upstream) env.ANTHROPIC_BASE_URL = upstream;
    else delete env.ANTHROPIC_BASE_URL;
  } else if (
    !sessionProxy &&
    env.CLAUDECODE === "1" &&
    env.CLAUDE_CODE_ENTRYPOINT === "sdk-cli" &&
    env.CLAUDE_AGENT_SDK_VERSION &&
    (env.T3CODE_DESKTOP_ROOT_PID || env.T3_MCP_BEARER_TOKEN) &&
    /^http:\/\/127\.0\.0\.1:\d+$/u.test(inheritedEndpoint ?? "")
  ) {
    // Releases through 0.1.432 did not tag their per-session proxy. This
    // specific SDK + Solla ancestry repairs those installs on the next launch.
    // Explicit provider overrides are applied after this inherited env cleanup.
    delete env.ANTHROPIC_BASE_URL;
  }
  if (sessionProxy) delete env[ASSUME_FIRST_PARTY_ENDPOINT];
  delete env.T3CODE_CLAUDE_PROXY_BASE_URL;
  delete env.T3CODE_CLAUDE_PROXY_UPSTREAM;
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  delete env.CLAUDE_AGENT_SDK_VERSION;
}

// Claude Code treats any ANTHROPIC_BASE_URL other than api.anthropic.com as a
// third-party gateway: it caps models without a [1m] id at a 200k window, ignores
// autoCompactWindow, and loads every MCP tool schema up front instead of deferring
// them behind tool search. The relay only forwards to Anthropic, so say so.
const ASSUME_FIRST_PARTY_ENDPOINT = "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL";
const THIRD_PARTY_PROVIDER_FLAGS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_GATEWAY",
] as const;

function isFirstPartyAnthropicEndpoint(env: Environment): boolean {
  if (THIRD_PARTY_PROVIDER_FLAGS.some((flag) => isTruthyFlag(env[flag]))) return false;
  const endpoint = env.ANTHROPIC_BASE_URL?.trim();
  if (!endpoint) return true;
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && url.hostname === "api.anthropic.com";
  } catch {
    return false;
  }
}

// Claude Code's own reading of a boolean environment flag.
function isTruthyFlag(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.trim().toLowerCase() ?? "");
}

/**
 * Environment for a Claude CLI routed through a temporary local relay. Tags the
 * relay so descendant app launches can recover its upstream, and keeps the CLI's
 * first-party behavior when that upstream is Anthropic's own API.
 */
export function claudeSessionProxyEnvironment(env: Environment, baseUrl: string) {
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    T3CODE_CLAUDE_PROXY_BASE_URL: baseUrl,
    T3CODE_CLAUDE_PROXY_UPSTREAM: env.ANTHROPIC_BASE_URL ?? "",
    ...(isFirstPartyAnthropicEndpoint(env) ? { [ASSUME_FIRST_PARTY_ENDPOINT]: "1" } : {}),
  };
}
