// @effect-diagnostics nodeBuiltinImport:off - Orchestrates one sandboxed run on the host filesystem.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { formatBytes } from "@t3tools/shared/formatBytes";
import * as Effect from "effect/Effect";

import { driveOf, openSpaceClaim, type SpaceClaim } from "../spacePromises.ts";
import { measureWrittenPromises, type WorktreePause } from "../vibeStorage.ts";
import {
  type VerificationCommand,
  type VerificationProject,
  commandHash,
  limitsFor,
} from "./config.ts";
import { parseUnittestSummary, runProcess, tail } from "./execute.ts";
import { reapProcessesReferencing } from "./reap.ts";
import { removeRunFolder } from "./removal.ts";
import {
  ensurePrivateDirectory,
  hashFile,
  isWindows,
  readBoundedFileAsync,
  sha256Hex,
  systemRoot,
} from "./files.ts";
import {
  type InputScope,
  type ReceiptArtifact,
  type ReceiptStore,
  type VerificationReceipt,
  newReceiptId,
  saveReceipt,
  storeArtifact,
} from "./receipts.ts";
import {
  type RunLayout,
  createRunTempDirectory,
  expandArgv,
  hostVerificationEnv,
  prepareRunDirectories,
  runDirectoryCandidates,
  runLayout,
  runSlotScope,
  sandboxArgs,
  sandboxEnv,
  sandboxProfile,
} from "./sandbox.ts";
import { RUNNER_DIRECTORY } from "./repoPaths.ts";
import { runSelfTest } from "./selfTest.ts";
import {
  SnapshotRefused,
  checkDiskBudget,
  planSnapshot,
  resolveCommit,
  writeSnapshot,
} from "./snapshot.ts";

const MAX_HASHED_TOOL_BYTES = 2 * 1024 * 1024 * 1024;

/** Streams a file through sha256; undefined when it is not a regular file or too large. */

/**
 * Takes the command's result files once it has ended. The runner's own
 * directory is moved out of the writable root first: `work` belongs to the
 * runner, so only that last component can have been replaced, and a link or
 * junction moves as itself and is refused. Nothing in the sandbox can write
 * to the new place, and each file is read without following links.
 */
export async function collectResults(
  layout: RunLayout,
  names: ReadonlyArray<string>,
  maxBytes: number,
): Promise<{
  readonly files: ReadonlyArray<readonly [string, Buffer]>;
  readonly missing: string[];
}> {
  const collected = NodePath.join(layout.root, "collected");
  const realDirectory = (path: string) => {
    const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
    return stat?.isDirectory() === true && !stat.isSymbolicLink();
  };
  let collectable = false;
  try {
    NodeFS.renameSync(NodePath.join(layout.work, RUNNER_DIRECTORY), collected);
    collectable = realDirectory(collected) && realDirectory(NodePath.join(collected, "output"));
  } catch {
    collectable = false;
  }
  const files: (readonly [string, Buffer])[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const data = collectable
      ? await readBoundedFileAsync(NodePath.join(collected, "output", name), maxBytes, {
          singleLink: true,
        })
      : undefined;
    if (data) files.push([name, data]);
    else missing.push(name);
  }
  return { files, missing };
}

/**
 * Runs the pinned Codex with only `--version`, from a private directory and
 * with a system-only PATH. Callers check its hash first. Undefined when it
 * fails or prints anything but a known version line.
 */
export async function readCodexVersion(
  codexPath: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const version = await runProcess({
    program: codexPath,
    args: ["--version"],
    cwd,
    env: isWindows
      ? {
          PATH: "C:\\Windows\\System32;C:\\Windows",
          SystemRoot: systemRoot(),
          SystemDrive: systemRoot().slice(0, 2),
        }
      : { PATH: "/usr/bin:/bin" },
    timeoutMs: 15_000,
    maxOutputBytes: 4096,
    ...(signal ? { signal } : {}),
  });
  // The exact sandbox version goes on the receipt; an unknown one is refused.
  const codexVersion = /^codex-cli \d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u.exec(
    version.stdout.toString("utf8").trim(),
  )?.[0];
  return version.exitCode === 0 ? codexVersion : undefined;
}

export interface RunRequest {
  readonly store: ReceiptStore;
  /** Where run directories are created; private to this user. */
  readonly runsDirectory: string;
  /** Optional Solla stateDir/baseDir to keep per-run temp folders strictly outside them. */
  readonly stateDir?: string;
  readonly baseDir?: string;
  readonly project: VerificationProject;
  readonly command: VerificationCommand;
  readonly commit: string;
  readonly key: string;
  readonly receiptId?: string;
  readonly inputHash?: string;
  readonly inputScope?: InputScope;
  readonly now: () => string;
  readonly signal?: AbortSignal;
  readonly adHoc?: boolean;
  /**
   * `sandbox` (default) copies a commit snapshot and runs inside `codex sandbox`.
   * `host-worktree` (Full-Access ad-hoc runs only) checks out the exact commit
   * into a disposable detached git worktree and runs the resolved native tool
   * directly on the host with a sanitized environment, process-tree limits, and
   * Builder worktree integrity checks.
   */
  readonly executionMode?: "sandbox" | "host-worktree";
  /** Optional Builder worktree path checked for unintended mutation during host-worktree runs. */
  readonly builderWorktreePath?: string;
  /** Ad-hoc mode: link repository node_modules read-only into the snapshot while rewriting workspace links to snapshot files. */
  readonly linkNodeModules?: boolean;
  /** Host-worktree runs: the checkout whose `node_modules` are linked. The main repository by default. */
  readonly nodeModulesFrom?: string;
  /** Marks the receipt as Solla's own typecheck at hand-in. */
  readonly handIn?: boolean;
  /** Free space the project keeps on its worktree drive, when more than the runner's own reserve. */
  readonly reserveBytes?: number;
  /**
   * Whether a full checkout fits in `directory` beside the reserve, asked right
   * before a host-worktree run creates one: `null` when it does. A
   * host-worktree run without it is refused, never started on a guess.
   */
  readonly checkRoom?: (input: {
    readonly directory: string;
    readonly reserveBytes: number;
    /** Promised the room when the checkout fits; the run gives it back. */
    readonly claim: SpaceClaim;
    readonly signal?: AbortSignal;
  }) => Promise<WorktreePause | null>;
  /** Optional validated repo-relative subdirectory inside the snapshot. */
  readonly cwdRelative?: string;
  /** Optional trusted host binary directories appended to sandbox PATH for ad-hoc commands. */
  readonly extraPath?: ReadonlyArray<string>;
  /**
   * Optional preflight hook invoked once when disk headroom is below reserve so
   * the host can reclaim obsolete worktrees/caches before failing the run.
   */
  readonly onLowDisk?: () => Promise<void>;
  /** Told when a host-worktree run's folder could not be deleted; the storage sweep tries again later. */
  readonly onRunFolderKept?: (runFolder: string) => void;
  /**
   * Tests only: override host containment detection.
   */
  readonly allowUncontainedHostForTests?: boolean;
}

const WRITABLE_NODE_MODULES_SKIP = new Set([
  ".vite-temp",
  ".vite",
  ".cache",
  ".turbo",
  ".tsbuildinfo",
]);

/**
 * Projects installed `node_modules` from the main repository into the isolated
 * Git snapshot as read-only symlinks, rewriting workspace package symlinks so
 * workspace imports always resolve to the exact reviewed commit in `workDir`.
 * Returns the source `node_modules` directories to mount read-only in the sandbox.
 */
export function linkReadOnlyNodeModules(repositoryRoot: string, workDir: string): string[] {
  let realRepo: string;
  try {
    realRepo = NodeFS.realpathSync.native(repositoryRoot);
  } catch {
    return [];
  }
  const linkedRoots: string[] = [];
  const repoPrefix = realRepo.endsWith(NodePath.sep) ? realRepo : realRepo + NodePath.sep;
  const isWorkspaceTarget = (realTarget: string) =>
    realTarget.startsWith(repoPrefix) &&
    !realTarget.includes(`${NodePath.sep}node_modules${NodePath.sep}`) &&
    !realTarget.endsWith(`${NodePath.sep}node_modules`);

  const linkSingleEntry = (srcPath: string, dstPath: string) => {
    try {
      const real = NodeFS.realpathSync.native(srcPath);
      const target = isWorkspaceTarget(real)
        ? NodePath.join(workDir, NodePath.relative(realRepo, real))
        : isWindows
          ? real
          : srcPath;
      if (isWindows) {
        if (!NodeFS.statSync(real).isDirectory()) return;
        NodeFS.symlinkSync(target, dstPath, "junction");
        return;
      }
      NodeFS.symlinkSync(target, dstPath);
    } catch {
      // Skip broken or unreadable entries without weakening snapshot integrity.
    }
  };

  const linkDir = (relDir: string) => {
    const srcNm = NodePath.join(realRepo, relDir, "node_modules");
    const dstParent = NodePath.join(workDir, relDir);
    const dstNm = NodePath.join(dstParent, "node_modules");
    if (!NodeFS.existsSync(srcNm) || !NodeFS.existsSync(dstParent) || NodeFS.existsSync(dstNm)) {
      return;
    }
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(srcNm);
    } catch {
      return;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    NodeFS.mkdirSync(dstNm, { recursive: true, mode: 0o700 });
    linkedRoots.push(srcNm);
    for (const entry of NodeFS.readdirSync(srcNm, { withFileTypes: true })) {
      if (WRITABLE_NODE_MODULES_SKIP.has(entry.name)) continue;
      const srcPath = NodePath.join(srcNm, entry.name);
      const dstPath = NodePath.join(dstNm, entry.name);
      if (entry.name.startsWith("@") && entry.isDirectory() && !entry.isSymbolicLink()) {
        NodeFS.mkdirSync(dstPath, { recursive: true, mode: 0o700 });
        for (const sub of NodeFS.readdirSync(srcPath, { withFileTypes: true })) {
          linkSingleEntry(NodePath.join(srcPath, sub.name), NodePath.join(dstPath, sub.name));
        }
      } else {
        linkSingleEntry(srcPath, dstPath);
      }
    }
  };

  linkDir(".");
  // Scan 1-level and 2-level workspace directories (e.g. scripts/, apps/*, packages/*).
  let topEntries: NodeFS.Dirent[] = [];
  try {
    topEntries = NodeFS.readdirSync(realRepo, { withFileTypes: true });
  } catch {
    return linkedRoots;
  }
  for (const top of topEntries) {
    if (
      !top.isDirectory() ||
      top.isSymbolicLink() ||
      top.name === "node_modules" ||
      top.name === ".git"
    ) {
      continue;
    }
    linkDir(top.name);
    let subEntries: NodeFS.Dirent[] = [];
    try {
      subEntries = NodeFS.readdirSync(NodePath.join(realRepo, top.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subEntries) {
      if (
        !sub.isDirectory() ||
        sub.isSymbolicLink() ||
        sub.name === "node_modules" ||
        sub.name === ".git"
      ) {
        continue;
      }
      linkDir(NodePath.join(top.name, sub.name));
    }
  }
  return linkedRoots;
}

/**
 * Non-blocking async version of {@link linkReadOnlyNodeModules} for server-side
 * disposable review worktrees so projecting monorepo `node_modules` symlinks
 * never blocks the Node.js event loop.
 */
export async function linkReadOnlyNodeModulesAsync(
  repositoryRoot: string,
  workDir: string,
): Promise<string[]> {
  let realRepo: string;
  try {
    realRepo = await NodeFSP.realpath(repositoryRoot);
  } catch {
    return [];
  }
  const linkedRoots: string[] = [];
  const repoPrefix = realRepo.endsWith(NodePath.sep) ? realRepo : realRepo + NodePath.sep;
  const isWorkspaceTarget = (realTarget: string) =>
    realTarget.startsWith(repoPrefix) &&
    !realTarget.includes(`${NodePath.sep}node_modules${NodePath.sep}`) &&
    !realTarget.endsWith(`${NodePath.sep}node_modules`);

  const pathExists = async (target: string) => {
    try {
      await NodeFSP.lstat(target);
      return true;
    } catch {
      return false;
    }
  };

  const linkSingleEntry = async (srcPath: string, dstPath: string) => {
    try {
      const real = await NodeFSP.realpath(srcPath);
      const target = isWorkspaceTarget(real)
        ? NodePath.join(workDir, NodePath.relative(realRepo, real))
        : isWindows
          ? real
          : srcPath;
      if (isWindows) {
        if (!(await NodeFSP.stat(real)).isDirectory()) return;
        await NodeFSP.symlink(target, dstPath, "junction");
        return;
      }
      await NodeFSP.symlink(target, dstPath);
    } catch {
      // Skip broken or unreadable entries without weakening snapshot integrity.
    }
  };

  const linkDir = async (relDir: string) => {
    const srcNm = NodePath.join(realRepo, relDir, "node_modules");
    const dstParent = NodePath.join(workDir, relDir);
    const dstNm = NodePath.join(dstParent, "node_modules");
    const [srcExists, dstParentExists, dstNmExists] = await Promise.all([
      pathExists(srcNm),
      pathExists(dstParent),
      pathExists(dstNm),
    ]);
    if (!srcExists || !dstParentExists || dstNmExists) return;
    let stat: NodeFS.Stats;
    try {
      stat = await NodeFSP.lstat(srcNm);
    } catch {
      return;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    await NodeFSP.mkdir(dstNm, { recursive: true, mode: 0o700 });
    linkedRoots.push(srcNm);
    let entries: NodeFS.Dirent[];
    try {
      entries = await NodeFSP.readdir(srcNm, { withFileTypes: true });
    } catch {
      return;
    }
    const batch: Array<Promise<void>> = [];
    for (const entry of entries) {
      if (WRITABLE_NODE_MODULES_SKIP.has(entry.name)) continue;
      const srcPath = NodePath.join(srcNm, entry.name);
      const dstPath = NodePath.join(dstNm, entry.name);
      if (entry.name.startsWith("@") && entry.isDirectory() && !entry.isSymbolicLink()) {
        await NodeFSP.mkdir(dstPath, { recursive: true, mode: 0o700 });
        let subEntries: NodeFS.Dirent[];
        try {
          subEntries = await NodeFSP.readdir(srcPath, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subEntries) {
          batch.push(
            linkSingleEntry(NodePath.join(srcPath, sub.name), NodePath.join(dstPath, sub.name)),
          );
        }
      } else {
        batch.push(linkSingleEntry(srcPath, dstPath));
      }
      if (batch.length >= 32) {
        await Promise.all(batch.splice(0, batch.length));
      }
    }
    if (batch.length > 0) await Promise.all(batch);
  };

  await linkDir(".");
  let topEntries: NodeFS.Dirent[] = [];
  try {
    topEntries = await NodeFSP.readdir(realRepo, { withFileTypes: true });
  } catch {
    return linkedRoots;
  }
  for (const top of topEntries) {
    if (
      !top.isDirectory() ||
      top.isSymbolicLink() ||
      top.name === "node_modules" ||
      top.name === ".git"
    ) {
      continue;
    }
    await linkDir(top.name);
    let subEntries: NodeFS.Dirent[] = [];
    try {
      subEntries = await NodeFSP.readdir(NodePath.join(realRepo, top.name), {
        withFileTypes: true,
      });
    } catch {
      continue;
    }
    for (const sub of subEntries) {
      if (
        !sub.isDirectory() ||
        sub.isSymbolicLink() ||
        sub.name === "node_modules" ||
        sub.name === ".git"
      ) {
        continue;
      }
      await linkDir(NodePath.join(top.name, sub.name));
    }
  }
  return linkedRoots;
}

export function receiptKey(
  project: VerificationProject,
  command: VerificationCommand,
  commit: string,
) {
  return sha256Hex(JSON.stringify([project.repositoryRoot, commit, commandHash(project, command)]));
}

/** A receipt that is not running yet, so it can be saved before any work starts. */
export function startingReceipt(request: RunRequest): VerificationReceipt {
  const platform = isWindows ? "windows" : NodeOS.type() === "Darwin" ? "macos" : "linux";
  const hostWorktree = request.executionMode === "host-worktree";
  const containment = hostWorktree
    ? ("host-worktree" as const)
    : platform === "windows"
      ? ("windows-mxc" as const)
      : platform === "macos"
        ? ("macos-seatbelt" as const)
        : platform === "linux"
          ? ("linux-codex" as const)
          : undefined;
  return {
    version: 1,
    receiptId: request.receiptId ?? newReceiptId(),
    key: request.key,
    status: "running",
    repositoryRoot: request.project.repositoryRoot,
    commit: request.commit,
    commandId: request.command.id,
    commandHash: commandHash(request.project, request.command),
    ...(request.inputHash ? { inputHash: request.inputHash } : {}),
    ...(request.inputScope ? { inputScope: request.inputScope } : {}),
    required: request.command.required === true,
    adapter: {
      codexPath: request.project.codex.path,
      codexSha256: request.project.codex.sha256,
      platform,
      windowsMxc: !hostWorktree && isWindows,
      ...(containment ? { containment } : {}),
    },
    ...(request.adHoc ? { adHoc: true } : {}),
    ...(request.adHoc && request.command.criteria
      ? { criteria: [...request.command.criteria] }
      : {}),
    ...(request.handIn ? { handIn: true } : {}),
    artifacts: [],
    startedAt: request.now(),
  };
}

function pathInsideDirectory(candidate: string, parent: string): boolean {
  try {
    const realCandidate = NodeFS.realpathSync.native(candidate);
    const realParent = NodeFS.realpathSync.native(parent);
    const a = isWindows ? realCandidate.toLowerCase() : realCandidate;
    const b = isWindows ? realParent.toLowerCase() : realParent;
    const prefix = b.endsWith(NodePath.sep) ? b : b + NodePath.sep;
    return a === b || a.startsWith(prefix);
  } catch {
    return false;
  }
}

async function inspectWorktreeState(
  gitPath: string,
  worktreePath: string,
  tmpDir: string,
  signal?: AbortSignal,
): Promise<{ readonly head: string; readonly trackedClean: boolean } | undefined> {
  if (!NodeFS.existsSync(worktreePath)) return undefined;
  const env = hostVerificationEnv({ tmpDir, windows: isWindows });
  const head = await runProcess({
    program: gitPath,
    args: ["-C", worktreePath, "rev-parse", "HEAD"],
    cwd: worktreePath,
    env,
    timeoutMs: 15_000,
    maxOutputBytes: 4096,
    ...(signal ? { signal } : {}),
  });
  if (head.exitCode !== 0) return undefined;
  const headSha = head.stdout.toString("utf8").trim();
  if (!/^[0-9a-f]{40,64}$/iu.test(headSha)) return undefined;
  const status = await runProcess({
    program: gitPath,
    args: ["-C", worktreePath, "status", "--porcelain", "--untracked-files=no"],
    cwd: worktreePath,
    env,
    timeoutMs: 15_000,
    maxOutputBytes: 256 * 1024,
    ...(signal ? { signal } : {}),
  });
  if (status.exitCode !== 0) return undefined;
  return {
    head: headSha,
    trackedClean: status.stdout.toString("utf8").trim().length === 0,
  };
}

function createRunRootDirectory(
  runsRoot: string,
  receiptId: string,
  slotScope?: string,
  windows: boolean = isWindows,
): string {
  const candidates = runDirectoryCandidates(receiptId, windows, slotScope);
  let lastError: unknown;
  for (const name of candidates) {
    const candidate = NodePath.join(runsRoot, name);
    try {
      NodeFS.mkdirSync(candidate, { mode: 0o700 });
      return candidate;
    } catch (error) {
      lastError = error;
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
    }
  }
  throw lastError;
}

// Run directories currently owned by a live run, so storage sweeps triggered
// while a run is in flight never remove the folders it is working in.
const activeRunPaths = new Set<string>();
/** Absolute run paths a live verification run currently owns. */
export function activeVerificationRunPaths(): ReadonlySet<string> {
  return activeRunPaths;
}

/**
 * Force-stops leftover processes still referencing this run's private
 * directories (Windows only; POSIX kills the whole process group already) and
 * reports how many it ended. Called after the command finishes — anything
 * still alive then outlived the command — and again before removal, so open
 * handles never leave the run directory behind.
 */
async function reapRunLeftovers(
  paths: ReadonlyArray<string | null>,
): Promise<ReadonlyArray<number>> {
  const roots = paths.filter((path): path is string => path !== null);
  if (roots.length === 0) return [];
  return reapProcessesReferencing(roots);
}

/** Why a run's own checkout was not created, with the numbers when they are known. */
const noRoomReason = ({ kind, message, neededBytes, freeBytes, promisedBytes }: WorktreePause) => {
  if (kind === "config") return message;
  if (neededBytes === null || freeBytes === null)
    return "insufficient disk space information: the space this run needs, or what is free on its drive, could not be measured. Run it again shortly";
  const others =
    promisedBytes === undefined
      ? ""
      : `, but another checkout that is still being created needs ${formatBytes(promisedBytes)} of it`;
  return `free disk space is below the reserve plus this run's checkout: it needs ${formatBytes(neededBytes)} free and ${formatBytes(freeBytes)} is free${others}. Run it again when there is room`;
};

/**
 * Runs one owner-approved command against one commit and returns its final
 * receipt. Every refusal is explicit: `unsupported` when this host cannot run
 * it safely, `failed` when it ran and did not pass. Run directories are removed
 * afterwards; only the receipt and its artifact copies remain.
 */
export async function runVerification(request: RunRequest): Promise<VerificationReceipt> {
  let receipt = startingReceipt(request);
  saveReceipt(request.store, receipt);
  const finish = (status: VerificationReceipt["status"], reason?: string): VerificationReceipt => {
    receipt = {
      ...receipt,
      status,
      ...(reason ? { reason: reason.slice(0, 400) } : {}),
      finishedAt: request.now(),
    };
    try {
      saveReceipt(request.store, receipt);
    } catch {
      // Whatever the command printed must never leave its receipt running.
      const { unittest: _unittest, stdoutTail: _stdout, stderrTail: _stderr, ...rest } = receipt;
      receipt = {
        ...rest,
        status: status === "interrupted" ? status : "failed",
        reason: "the command's output could not be recorded",
      };
      saveReceipt(request.store, receipt);
    }
    return receipt;
  };
  const { project, command, signal } = request;
  const stopped = () => signal?.aborted === true;
  const interrupted = () => finish("interrupted", "the run was stopped");
  if (stopped()) return interrupted();
  if (command.unsupported) return finish("unsupported", command.unsupported);
  // Holds the room for this run's checkout from the space check until the
  // checkout is written. What the command writes later is not promised.
  const claim = openSpaceClaim();

  if (request.executionMode === "host-worktree") {
    const limits = limitsFor(project);
    const gitSha = await hashFile(project.git.path, MAX_HASHED_TOOL_BYTES, signal);
    if (stopped()) return interrupted();
    if (gitSha !== project.git.sha256)
      return finish("unsupported", "git does not match the verified host binary hash");
    const runsRoot = ensurePrivateDirectory(request.runsDirectory);
    if (!runsRoot) return finish("unsupported", "the run directory cannot be proven private");

    // Place TMPDIR under the host OS temp directory rather than inside Solla's
    // stateDir/baseDir (`runsRoot`), so tests that create fixture repos in `os.tmpdir()`
    // are not rejected by `isForbiddenWorkspaceRootPath`.
    let hostTmp: string | null = null;
    let layoutBase: RunLayout | null = null;
    let worktreeCreated = false;
    try {
      const identity = await resolveCommit(project, request.commit, signal);
      if (stopped()) return interrupted();
      const checkRoom = async () =>
        request.checkRoom
          ? await request.checkRoom({
              directory: runsRoot,
              reserveBytes: Math.max(limits.diskReserveBytes, request.reserveBytes ?? 0),
              claim,
              ...(signal ? { signal } : {}),
            })
          : { kind: "space" as const, message: "", neededBytes: null, freeBytes: null };
      let pause = await checkRoom();
      if (stopped()) return interrupted();
      if (pause !== null && pause.kind !== "config" && request.onLowDisk) {
        await request.onLowDisk().catch(() => undefined);
        if (stopped()) return interrupted();
        pause = await checkRoom();
        if (stopped()) return interrupted();
      }
      if (pause !== null) return finish("unsupported", noRoomReason(pause));
      const runRoot = createRunRootDirectory(
        runsRoot,
        receipt.receiptId,
        runSlotScope(project.repositoryRoot),
      );
      activeRunPaths.add(runRoot);
      layoutBase = runLayout(runRoot);
      const emptyHooks = NodePath.join(layoutBase.root, "empty-hooks");
      hostTmp =
        createRunTempDirectory(runsRoot, {
          stateDir: request.stateDir,
          baseDir: request.baseDir,
        }) ?? null;
      if (!hostTmp) {
        return finish(
          "unsupported",
          "a private run temp directory outside stateDir could not be created",
        );
      }
      activeRunPaths.add(hostTmp);
      const layout = runLayout(runRoot, hostTmp);
      NodeFS.mkdirSync(emptyHooks, { mode: 0o700 });
      receipt = { ...receipt, tree: identity.tree };
      saveReceipt(request.store, receipt);

      const gitEnv = hostVerificationEnv({ tmpDir: hostTmp, windows: isWindows });
      // Git locks the registration while the checkout is written; an add that
      // is killed or times out leaves that lock behind, so the registration
      // must be deregistered in the cleanup below even when the add failed.
      worktreeCreated = true;
      claim.writesTo(layout.work);
      const worktreeAdd = await runProcess({
        program: project.git.path,
        args: [
          "-c",
          `core.hooksPath=${emptyHooks}`,
          ...(isWindows ? ["-c", "core.longpaths=true"] : []),
          "-C",
          project.repositoryRoot,
          "worktree",
          "add",
          "--detach",
          // Doubled: a crash mid-add can leave an initializing-locked
          // registration for this freshly created slot path with its folder
          // already swept; a single --force refuses locked-but-missing paths.
          "--force",
          "--force",
          layout.work,
          identity.commit,
        ],
        cwd: runsRoot,
        env: gitEnv,
        // A checkout with tens of GiB of tracked assets takes minutes; a limit
        // it can never meet turns every run into a leaked locked registration.
        timeoutMs: 900_000,
        maxOutputBytes: 1024 * 1024,
        ...(signal ? { signal } : {}),
      });
      claim.release();
      if (stopped()) return interrupted();
      if (worktreeAdd.exitCode !== 0) {
        const detail = tail(worktreeAdd.stderr).trim().split(/\r?\n/u).slice(-3).join(" ").trim();
        return finish(
          "failed",
          detail
            ? `could not create verification worktree: ${detail}`
            : "could not create verification worktree",
        );
      }

      const isolatedPath =
        pathInsideDirectory(layout.work, runsRoot) &&
        !pathInsideDirectory(layout.work, project.repositoryRoot) &&
        (!request.builderWorktreePath ||
          !NodeFS.existsSync(request.builderWorktreePath) ||
          !pathInsideDirectory(layout.work, request.builderWorktreePath));
      const headCheck = await runProcess({
        program: project.git.path,
        args: ["-C", layout.work, "rev-parse", "HEAD"],
        cwd: layout.work,
        env: gitEnv,
        timeoutMs: 15_000,
        maxOutputBytes: 4096,
        ...(signal ? { signal } : {}),
      });
      const exactCommit =
        headCheck.exitCode === 0 && headCheck.stdout.toString("utf8").trim() === identity.commit;
      const isolationPassed = isolatedPath && exactCommit;
      receipt = {
        ...receipt,
        selfTest: {
          passed: isolationPassed,
          checks: [
            { name: "isolated-detached-worktree", passed: isolationPassed },
            { name: "sanitized-host-env", passed: true },
          ],
        },
      };
      if (!isolationPassed) {
        return finish(
          "unsupported",
          "verification worktree isolation or commit check did not pass",
        );
      }

      const linkedNodeModules = request.linkNodeModules
        ? linkReadOnlyNodeModules(request.nodeModulesFrom ?? project.repositoryRoot, layout.work)
        : [];
      const commandCwd = request.cwdRelative
        ? NodePath.join(layout.work, request.cwdRelative)
        : layout.work;
      if (request.cwdRelative) {
        const stat = NodeFS.statSync(commandCwd, { throwIfNoEntry: false });
        if (!stat?.isDirectory() || !pathInsideDirectory(commandCwd, layout.work)) {
          return finish(
            "failed",
            `cwd '${request.cwdRelative}' does not exist inside commit ${identity.commit.slice(0, 12)}`,
          );
        }
      }

      const program = command.argv[0]!;
      const toolSha = await hashFile(program, MAX_HASHED_TOOL_BYTES, signal);
      if (stopped()) return interrupted();
      if (!toolSha) return finish("unsupported", "the command's program is missing or unreadable");
      receipt = { ...receipt, tool: { path: program, sha256: toolSha } };

      const worktreeBefore = request.builderWorktreePath
        ? await inspectWorktreeState(project.git.path, request.builderWorktreePath, hostTmp, signal)
        : undefined;
      if (worktreeBefore) {
        receipt = { ...receipt, worktreeBefore };
      }

      const extraPath = [
        ...(linkedNodeModules.length > 0
          ? [NodePath.join(layout.work, "node_modules", ".bin")]
          : []),
        ...(request.extraPath ?? []),
      ];
      const extraEnv: Record<string, string> = {
        ...project.env,
        npm_config_manage_package_manager_versions: "false",
      };
      const outcome = await runProcess({
        program,
        args: command.argv.slice(1),
        cwd: commandCwd,
        env: hostVerificationEnv({
          tmpDir: hostTmp,
          owner: extraEnv,
          windows: isWindows,
          extraPath,
        }),
        timeoutMs: command.timeoutSeconds * 1000,
        maxOutputBytes: limits.maxOutputBytes,
        job: true,
        ...(signal ? { signal } : {}),
        guard: () => {
          const stats = NodeFS.statfsSync(layout.root);
          if (stats.bavail * stats.bsize < limits.diskReserveBytes)
            return "free disk space fell below the reserve";
          if (limits.memoryReserveBytes > 0 && NodeOS.freemem() < limits.memoryReserveBytes)
            return "free memory fell below the reserve";
          return undefined;
        },
      });

      const worktreeAfter =
        worktreeBefore && request.builderWorktreePath
          ? await inspectWorktreeState(
              project.git.path,
              request.builderWorktreePath,
              hostTmp,
              signal,
            )
          : undefined;
      if (worktreeAfter) {
        receipt = { ...receipt, worktreeAfter };
      }

      // On Windows `taskkill /T` misses descendants whose parent already
      // exited; anything still referencing the run directories after the
      // command ended both outlived it and holds the directory open.
      const leftovers = await reapRunLeftovers([layout.root, hostTmp]);
      const survivors = outcome.survivors || leftovers.length > 0;
      const unittest = command.summary ? parseUnittestSummary(outcome.stderr) : undefined;
      receipt = {
        ...receipt,
        process: {
          exitCode: outcome.exitCode,
          signal: outcome.signal,
          timedOut: outcome.timedOut,
          outputLimit: outcome.outputLimit,
          survivors,
          durationMs: outcome.durationMs,
        },
        ...(unittest ? { unittest } : {}),
        stdoutTail: tail(outcome.stdout),
        stderrTail: tail(outcome.stderr),
      };
      if (stopped()) return interrupted();

      const keep = (name: string, data: Uint8Array) => {
        const artifact: ReceiptArtifact = storeArtifact(
          request.store,
          receipt.receiptId,
          name,
          data,
        );
        receipt = { ...receipt, artifacts: [...receipt.artifacts, artifact] };
      };
      if (command.captureStdout) {
        keep("stdout.txt", outcome.stdout);
        keep("stderr.txt", outcome.stderr);
      }

      if (outcome.stoppedBy) return finish("failed", outcome.stoppedBy);
      if (outcome.timedOut) return finish("failed", "timed out");
      if (outcome.outputLimit) return finish("failed", "output exceeded its limit");
      if (survivors) return finish("failed", "processes outlived the command");
      if (
        worktreeBefore &&
        worktreeAfter &&
        (worktreeBefore.head !== worktreeAfter.head ||
          (worktreeBefore.trackedClean && !worktreeAfter.trackedClean))
      ) {
        return finish("failed", "the Builder's worktree changed during verification");
      }
      if (outcome.exitCode !== 0)
        return finish("failed", `exited with ${outcome.exitCode ?? outcome.signal ?? "no status"}`);
      if (command.summary && !unittest)
        return finish("failed", "no unittest summary in the output");
      if (unittest && (!unittest.ok || unittest.failures > 0 || unittest.errors > 0))
        return finish("failed", "unit tests failed");
      if (unittest && unittest.ran === 0) return finish("failed", "no tests ran");
      return finish("passed");
    } catch (error) {
      if (stopped()) return interrupted();
      return finish(
        error instanceof SnapshotRefused ? "unsupported" : "failed",
        error instanceof SnapshotRefused
          ? `snapshot refused: ${error.reason}`
          : "the run could not complete",
      );
    } finally {
      // Before the cleanup, which can take minutes.
      claim.release();
      // End anything still holding the run directories before deregistering
      // and removing them: open handles make both fail on Windows.
      await reapRunLeftovers([layoutBase?.root ?? null, hostTmp]).catch(() => []);
      if (worktreeCreated && layoutBase) {
        const cleanupEnv = hostVerificationEnv({
          tmpDir: hostTmp ?? NodeOS.tmpdir(),
          windows: isWindows,
        });
        const gitCleanup = (args: ReadonlyArray<string>, timeoutMs: number) =>
          runProcess({
            program: project.git.path,
            args: ["-C", project.repositoryRoot, ...args],
            cwd: runsRoot,
            env: cleanupEnv,
            timeoutMs,
            maxOutputBytes: 64 * 1024,
          }).catch(() => undefined);
        // Doubled: an interrupted `worktree add` leaves the registration
        // locked, and this also clears one whose folder is already gone.
        // Never `worktree prune`, which would drop the registrations of
        // checkouts on an unplugged drive. Removing a multi-GiB checkout can
        // take minutes.
        //
        // Git for Windows enters junctions and would empty the main checkout's
        // packages linked above, so there the folder goes first and Git only
        // deregisters it. That deletion runs in its own process because the
        // command chose the names in it.
        if (isWindows) await removeRunFolder(layoutBase.work);
        if (!isWindows || !NodeFS.lstatSync(layoutBase.work, { throwIfNoEntry: false }))
          await gitCleanup(
            ["worktree", "remove", "--force", "--force", "--", layoutBase.work],
            600_000,
          );
      }
      if (hostTmp) {
        await removeRunFolder(hostTmp);
        activeRunPaths.delete(hostTmp);
      }
      if (layoutBase) {
        if (!(await removeRunFolder(layoutBase.root))) request.onRunFolderKept?.(layoutBase.root);
        activeRunPaths.delete(layoutBase.root);
      }
    }
  }

  // Windows uses the unelevated MXC sandbox; macOS uses Codex's Seatbelt
  // profile; Linux uses Codex's Landlock/bwrap sandbox. All require
  // runSelfTest to prove filesystem and network isolation before every run.
  const isMacOs = NodeOS.type() === "Darwin";
  const isLinux = NodeOS.type() === "Linux";
  const supportedHost = isWindows || isMacOs || isLinux;
  const contained = supportedHost && request.allowUncontainedHostForTests !== false;
  if (!contained)
    return finish(
      "unsupported",
      "this host does not support sandboxed verification runs (requires Windows, macOS, or Linux)",
    );
  const limits = limitsFor(project);

  const codexSha = await hashFile(project.codex.path, MAX_HASHED_TOOL_BYTES, signal);
  if (stopped()) return interrupted();
  if (codexSha !== project.codex.sha256)
    return finish("unsupported", "the sandbox executable does not match the owner's pinned hash");
  const runsRoot = ensurePrivateDirectory(request.runsDirectory);
  if (!runsRoot) return finish("unsupported", "the run directory cannot be proven private");
  const codexVersion = await readCodexVersion(project.codex.path, runsRoot, signal);
  if (stopped()) return interrupted();
  if (!codexVersion)
    return finish("unsupported", "the sandbox executable did not report its version");
  receipt = { ...receipt, adapter: { ...receipt.adapter, codexVersion } };

  let runRoot: string | null = null;
  let runTmp: string | null = null;
  try {
    const identity = await resolveCommit(project, request.commit, signal);
    const plan = await planSnapshot(
      project,
      identity,
      command.includeRoots,
      limits,
      signal,
      request.adHoc ? { skipSubmodules: true } : undefined,
    );
    // Sandbox runs keep per-run random names: their LOCALAPPDATA and TEMP are
    // already private per run (no external cache to key on the path), and a
    // unique path keeps anything that escaped an earlier run from writing into
    // a later run's snapshot. Slot reuse is a host-worktree concern.
    runRoot = createRunRootDirectory(runsRoot, receipt.receiptId);
    activeRunPaths.add(runRoot);
    const reserveBytes = Math.max(limits.diskReserveBytes, request.reserveBytes ?? 0);
    const space = { drive: await driveOf(runRoot), claim };
    try {
      checkDiskBudget(runRoot, plan, reserveBytes, space);
    } catch (error) {
      if (!(error instanceof SnapshotRefused)) throw error;
      await request.onLowDisk?.().catch(() => undefined);
      if (stopped()) return interrupted();
      // Part of what is in the way may be written by now.
      await Effect.runPromise(measureWrittenPromises(space.drive, claim));
      if (stopped()) return interrupted();
      checkDiskBudget(runRoot, plan, reserveBytes, space);
    }
    runTmp =
      createRunTempDirectory(runsRoot, {
        stateDir: request.stateDir,
        baseDir: request.baseDir,
      }) ?? null;
    if (!runTmp) {
      return finish(
        "unsupported",
        "a private run temp directory outside stateDir could not be created",
      );
    }
    activeRunPaths.add(runTmp);
    const layout = runLayout(runRoot, runTmp);
    NodeFS.mkdirSync(layout.work, { mode: 0o700 });
    receipt = {
      ...receipt,
      tree: identity.tree,
      snapshot: {
        kind: plan.roots ? "partial" : "full",
        roots: [...(plan.roots ?? [])],
        files: plan.entries.length,
        bytes: plan.bytes,
      },
    };
    saveReceipt(request.store, receipt);
    if (stopped()) return interrupted();
    claim.writesTo(layout.work);
    await writeSnapshot(project, identity, plan, layout.work, signal);
    claim.release();
    prepareRunDirectories(layout);

    const linkedNodeModules = request.linkNodeModules
      ? linkReadOnlyNodeModules(project.repositoryRoot, layout.work)
      : [];
    const readRoots = [...new Set([...(project.readRoots ?? []), ...linkedNodeModules])];
    const spec = { codex: project.codex.path, readRoots, layout };
    if (stopped()) return interrupted();
    const selfTest = await runSelfTest(spec, signal);
    if (stopped()) return interrupted();
    receipt = { ...receipt, selfTest: { passed: selfTest.passed, checks: [...selfTest.checks] } };
    if (!selfTest.passed) {
      const failedChecks = selfTest.checks
        .filter((entry) => !entry.passed)
        .map((entry) => entry.name);
      const detail = failedChecks.length > 0 ? `: ${failedChecks.join(", ")}` : "";
      return finish(
        "unsupported",
        `the sandbox self-test did not prove isolation on this host${detail}`,
      );
    }

    const program = command.argv[0]!;
    const toolSha = await hashFile(program, MAX_HASHED_TOOL_BYTES, signal);
    if (stopped()) return interrupted();
    if (!toolSha) return finish("unsupported", "the command's program is missing or unreadable");
    receipt = { ...receipt, tool: { path: program, sha256: toolSha } };

    const commandCwd = request.cwdRelative
      ? NodePath.join(layout.work, request.cwdRelative)
      : layout.work;
    const extraPath = [
      ...(linkedNodeModules.length > 0 ? [NodePath.join(layout.work, "node_modules", ".bin")] : []),
      ...(request.extraPath ?? []),
    ];
    const extraEnv: Record<string, string> = {
      ...project.env,
      ...(request.adHoc ? { npm_config_manage_package_manager_versions: "false" } : {}),
    };
    const outcome = await runProcess({
      program: project.codex.path,
      args: sandboxArgs(
        spec,
        sandboxProfile(),
        expandArgv(command.argv, layout),
        isWindows,
        commandCwd,
      ),
      cwd: layout.root,
      env: sandboxEnv(layout, extraEnv, isWindows, extraPath),
      timeoutMs: command.timeoutSeconds * 1000,
      maxOutputBytes: limits.maxOutputBytes,
      job: true,
      ...(signal ? { signal } : {}),
      // Commands write wherever they like inside the snapshot; keep the
      // owner's reserve free for Solla itself.
      guard: () => {
        const stats = NodeFS.statfsSync(layout.root);
        if (stats.bavail * stats.bsize < limits.diskReserveBytes)
          return "free disk space fell below the reserve";
        // Host-wide, so it covers every descendant; a guard, not a cap.
        if (NodeOS.freemem() < limits.memoryReserveBytes)
          return "free memory fell below the reserve";
        return undefined;
      },
    });
    // On Windows `taskkill /T` misses descendants whose parent already exited;
    // anything still referencing the run directories after the command ended
    // both outlived it and holds the directory open.
    const leftovers = await reapRunLeftovers([runRoot, runTmp]);
    const survivors = outcome.survivors || leftovers.length > 0;
    const unittest = command.summary ? parseUnittestSummary(outcome.stderr) : undefined;
    receipt = {
      ...receipt,
      process: {
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        timedOut: outcome.timedOut,
        outputLimit: outcome.outputLimit,
        survivors,
        durationMs: outcome.durationMs,
      },
      ...(unittest ? { unittest } : {}),
      stdoutTail: tail(outcome.stdout),
      stderrTail: tail(outcome.stderr),
    };
    if (stopped()) return interrupted();

    // Each stored artifact is on the receipt at once, so retention counts it
    // even if a later step fails.
    const keep = (name: string, data: Uint8Array) => {
      const artifact: ReceiptArtifact = storeArtifact(request.store, receipt.receiptId, name, data);
      receipt = { ...receipt, artifacts: [...receipt.artifacts, artifact] };
    };
    if (command.captureStdout) {
      keep("stdout.txt", outcome.stdout);
      keep("stderr.txt", outcome.stderr);
    }
    const results = await collectResults(layout, command.resultFiles ?? [], limits.maxResultBytes);
    const missing = results.missing;
    for (const [name, data] of results.files) keep(name, data);

    if (outcome.stoppedBy) return finish("failed", outcome.stoppedBy);
    if (outcome.timedOut) return finish("failed", "timed out");
    if (outcome.outputLimit) return finish("failed", "output exceeded its limit");
    if (survivors) return finish("failed", "processes outlived the command");
    if (outcome.exitCode !== 0)
      return finish("failed", `exited with ${outcome.exitCode ?? outcome.signal ?? "no status"}`);
    if (missing.length)
      return finish("failed", `missing or invalid results: ${missing.join(", ")}`);
    if (command.summary && !unittest) return finish("failed", "no unittest summary in the output");
    if (unittest && (!unittest.ok || unittest.failures > 0 || unittest.errors > 0))
      return finish("failed", "unit tests failed");
    if (unittest && unittest.ran === 0) return finish("failed", "no tests ran");
    return finish("passed");
  } catch (error) {
    // A stop surfaces as whatever the aborted step threw; it is still a stop.
    if (stopped()) return interrupted();
    return finish(
      error instanceof SnapshotRefused ? "unsupported" : "failed",
      error instanceof SnapshotRefused
        ? `snapshot refused: ${error.reason}`
        : "the run could not complete",
    );
  } finally {
    // Before the cleanup, which can take minutes.
    claim.release();
    // End anything still holding the run directories, then remove them. Off
    // the event loop: the command decides how much there is to delete.
    await reapRunLeftovers([runRoot, runTmp]).catch(() => []);
    if (runTmp) {
      await removeRunFolder(runTmp);
      activeRunPaths.delete(runTmp);
    }
    if (runRoot) {
      await removeRunFolder(runRoot);
      activeRunPaths.delete(runRoot);
    }
  }
}
