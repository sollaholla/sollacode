// @effect-diagnostics nodeBuiltinImport:off - Builds a run directory and sandbox argv on the host.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isForbiddenWorkspaceRootPath } from "@t3tools/shared/fileView";
import { RUNNER_ENV, fullyQualified } from "./config.ts";
import { isWindows, sha256Hex, systemRoot } from "./files.ts";
import { removeRunFolder } from "./removal.ts";
import { RUNNER_DIRECTORY } from "./repoPaths.ts";

const RUN_TEMP_PREFIX = "solla-vibe-verify-tmp-";

function isPathInside(child: string, parent: string, windows: boolean): boolean {
  const normalize = (value: string) => {
    const unified = value.replaceAll("\\", "/").replace(/\/+$/u, "");
    return windows ? unified.toLowerCase() : unified;
  };
  const a = normalize(child);
  const b = normalize(parent);
  if (!b) return false;
  return a === b || a.startsWith(`${b}/`);
}

function canonicalPathEvenIfMissing(target: string): string {
  const resolved = NodePath.resolve(target);
  const parts: string[] = [];
  let current = resolved;
  while (!NodeFS.existsSync(current)) {
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    parts.push(NodePath.basename(current));
    current = parent;
  }
  let base = current;
  try {
    base = NodeFS.realpathSync.native(current);
  } catch {
    // Keep resolved path when no ancestor can be realpathed.
  }
  const joined = parts.length > 0 ? NodePath.join(base, ...parts.toReversed()) : base;
  return isWindows ? joined.toLowerCase() : joined;
}

function currentUidSafe(): number {
  try {
    return NodeOS.userInfo().uid;
  } catch {
    return -1;
  }
}

export interface RunTempOptions {
  readonly stateDir?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly osTmpDir?: string | undefined;
}

/** Deterministic per-runsDirectory prefix so startup sweeps only remove this server's temp dirs. */
export function runTempPrefix(runsDirectory: string): string {
  const scope = sha256Hex(canonicalPathEvenIfMissing(runsDirectory)).slice(0, 12);
  return `${RUN_TEMP_PREFIX}${scope}-`;
}

function candidateTempParents(options: RunTempOptions = {}): string[] {
  const raw = [options.osTmpDir ?? NodeOS.tmpdir(), ...(isWindows ? [] : ["/tmp"])];
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const candidate of raw) {
    if (!candidate) continue;
    let real: string;
    try {
      real = NodeFS.realpathSync.native(candidate);
      if (!NodeFS.statSync(real).isDirectory()) continue;
    } catch {
      continue;
    }
    const key = isWindows ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(real);
  }
  return resolved;
}

/**
 * Picks the server's real OS temp directory outside `runsDirectory`, `stateDir`,
 * and `baseDir`, preferring a location that also passes `isForbiddenWorkspaceRootPath`
 * for child fixture repos (falling back to `/tmp` on POSIX if `TMPDIR` was tainted).
 */
export function resolveRunTempParent(
  runsDirectory: string,
  options: RunTempOptions = {},
): string | undefined {
  const excluded = [runsDirectory, options.stateDir, options.baseDir]
    .filter((entry): entry is string => Boolean(entry && entry.length > 0))
    .map((entry) => canonicalPathEvenIfMissing(entry));
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const candidates = candidateTempParents(options).filter((dir) => {
    if (!fullyQualified(dir, isWindows)) return false;
    const canonical = isWindows ? dir.toLowerCase() : dir;
    return !excluded.some((root) => isPathInside(canonical, root, isWindows));
  });
  for (const dir of candidates) {
    const probe = NodePath.join(dir, `${RUN_TEMP_PREFIX}probe`);
    if (
      !isForbiddenWorkspaceRootPath(probe, {
        stateDir: options.stateDir,
        baseDir: options.baseDir,
        homeDir,
      })
    ) {
      return dir;
    }
  }
  // On Windows the OS temp directory (`%LOCALAPPDATA%\Temp`) sits under `AppData/Local`,
  // which is hard-denied as a workspace root; still keep run temp outside stateDir/baseDir.
  return isWindows ? candidates[0] : undefined;
}

/**
 * Creates a private `0700` per-run temp directory under the server's real OS temp
 * folder, outside `stateDir` and `baseDir`, returning its canonical real path.
 */
export function createRunTempDirectory(
  runsDirectory: string,
  options: RunTempOptions = {},
): string | undefined {
  const parent = resolveRunTempParent(runsDirectory, options);
  if (!parent) return undefined;
  const prefix = runTempPrefix(runsDirectory);
  let created: string | undefined;
  try {
    created = NodeFS.mkdtempSync(NodePath.join(parent, prefix));
    if (!isWindows) {
      NodeFS.chmodSync(created, 0o700);
      const stat = NodeFS.lstatSync(created);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
        NodeFS.rmSync(created, { recursive: true, force: true });
        return undefined;
      }
    }
    const real = NodeFS.realpathSync.native(created);
    if (!fullyQualified(real, isWindows)) {
      NodeFS.rmSync(created, { recursive: true, force: true });
      return undefined;
    }
    return real;
  } catch {
    if (created) {
      try {
        NodeFS.rmSync(created, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of a partially created temp directory.
      }
    }
    return undefined;
  }
}

/**
 * Removes leftover per-run temp directories scoped to `runsDirectory` from the
 * host OS temp folder(s). Called during server startup alongside sweeping `runsDirectory`.
 */
export async function sweepRunTempDirectories(
  runsDirectory: string,
  options: RunTempOptions = {},
): Promise<void> {
  const prefix = runTempPrefix(runsDirectory);
  const uid = isWindows ? -1 : currentUidSafe();
  for (const parent of candidateTempParents(options)) {
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.startsWith(prefix)) continue;
      const fullPath = NodePath.join(parent, entry.name);
      let stat: NodeFS.Stats;
      try {
        stat = NodeFS.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (!isWindows && (uid < 0 || stat.uid !== uid)) continue;
      await removeRunFolder(fullPath);
    }
  }
}

/**
 * One run's directories. The snapshot and the run's private OS temp folder are
 * the sandbox's writable roots; the runner's own output and home directories
 * sit inside the snapshot under a name no snapshot path may use. The per-run
 * Codex home and the canary are siblings outside it, so the command can neither
 * read nor change them.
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

/**
 * How many fixed run-slot names each repository reuses. Matches the runner's
 * queue bound, so even a backlog of stuck slots always leaves a usable name.
 */
export const RUN_SLOT_COUNT = 8;

/**
 * Stable per-repository scope for run-slot names. Build tools key external
 * caches by absolute source path (CMake hooks under `%LOCALAPPDATA%`, for
 * example, write ~1 GiB per distinct path); a per-run random name multiplies
 * those caches without bound, while a reused slot name keeps one cache entry
 * per repository and slot.
 */
export function runSlotScope(repositoryRoot: string, windows: boolean = isWindows): string {
  const canonical = (windows ? repositoryRoot.toLowerCase() : repositoryRoot).replaceAll("\\", "/");
  return sha256Hex(canonical).slice(0, 6);
}

/**
 * Candidate per-run folder names under `runsDirectory`, tried in order until
 * `mkdirSync` succeeds without `EEXIST`. Fixed per-repository slot names come
 * first so path-keyed external build caches are reused run over run; a slot
 * whose folder is still occupied (a removal a leftover process blocked) falls
 * through to the next, and receipt-derived names remain the last resort. All
 * names stay at 8 characters on Windows so deep native-asset build paths stay
 * under the legacy 260-char MAX_PATH.
 */
export function runDirectoryCandidates(
  receiptId: string,
  windows: boolean = isWindows,
  slotScope?: string,
): ReadonlyArray<string> {
  const slots =
    slotScope !== undefined && /^[0-9a-f]{6}$/u.test(slotScope)
      ? Array.from({ length: RUN_SLOT_COUNT }, (_, index) => `${slotScope}-${index}`)
      : [];
  if (!windows) return [...slots, receiptId];
  const short = receiptId.slice(0, 8);
  if (!short || short === receiptId) return [...slots, receiptId];
  const medium = receiptId.slice(0, 12);
  return medium !== short && medium !== receiptId
    ? [...slots, short, medium, receiptId]
    : [...slots, short, receiptId];
}

export function runLayout(root: string, tmp?: string, windows: boolean = isWindows): RunLayout {
  const work = NodePath.join(root, windows ? "w" : "work");
  const runner = NodePath.join(work, RUNNER_DIRECTORY);
  return {
    root,
    work,
    output: NodePath.join(runner, "output"),
    tmp: tmp ?? NodePath.join(runner, "tmp"),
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
 * write access to the working directory and private run temp directory, owner
 * read roots, and no network. On Windows the unelevated MXC sandbox is
 * requested; Codex refuses this profile in its elevated sandbox, so there is
 * no silent fallback. Paths are validated to contain no quote or control
 * character before they reach the TOML literal strings below.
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
  // root writable so runner directories (`.solla-verify/home`, `output`)
  // and workspace-level caches remain accessible.
  const workRootWrite = effectiveCwd !== spec.layout.work ? `,'${spec.layout.work}'='write'` : "";
  // When the per-run temp directory lives outside the snapshot (in the host OS
  // temp folder), grant write access explicitly because the profile allows only
  // the workspace root and denies shared `/tmp`.
  const tmpInsideWork = isPathInside(spec.layout.tmp, spec.layout.work, windows);
  if (!tmpInsideWork && !fullyQualified(spec.layout.tmp, windows)) {
    throw new Error("Invalid verification run temp directory path");
  }
  const tmpRootWrite = tmpInsideWork ? "" : `,'${spec.layout.tmp}'='write'`;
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
    `permissions.${profile}.filesystem={':minimal'='read',':workspace_roots'={'.'='write'}${workRootWrite}${tmpRootWrite}${sharedTmp}${reads}}`,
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
    SOLLA_SCRATCH_DIR: layout.tmp,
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
  "NODE_COMPILE_CACHE",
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
  readonly scratchDir?: string;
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
  env.SOLLA_SCRATCH_DIR = options.scratchDir ?? options.tmpDir;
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
