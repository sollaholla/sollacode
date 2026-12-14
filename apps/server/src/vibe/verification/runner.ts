// @effect-diagnostics nodeBuiltinImport:off - Orchestrates one sandboxed run on the host filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type VerificationCommand,
  type VerificationProject,
  commandHash,
  limitsFor,
} from "./config.ts";
import { parseUnittestSummary, runProcess, tail } from "./execute.ts";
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
  type ReceiptArtifact,
  type ReceiptStore,
  type VerificationReceipt,
  newReceiptId,
  saveReceipt,
  storeArtifact,
} from "./receipts.ts";
import {
  type RunLayout,
  expandArgv,
  prepareRunDirectories,
  runLayout,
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
  readonly project: VerificationProject;
  readonly command: VerificationCommand;
  readonly commit: string;
  readonly key: string;
  readonly receiptId?: string;
  readonly now: () => string;
  readonly signal?: AbortSignal;
  /**
   * Tests only: run on macOS, whose sandbox cannot stop a process that
   * detaches itself with setsid. The service never sets this.
   */
  readonly allowUncontainedHostForTests?: boolean;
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
  return {
    version: 1,
    receiptId: request.receiptId ?? newReceiptId(),
    key: request.key,
    status: "running",
    repositoryRoot: request.project.repositoryRoot,
    commit: request.commit,
    commandId: request.command.id,
    commandHash: commandHash(request.project, request.command),
    required: request.command.required === true,
    adapter: {
      codexPath: request.project.codex.path,
      codexSha256: request.project.codex.sha256,
      platform: isWindows ? "windows" : NodeOS.type() === "Darwin" ? "macos" : "linux",
      windowsMxc: isWindows,
    },
    artifacts: [],
    startedAt: request.now(),
  };
}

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
  // Only the Windows MXC sandbox is known to stop every process a command
  // starts: detached children are killed and job breakaway is refused. On
  // macOS a child that calls setsid outlives the sandbox, so a run there
  // could pass while hostile code keeps running.
  const contained =
    isWindows || (request.allowUncontainedHostForTests === true && NodeOS.type() === "Darwin");
  if (!contained)
    return finish("unsupported", "only Windows hosts can contain every process a command starts");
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

  const layout = runLayout(NodePath.join(runsRoot, receipt.receiptId));
  try {
    const identity = await resolveCommit(project, request.commit, signal);
    const plan = await planSnapshot(project, identity, command.includeRoots, limits, signal);
    NodeFS.mkdirSync(layout.root, { mode: 0o700 });
    checkDiskBudget(layout.root, plan, limits.diskReserveBytes);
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
    await writeSnapshot(project, identity, plan, layout.work, signal);
    prepareRunDirectories(layout);

    const spec = { codex: project.codex.path, readRoots: project.readRoots ?? [], layout };
    if (stopped()) return interrupted();
    const selfTest = await runSelfTest(spec, signal);
    if (stopped()) return interrupted();
    receipt = { ...receipt, selfTest: { passed: selfTest.passed, checks: [...selfTest.checks] } };
    if (!selfTest.passed)
      return finish("unsupported", "the sandbox self-test did not prove isolation on this host");

    const program = command.argv[0]!;
    const toolSha = await hashFile(program, MAX_HASHED_TOOL_BYTES, signal);
    if (stopped()) return interrupted();
    if (!toolSha) return finish("unsupported", "the command's program is missing or unreadable");
    receipt = { ...receipt, tool: { path: program, sha256: toolSha } };

    const outcome = await runProcess({
      program: project.codex.path,
      args: sandboxArgs(spec, sandboxProfile(), expandArgv(command.argv, layout)),
      cwd: layout.root,
      env: sandboxEnv(layout, project.env ?? {}),
      timeoutMs: command.timeoutSeconds * 1000,
      maxOutputBytes: limits.maxOutputBytes,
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
    const unittest = command.summary ? parseUnittestSummary(outcome.stderr) : undefined;
    receipt = {
      ...receipt,
      process: {
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        timedOut: outcome.timedOut,
        outputLimit: outcome.outputLimit,
        survivors: outcome.survivors,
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
    const results = await collectResults(layout, command.resultFiles, limits.maxResultBytes);
    const missing = results.missing;
    for (const [name, data] of results.files) keep(name, data);

    if (outcome.stoppedBy) return finish("failed", outcome.stoppedBy);
    if (outcome.timedOut) return finish("failed", "timed out");
    if (outcome.outputLimit) return finish("failed", "output exceeded its limit");
    if (outcome.survivors) return finish("failed", "processes outlived the command");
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
    // Off the event loop: the command decides how much there is to delete.
    await removeRunFolder(layout.root);
  }
}
