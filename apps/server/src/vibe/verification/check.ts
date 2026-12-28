// @effect-diagnostics nodeBuiltinImport:off - Inspects owner paths on the host filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type VerificationCommand,
  type VerificationProject,
  commandCostTier,
  commandScope,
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
 *
 * Hashing the tools and walking the object stores can take minutes on a busy
 * computer. Those steps share one time limit; whatever it cuts off is reported
 * as not checked, never as a problem.
 */

/**
 * Time for all slow steps together. MCP clients commonly give up on a call
 * after 60 seconds; this leaves them room to receive the answer.
 */
export const CONFIG_CHECK_TIME_LIMIT_MS = 45_000;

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
  /** Checks the time limit cut off, each with its repository. Absent when all ran. */
  readonly notChecked?: ReadonlyArray<string>;
}

/** How long one slow step took, for the server log. */
export interface ConfigCheckStep {
  readonly project: number;
  readonly step: string;
  readonly durationMs: number;
  readonly finished: boolean;
}

const NOT_CHECKED =
  "Not checked: ran out of time. Run the check again when the computer is quieter.";
const OUT_OF_TIME = Symbol("out of time");

/** Runs one slow step within the shared time limit, or gives `OUT_OF_TIME`. */
type RunStep = <T>(
  step: string,
  work: (signal: AbortSignal) => Promise<T>,
) => Promise<T | typeof OUT_OF_TIME>;

const stepRunner =
  (project: number, signal: AbortSignal, onStep?: (step: ConfigCheckStep) => void): RunStep =>
  async (step, work) => {
    if (signal.aborted) return OUT_OF_TIME;
    const started = performance.now();
    let stop = () => {};
    const cutOff = new Promise<typeof OUT_OF_TIME>((resolve) => {
      stop = () => resolve(OUT_OF_TIME);
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      const result = await Promise.race([work(signal), cutOff]);
      // Stopped work may look like a finding, for example a file without a hash.
      return signal.aborted ? OUT_OF_TIME : result;
    } catch (error) {
      if (signal.aborted) return OUT_OF_TIME;
      throw error;
    } finally {
      signal.removeEventListener("abort", stop);
      onStep?.({
        project,
        step,
        durationMs: Math.round(performance.now() - started),
        finished: !signal.aborted,
      });
    }
  };

type HashTool = (
  path: string,
  maxBytes: number,
  signal: AbortSignal,
) => Promise<string | undefined>;

/** Projects usually pin the same tools, so one check hashes each file once. */
const hashOnce = (hashTool: HashTool): HashTool => {
  const hashes = new Map<string, Promise<string | undefined>>();
  return (path, maxBytes, signal) => {
    const key = `${maxBytes}:${path}`;
    const known = hashes.get(key) ?? hashTool(path, maxBytes, signal);
    hashes.set(key, known);
    return known;
  };
};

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
  /** The time limit cut the hash off, so nothing is known about the pin. */
  readonly cutOff?: boolean;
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
  run: RunStep,
  hashTool: HashTool,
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
  const actual = await run(`${label} hash`, (signal) => hashTool(pin.path, maxBytes, signal));
  const cutOff = actual === OUT_OF_TIME;
  const matches = actual === pin.sha256;
  checks.push(
    cutOff
      ? skipped(`${label} hash`, NOT_CHECKED)
      : matches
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
  return { usable: matches && !inside, cutOff, checks };
}

/** HEAD's verified identity and the store it was read from, opened once per project. */
interface Head {
  readonly store: ObjectStore;
  readonly identity: CommitIdentity;
}

async function checkCommandPaths(
  name: string,
  kind: "include" | "watch" | "entrypoint",
  paths: ReadonlyArray<string>,
  head: Head | string,
  run: RunStep,
): Promise<ConfigCheck[]> {
  const groupLabel =
    kind === "include"
      ? `${name} include roots`
      : kind === "watch"
        ? `${name} watch paths`
        : `${name} entrypoint roots`;
  const itemPrefix =
    kind === "include"
      ? `${name} include root`
      : kind === "watch"
        ? `${name} watch path`
        : `${name} entrypoint root`;
  if (typeof head === "string") {
    return [skipped(groupLabel, head)];
  }
  try {
    const missing = await run(groupLabel, (signal) =>
      missingRoots(head.store, head.identity, paths, signal),
    );
    if (missing === OUT_OF_TIME) {
      return [skipped(groupLabel, NOT_CHECKED)];
    }
    return paths.map((entry) =>
      missing.includes(entry)
        ? problem(
            `${itemPrefix} ${entry}`,
            `Not in the repository's HEAD (${head.identity.commit.slice(0, 12)}).`,
          )
        : ok(`${itemPrefix} ${entry}`, `Present at HEAD (${head.identity.commit.slice(0, 12)}).`),
    );
  } catch (error) {
    return [problem(groupLabel, `HEAD could not be read: ${refusal(error)}.`)];
  }
}

async function checkCommand(
  project: VerificationProject,
  command: VerificationCommand,
  head: Head | string,
  run: RunStep,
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
  const scope = commandScope(command);
  checks.push(
    ok(
      `${name} scope`,
      scope === "whole-system"
        ? "whole-system (post-merge deploy gate on targetBranch; excluded from per-branch required blockers)."
        : "item (per-branch review and merge check).",
    ),
  );
  const costTier = commandCostTier(command);
  const costTierSource = command.costTier ? "configured" : `default for ${scope} scope`;
  checks.push(
    ok(
      `${name} cost tier`,
      costTier === "heavy"
        ? `heavy (${costTierSource}; eligible for fail-closed pre-launch hunk reachability audit when STALE).`
        : `${costTier} (${costTierSource}).`,
    ),
  );
  if (command.unsupported)
    checks.push(skipped(`${name} runs`, "The owner marked this command unsupported here."));
  if (command.includeRoots) {
    checks.push(...(await checkCommandPaths(name, "include", command.includeRoots, head, run)));
  }
  if (command.watchPaths) {
    checks.push(...(await checkCommandPaths(name, "watch", command.watchPaths, head, run)));
  }
  if (command.entrypointRoots) {
    checks.push(
      ...(await checkCommandPaths(name, "entrypoint", command.entrypointRoots, head, run)),
    );
  }
  return checks;
}

async function checkProject(
  project: VerificationProject,
  stateDir: string,
  runsDirectory: string,
  platform: HostPlatform,
  run: RunStep,
  hashTool: HashTool,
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
  const unusable = (label: string, tool: ToolState) =>
    "untrusted" in trust
      ? trust.untrusted
      : tool.cutOff
        ? NOT_CHECKED
        : `Needs a matching ${label} outside the repository.`;

  const codex = await checkPinnedTool(
    "codex",
    project.codex,
    trust,
    MAX_HASHED_TOOL_BYTES,
    run,
    hashTool,
  );
  checks.push(...codex.checks);
  if (!codex.usable) checks.push(skipped("codex version", unusable("codex", codex)));
  else if (!hostSupportsSandbox(platform))
    // A run stops before starting Codex on such a host; so does the check.
    checks.push(skipped("codex version", "Not started: this host cannot run commands."));
  else {
    const cwd = ensurePrivateDirectory(runsDirectory);
    const version = cwd
      ? await run("codex version", (signal) => readCodexVersion(project.codex.path, cwd, signal))
      : undefined;
    checks.push(
      !cwd
        ? problem("codex version", "The run directory cannot be proven private.")
        : version === OUT_OF_TIME
          ? skipped("codex version", NOT_CHECKED)
          : version
            ? ok("codex version", version)
            : problem("codex version", "codex --version did not report a known version."),
    );
  }

  const gitTool = await checkPinnedTool(
    "git",
    project.git,
    trust,
    MAX_GIT_BINARY_BYTES,
    run,
    hashTool,
  );
  checks.push(...gitTool.checks);
  let head: Head | string =
    "untrusted" in trust
      ? trust.untrusted
      : gitTool.cutOff
        ? NOT_CHECKED
        : "Needs a working pinned git.";
  if (!gitTool.usable || "untrusted" in trust)
    checks.push(skipped("git version", unusable("git", gitTool)));
  else
    try {
      // One checked store for the version, HEAD and every include root.
      const opened = await run("git object store", async (signal) => {
        const store = await openObjectStore(project, signal);
        return { store, version: await gitVersion(store, signal) };
      });
      if (opened === OUT_OF_TIME) {
        head = NOT_CHECKED;
        checks.push(skipped("git version", NOT_CHECKED));
      } else {
        const { store, version } = opened;
        checks.push(
          version.supported
            ? ok("git version", version.version)
            : problem("git version", `${version.version}; git 2.44 or newer is required.`),
        );
        if (
          version.supported &&
          project.commands.some(
            (command) => command.includeRoots || command.watchPaths || command.entrypointRoots,
          )
        ) {
          const commit = headCommit(trust.root);
          if (!commit) head = "The repository's HEAD could not be read from .git.";
          else
            try {
              const identity = await run("git HEAD", (signal) =>
                resolveCommitIn(store, commit, signal),
              );
              head = identity === OUT_OF_TIME ? NOT_CHECKED : { store, identity };
            } catch (error) {
              head = `HEAD could not be read: ${refusal(error)}.`;
            }
        }
      }
    } catch (error) {
      checks.push(problem("git version", `git could not run: ${refusal(error)}.`));
    }

  for (const command of project.commands)
    checks.push(...(await checkCommand(project, command, head, run)));
  return { repositoryRoot: project.repositoryRoot, checks };
}

export interface CheckOptions {
  readonly stateDir: string;
  /** Where the runner makes private run folders; codex --version starts here. */
  readonly runsDirectory: string;
  readonly signal?: AbortSignal;
  /** Called after each slow step. */
  readonly onStep?: (step: ConfigCheckStep) => void;
  /** Tests only: judge the host as this platform. */
  readonly platform?: HostPlatform;
  /** Tests only: ends the slow steps instead of the time limit. */
  readonly deadline?: AbortSignal;
  /** Tests only: hashes a pinned tool. */
  readonly hashTool?: HashTool;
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
  const deadline = options.deadline ?? AbortSignal.timeout(CONFIG_CHECK_TIME_LIMIT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const hashTool = hashOnce(options.hashTool ?? hashFile);
  const projects: ProjectCheck[] = [];
  // One at a time: parallel walks would only slow a busy disk further. Past the
  // limit the slow steps end at once and the quick ones still run.
  for (const [index, project] of loaded.config.projects.entries())
    projects.push(
      await checkProject(
        project,
        options.stateDir,
        options.runsDirectory,
        platform,
        stepRunner(index, signal, options.onStep),
        hashTool,
      ),
    );
  const notChecked = projects.flatMap((project) =>
    project.checks
      .filter((check) => check.detail === NOT_CHECKED)
      .map((check) => `${project.repositoryRoot}: ${check.name}`),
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
    ...(notChecked.length > 0 ? { notChecked } : {}),
  };
}
