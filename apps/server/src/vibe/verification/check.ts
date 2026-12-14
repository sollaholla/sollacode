// @effect-diagnostics nodeBuiltinImport:off - Inspects owner paths on the host filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type VerificationCommand,
  type VerificationProject,
  insideCheckout,
  loadVerificationConfig,
  programProblem,
  stateOverlaps,
} from "./config.ts";
import { ensurePrivateDirectory, hashFile, isWindows } from "./files.ts";
import { readCodexVersion } from "./runner.ts";
import {
  type CommitIdentity,
  type ObjectStore,
  SnapshotRefused,
  gitVersion,
  headCommit,
  missingRoots,
  openObjectStore,
  resolveCommitIn,
} from "./snapshot.ts";

/**
 * The owner's own check of `vibe-verification.json`. It answers what a
 * reviewer would otherwise find out mid-review: whether the file parses, and
 * whether each project's pinned tools, programs and include roots are where
 * the runner expects. Nothing runs in a sandbox and no command executes; the
 * only processes are `codex --version` and git's version, each started only
 * after its pinned hash matched, exactly as a run starts them.
 */

export type ConfigCheckStatus = "ok" | "problem" | "skipped";

export interface ConfigCheck {
  readonly name: string;
  readonly status: ConfigCheckStatus;
  readonly detail: string;
}

export interface ProjectCheck {
  readonly repositoryRoot: string;
  readonly checks: ReadonlyArray<ConfigCheck>;
}

export interface VerificationConfigReport {
  readonly file: "absent" | "invalid" | "ok" | "error";
  /** The located schema error when the file is invalid; never file contents. */
  readonly reason?: string;
  /** Whether this host can run commands at all. */
  readonly host: ConfigCheck;
  readonly projects: ReadonlyArray<ProjectCheck>;
  /** How many checks across all projects found a problem. */
  readonly problems: number;
}

const MAX_HASHED_TOOL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_GIT_BINARY_BYTES = 256 * 1024 * 1024;

const ok = (name: string, detail: string): ConfigCheck => ({ name, status: "ok", detail });
const problem = (name: string, detail: string): ConfigCheck => ({
  name,
  status: "problem",
  detail,
});
const skipped = (name: string, detail: string): ConfigCheck => ({
  name,
  status: "skipped",
  detail,
});

const regularFile = (path: string) => {
  try {
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
};

const resolvesToFolder = (path: string) => {
  try {
    return NodeFS.statSync(NodeFS.realpathSync.native(path)).isDirectory();
  } catch {
    return false;
  }
};

const refusal = (error: unknown) =>
  error instanceof SnapshotRefused ? error.reason : "the check could not complete";

export type HostPlatform = "windows" | "macos" | "linux" | "other";

export const currentHostPlatform = (): HostPlatform =>
  isWindows
    ? "windows"
    : NodeOS.type() === "Darwin"
      ? "macos"
      : NodeOS.type() === "Linux"
        ? "linux"
        : "other";

const hostSupportsSandbox = (platform: HostPlatform) =>
  platform === "windows" || platform === "macos" || platform === "linux";

export function hostCheck(platform: HostPlatform = currentHostPlatform()): ConfigCheck {
  if (platform === "windows") {
    return ok("host", "This Windows host supports sandboxed verification runs (MXC sandbox).");
  }
  if (platform === "macos") {
    return ok("host", "This macOS host supports sandboxed verification runs (Seatbelt sandbox).");
  }
  if (platform === "linux") {
    return ok(
      "host",
      "This Linux host supports sandboxed verification runs (Landlock/bwrap sandbox).",
    );
  }
  return problem(
    "host",
    "This host does not support sandboxed verification runs (requires Windows, macOS, or Linux), so every run here is reported unsupported.",
  );
}

/**
 * Whether a project's pins may be hashed and run. Like the runner, a
 * repository that does not resolve, or that holds Solla's state folder (so the
 * settings file itself may be repository-written), starts nothing.
 */
type Trust = { readonly root: string } | { readonly untrusted: string };

interface ToolState {
  /** The tool exists, matches its pin and sits outside the repository. */
  readonly usable: boolean;
  readonly checks: ReadonlyArray<ConfigCheck>;
}

/**
 * Existence, pinned hash and location of codex or git; never runs it. Pins
 * from settings that cannot be trusted are not even hashed.
 */
async function checkPinnedTool(
  label: "codex" | "git",
  pin: { readonly path: string; readonly sha256: string },
  trust: Trust,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<ToolState> {
  if (!regularFile(pin.path))
    return {
      usable: false,
      checks: [problem(`${label} path`, `No file at ${label}.path.`)],
    };
  const checks: ConfigCheck[] = [ok(`${label} path`, `${label}.path exists.`)];
  if ("untrusted" in trust) {
    checks.push(
      skipped(`${label} hash`, trust.untrusted),
      skipped(`${label} location`, trust.untrusted),
    );
    return { usable: false, checks };
  }
  const actual = await hashFile(pin.path, maxBytes, signal);
  const matches = actual === pin.sha256;
  checks.push(
    matches
      ? ok(`${label} hash`, `${label}.sha256 matches the file.`)
      : problem(
          `${label} hash`,
          actual
            ? `${label}.sha256 does not match the file, which hashes to ${actual}.`
            : `${label} could not be hashed (unreadable or too large).`,
        ),
  );
  const inside = insideCheckout(NodePath.dirname(pin.path), trust.root);
  checks.push(
    inside
      ? problem(
          `${label} location`,
          `${label} is installed inside the repository; install it outside.`,
        )
      : ok(`${label} location`, `${label} is outside the repository.`),
  );
  return { usable: matches && !inside, checks };
}

/** HEAD's verified identity and the store it was read from, opened once per project. */
interface Head {
  readonly store: ObjectStore;
  readonly identity: CommitIdentity;
}

async function checkCommand(
  project: VerificationProject,
  command: VerificationCommand,
  head: Head | string,
  signal?: AbortSignal,
): Promise<ConfigCheck[]> {
  const name = `command ${command.id}`;
  const checks: ConfigCheck[] = [];
  const program = command.argv[0] ?? "";
  const refused = programProblem(program);
  checks.push(
    refused
      ? problem(`${name} program`, `argv[0] is not accepted (${refused}).`)
      : regularFile(program)
        ? ok(`${name} program`, "argv[0] exists and is an accepted native program.")
        : problem(`${name} program`, "argv[0] does not exist."),
  );
  if (command.unsupported)
    checks.push(skipped(`${name} runs`, "The owner marked this command unsupported here."));
  if (!command.includeRoots) return checks;
  if (typeof head === "string") {
    checks.push(skipped(`${name} include roots`, head));
    return checks;
  }
  try {
    const missing = await missingRoots(head.store, head.identity, command.includeRoots, signal);
    for (const root of command.includeRoots)
      checks.push(
        missing.includes(root)
          ? problem(
              `${name} include root ${root}`,
              `Not in the repository's HEAD (${head.identity.commit.slice(0, 12)}).`,
            )
          : ok(
              `${name} include root ${root}`,
              `Present at HEAD (${head.identity.commit.slice(0, 12)}).`,
            ),
      );
  } catch (error) {
    checks.push(problem(`${name} include roots`, `HEAD could not be read: ${refusal(error)}.`));
  }
  return checks;
}

async function checkProject(
  project: VerificationProject,
  stateDir: string,
  runsDirectory: string,
  platform: HostPlatform,
  signal?: AbortSignal,
): Promise<ProjectCheck> {
  const checks: ConfigCheck[] = [];
  const resolves = resolvesToFolder(project.repositoryRoot);
  checks.push(
    resolves
      ? ok("repositoryRoot", "repositoryRoot resolves to a folder.")
      : problem("repositoryRoot", "repositoryRoot does not resolve to a folder."),
  );
  const overlaps = resolves && stateOverlaps(stateDir, project.repositoryRoot);
  checks.push(
    !resolves
      ? skipped("state folder", "Needs a repositoryRoot that resolves.")
      : overlaps
        ? problem(
            "state folder",
            "Solla's state folder is inside this repository, so runner settings and receipts cannot be trusted. Move the state folder outside it.",
          )
        : ok("state folder", "Solla's state folder is outside the repository."),
  );
  const trust: Trust = !resolves
    ? { untrusted: "Needs a repositoryRoot that resolves." }
    : overlaps
      ? { untrusted: "Not checked while Solla's state folder is inside this repository." }
      : { root: project.repositoryRoot };
  const unusable = (label: string) =>
    "untrusted" in trust ? trust.untrusted : `Needs a matching ${label} outside the repository.`;

  const codex = await checkPinnedTool("codex", project.codex, trust, MAX_HASHED_TOOL_BYTES, signal);
  checks.push(...codex.checks);
  if (!codex.usable) checks.push(skipped("codex version", unusable("codex")));
  else if (!hostSupportsSandbox(platform))
    // A run stops before starting Codex on such a host; so does the check.
    checks.push(skipped("codex version", "Not started: this host cannot run commands."));
  else {
    const cwd = ensurePrivateDirectory(runsDirectory);
    const version = cwd ? await readCodexVersion(project.codex.path, cwd, signal) : undefined;
    checks.push(
      !cwd
        ? problem("codex version", "The run directory cannot be proven private.")
        : version
          ? ok("codex version", version)
          : problem("codex version", "codex --version did not report a known version."),
    );
  }

  const gitTool = await checkPinnedTool("git", project.git, trust, MAX_GIT_BINARY_BYTES, signal);
  checks.push(...gitTool.checks);
  let head: Head | string = "untrusted" in trust ? trust.untrusted : "Needs a working pinned git.";
  if (!gitTool.usable || "untrusted" in trust) checks.push(skipped("git version", unusable("git")));
  else
    try {
      // One checked store for the version, HEAD and every include root.
      const store = await openObjectStore(project, signal);
      const version = await gitVersion(store, signal);
      checks.push(
        version.supported
          ? ok("git version", version.version)
          : problem("git version", `${version.version}; git 2.44 or newer is required.`),
      );
      if (version.supported && project.commands.some((command) => command.includeRoots)) {
        const commit = headCommit(trust.root);
        if (!commit) head = "The repository's HEAD could not be read from .git.";
        else
          try {
            head = { store, identity: await resolveCommitIn(store, commit, signal) };
          } catch (error) {
            head = `HEAD could not be read: ${refusal(error)}.`;
          }
      }
    } catch (error) {
      checks.push(problem("git version", `git could not run: ${refusal(error)}.`));
    }

  for (const command of project.commands)
    checks.push(...(await checkCommand(project, command, head, signal)));
  return { repositoryRoot: project.repositoryRoot, checks };
}

export interface CheckOptions {
  readonly stateDir: string;
  /** Where the runner makes private run folders; codex --version starts here. */
  readonly runsDirectory: string;
  readonly signal?: AbortSignal;
  /** Tests only: judge the host as this platform. */
  readonly platform?: HostPlatform;
}

/** Checks the owner's runner settings. Only the owner's chats may call this. */
export async function checkVerificationConfig(
  options: CheckOptions,
): Promise<VerificationConfigReport> {
  const platform = options.platform ?? currentHostPlatform();
  const host = hostCheck(platform);
  const loaded = loadVerificationConfig(options.stateDir);
  if (loaded.status === "absent")
    return {
      file: "absent",
      reason: `Solla's state folder has no vibe-verification.json, so the runner is off.`,
      host,
      projects: [],
      problems: 0,
    };
  if (loaded.status === "invalid")
    return { file: "invalid", reason: loaded.reason, host, projects: [], problems: 1 };
  const projects: ProjectCheck[] = [];
  for (const project of loaded.config.projects)
    projects.push(
      await checkProject(
        project,
        options.stateDir,
        options.runsDirectory,
        platform,
        options.signal,
      ),
    );
  return {
    file: "ok",
    host,
    projects,
    problems: projects.reduce(
      (count, project) =>
        count + project.checks.filter((check) => check.status === "problem").length,
      host.status === "problem" ? 1 : 0,
    ),
  };
}
