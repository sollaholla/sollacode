// @effect-diagnostics nodeBuiltinImport:off - Builds a run directory and sandbox argv on the host.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { RUNNER_ENV } from "./config.ts";
import { isWindows, systemRoot } from "./files.ts";
import { RUNNER_DIRECTORY } from "./repoPaths.ts";

/**
 * One run's directories. The snapshot is the sandbox's only writable root;
 * the runner's own output, temp and home directories sit inside it under a
 * name no snapshot path may use. The per-run Codex home and the canary are
 * siblings outside it, so the command can neither read nor change them.
 */
export interface RunLayout {
  readonly root: string;
  readonly work: string;
  readonly output: string;
  readonly tmp: string;
  readonly home: string;
  readonly codexHome: string;
  /**
   * An empty per-run LOCALAPPDATA beside `work`, never the host profile: the
   * Windows MXC sandbox refuses to start without a nonempty one.
   */
  readonly localAppData: string;
  readonly canary: string;
}

export function runLayout(root: string): RunLayout {
  const work = NodePath.join(root, "work");
  const runner = NodePath.join(work, RUNNER_DIRECTORY);
  return {
    root,
    work,
    output: NodePath.join(runner, "output"),
    tmp: NodePath.join(runner, "tmp"),
    home: NodePath.join(runner, "home"),
    codexHome: NodePath.join(root, "codex-home"),
    localAppData: NodePath.join(root, "local-app-data"),
    canary: NodePath.join(root, "canary"),
  };
}

/** Creates the run's directories; `work` must hold the finished snapshot already. */
export function prepareRunDirectories(layout: RunLayout) {
  for (const directory of [
    layout.output,
    layout.tmp,
    layout.home,
    layout.codexHome,
    layout.localAppData,
    layout.canary,
  ])
    NodeFS.mkdirSync(directory, { recursive: true, mode: 0o700 });
}

export interface SandboxSpec {
  readonly codex: string;
  readonly readRoots: ReadonlyArray<string>;
  readonly layout: RunLayout;
}

/** A fresh profile name per run, so nothing earlier can define it. */
export const sandboxProfile = () => "solla_verify_" + NodeCrypto.randomBytes(6).toString("hex");

/**
 * `codex sandbox` arguments for one command. Minimal platform read access,
 * write access to the working directory only, owner read roots, and no
 * network. On Windows the unelevated MXC sandbox is requested; Codex refuses
 * this profile in its elevated sandbox, so there is no silent fallback.
 * Paths are validated to contain no quote or control character before they
 * reach the TOML literal strings below.
 */
export function sandboxArgs(
  spec: Pick<SandboxSpec, "readRoots" | "layout">,
  profile: string,
  argv: ReadonlyArray<string>,
  windows: boolean = isWindows,
  cwdOverride?: string,
): string[] {
  const effectiveCwd = cwdOverride ?? spec.layout.work;
  // When running in a subdirectory of the snapshot, keep the whole snapshot
  // root writable so runner directories (`.solla-verify/tmp`, `home`, `output`)
  // and workspace-level caches remain accessible.
  const workRootWrite = effectiveCwd !== spec.layout.work ? `,'${spec.layout.work}'='write'` : "";
  const reads = spec.readRoots.map((root) => `,'${root}'='read'`).join("");
  // Codex's write mode also opens the shared /tmp; commands get their own temp instead.
  const sharedTmp = windows ? "" : `,':slash_tmp'='none'`;
  return [
    "sandbox",
    ...(windows ? ["--enable", "prefer_mxc"] : []),
    // Codex itself starts in the private run root: a host process must never
    // have the snapshot as its current directory, which Windows searches for
    // DLLs. The command runs in the snapshot.
    "-C",
    effectiveCwd,
    "-P",
    profile,
    "-c",
    `permissions.${profile}.filesystem={':minimal'='read',':workspace_roots'={'.'='write'}${workRootWrite}${sharedTmp}${reads}}`,
    "-c",
    `permissions.${profile}.network.enabled=false`,
    "--",
    ...argv,
  ];
}

const DEFAULT_PATH = isWindows ? "C:\\Windows\\System32;C:\\Windows" : "/usr/bin:/bin";

/**
 * The whole environment a command sees: the runner's directories, what a
 * Windows process needs to start, and the owner's variables. Nothing from the
 * Solla server's own environment, such as tokens or credentials, is passed.
 */
export function sandboxEnv(
  layout: RunLayout,
  owner: Readonly<Record<string, string>>,
  windows = isWindows,
  extraPath?: ReadonlyArray<string>,
): Record<string, string> {
  const system = windows
    ? {
        SystemRoot: systemRoot(),
        windir: systemRoot(),
        // MXC requires it; the drive of the validated system folder.
        SystemDrive: systemRoot().slice(0, 2),
      }
    : {};
  // Owner variables never replace the runner's, in any letter case.
  const ownerOnly = Object.fromEntries(
    Object.entries(owner).filter(([name]) => !RUNNER_ENV.has(name.toUpperCase())),
  );
  const pathSep = windows ? ";" : ":";
  const pathEntries = [...(extraPath ?? []).filter((entry) => entry.length > 0), DEFAULT_PATH];
  return {
    ...ownerOnly,
    PATH: pathEntries.join(pathSep),
    ...system,
    HOME: layout.home,
    USERPROFILE: layout.home,
    TMPDIR: layout.tmp,
    TEMP: layout.tmp,
    TMP: layout.tmp,
    CODEX_HOME: layout.codexHome,
    ...(windows ? { LOCALAPPDATA: layout.localAppData } : {}),
  };
}

const SENSITIVE_ENV_PREFIXES = [
  "T3CODE_",
  "SOLLA_",
  "OPENAI_",
  "ANTHROPIC_",
  "GEMINI_",
  "CLAUDE_API_",
  "CLAUDE_CODE_",
  "AWS_SECRET",
  "STRIPE_",
  "TWILIO_",
  "SLACK_",
  "DISCORD_",
];

const SENSITIVE_ENV_EXACT = new Set([
  "ELECTRON_RUN_AS_NODE",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "GPG_AGENT_INFO",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AWS_ACCESS_KEY_ID",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "PYPI_API_TOKEN",
  "CARGO_REGISTRY_TOKEN",
  "VERCEL_TOKEN",
  "NETLIFY_AUTH_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "DOCKER_PASSWORD",
  "API_KEY",
  "SECRET_KEY",
  "ACCESS_TOKEN",
  "AUTH_TOKEN",
  "PRIVATE_KEY",
  "PASSWORD",
  "PASSWD",
  "SECRET",
]);

const SENSITIVE_ENV_SUFFIX =
  /(?:_API_KEY|_SECRET_KEY|_CLIENT_SECRET|_ACCESS_TOKEN|_AUTH_TOKEN|_REFRESH_TOKEN|_PRIVATE_KEY|_PASSWORD|_PASSWD|_SECRET|_CREDENTIAL|_CREDENTIALS)$/u;

/** True when an ambient host env var holds Solla internals or credentials that verification runs should not see. */
export function isSensitiveVerificationEnvKey(name: string): boolean {
  const upper = name.toUpperCase();
  if (SENSITIVE_ENV_EXACT.has(upper)) return true;
  for (const prefix of SENSITIVE_ENV_PREFIXES) {
    if (upper.startsWith(prefix)) return true;
  }
  return SENSITIVE_ENV_SUFFIX.test(upper);
}

/**
 * Sanitized host environment for Full-Access isolated-worktree verification:
 * keeps real host SDK/toolchain paths and caches (Flutter, Python venvs/user
 * site-packages, Unity, Node, Rust, Go) while stripping Solla internals,
 * SSH/GPG agent sockets, and ambient API/cloud credentials, and directing temp
 * files into a private per-run folder that is deleted when the run ends.
 */
export function hostVerificationEnv(options: {
  readonly tmpDir: string;
  readonly owner?: Readonly<Record<string, string>>;
  readonly windows?: boolean;
  readonly extraPath?: ReadonlyArray<string>;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> {
  const windows = options.windows ?? isWindows;
  const source = options.baseEnv ?? process.env;
  const env: Record<string, string> = {};
  let existingPath = "";
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper === "PATH") {
      existingPath = existingPath ? `${existingPath}${windows ? ";" : ":"}${value}` : value;
      continue;
    }
    if (upper === "TMPDIR" || upper === "TEMP" || upper === "TMP") continue;
    if (isSensitiveVerificationEnvKey(key)) continue;
    env[key] = value;
  }
  if (options.owner) {
    for (const [key, value] of Object.entries(options.owner)) {
      const upper = key.toUpperCase();
      if (upper === "PATH" || upper === "TMPDIR" || upper === "TEMP" || upper === "TMP") continue;
      if (isSensitiveVerificationEnvKey(key)) continue;
      env[key] = value;
    }
  }
  const pathSep = windows ? ";" : ":";
  const pathEntries: string[] = [];
  const seen = new Set<string>();
  const addPathEntry = (entry: string) => {
    const trimmed = entry.trim();
    if (!trimmed) return;
    const dedupeKey = windows ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    pathEntries.push(trimmed);
  };
  for (const entry of options.extraPath ?? []) addPathEntry(entry);
  for (const entry of existingPath.split(pathSep)) addPathEntry(entry);
  for (const entry of DEFAULT_PATH.split(pathSep)) addPathEntry(entry);

  env.PATH = pathEntries.join(pathSep);
  env.TMPDIR = options.tmpDir;
  env.TEMP = options.tmpDir;
  env.TMP = options.tmpDir;
  if (windows) {
    if (!Object.keys(env).some((k) => k.toUpperCase() === "SYSTEMROOT")) {
      env.SystemRoot = systemRoot();
    }
    if (!Object.keys(env).some((k) => k.toUpperCase() === "WINDIR")) {
      env.windir = systemRoot();
    }
    if (!Object.keys(env).some((k) => k.toUpperCase() === "SYSTEMDRIVE")) {
      env.SystemDrive = systemRoot().slice(0, 2);
    }
  }
  return env;
}

/**
 * Replaces `{output}` and `{tmp}` with run directories, as a whole argument or
 * as the start of one (`{output}/report.json`). Placeholders elsewhere stay as
 * written.
 */
export function expandArgv(argv: ReadonlyArray<string>, layout: RunLayout): string[] {
  const expand = (arg: string, token: string, directory: string) =>
    arg === token
      ? directory
      : arg.startsWith(token + "/")
        ? NodePath.join(directory, ...arg.slice(token.length + 1).split("/"))
        : undefined;
  return argv.map(
    (arg) => expand(arg, "{output}", layout.output) ?? expand(arg, "{tmp}", layout.tmp) ?? arg,
  );
}
