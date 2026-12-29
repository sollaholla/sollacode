// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Run directories, receipts and settlement timeouts live on the host.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  isVibeDeployThreadId,
  isVibeReleaseThreadId,
  type ProjectId,
  type ThreadId,
  type VibeItemId,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";

import { ServerConfig } from "../../config.ts";
import { VERIFICATION_DEFAULT_WAIT_SECONDS, verificationWaitSeconds } from "../../mcp/toolWaits.ts";
import { HostMemoryProbe, makeHostMemoryShort } from "../hostMemory.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeStore } from "../../persistence/Services/VibeStore.ts";
import {
  allManagedWorktreesDirs,
  checkProjectWorktreesDir,
  destinationFreeBytes,
  makeCheckoutMeasure,
  makeWorktreeBudget,
  sweepSafeHostCaches,
} from "../vibeStorage.ts";
import type { VibeGitRunner } from "../vibeGit.ts";
import { storagePolicy, worktreeReserveBytes } from "../vibeStoragePolicy.ts";
import {
  CommandCriteria,
  type VerificationCommand,
  type VerificationCommandCostTier,
  type VerificationCommandScope,
  type VerificationProject,
  commandCostTier,
  commandHash,
  commandScope,
  loadVerificationConfig,
  insideCheckout,
  programProblem,
  projectFor,
  stateOverlaps,
} from "./config.ts";
import { hashFile, isWindows, readBoundedFile, readFileHash, sha256Hex } from "./files.ts";
import {
  HAND_IN_CHECK_LIMIT,
  type HandInItem,
  type HandInRunInput,
  makeHandInTypecheck,
} from "./handInRunner.ts";
import type { HandInTypecheck } from "./handInTypecheck.ts";
import {
  type ChangedInput,
  type ComputeInputHashRequest,
  type InputFingerprint,
  computeInputHash,
  diffInputManifests,
} from "./inputHash.ts";
import {
  type LedgerAdHocSpec,
  type LedgerStage,
  type VerificationLedgerEntry,
  latestLedgerEntry,
  listLatestLedgerEntries,
  lookupLedgerEntry,
  lookupVerifiedLedgerMatch,
  pruneLedger,
  recordLedgerEntry,
  sameVerificationRepositoryRoot,
} from "./ledger.ts";
import {
  type InputScope,
  type ReceiptArtifact,
  type ReceiptCommits,
  type ReceiptStore,
  type VerificationReceipt,
  artifactsIntact,
  interruptStaleRuns,
  listReceipts,
  openReceiptStore,
  pruneReceipts,
  readArtifact,
  readReceipt,
  receiptProves,
  receiptProvesInputHash,
  saveReceipt,
  storeArtifact,
} from "./receipts.ts";
import {
  type ConfigCheckStep,
  type VerificationConfigReport,
  checkVerificationConfig,
  hostCheck,
} from "./check.ts";
import { reapProcessesReferencing } from "./reap.ts";
import { removeRunFolder } from "./removal.ts";
import { repoPathProblem } from "./repoPaths.ts";
import {
  activeVerificationRunPaths,
  receiptKey,
  runVerification,
  startingReceipt,
} from "./runner.ts";
import {
  preferredRunsDirectory,
  repoVolumeRunsDirectory,
  resolveVerificationRunsDirectory,
  worktreesFolderRunsDirectory,
} from "./runsDirectory.ts";
import { sweepRunTempDirectories } from "./sandbox.ts";
import {
  type CommitTreeReader,
  type FileHunkHeaders,
  type GitSource,
  type ObjectStore,
  changedHunkHeaders,
  changedPaths,
  changedPathsIn,
  createCommitTreeReader,
  headCommit,
  isHostPressure,
  isUnanswered,
  openObjectStore,
  resolveCommit,
  resolveCommitIn,
} from "./snapshot.ts";
import { newReceiptId } from "./receipts.ts";
import { isReviewOpenToReviewer } from "../ownerQuestionReview.ts";

export class VibeVerificationError extends Data.TaggedError("VibeVerificationError")<{
  readonly detail: string;
}> {}

/** How long one gate may take before its answer counts as unknown. */
export const RUNNER_GATE_TIMEOUT_MS = 30_000;

/** What one gate is asked about. */
export interface RunnerGateInput {
  readonly repositoryRoot: string | null | undefined;
  /** The item's checkout; runner state inside it is never trusted. */
  readonly worktreePath?: string | null | undefined;
  readonly commit: string | null | undefined;
}

/**
 * The gate gave no answer, usually because the computer is busy: it ran out of
 * time, or the computer could not run its git. It says nothing about the
 * proof: callers wait or refuse for now, and never treat it as a pass or as a
 * missing receipt. Asking again about the same `input` goes on from what this
 * attempt worked out.
 */
export class RunnerGateUnanswered extends Data.TaggedError("RunnerGateUnanswered")<{
  readonly input: RunnerGateInput;
  /** How long the gate was given, when that is what ended it. */
  readonly timeoutMs?: number;
}> {
  override get message() {
    return this.timeoutMs === undefined
      ? "The verification gate could not run: this computer is too busy."
      : `The verification gate gave no answer within ${this.timeoutMs / 1000} seconds.`;
  }
}

/**
 * Input hashes a gate remembers between asks. More than the ledger keeps for
 * every check it knows, so one gate never pushes out its own.
 */
const MAX_KNOWN_INPUT_HASHES = 4_096;

const MAX_ARTIFACT_TEXT = 64 * 1024;
const MAX_CHANGED_PATHS = 500;

export { sameVerificationRepositoryRoot };

export type CommitCheckStatus = "valid" | "stale" | "missing";

export interface VerificationCommandView {
  readonly id: string;
  readonly scope: VerificationCommandScope;
  readonly costTier?: VerificationCommandCostTier;
  readonly entrypointRoots?: ReadonlyArray<string>;
  readonly required: boolean;
  readonly unsupported?: string;
  readonly snapshot: { readonly kind: "full" | "partial"; readonly roots: ReadonlyArray<string> };
  readonly commandHash: string;
  /** The criteria a passed receipt of this command proves; empty proves none. */
  readonly criteria: ReadonlyArray<string>;
  /** Content-hashed verification status at this commit (`valid`, `stale`, or `missing`). */
  readonly status?: CommitCheckStatus;
  readonly inputHash?: string;
  readonly inputScope?: InputScope;
  /** Prior passing commit whose intact receipt is carried forward for this commit. */
  readonly carriedForwardFromCommit?: string;
  /** Exact input paths that changed since the newest passing ledger entry, when `stale`. */
  readonly changedInputs?: ReadonlyArray<ChangedInput>;
  readonly changedInputsTruncated?: boolean;
  readonly commandChanged?: boolean;
  /** The newest receipt for this commit under the current definition (or carried-forward match). */
  readonly receipt?: ReceiptSummary;
  /** Changes since the newest commit this command passed at, when that is not this one. */
  readonly changedSincePassed?: {
    readonly commit: string;
    readonly receiptId: string;
    readonly paths: ReadonlyArray<string>;
    readonly truncated: boolean;
  };
}

export interface ReceiptSummary {
  readonly receiptId: string;
  readonly status: VerificationReceipt["status"];
  readonly commandId?: string;
  /** The criteria this receipt may be cited for; empty means none. */
  readonly criteria: ReadonlyArray<string>;
  /** Solla's own typecheck at hand-in; `citeHandIn` binds a copy of it to criteria. */
  readonly handIn?: boolean;
  readonly reason?: string;
  readonly provesCommit: boolean;
  readonly inputHash?: string;
  readonly inputScope?: InputScope;
  readonly carriedForwardFromCommit?: string;
  readonly exitCode?: number | null;
  readonly stdoutTail?: string;
  readonly stderrTail?: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
}

export interface EvaluatedCommitCheck {
  readonly checkId: string;
  readonly scope: VerificationCommandScope;
  readonly costTier?: VerificationCommandCostTier;
  readonly entrypointRoots?: ReadonlyArray<string>;
  readonly adHoc: boolean;
  readonly required: boolean;
  readonly criteria: ReadonlyArray<string>;
  readonly status: CommitCheckStatus;
  readonly inputHash?: string;
  readonly inputScope?: InputScope;
  readonly fallbackReason?: string;
  readonly receiptId?: string;
  readonly verifiedCommit?: string;
  readonly carriedForwardFromCommit?: string;
  readonly verifiedAt?: string;
  readonly changedInputs?: ReadonlyArray<ChangedInput>;
  readonly changedInputsTruncated?: boolean;
  readonly commandChanged?: boolean;
  readonly unsupported?: string;
}

export interface CommitChecksReport {
  readonly enabled: boolean;
  readonly reason?: string;
  readonly commit: string;
  readonly tree?: string;
  readonly stage: LedgerStage;
  readonly checks: ReadonlyArray<EvaluatedCommitCheck>;
}

export interface EvaluateCommitChecksInput {
  readonly repositoryRoot: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly commit: string | null | undefined;
  readonly stage?: LedgerStage;
}

export interface VerificationListing {
  readonly enabled: boolean;
  readonly adHocSupported?: boolean;
  readonly hint?: string;
  readonly reason?: string;
  readonly commit?: string;
  /** The reviewed commit's root tree, read from its verified commit object. */
  readonly tree?: string;
  readonly commands: ReadonlyArray<VerificationCommandView>;
  readonly adHocReceipts?: ReadonlyArray<ReceiptSummary>;
}

/** A receipt that proves its command passed at the reviewed commit, and what it may prove. */
export interface ProvenReceipt {
  readonly commandId: string;
  readonly adHoc: boolean;
  /**
   * Criteria IDs the receipt may be cited for: the owner's current binding
   * for a configured command, or the criteria an ad-hoc run was started for.
   */
  readonly criteria: ReadonlyArray<string>;
}

export interface RunnerGate {
  /** Receipts, by id, that prove their command passed at the reviewed commit. */
  readonly provenReceipts: ReadonlyMap<string, ProvenReceipt>;
  /** Required commands without such a receipt. */
  readonly blockers: ReadonlyArray<string>;
  /** True when this host can produce runner receipts for this repository. */
  readonly available?: boolean;
}

export interface AdHocRunInput {
  readonly argv: ReadonlyArray<string>;
  /** Criteria IDs the run is meant to prove; its receipt counts for these only. */
  readonly criteria: ReadonlyArray<string>;
  readonly includeRoots?: ReadonlyArray<string>;
  readonly watchPaths?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly timeoutSeconds?: number;
  readonly waitSeconds?: number;
}

export interface VibeVerificationShape {
  readonly list: (threadId: ThreadId) => Effect.Effect<VerificationListing, VibeVerificationError>;
  readonly get: (
    threadId: ThreadId,
    receiptId: string,
    /** Seconds to wait for a run that has not finished; the receipt comes back at once without it. */
    waitSeconds?: number,
  ) => Effect.Effect<
    {
      readonly receipt: VerificationReceipt;
      readonly provesCommit: boolean;
      readonly artifacts: ReadonlyArray<{ readonly name: string; readonly text?: string }>;
    },
    VibeVerificationError
  >;
  readonly run: (
    threadId: ThreadId,
    commandId: string,
    /** Seconds to wait for the run to finish; it returns once started without it. */
    waitSeconds?: number,
  ) => Effect.Effect<
    { readonly receipt: ReceiptSummary; readonly reused: boolean },
    VibeVerificationError
  >;
  readonly runAdHoc: (
    threadId: ThreadId,
    input: AdHocRunInput,
  ) => Effect.Effect<
    { readonly receipt: ReceiptSummary; readonly reused: boolean },
    VibeVerificationError
  >;
  /**
   * Binds Solla's passed hand-in typecheck of this review's commit to the
   * criteria the reviewer says it proves, without running it again.
   */
  readonly citeHandIn: (
    threadId: ThreadId,
    receiptId: string,
    criteria: ReadonlyArray<string>,
  ) => Effect.Effect<ReceiptSummary, VibeVerificationError>;
  /**
   * Typechecks the packages an item touched, on its submitted commit, waiting
   * up to `waitSeconds`. Asking again for the same commit joins or returns that check.
   */
  readonly typecheckHandIn: (
    item: HandInItem,
    waitSeconds: number,
  ) => Effect.Effect<HandInTypecheck>;
  /** The latest hand-in check of an item since Solla started, without starting one. */
  readonly latestTypecheck: (
    itemId: VibeItemId,
  ) => Effect.Effect<{ readonly commit: string; readonly result: HandInTypecheck } | null>;
  /** The owner's check of their runner settings. Callers must be owner chats. */
  readonly check: Effect.Effect<VerificationConfigReport>;
  /**
   * Evaluates every configured and recorded ad-hoc check against `commit` using
   * content-hashed git inputs and the durable verification ledger.
   */
  readonly evaluateCommitChecks: (
    input: EvaluateCommitChecksInput,
  ) => Effect.Effect<CommitChecksReport, VibeVerificationError>;
  /** What the receipts prove for one commit, read afresh every time. */
  readonly gate: (input: RunnerGateInput) => Effect.Effect<RunnerGate, RunnerGateUnanswered>;
}

export class VibeVerification extends Context.Service<VibeVerification, VibeVerificationShape>()(
  "t3/vibe/verification/VibeVerification",
) {}

const fail = (detail: string) => new VibeVerificationError({ detail });
const isCommandCriteria = Schema.is(CommandCriteria);

/** Criteria IDs in a fixed order, so the same set always names the same run. */
const checkedCriteria = (requested: ReadonlyArray<string>) => {
  const criteria = [...new Set(requested)].toSorted(
    (left, right) => Number(left.slice(1)) - Number(right.slice(1)),
  );
  return isCommandCriteria(criteria)
    ? Effect.succeed(criteria)
    : Effect.fail(
        fail(
          "criteria must list the criterion IDs (such as C1) this run proves; its receipt counts for those only.",
        ),
      );
};

/** One package's typecheck can take minutes on a busy computer. */
const HAND_IN_TIMEOUT_SECONDS = 300;
const HAND_IN_OUTPUT_BYTES = 8 * 1024 * 1024;
/** Keeps a script that calls pnpm from installing packages through the links into another checkout. */
const HAND_IN_ENV = {
  NO_COLOR: "1",
  npm_config_verify_deps_before_run: "false",
  pnpm_config_verify_deps_before_run: "false",
};

/** Whether a hand-in check ended by itself, so its receipt answers for that commit for good. */
const conclusive = async (
  store: ReceiptStore,
  receipt: VerificationReceipt,
  expected: { readonly commit: string; readonly commandHash: string },
) =>
  (await receiptProves(store, receipt, expected)) ||
  (receipt.status === "failed" &&
    // Every other failure, such as a timeout, says nothing about the code.
    receipt.reason === "exited with 1" &&
    receipt.commit === expected.commit &&
    receipt.commandHash === expected.commandHash &&
    receipt.selfTest?.passed === true &&
    (await artifactsIntact(store, receipt)));

/** Whether a receipt proves its own commit under the command's current definition. */
const provesOwnCommit = async (
  store: ReceiptStore,
  receipt: VerificationReceipt,
  project: VerificationProject,
) => {
  const command = project.commands.find((entry) => entry.id === receipt.commandId);
  return (
    command !== undefined &&
    (await receiptProves(store, receipt, {
      commit: receipt.commit,
      commandHash: commandHash(project, command),
    }))
  );
};

const summary = async (
  store: ReceiptStore,
  receipt: VerificationReceipt,
  project?: VerificationProject,
  includeOutput = false,
  carryForward?: {
    readonly carriedForwardFromCommit?: string;
    readonly provesCommitOverride?: boolean;
  },
): Promise<ReceiptSummary> => ({
  receiptId: receipt.receiptId,
  status: receipt.status,
  commandId: receipt.commandId,
  criteria: project
    ? (project.commands.find((entry) => entry.id === receipt.commandId)?.criteria ?? [])
    : (receipt.criteria ?? []),
  ...(receipt.handIn ? { handIn: true } : {}),
  ...(receipt.reason ? { reason: receipt.reason } : {}),
  provesCommit:
    carryForward?.provesCommitOverride ??
    (project
      ? await provesOwnCommit(store, receipt, project)
      : receipt.adHoc === true &&
        (await receiptProves(store, receipt, {
          commit: receipt.commit,
          commandHash: receipt.commandHash,
        }))),
  ...(receipt.inputHash ? { inputHash: receipt.inputHash } : {}),
  ...(receipt.inputScope ? { inputScope: receipt.inputScope } : {}),
  ...(carryForward?.carriedForwardFromCommit
    ? { carriedForwardFromCommit: carryForward.carriedForwardFromCommit }
    : {}),
  ...(includeOutput && receipt.process ? { exitCode: receipt.process.exitCode } : {}),
  ...(includeOutput && receipt.stdoutTail ? { stdoutTail: receipt.stdoutTail.slice(-4000) } : {}),
  ...(includeOutput && receipt.stderrTail ? { stderrTail: receipt.stderrTail.slice(-4000) } : {}),
  startedAt: receipt.startedAt,
  ...(receipt.finishedAt ? { finishedAt: receipt.finishedAt } : {}),
});

/** An ad-hoc receipt proves only the criteria its run was started for. */
const adHocProof = (receipt: VerificationReceipt): ProvenReceipt => ({
  commandId: receipt.commandId,
  adHoc: true,
  criteria: receipt.criteria ?? [],
});

const hostSupportsSandbox = () =>
  isWindows || NodeOS.type() === "Darwin" || NodeOS.type() === "Linux";

const realPathSafe = (target: string): string | undefined => {
  try {
    return NodeFS.realpathSync.native(target);
  } catch {
    return undefined;
  }
};

const outsideCheckouts = (
  candidatePath: string,
  checkouts: ReadonlyArray<string | null | undefined>,
): boolean => {
  for (const checkout of checkouts) {
    if (checkout && NodeFS.existsSync(checkout) && insideCheckout(candidatePath, checkout)) {
      return false;
    }
  }
  return true;
};

const isRegularFile = (target: string): boolean => {
  try {
    return NodeFS.statSync(target).isFile();
  } catch {
    return false;
  }
};

export const isWindowsAppAliasStub = (candidatePath: string): boolean => {
  const normalized = candidatePath.replaceAll("/", "\\").toLowerCase();
  return normalized.includes("\\microsoft\\windowsapps\\");
};

export const windowsNpmCodexCandidates = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = NodeOS.homedir(),
): string[] => {
  const appData = env.APPDATA ?? NodePath.win32.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA ?? NodePath.win32.join(home, "AppData", "Local");
  const npmRoots = [
    NodePath.win32.join(appData, "npm", "node_modules"),
    NodePath.win32.join(localAppData, "pnpm", "global", "5", "node_modules"),
    NodePath.win32.join(home, ".npm-global", "node_modules"),
  ];
  const archSubpaths = [
    NodePath.win32.join(
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "bin",
      "codex.exe",
    ),
    NodePath.win32.join(
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "bin",
      "codex.exe",
    ),
    NodePath.win32.join(
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "codex",
      "codex.exe",
    ),
    NodePath.win32.join(
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "codex",
      "codex.exe",
    ),
    NodePath.win32.join(
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      "codex-win32-arm64",
      "vendor",
      "aarch64-pc-windows-msvc",
      "bin",
      "codex.exe",
    ),
    NodePath.win32.join(
      "@openai",
      "codex-win32-arm64",
      "vendor",
      "aarch64-pc-windows-msvc",
      "bin",
      "codex.exe",
    ),
    NodePath.win32.join(
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      "codex-win32-arm64",
      "vendor",
      "aarch64-pc-windows-msvc",
      "codex",
      "codex.exe",
    ),
    NodePath.win32.join(
      "@openai",
      "codex-win32-arm64",
      "vendor",
      "aarch64-pc-windows-msvc",
      "codex",
      "codex.exe",
    ),
  ];
  const results: string[] = [
    NodePath.win32.join(home, ".local", "bin", "codex.exe"),
    NodePath.win32.join(localAppData, "Programs", "codex", "codex.exe"),
  ];
  for (const root of npmRoots) {
    for (const sub of archSubpaths) {
      results.push(NodePath.win32.join(root, sub));
    }
  }
  return results;
};

export const windowsPnpmCandidates = (
  nodeBin: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = NodeOS.homedir(),
): string[] => {
  const appData = env.APPDATA ?? NodePath.win32.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA ?? NodePath.win32.join(home, "AppData", "Local");
  return [
    NodePath.win32.join(localAppData, "pnpm", "pnpm.exe"),
    NodePath.win32.join(home, ".local", "share", "pnpm", "pnpm.exe"),
    NodePath.win32.join(appData, "npm", "node_modules", "pnpm", "bin", "pnpm.cjs"),
    NodePath.win32.join(NodePath.win32.dirname(nodeBin), "node_modules", "pnpm", "bin", "pnpm.cjs"),
    NodePath.win32.join(
      NodePath.win32.dirname(nodeBin),
      "node_modules",
      "corepack",
      "dist",
      "pnpm.js",
    ),
  ];
};

export const windowsNpmCliCandidates = (nodeBin: string, cli: "npm" | "npx"): string[] => {
  const file = cli === "npm" ? "npm-cli.js" : "npx-cli.js";
  return [
    NodePath.win32.join(NodePath.win32.dirname(nodeBin), "node_modules", "npm", "bin", file),
    NodePath.win32.join("C:\\Program Files\\nodejs", "node_modules", "npm", "bin", file),
  ];
};

export const isBroadWindowsReadRoot = (
  candidatePath: string,
  home: string = NodeOS.homedir(),
): boolean => {
  const normalized = candidatePath.replaceAll("/", "\\").replace(/\\+$/u, "").toLowerCase();
  const normHome = home.replaceAll("/", "\\").replace(/\\+$/u, "").toLowerCase();
  const broad = new Set([
    "c:\\program files",
    "c:\\program files (x86)",
    "c:\\programdata",
    "c:\\windows",
    "c:\\users",
    normHome,
    `${normHome}\\appdata`,
    `${normHome}\\appdata\\local`,
    `${normHome}\\appdata\\roaming`,
    `${normHome}\\appdata\\local\\programs`,
  ]);
  return broad.has(normalized);
};

const trustedHostSearchDirs = (checkouts: ReadonlyArray<string | null | undefined>): string[] => {
  const home = NodeOS.homedir();
  const localAppData = process.env.LOCALAPPDATA ?? NodePath.win32.join(home, "AppData", "Local");
  const candidates = isWindows
    ? [
        ...(process.env.PATH ?? "").split(";"),
        "C:\\Program Files\\nodejs",
        "C:\\Program Files\\Git\\cmd",
        "C:\\Program Files\\Git\\mingw64\\bin",
        "C:\\Program Files\\Git\\usr\\bin",
        "C:\\ProgramData\\miniconda3",
        "C:\\ProgramData\\miniconda3\\Scripts",
        NodePath.win32.join(home, "miniconda3"),
        NodePath.win32.join(home, "miniconda3", "Scripts"),
        NodePath.win32.join(localAppData, "pnpm"),
        NodePath.win32.join(home, ".local", "bin"),
        NodePath.win32.join(home, ".cargo", "bin"),
        "C:\\Program Files\\Go\\bin",
        "C:\\Program Files\\dotnet",
      ]
    : [
        ...(process.env.PATH ?? "").split(":"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        ...(process.env.FLUTTER_ROOT ? [NodePath.join(process.env.FLUTTER_ROOT, "bin")] : []),
        NodePath.join(home, "flutter", "bin"),
        NodePath.join(home, "fvm", "default", "bin"),
        "/opt/homebrew/share/flutter/bin",
        NodePath.join(home, ".local", "bin"),
        NodePath.join(home, ".pyenv", "shims"),
        NodePath.join(home, ".bun", "bin"),
        NodePath.join(home, ".cargo", "bin"),
        "/usr/local/go/bin",
        NodePath.join(home, "go", "bin"),
      ];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const raw of candidates) {
    const dir = raw.trim();
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    if (!NodeFS.existsSync(dir)) continue;
    if (!outsideCheckouts(dir, checkouts)) continue;
    dirs.push(dir);
  }
  return dirs;
};

const findHostBinary = (
  names: ReadonlyArray<string>,
  explicitCandidates: ReadonlyArray<string | undefined>,
  checkouts: ReadonlyArray<string | null | undefined>,
): string | undefined => {
  const tryPath = (candidate: string | undefined): string | undefined => {
    if (!candidate) return undefined;
    if (isWindows && isWindowsAppAliasStub(candidate)) return undefined;
    if (!isRegularFile(candidate)) return undefined;
    const real = realPathSafe(candidate);
    if (!real || !isRegularFile(real)) return undefined;
    if (isWindows && isWindowsAppAliasStub(real)) return undefined;
    if (!outsideCheckouts(real, checkouts)) return undefined;
    return real;
  };
  for (const candidate of explicitCandidates) {
    const found = tryPath(candidate);
    if (found) return found;
  }
  for (const dir of trustedHostSearchDirs(checkouts)) {
    for (const name of names) {
      const found = tryPath(NodePath.join(dir, name));
      if (found) return found;
    }
  }
  return undefined;
};

const discoverHostGit = (
  checkouts: ReadonlyArray<string | null | undefined>,
  configuredPaths: ReadonlyArray<string> = [],
): string | undefined => {
  const explicit: Array<string | undefined> = [...configuredPaths];
  if (isWindows) {
    explicit.push(
      "C:\\Program Files\\Git\\cmd\\git.exe",
      "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
      "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
      "C:\\Program Files (x86)\\Git\\mingw64\\bin\\git.exe",
    );
  } else {
    try {
      const execPath = NodeChildProcess.execFileSync("git", ["--exec-path"], {
        timeout: 5_000,
        encoding: "utf8",
      }).trim();
      if (execPath) explicit.push(NodePath.join(execPath, "git"));
    } catch {
      // Fall through to standard paths.
    }
    explicit.push("/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git");
  }
  return findHostBinary(isWindows ? ["git.exe"] : ["git"], explicit, checkouts);
};

const discoverWindowsDartSdk = (
  checkouts: ReadonlyArray<string | null | undefined>,
):
  | { readonly dartExe: string; readonly flutterRoot?: string; readonly flutterSnapshot?: string }
  | undefined => {
  const home = NodeOS.homedir();
  const localAppData = process.env.LOCALAPPDATA ?? NodePath.win32.join(home, "AppData", "Local");
  const extraFlutterBins = [
    process.env.FLUTTER_ROOT ? NodePath.win32.join(process.env.FLUTTER_ROOT, "bin") : undefined,
    "C:\\flutter\\bin",
    "C:\\src\\flutter\\bin",
    "C:\\tools\\flutter\\bin",
    "C:\\dev\\flutter\\bin",
    "D:\\flutter\\bin",
    NodePath.win32.join(home, "flutter", "bin"),
    NodePath.win32.join(localAppData, "flutter", "bin"),
  ].filter((entry): entry is string => Boolean(entry));
  const searchDirs = [...new Set([...trustedHostSearchDirs(checkouts), ...extraFlutterBins])];
  for (const dir of searchDirs) {
    const candidate = NodePath.join(dir, "cache", "dart-sdk", "bin", "dart.exe");
    const real = isRegularFile(candidate) ? realPathSafe(candidate) : undefined;
    if (real && outsideCheckouts(real, checkouts)) {
      const flutterRoot = realPathSafe(NodePath.dirname(dir));
      const snapshot = NodePath.join(dir, "cache", "flutter_tools.snapshot");
      const realSnapshot = isRegularFile(snapshot) ? realPathSafe(snapshot) : undefined;
      return {
        dartExe: real,
        ...(flutterRoot && outsideCheckouts(flutterRoot, checkouts) ? { flutterRoot } : {}),
        ...(realSnapshot && outsideCheckouts(realSnapshot, checkouts)
          ? { flutterSnapshot: realSnapshot }
          : {}),
      };
    }
  }
  return undefined;
};

const discoverHostNode = (
  checkouts: ReadonlyArray<string | null | undefined>,
): string | undefined => {
  const execBase = NodePath.basename(process.execPath).toLowerCase();
  const explicit = [
    execBase === "node" || execBase === "node.exe" ? process.execPath : undefined,
    ...(isWindows
      ? ["C:\\Program Files\\nodejs\\node.exe"]
      : ["/opt/homebrew/bin/node", "/usr/local/bin/node"]),
  ];
  return findHostBinary(isWindows ? ["node.exe"] : ["node"], explicit, checkouts);
};

const safeToolchainReadRoot = (
  binaryPath: string,
  checkouts: ReadonlyArray<string | null | undefined>,
): string | undefined => {
  const real = realPathSafe(binaryPath);
  if (!real) return undefined;
  const home = realPathSafe(NodeOS.homedir());
  // Prefer well-known toolchain prefixes (Homebrew, /usr/local, nvm/fnm/volta/bun/cargo).
  for (const prefix of ["/opt/homebrew", "/usr/local", "/Library/Developer/CommandLineTools"]) {
    const realPrefix = realPathSafe(prefix);
    if (
      realPrefix &&
      (real === realPrefix || real.startsWith(realPrefix + NodePath.sep)) &&
      outsideCheckouts(realPrefix, checkouts)
    ) {
      return realPrefix;
    }
  }
  const parent = NodePath.dirname(NodePath.dirname(real));
  if (
    parent &&
    parent !== NodePath.parse(parent).root &&
    parent !== home &&
    (!isWindows || !isBroadWindowsReadRoot(parent, home ?? NodeOS.homedir())) &&
    outsideCheckouts(parent, checkouts)
  ) {
    return parent;
  }
  const dir = NodePath.dirname(real);
  if (
    dir &&
    dir !== NodePath.parse(dir).root &&
    dir !== home &&
    (!isWindows || !isBroadWindowsReadRoot(dir, home ?? NodeOS.homedir())) &&
    outsideCheckouts(dir, checkouts)
  ) {
    return dir;
  }
  return undefined;
};

const LOCAL_JS_TOOLS = new Set(["vitest", "tsgo", "tsc", "oxlint", "oxfmt", "eslint", "prettier"]);
// eslint-disable-next-line no-control-regex
const ADHOC_ARG_BREAK = /[\u0000\r\n]/u;

const resolveAdHocInvocation = (input: {
  readonly rawArgv: ReadonlyArray<string>;
  readonly repositoryRoot: string;
  readonly checkouts: ReadonlyArray<string | null | undefined>;
}):
  | {
      readonly ok: true;
      readonly argv: ReadonlyArray<string>;
      readonly readRoots: ReadonlyArray<string>;
      readonly extraPath: ReadonlyArray<string>;
      readonly extraEnv?: Readonly<Record<string, string>>;
      readonly linkNodeModules: boolean;
    }
  | { readonly ok: false; readonly reason: string } => {
  const { rawArgv, repositoryRoot, checkouts } = input;
  if (rawArgv.length === 0 || rawArgv.length > 64) {
    return { ok: false, reason: "argv must have between 1 and 64 arguments." };
  }
  for (const arg of rawArgv) {
    if (typeof arg !== "string" || arg.length > 4096 || ADHOC_ARG_BREAK.test(arg)) {
      return { ok: false, reason: "argv entries must be strings without NUL or line breaks." };
    }
  }
  const first = rawArgv[0]!.trim();
  const rest = rawArgv.slice(1);
  if (!first) return { ok: false, reason: "argv[0] must be non-empty." };

  const readRoots = new Set<string>();
  const extraPath = new Set<string>();
  const addBinaryRoots = (bin: string) => {
    const root = safeToolchainReadRoot(bin, checkouts);
    if (root) readRoots.add(root);
    const dir = NodePath.dirname(bin);
    if (outsideCheckouts(dir, checkouts)) extraPath.add(dir);
  };
  const hasRepoNodeModules = NodeFS.existsSync(NodePath.join(repositoryRoot, "node_modules"));

  const isBareName = !first.includes("/") && !first.includes("\\");
  const lower = first.toLowerCase();

  if (isBareName && lower === "vp") {
    const nodeBin = discoverHostNode(checkouts);
    if (!nodeBin)
      return { ok: false, reason: "Could not locate a host node binary outside the checkout." };
    const vpEntry = NodePath.join(repositoryRoot, "node_modules", "vite-plus", "bin", "vp");
    if (!NodeFS.existsSync(vpEntry)) {
      return {
        ok: false,
        reason: "vite-plus (vp) is not installed in the repository's node_modules.",
      };
    }
    addBinaryRoots(nodeBin);
    return {
      ok: true,
      argv: [nodeBin, "node_modules/vite-plus/bin/vp", ...rest],
      readRoots: [...readRoots],
      extraPath: [...extraPath],
      linkNodeModules: true,
    };
  }

  if (isBareName && (lower === "pnpm" || LOCAL_JS_TOOLS.has(lower))) {
    const nodeBin = discoverHostNode(checkouts);
    if (!nodeBin)
      return { ok: false, reason: "Could not locate a host node binary outside the checkout." };
    addBinaryRoots(nodeBin);
    const pnpmCandidate = findHostBinary(
      isWindows ? ["pnpm.exe", "pnpm.cjs"] : ["pnpm"],
      isWindows
        ? windowsPnpmCandidates(nodeBin)
        : ["/opt/homebrew/bin/pnpm", "/usr/local/bin/pnpm"],
      checkouts,
    );
    if (!pnpmCandidate) {
      return { ok: false, reason: "Could not locate host pnpm outside the checkout." };
    }
    addBinaryRoots(pnpmCandidate);
    const pnpmArgs = lower === "pnpm" ? rest : ["exec", first, ...rest];
    const argv =
      pnpmCandidate.endsWith(".cjs") ||
      pnpmCandidate.endsWith(".mjs") ||
      pnpmCandidate.endsWith(".js")
        ? [nodeBin, pnpmCandidate, ...pnpmArgs]
        : [pnpmCandidate, ...pnpmArgs];
    if (programProblem(argv[0]!) !== undefined) {
      return {
        ok: false,
        reason: `Program '${first}' is not permitted in the verification sandbox.`,
      };
    }
    return {
      ok: true,
      argv,
      readRoots: [...readRoots],
      extraPath: [...extraPath],
      linkNodeModules: hasRepoNodeModules,
    };
  }

  if (isWindows && isBareName && (lower === "npm" || lower === "npx")) {
    const nodeBin = discoverHostNode(checkouts);
    if (!nodeBin)
      return { ok: false, reason: "Could not locate a host node binary outside the checkout." };
    addBinaryRoots(nodeBin);
    const cli = findHostBinary([], windowsNpmCliCandidates(nodeBin, lower), checkouts);
    if (!cli) {
      return {
        ok: false,
        reason: `Could not locate host ${lower} CLI script outside the checkout.`,
      };
    }
    return {
      ok: true,
      argv: [nodeBin, cli, ...rest],
      readRoots: [...readRoots],
      extraPath: [...extraPath],
      linkNodeModules: hasRepoNodeModules,
    };
  }

  const resolvePubCache = () => {
    const home = NodeOS.homedir();
    const candidates = [
      process.env.PUB_CACHE,
      ...(isWindows
        ? [
            NodePath.win32.join(
              process.env.LOCALAPPDATA ?? NodePath.win32.join(home, "AppData", "Local"),
              "Pub",
              "Cache",
            ),
          ]
        : [NodePath.join(home, ".pub-cache")]),
    ];
    for (const candidate of candidates) {
      if (!candidate) continue;
      const real = realPathSafe(candidate);
      if (real && NodeFS.existsSync(real) && outsideCheckouts(real, checkouts)) {
        return real;
      }
    }
    return undefined;
  };

  if (isWindows && isBareName && (lower === "dart" || lower === "dart.exe")) {
    const dartExe =
      findHostBinary(["dart.exe"], [], checkouts) ?? discoverWindowsDartSdk(checkouts)?.dartExe;
    if (!dartExe) {
      return { ok: false, reason: "Could not locate host dart.exe outside the checkout." };
    }
    addBinaryRoots(dartExe);
    const sdk = discoverWindowsDartSdk(checkouts);
    if (sdk?.flutterRoot) readRoots.add(sdk.flutterRoot);
    const pubCache = resolvePubCache();
    if (pubCache) readRoots.add(pubCache);
    return {
      ok: true,
      argv: [dartExe, ...rest],
      readRoots: [...readRoots],
      extraPath: [...extraPath],
      ...(pubCache ? { extraEnv: { PUB_CACHE: pubCache } } : {}),
      linkNodeModules: false,
    };
  }

  if (isWindows && isBareName && (lower === "flutter" || lower === "flutter.bat")) {
    const sdk = discoverWindowsDartSdk(checkouts);
    if (!sdk?.flutterSnapshot || !sdk.flutterRoot) {
      return {
        ok: false,
        reason:
          "Could not locate Flutter SDK's native dart.exe and flutter_tools.snapshot outside the checkout.",
      };
    }
    addBinaryRoots(sdk.dartExe);
    readRoots.add(sdk.flutterRoot);
    const pubCache = resolvePubCache();
    if (pubCache) readRoots.add(pubCache);
    return {
      ok: true,
      argv: [sdk.dartExe, "--disable-dart-dev", sdk.flutterSnapshot, ...rest],
      readRoots: [...readRoots],
      extraPath: [...extraPath],
      extraEnv: {
        FLUTTER_ROOT: sdk.flutterRoot,
        ...(pubCache ? { PUB_CACHE: pubCache } : {}),
      },
      linkNodeModules: false,
    };
  }

  let resolvedProgram: string | undefined;
  if (isBareName) {
    const names = isWindows
      ? lower === "python3"
        ? ["python3.exe", "python.exe"]
        : lower.endsWith(".exe")
          ? [first]
          : [`${first}.exe`]
      : [first];
    resolvedProgram =
      lower === "node" || lower === "node.exe"
        ? discoverHostNode(checkouts)
        : lower === "git" || lower === "git.exe"
          ? discoverHostGit(checkouts)
          : findHostBinary(names, [], checkouts);
    if (!resolvedProgram) {
      return {
        ok: false,
        reason: `Could not locate host program '${first}' outside the checkout.`,
      };
    }
  } else {
    if (!isRegularFile(first)) {
      return { ok: false, reason: `Program '${first}' does not exist.` };
    }
    const real = realPathSafe(first);
    if (!real || !outsideCheckouts(real, checkouts)) {
      return {
        ok: false,
        reason: "Verification programs must live outside the repository and worktree.",
      };
    }
    resolvedProgram = real;
  }

  const problem = programProblem(resolvedProgram);
  if (problem !== undefined) {
    return {
      ok: false,
      reason: `Program '${first}' cannot be executed directly (${problem}); pass an interpreter or native test executable instead of a shell or script.`,
    };
  }
  addBinaryRoots(resolvedProgram);
  // Also expose host node if node_modules are linked so child scripts find node.
  const hostNode = discoverHostNode(checkouts);
  if (hostNode && hasRepoNodeModules) addBinaryRoots(hostNode);
  return {
    ok: true,
    argv: [resolvedProgram, ...rest],
    readRoots: [...readRoots],
    extraPath: [...extraPath],
    linkNodeModules: hasRepoNodeModules,
  };
};

/** The first element that satisfies an async predicate, checked in order. */
const findAsync = async <A>(items: ReadonlyArray<A>, test: (item: A) => Promise<boolean>) => {
  for (const item of items) if (await test(item)) return item;
  return undefined;
};

/** Runs waiting or running at once; more are refused until some finish. */
export const MAX_QUEUED_RUNS = 8;

/** Whether a run may start now, and how to give back what it took. */
export type RunAdmission =
  | { readonly ok: true; readonly release: Effect.Effect<void> }
  | { readonly ok: false; readonly reason: string };

export interface VerificationOptions {
  /** Reserves memory for an item's hand-in check, without waiting for it. Without it nothing is reserved. */
  readonly reserveMemory?: (threadId: ThreadId) => Effect.Effect<RunAdmission>;
  readonly runner?: typeof runVerification;
  /** Tests only: called once a run has settled and released its command. */
  readonly onSettled?: (receiptId: string) => void;
  /** Optional hook to reclaim host storage when a run hits low-disk preflight. */
  readonly onLowDisk?: () => Promise<void>;
  /** Git access for sizing a checkout before a run. Without it the size counts as unknown (1 GiB). */
  readonly git?: Pick<VibeGitRunner, "run">;
  /** Tests only: free space on the drive holding a directory. */
  readonly readFreeBytes?: typeof destinationFreeBytes;
}

type AdHocRequest = Parameters<typeof runVerification>[0] & { readonly receiptId: string };

/** Longer than a checkout measurement may take, so a queued run always waits for its size. */
const CHECKOUT_MEASURE_WAIT = "6 minutes";

export { resolveVerificationRunsDirectory };

export const makeWith = (options: VerificationOptions = {}) =>
  Effect.gen(function* () {
    const runner = options.runner ?? runVerification;
    const vibeStore = yield* VibeStore;
    const projections = yield* Effect.serviceOption(ProjectionSnapshotQuery);
    const { stateDir, baseDir, worktreesDir } = yield* ServerConfig;
    const runsDirectory = resolveVerificationRunsDirectory(stateDir, baseDir);
    const legacyRunsDirectory = NodePath.join(stateDir, "vibe-verification", "runs");
    const startupSweepDirectories =
      legacyRunsDirectory !== runsDirectory
        ? [runsDirectory, legacyRunsDirectory]
        : [runsDirectory];
    const onLowDisk =
      options.onLowDisk ??
      (async () => {
        await sweepSafeHostCaches({
          stateDir,
          runsDirectories: startupSweepDirectories,
          activeRunPaths: activeVerificationRunPaths(),
        }).catch(() => undefined);
      });
    const now = () => DateTime.formatIso(DateTime.nowUnsafe());

    const hostPlatform = yield* HostProcessPlatform;
    const worktreesDirOptions = {
      stateDir,
      baseDir,
      platform: hostPlatform,
      ...(worktreesDir ? { primaryWorktreesDir: worktreesDir } : {}),
    };
    const git: Pick<VibeGitRunner, "run"> = options.git ?? {
      run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
    };
    const budget = makeWorktreeBudget(
      git,
      options.readFreeBytes ?? destinationFreeBytes,
      makeCheckoutMeasure(git, { inlineWait: CHECKOUT_MEASURE_WAIT }),
    );
    const services = yield* Effect.context<never>();
    /** The space check every Vibe worktree gets, for a run's own checkout of `commit`. */
    const checkRoomFor =
      (
        root: string,
        commit: string,
        strict: boolean,
      ): NonNullable<Parameters<typeof runVerification>[0]["checkRoom"]> =>
      ({ directory, reserveBytes, claim, signal }) =>
        Effect.runPromiseWith(services)(
          budget({ root, directory, branch: commit, reserve: reserveBytes, strict, claim }),
          signal ? { signal } : undefined,
        );
    /** Where runs of a project go and the free space it keeps there: its own settings when it has them. */
    const placeRunsFor = (projectId: ProjectId, repositoryRoot: string) =>
      Effect.gen(function* () {
        const board = yield* vibeStore
          .getBoard(projectId)
          .pipe(Effect.mapError(() => fail("This project's worktree settings could not be read.")));
        const policy = storagePolicy(projectId);
        if (policy === "invalid")
          return yield* fail("Invalid owner storage policy. Check T3CODE_VIBE_STORAGE.");
        const settings = Option.getOrNull(board);
        const reserveBytes = worktreeReserveBytes(policy, settings?.worktreeReserveBytes);
        const strict = policy !== null;
        const folder = settings?.worktreesDir;
        if (!folder)
          return {
            runsDirectory: preferredRunsDirectory(repositoryRoot, runsDirectory),
            reserveBytes,
            strict,
          };
        const checked = yield* checkProjectWorktreesDir(folder, {
          ...worktreesDirOptions,
          repositoryRoot,
        });
        return checked.ok
          ? {
              runsDirectory: worktreesFolderRunsDirectory(checked.path, runsDirectory),
              reserveBytes,
              strict,
            }
          : yield* fail(
              `${checked.reason} Runs for this project use that folder and never another drive. Try again once it is back.`,
            );
      });

    /** Lets the gate open only the receipts of the commit it is asked about. */
    const receiptCommits: ReceiptCommits = new Map();
    const store = openReceiptStore(stateDir);
    if (store) {
      const receipts = store;
      const projectFolders = yield* Effect.suspend(() =>
        vibeStore.listProjectWorktreeFolders(),
      ).pipe(Effect.catchCause(() => Effect.succeed([])));
      // Best effort: a store problem shows up on use, never as a failed server start.
      yield* Effect.promise(async () => {
        await interruptStaleRuns(receipts, now()).catch(() => undefined);
        await pruneReceipts(receipts).catch(() => undefined);
        await pruneLedger(receipts).catch(() => undefined);
        const directories = new Set(startupSweepDirectories);
        // Runs of repositories on other volumes live beside those
        // repositories; the receipts say which repositories had runs.
        try {
          for (const receipt of await listReceipts(receipts, { known: receiptCommits })) {
            const derived = repoVolumeRunsDirectory(receipt.repositoryRoot, runsDirectory);
            if (derived) directories.add(derived);
          }
        } catch {
          // Unreadable receipts still leave the default directories swept.
        }
        if (worktreesDir)
          for (const folder of allManagedWorktreesDirs(
            worktreesDir,
            null,
            projectFolders,
            worktreesDirOptions,
          ).slice(1))
            directories.add(worktreesFolderRunsDirectory(folder, runsDirectory));
        for (const directory of directories) {
          // Leftover processes from an interrupted run hold the folders open;
          // end them first or the sweep silently keeps losing the space.
          await reapProcessesReferencing([directory]);
          await removeRunFolder(directory);
          await sweepRunTempDirectories(directory, { stateDir, baseDir }).catch(() => undefined);
        }
      });
    }
    // One reservation per command and commit, held from the moment a run is
    // accepted until it has finished and cleaned up. Only its own run releases it.
    const inFlight = new Map<
      string,
      { readonly receiptId: string; readonly settled: Deferred.Deferred<void> }
    >();
    const reserve = (key: string, receiptId: string) =>
      inFlight.set(key, { receiptId, settled: Deferred.makeUnsafe<void>() });
    /** Waits until this server's run of `receiptId` has settled, or `waitSeconds` pass. */
    const waitForSettled = (receiptId: string, waitSeconds: number) =>
      Effect.suspend(() => {
        const run = [...inFlight.values()].find((entry) => entry.receiptId === receiptId);
        return run && waitSeconds > 0
          ? Deferred.await(run.settled).pipe(
              Effect.timeoutOption(Duration.seconds(waitSeconds)),
              Effect.asVoid,
            )
          : Effect.void;
      });
    const release = (key: string, receiptId: string) => {
      const run = inFlight.get(key);
      if (run?.receiptId !== receiptId) return;
      inFlight.delete(key);
      Deferred.doneUnsafe(run.settled, Effect.void);
    };

    // Runs go one at a time through a promise chain that settles only when a
    // run has really finished, so ownership and the next run wait for its
    // processes and cleanup, never just for an interrupted fiber.
    const controllers = new Set<AbortController>();
    let chain: Promise<void> = Promise.resolve();
    const warnRunFolderKept = (runFolder: string) =>
      Effect.runForkWith(services)(
        Effect.logWarning("vibe.verification.run_folder_kept", { runFolder }),
      );
    interface LedgerRecordContext {
      readonly fingerprint: InputFingerprint;
      readonly stage: LedgerStage;
      readonly adHocSpec?: LedgerAdHocSpec;
    }

    const MAX_HASHED_PROGRAM_BYTES = 2 * 1024 * 1024 * 1024;
    const MAX_HASHED_GIT_BYTES = 256 * 1024 * 1024;

    /** Caches host binary hashes within a single evaluation/gate call so repeated commands share one read. */
    const makeProgramHasher = (signal?: AbortSignal) => {
      const cache = new Map<string, Promise<string | undefined>>();
      return (program: string | undefined): Promise<string | undefined> => {
        if (!program) return Promise.resolve(undefined);
        const existing = cache.get(program);
        if (existing) return existing;
        const promise = readFileHash(program, MAX_HASHED_PROGRAM_BYTES, signal).catch(
          (error: unknown) => {
            // Without its hash a tool would count as a different one.
            if (isHostPressure(error)) throw error;
            return undefined;
          },
        );
        cache.set(program, promise);
        return promise;
      };
    };

    const openCommit = async (source: GitSource, commit: string, signal?: AbortSignal) => {
      const objectStore = await openObjectStore(source, signal);
      const identity = await resolveCommitIn(objectStore, commit, signal);
      return { store: objectStore, reader: createCommitTreeReader(objectStore, identity, signal) };
    };

    /**
     * Opens one verified git `ObjectStore` and `CommitTreeReader` when the
     * repository's object store and commit are readable. The caller closes the
     * reader; until its first read there is nothing to close.
     */
    const openCommitStoreAndReader = async (
      source: GitSource,
      commit: string,
      signal?: AbortSignal,
    ): Promise<{ readonly store: ObjectStore; readonly reader: CommitTreeReader } | undefined> => {
      try {
        return await openCommit(source, commit, signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        return undefined;
      }
    };

    /** Ends a reader's git with the surrounding scope, however its work ends. */
    const closeWithScope = (reader: CommitTreeReader | undefined) =>
      Effect.addFinalizer(() => Effect.promise(async () => reader?.close()));

    /** Opens a commit for one fingerprint and closes it again. */
    const fingerprintOnce = async (
      source: GitSource,
      commit: string,
      compute: (reader: CommitTreeReader) => Promise<InputFingerprint | undefined>,
    ): Promise<InputFingerprint | undefined> => {
      const reader = (await openCommitStoreAndReader(source, commit))?.reader;
      try {
        return reader ? await compute(reader) : undefined;
      } finally {
        await reader?.close();
      }
    };

    const MAX_HUNK_FILES_PER_CHECK = 8;

    /**
     * Enriches modified `ChangedInput` entries with bounded, sanitized diff hunk
     * headers computed strictly from the verified `ObjectStore`, caching per
     * `(priorCommit, path)` within one evaluation pass.
     */
    const makeHunkEnricher = (store: ObjectStore | undefined, targetCommit: string) => {
      const byPriorCommit = new Map<string, Map<string, FileHunkHeaders | null>>();
      return async (
        priorCommit: string,
        changedInputs: ReadonlyArray<ChangedInput>,
        signal?: AbortSignal,
      ): Promise<ReadonlyArray<ChangedInput>> => {
        if (!store || !priorCommit || priorCommit === targetCommit || signal?.aborted) {
          return changedInputs;
        }
        const modifiedPaths = changedInputs
          .filter(
            (entry) =>
              entry.change === "modified" && entry.path !== "<command>" && entry.path !== "<tool>",
          )
          .slice(0, MAX_HUNK_FILES_PER_CHECK)
          .map((entry) => entry.path);
        if (modifiedPaths.length === 0) return changedInputs;
        let cached = byPriorCommit.get(priorCommit);
        if (!cached) {
          cached = new Map<string, FileHunkHeaders | null>();
          byPriorCommit.set(priorCommit, cached);
        }
        const missing = modifiedPaths.filter((path) => !cached.has(path));
        if (missing.length > 0) {
          const extracted = await changedHunkHeaders(store, priorCommit, targetCommit, missing, {
            maxFiles: MAX_HUNK_FILES_PER_CHECK,
            ...(signal ? { signal } : {}),
          });
          if (signal?.aborted) return changedInputs;
          for (const path of missing) {
            cached.set(path, extracted.get(path) ?? null);
          }
        }
        let enrichedAny = false;
        const next = changedInputs.map((entry) => {
          if (entry.change !== "modified") return entry;
          const info = cached.get(entry.path);
          if (!info || info.headers.length === 0) return entry;
          enrichedAny = true;
          return {
            ...entry,
            hunkHeaders: info.headers,
            ...(info.truncated ? { hunkHeadersTruncated: true } : {}),
          };
        });
        return enrichedAny ? next : changedInputs;
      };
    };

    type HashRequest = Omit<ComputeInputHashRequest, "reader" | "toolSha256" | "limits">;
    type ProgramHasher = ReturnType<typeof makeProgramHasher>;

    const commandHashRequest = (
      project: VerificationProject,
      command: VerificationCommand,
      cwdRelative?: string,
    ): HashRequest => ({
      commandHash: commandHash(project, command),
      argv: command.argv,
      ...(cwdRelative ? { cwdRelative } : {}),
      ...(command.includeRoots ? { includeRoots: command.includeRoots } : {}),
      ...(command.watchPaths ? { watchPaths: command.watchPaths } : {}),
      ...(project.env ? { env: project.env } : {}),
    });

    const adHocHashRequest = (
      entry: VerificationLedgerEntry,
      spec: LedgerAdHocSpec,
    ): HashRequest => ({
      commandHash: entry.commandHash,
      argv: spec.argv,
      ...(spec.cwdRelative ? { cwdRelative: spec.cwdRelative } : {}),
      ...(spec.includeRoots ? { includeRoots: spec.includeRoots } : {}),
      ...(spec.watchPaths ? { watchPaths: spec.watchPaths } : {}),
      ...(spec.env ? { env: spec.env } : {}),
    });

    /** A check's fingerprint, or undefined when it could not be worked out. */
    const computeFingerprint = async (
      reader: CommitTreeReader,
      request: HashRequest,
      hashProgram: ProgramHasher,
      signal?: AbortSignal,
    ): Promise<InputFingerprint | undefined> => {
      try {
        const toolSha256 = await hashProgram(request.argv[0]);
        return await computeInputHash({
          reader,
          ...request,
          ...(toolSha256 ? { toolSha256 } : {}),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        return undefined;
      }
    };

    const computeCommandFingerprint = (
      reader: CommitTreeReader,
      project: VerificationProject,
      command: VerificationCommand,
      hashProgram: ProgramHasher,
      cwdRelative?: string,
      signal?: AbortSignal,
    ) =>
      computeFingerprint(
        reader,
        commandHashRequest(project, command, cwdRelative),
        hashProgram,
        signal,
      );

    const computeAdHocSpecFingerprint = async (
      reader: CommitTreeReader,
      entry: VerificationLedgerEntry,
      hashProgram: ProgramHasher,
      signal?: AbortSignal,
    ) =>
      entry.adHocSpec
        ? computeFingerprint(reader, adHocHashRequest(entry, entry.adHocSpec), hashProgram, signal)
        : undefined;

    /**
     * Input hashes worked out by earlier gates, by everything they depend on.
     * A commit never changes, so neither do they. Only hashes are kept: whether
     * a receipt proves one is read afresh by every gate.
     */
    const knownInputHashes = new Map<string, string>();
    const rememberInputHash = (key: string, inputHash: string) => {
      // Moved to the end, so the first is always the one unused longest.
      knownInputHashes.delete(key);
      knownInputHashes.set(key, inputHash);
      if (knownInputHashes.size > MAX_KNOWN_INPUT_HASHES)
        knownInputHashes.delete(knownInputHashes.keys().next().value!);
    };

    /**
     * Input hashes at one commit for one gate. The commit is opened for the
     * first hash not already known, so a gate that knows them all starts no
     * git, and one cut short goes on from there next time. A hash is undefined
     * when it cannot be worked out; a computer too busy to say throws.
     */
    const openGateHashes = (
      commit: string,
      source: () => Promise<GitSource | undefined>,
      signal: AbortSignal,
    ) => {
      const hashProgram = makeProgramHasher(signal);
      let opened: Promise<CommitTreeReader | undefined> | undefined;
      const refusedAsUndefined = (error: unknown) => {
        if (signal.aborted || isUnanswered(error)) throw error;
        return undefined;
      };
      const open = async () => {
        const from = await source();
        return from ? (await openCommit(from, commit, signal)).reader : undefined;
      };
      return {
        inputHash: async (request: HashRequest): Promise<string | undefined> => {
          const toolSha256 = await hashProgram(request.argv[0]);
          const key = sha256Hex(
            JSON.stringify([
              commit,
              request.commandHash,
              toolSha256 ?? null,
              request.argv,
              request.cwdRelative ?? null,
              request.includeRoots ?? null,
              request.watchPaths ?? null,
              request.env ?? null,
            ]),
          );
          const known = knownInputHashes.get(key);
          if (known) {
            rememberInputHash(key, known);
            return known;
          }
          const reader = await (opened ??= open().catch(refusedAsUndefined));
          if (!reader) return undefined;
          const fingerprint = await computeInputHash({
            reader,
            ...request,
            ...(toolSha256 ? { toolSha256 } : {}),
          }).catch(refusedAsUndefined);
          if (!fingerprint) return undefined;
          // An object missing now may be back later, and would change the hash.
          if (!reader.sawUnreadable()) rememberInputHash(key, fingerprint.inputHash);
          return fingerprint.inputHash;
        },
        close: async () => {
          const reader = await opened?.catch(() => undefined);
          await reader?.close();
        },
      };
    };

    const maybeRecordLedger = async (
      request: AdHocRequest,
      finished: VerificationReceipt,
      ledgerContext?: LedgerRecordContext,
    ): Promise<void> => {
      if (!ledgerContext || finished.handIn === true) return;
      if (!finished.inputHash || !finished.inputScope) return;
      const valid = await receiptProvesInputHash(request.store, finished, {
        commandHash: finished.commandHash,
        inputHash: finished.inputHash,
      }).catch(() => false);
      if (!valid) return;
      const toolSha256 = ledgerContext.fingerprint.toolSha256 ?? finished.tool?.sha256;
      await recordLedgerEntry(request.store, {
        version: 1,
        repositoryRoot: finished.repositoryRoot,
        checkId: finished.commandId,
        inputHash: finished.inputHash,
        inputScope: finished.inputScope,
        commandHash: finished.commandHash,
        ...(toolSha256 ? { toolSha256 } : {}),
        receiptId: finished.receiptId,
        commit: finished.commit,
        tree: finished.tree ?? ledgerContext.fingerprint.tree,
        criteria: finished.adHoc
          ? [...(finished.criteria ?? [])]
          : [...(request.command.criteria ?? [])],
        stage: ledgerContext.stage,
        ...(finished.adHoc ? { adHoc: true } : {}),
        ...(ledgerContext.adHocSpec ? { adHocSpec: ledgerContext.adHocSpec } : {}),
        verifiedAt: finished.finishedAt ?? finished.startedAt,
        ...(ledgerContext.fingerprint.inputManifestTruncated
          ? { inputManifestTruncated: true }
          : {}),
        inputBlobs: [...ledgerContext.fingerprint.inputBlobs],
      }).catch(() => undefined);
    };

    /** `admit` is asked when the run's turn comes; refused, it leaves an unsupported receipt. */
    const enqueue = (
      request: AdHocRequest,
      admit?: Effect.Effect<RunAdmission>,
      ledgerContext?: LedgerRecordContext,
    ) => {
      const start = async () => {
        const finished = await runner({
          ...request,
          signal: controller.signal,
          onRunFolderKept: warnRunFolderKept,
        });
        await maybeRecordLedger(request, finished, ledgerContext);
      };
      const startAdmitted = async (asked: Effect.Effect<RunAdmission>) => {
        const admission = await Effect.runPromiseWith(services)(
          asked.pipe(
            Effect.catchCause(() =>
              Effect.succeed({ ok: false as const, reason: "its memory could not be reserved" }),
            ),
          ),
        );
        if (!admission.ok) {
          saveReceipt(request.store, {
            ...startingReceipt(request),
            status: "unsupported",
            reason: admission.reason.slice(0, 400),
            finishedAt: now(),
          });
          return;
        }
        try {
          await start();
        } finally {
          await Effect.runPromiseWith(services)(admission.release);
        }
      };
      const controller = new AbortController();
      controllers.add(controller);
      chain = chain
        .then(() => (admit ? startAdmitted(admit) : start()))
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          controllers.delete(controller);
          release(request.key, request.receiptId);
          options.onSettled?.(request.receiptId);
        })
        // Retention is enforced after every settled run, never during one.
        .then(async () => {
          await pruneReceipts(request.store);
          await pruneLedger(request.store);
        })
        .catch(() => undefined);
    };
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => {
        for (const controller of controllers) controller.abort();
        return chain;
      }).pipe(Effect.timeout("30 seconds"), Effect.ignore),
    );

    /** Receipt-store work for a reviewer's request; a failure is reported, never a defect. */
    const io = <A>(work: () => Promise<A>) =>
      Effect.tryPromise({
        try: work,
        catch: () => fail("The runner's receipts could not be read or written."),
      });

    /**
     * Reads HEAD for either a primary repository checkout or a git worktree whose
     * `.git` file points inside `repositoryRoot/.git`, without spawning git.
     */
    const checkoutHeadCommit = (
      checkoutPath: string | null | undefined,
      repositoryRoot: string | null | undefined,
    ): string | undefined => {
      if (!checkoutPath) return undefined;
      const direct = headCommit(checkoutPath);
      if (direct) return direct;
      const dotGitPath = NodePath.join(checkoutPath, ".git");
      const raw = readBoundedFile(dotGitPath, 4096, { singleLink: true })?.toString("utf8").trim();
      const match = raw ? /^gitdir:\s*(.+)$/mu.exec(raw) : null;
      const gitDirRaw = match?.[1]?.trim();
      if (!gitDirRaw) return undefined;
      const gitDir = NodePath.resolve(checkoutPath, gitDirRaw);
      const commonGitDir = repositoryRoot ? NodePath.join(repositoryRoot, ".git") : undefined;
      if (commonGitDir && !insideCheckout(gitDir, commonGitDir)) return undefined;
      const headRaw = readBoundedFile(NodePath.join(gitDir, "HEAD"), 4096, { singleLink: true })
        ?.toString("utf8")
        .trim();
      if (!headRaw) return undefined;
      if (/^[0-9a-f]{40,64}$/u.test(headRaw)) return headRaw;
      const ref = /^ref: (.+)$/u.exec(headRaw)?.[1];
      if (
        !ref ||
        !/^[A-Za-z0-9._/-]+$/u.test(ref) ||
        ref.split("/").some((part) => part === ".." || part === "")
      ) {
        return undefined;
      }
      const refBase = commonGitDir ?? gitDir;
      const loose = readBoundedFile(NodePath.join(refBase, ...ref.split("/")), 4096, {
        singleLink: true,
      })
        ?.toString("utf8")
        .trim();
      if (loose && /^[0-9a-f]{40,64}$/u.test(loose)) return loose;
      const packed = readBoundedFile(NodePath.join(refBase, "packed-refs"), 8 * 1024 * 1024, {
        singleLink: true,
      });
      for (const line of packed?.toString("utf8").split("\n") ?? []) {
        const [oid, name] = line.trim().split(" ");
        if (name === ref && oid && /^[0-9a-f]{40,64}$/u.test(oid)) return oid;
      }
      return undefined;
    };

    /**
     * Resolves the caller chat's authoritative verification scope (Reviewer,
     * Merge Agent, or Deploy Agent). Nothing comes from the caller arguments.
     */
    const scopeFor = Effect.fn("VibeVerification.scopeFor")(function* (threadId: ThreadId) {
      if (isVibeReleaseThreadId(threadId)) {
        const item = yield* vibeStore.getItemByReleaseThread(threadId).pipe(
          Effect.mapError(() => fail("Could not read this chat's merge audit item.")),
          Effect.flatMap(Effect.fromOption),
          Effect.mapError(() => fail("This chat is not auditing a Vibe merge.")),
        );
        let mergeCommit: string | null = null;
        let mergeWorktreePath: string | null | undefined = item.worktreePath;
        if (item.mergeGroupId != null && typeof vibeStore.listMergeGroups === "function") {
          const groups = yield* vibeStore
            .listMergeGroups(item.projectId)
            .pipe(Effect.orElseSucceed(() => []));
          const group = groups.find((entry) => entry.groupId === item.mergeGroupId);
          if (group?.candidate) {
            mergeCommit = group.candidate.commit;
            mergeWorktreePath = group.candidate.checkout;
          }
        }
        if (!mergeCommit) {
          mergeCommit = checkoutHeadCommit(mergeWorktreePath, item.repositoryRoot) ?? null;
        }
        if (!mergeCommit && typeof vibeStore.latestReview === "function") {
          const latest = yield* vibeStore
            .latestReview(item.itemId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(latest)) {
            mergeCommit = latest.value.reviewedCommit;
          }
        }
        return {
          kind: "merge" as const,
          stage: "merge" as const,
          projectId: item.projectId,
          repositoryRoot: item.repositoryRoot,
          worktreePath: mergeWorktreePath,
          commit: mergeCommit,
          canRun: false as const,
          workerThreadId: item.workerThreadId,
          allowAdHoc: true,
        };
      }
      if (isVibeDeployThreadId(threadId)) {
        const release = yield* vibeStore.getReleaseByDeployThread(threadId).pipe(
          Effect.mapError(() => fail("Could not read this chat's deployment.")),
          Effect.flatMap(Effect.fromOption),
          Effect.mapError(() => fail("This chat is not running a Vibe deployment.")),
        );
        const deployCommit =
          release.deployedCommit ??
          release.landedCommits.at(-1) ??
          (release.workspaceRoot ? headCommit(release.workspaceRoot) : undefined) ??
          null;
        return {
          kind: "deploy" as const,
          stage: "deploy" as const,
          projectId: release.projectId,
          repositoryRoot: release.workspaceRoot,
          worktreePath: null,
          commit: deployCommit,
          canRun: release.deployStatus === "running",
          workerThreadId: null,
          allowAdHoc: false,
        };
      }
      const review = yield* vibeStore.getReviewByThread(threadId).pipe(
        Effect.mapError(() => fail("Could not read this chat's review.")),
        Effect.flatMap(Effect.fromOption),
        Effect.mapError(() => fail("This chat is not reviewing a Vibe item.")),
      );
      const item = yield* vibeStore.getItem(review.itemId).pipe(
        Effect.mapError(() => fail("Could not read the reviewed item.")),
        Effect.flatMap(Effect.fromOption),
        Effect.mapError(() => fail("The reviewed item no longer exists.")),
      );
      return {
        kind: "review" as const,
        stage: "review" as const,
        projectId: item.projectId,
        repositoryRoot: item.repositoryRoot,
        worktreePath: item.worktreePath,
        commit: review.reviewedCommit,
        canRun: isReviewOpenToReviewer(item, review),
        workerThreadId: item.workerThreadId,
        allowAdHoc: true,
        review,
        item,
      };
    });

    /**
     * `off` means no owner file or no entry for this repository: the runner is
     * not in use. `broken` means the owner turned it on but it cannot be
     * trusted right now, which must never quietly drop a required check.
     */
    type Setup =
      | { readonly reason: string; readonly broken: boolean }
      | { readonly project: VerificationProject; readonly store: ReceiptStore };
    const configured = (
      repositoryRoot: string | null | undefined,
      worktreePath?: string | null,
    ): Setup => {
      // Everything in a state folder inside the reviewed checkout could be the
      // repository's own files, including whether an owner file exists at all,
      // so that layout blocks approvals instead of guessing.
      for (const checkout of [repositoryRoot, worktreePath])
        if (checkout && NodeFS.existsSync(checkout) && stateOverlaps(stateDir, checkout))
          return {
            reason:
              "Solla's state folder is inside this repository or its checkout, so runner settings and receipts cannot be trusted. Move the state folder outside it.",
            broken: true,
          };
      const loaded = loadVerificationConfig(stateDir);
      if (loaded.status === "absent")
        return { reason: "The owner has not enabled the verification runner.", broken: false };
      if (loaded.status === "invalid")
        return {
          reason: `The owner's runner configuration is invalid: ${loaded.reason}.`,
          broken: true,
        };
      if (!store) return { reason: "The receipt store cannot be proven private.", broken: true };
      const receipts: ReceiptStore = store;
      const project = repositoryRoot ? projectFor(loaded.config, repositoryRoot) : undefined;
      // Git and Codex run on the host before any sandbox exists, and Windows
      // loads DLLs from beside a program: neither may live in a checkout.
      if (project && project !== "unresolved")
        for (const tool of [project.git.path, project.codex.path])
          for (const checkout of [repositoryRoot, worktreePath])
            if (
              checkout &&
              NodeFS.existsSync(checkout) &&
              NodeFS.existsSync(NodePath.dirname(tool)) &&
              insideCheckout(NodePath.dirname(tool), checkout)
            )
              return {
                reason:
                  "The pinned git or Codex is installed inside this repository or its checkout. Install it outside.",
                broken: true,
              };
      if (project === "unresolved")
        return {
          reason:
            "The owner configured this repository, but its path cannot be resolved right now.",
          broken: true,
        };
      return project
        ? { project, store: receipts }
        : { reason: "No runner commands are configured for this repository.", broken: false };
    };

    const hasFullAccessForItem = (item: { readonly workerThreadId?: ThreadId | null }) =>
      Effect.gen(function* () {
        if (Option.isNone(projections) || !item.workerThreadId) return true;
        const shell = yield* projections.value
          .getThreadShellById(item.workerThreadId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(shell)) return true;
        return shell.value.runtimeMode === "full-access";
      });

    const adHocHostReady = (
      repositoryRoot: string | null | undefined,
      worktreePath?: string | null,
    ) => {
      if (!store || !repositoryRoot) return null;
      const realRepo = realPathSafe(repositoryRoot);
      if (!realRepo) return null;
      const checkouts = [repositoryRoot, worktreePath];
      const loaded = loadVerificationConfig(stateDir);
      const configuredGit =
        loaded.status === "ok" ? loaded.config.projects.map((p) => p.git.path) : [];
      const gitPath = discoverHostGit(checkouts, configuredGit);
      if (!gitPath) return null;
      return { repositoryRoot: realRepo, gitPath, store };
    };

    const adHocGitSource = async (
      adHoc: { readonly repositoryRoot: string; readonly gitPath: string },
      signal?: AbortSignal,
    ): Promise<GitSource | undefined> => {
      const gitSha = await hashFile(adHoc.gitPath, MAX_HASHED_GIT_BYTES, signal).catch(
        () => undefined,
      );
      return gitSha
        ? { repositoryRoot: adHoc.repositoryRoot, git: { path: adHoc.gitPath, sha256: gitSha } }
        : undefined;
    };

    const fallbackDiffFromChangedPaths = async (
      source: GitSource,
      priorCommit: string,
      commit: string,
      store?: ObjectStore,
      signal?: AbortSignal,
    ): Promise<{
      readonly changedInputs: ReadonlyArray<ChangedInput>;
      readonly truncated: boolean;
    }> => {
      const changed = store
        ? await changedPathsIn(store, priorCommit, commit, MAX_CHANGED_PATHS, signal)
        : await changedPaths(source, priorCommit, commit, MAX_CHANGED_PATHS);
      if (!changed) return { changedInputs: [], truncated: true };
      return {
        changedInputs: changed.paths.map((path) => ({
          path,
          category: "production" as const,
          change: "modified" as const,
        })),
        truncated: changed.truncated,
      };
    };

    const list: VibeVerificationShape["list"] = (threadId) =>
      Effect.gen(function* () {
        const scope = yield* scopeFor(threadId);
        const setup = configured(scope.repositoryRoot, scope.worktreePath);
        const fullAccess = scope.allowAdHoc
          ? yield* hasFullAccessForItem({ workerThreadId: scope.workerThreadId })
          : false;
        const adHoc =
          !scope.allowAdHoc || (!("project" in setup) && setup.broken)
            ? null
            : fullAccess
              ? adHocHostReady(scope.repositoryRoot, scope.worktreePath)
              : null;
        const commit = scope.commit;
        const missingCommitReason =
          scope.kind === "deploy"
            ? "This deployment has no exact commit to verify."
            : scope.kind === "merge"
              ? "This merge audit has no exact commit to verify."
              : "This review has no exact commit to verify.";

        if (!("project" in setup)) {
          if (!adHoc) return { enabled: false, reason: setup.reason, commands: [] };
          const allReceipts = (yield* io(() => listReceipts(adHoc.store))).filter(
            (r) =>
              r.adHoc === true &&
              sameVerificationRepositoryRoot(r.repositoryRoot, adHoc.repositoryRoot) &&
              r.commit === commit,
          );
          const adHocReceipts: ReceiptSummary[] = [];
          const seenAdHoc = new Set<string>();
          for (const receipt of allReceipts) {
            seenAdHoc.add(receipt.receiptId);
            adHocReceipts.push(yield* io(() => summary(adHoc.store, receipt, undefined, true)));
          }
          if (commit) {
            const adHocSource = yield* Effect.promise(() => adHocGitSource(adHoc));
            const reader = adHocSource
              ? (yield* Effect.promise(() => openCommitStoreAndReader(adHocSource, commit)))?.reader
              : undefined;
            yield* closeWithScope(reader);
            if (reader) {
              const hashProgram = makeProgramHasher();
              const latestEntries = yield* io(() =>
                listLatestLedgerEntries(adHoc.store, adHoc.repositoryRoot),
              );
              for (const entry of latestEntries) {
                if (!entry.adHoc || !entry.adHocSpec) continue;
                const fp = yield* Effect.promise(() =>
                  computeAdHocSpecFingerprint(reader, entry, hashProgram),
                );
                if (!fp) continue;
                const matched = yield* io(() =>
                  lookupVerifiedLedgerMatch(adHoc.store, {
                    repositoryRoot: adHoc.repositoryRoot,
                    checkId: entry.checkId,
                    commandHash: entry.commandHash,
                    inputHash: fp.inputHash,
                  }),
                );
                if (matched && !seenAdHoc.has(matched.receipt.receiptId)) {
                  seenAdHoc.add(matched.receipt.receiptId);
                  adHocReceipts.push(
                    yield* io(() =>
                      summary(adHoc.store, matched.receipt, undefined, true, {
                        ...(matched.receipt.commit !== commit
                          ? { carriedForwardFromCommit: matched.receipt.commit }
                          : {}),
                        provesCommitOverride: true,
                      }),
                    ),
                  );
                }
              }
            }
          }
          return {
            enabled: true,
            adHocSupported: true,
            ...(commit ? { commit } : { reason: missingCommitReason }),
            hint: "Ad-hoc isolated worktree verification is active on this Full Access board (no vibe-verification.json needed). Call vibe_verification with action='run' and argv=[...] (e.g. ['flutter','test','<test>'], ['pytest','<test>'], ['python','-m','unittest','<test>'], ['pnpm','exec','vp','test','run','<test>'], or ['node','--test','<file>']) and criteria=['C1', …] naming the criteria the command proves, to run commands against a clean temporary checkout of this exact commit with your host toolchains and obtain a Solla-proven receipt. The receipt can be cited only for those criteria.",
            commands: [],
            adHocReceipts,
          };
        }

        const { project } = setup;
        // The tree comes from the verified commit object; runs never read a working tree.
        const opened = commit
          ? yield* Effect.promise(() => openCommitStoreAndReader(project, commit))
          : undefined;
        const reader = opened?.reader;
        yield* closeWithScope(reader);
        const objectStore = opened?.store;
        const enrichHunks = makeHunkEnricher(objectStore, commit ?? "");
        const tree = reader
          ? reader.identity.tree
          : commit
            ? yield* Effect.promise(() =>
                resolveCommit(project, commit).then(
                  (identity) => identity.tree,
                  () => undefined,
                ),
              )
            : undefined;
        const hashProgram = makeProgramHasher();
        const receipts = (yield* io(() => listReceipts(setup.store))).filter((receipt) =>
          sameVerificationRepositoryRoot(receipt.repositoryRoot, project.repositoryRoot),
        );
        const commands: VerificationCommandView[] = [];
        for (const command of project.commands) {
          const hash = commandHash(project, command);
          const mine = receipts.filter((r) => r.commandId === command.id && r.commandHash === hash);
          const current = commit ? mine.find((r) => r.commit === commit) : undefined;
          const currentProves =
            current !== undefined &&
            typeof commit === "string" &&
            commit.length > 0 &&
            (yield* io(() => receiptProves(setup.store, current, { commit, commandHash: hash })));
          const fingerprint =
            reader && !command.unsupported
              ? yield* Effect.promise(() =>
                  computeCommandFingerprint(reader, project, command, hashProgram),
                )
              : undefined;
          const carried =
            !currentProves && fingerprint && commit
              ? yield* io(() =>
                  lookupVerifiedLedgerMatch(setup.store, {
                    repositoryRoot: project.repositoryRoot,
                    checkId: command.id,
                    commandHash: hash,
                    inputHash: fingerprint.inputHash,
                  }),
                )
              : undefined;
          const priorLedger =
            !currentProves && !carried && fingerprint && commit
              ? yield* io(() =>
                  latestLedgerEntry(setup.store, {
                    repositoryRoot: project.repositoryRoot,
                    checkId: command.id,
                    ...(scope.stage === "deploy" ? { stage: "deploy" as const } : {}),
                  }),
                )
              : undefined;
          const priorDiffers =
            priorLedger !== undefined &&
            fingerprint !== undefined &&
            priorLedger.inputHash !== fingerprint.inputHash;
          let staleDiff:
            | {
                readonly changedInputs: ReadonlyArray<ChangedInput>;
                readonly truncated: boolean;
                readonly commandChanged: boolean;
              }
            | undefined;
          if (priorDiffers && commit) {
            const rawDiff = diffInputManifests(priorLedger, fingerprint);
            const nonCommandChanges = rawDiff.changedInputs.filter(
              (c) => c.path !== "<command>" && c.path !== "<tool>",
            );
            if (nonCommandChanges.length === 0 && rawDiff.truncated) {
              const fallbackDiff = yield* Effect.promise(() =>
                fallbackDiffFromChangedPaths(project, priorLedger.commit, commit, objectStore),
              );
              staleDiff = {
                changedInputs: [
                  ...fallbackDiff.changedInputs,
                  ...rawDiff.changedInputs.filter(
                    (c) => c.path === "<command>" || c.path === "<tool>",
                  ),
                ],
                truncated: fallbackDiff.truncated,
                commandChanged: rawDiff.commandChanged,
              };
            } else {
              staleDiff = rawDiff;
            }
            const enrichedChangedInputs = yield* Effect.promise(() =>
              enrichHunks(priorLedger.commit, staleDiff!.changedInputs),
            );
            staleDiff = { ...staleDiff, changedInputs: enrichedChangedInputs };
          }
          const lastPassed = yield* io(() =>
            findAsync(
              mine.filter((r) => r.commit !== commit),
              (r) => receiptProves(setup.store, r, { commit: r.commit, commandHash: hash }),
            ),
          );
          const changes =
            commit && lastPassed
              ? yield* io(() =>
                  objectStore
                    ? changedPathsIn(objectStore, lastPassed.commit, commit, MAX_CHANGED_PATHS)
                    : changedPaths(project, lastPassed.commit, commit, MAX_CHANGED_PATHS),
                )
              : undefined;
          const status: CommitCheckStatus =
            currentProves || carried !== undefined
              ? "valid"
              : priorDiffers || lastPassed !== undefined
                ? "stale"
                : "missing";
          const carriedFrom =
            carried && commit && carried.receipt.commit !== commit
              ? carried.receipt.commit
              : undefined;
          const viewReceipt =
            currentProves && current
              ? yield* io(() => summary(setup.store, current, project))
              : carried
                ? yield* io(() =>
                    summary(setup.store, carried.receipt, project, false, {
                      ...(carriedFrom ? { carriedForwardFromCommit: carriedFrom } : {}),
                      provesCommitOverride: true,
                    }),
                  )
                : current
                  ? yield* io(() => summary(setup.store, current, project))
                  : undefined;
          commands.push({
            id: command.id,
            scope: commandScope(command),
            costTier: commandCostTier(command),
            ...(command.entrypointRoots ? { entrypointRoots: command.entrypointRoots } : {}),
            required: command.required === true,
            ...(command.unsupported ? { unsupported: command.unsupported } : {}),
            snapshot: command.includeRoots
              ? { kind: "partial", roots: command.includeRoots }
              : { kind: "full", roots: [] },
            commandHash: hash,
            criteria: command.criteria ?? [],
            ...(commit ? { status } : {}),
            ...(fingerprint
              ? { inputHash: fingerprint.inputHash, inputScope: fingerprint.inputScope }
              : {}),
            ...(carriedFrom ? { carriedForwardFromCommit: carriedFrom } : {}),
            ...(staleDiff
              ? {
                  changedInputs: staleDiff.changedInputs,
                  changedInputsTruncated: staleDiff.truncated,
                  commandChanged: staleDiff.commandChanged,
                }
              : {}),
            ...(viewReceipt ? { receipt: viewReceipt } : {}),
            ...(lastPassed && changes
              ? {
                  changedSincePassed: {
                    commit: lastPassed.commit,
                    receiptId: lastPassed.receiptId,
                    ...changes,
                  },
                }
              : {}),
          });
        }
        const adHocReceipts: ReceiptSummary[] = [];
        const seenAdHoc = new Set<string>();
        if (adHoc && commit) {
          for (const r of receipts.filter(
            (entry) => entry.adHoc === true && entry.commit === commit,
          )) {
            seenAdHoc.add(r.receiptId);
            adHocReceipts.push(yield* io(() => summary(setup.store, r, undefined, true)));
          }
          if (reader) {
            const latestEntries = yield* io(() =>
              listLatestLedgerEntries(setup.store, project.repositoryRoot),
            );
            for (const entry of latestEntries) {
              if (!entry.adHoc || !entry.adHocSpec) continue;
              const fp = yield* Effect.promise(() =>
                computeAdHocSpecFingerprint(reader, entry, hashProgram),
              );
              if (!fp) continue;
              const matched = yield* io(() =>
                lookupVerifiedLedgerMatch(setup.store, {
                  repositoryRoot: project.repositoryRoot,
                  checkId: entry.checkId,
                  commandHash: entry.commandHash,
                  inputHash: fp.inputHash,
                }),
              );
              if (matched && !seenAdHoc.has(matched.receipt.receiptId)) {
                seenAdHoc.add(matched.receipt.receiptId);
                adHocReceipts.push(
                  yield* io(() =>
                    summary(setup.store, matched.receipt, undefined, true, {
                      ...(matched.receipt.commit !== commit
                        ? { carriedForwardFromCommit: matched.receipt.commit }
                        : {}),
                      provesCommitOverride: true,
                    }),
                  ),
                );
              }
            }
          }
        }
        return {
          enabled: true,
          hint: `Cite a receipt only for a criterion its command lists in criteria (ad-hoc runs: the criteria given with argv). A command with no criteria proves none until the owner binds it in vibe-verification.json${adHoc ? "; use an ad-hoc run with criteria instead" : ""}.`,
          ...(adHoc ? { adHocSupported: true } : {}),
          ...(commit ? { commit } : { reason: missingCommitReason }),
          ...(tree ? { tree } : {}),
          commands,
          ...(adHocReceipts.length > 0 ? { adHocReceipts } : {}),
        };
      }).pipe(Effect.scoped);

    const get: VibeVerificationShape["get"] = (threadId, receiptId, waitSeconds) =>
      Effect.gen(function* () {
        const scope = yield* scopeFor(threadId);
        const setup = configured(scope.repositoryRoot, scope.worktreePath);
        const receiptStore = "project" in setup ? setup.store : !setup.broken ? store : undefined;
        if (!receiptStore) {
          return yield* fail(
            "project" in setup ? "The receipt store is unavailable." : setup.reason,
          );
        }
        const found = yield* io(() => readReceipt(receiptStore, receiptId));
        const realRepo = scope.repositoryRoot ? realPathSafe(scope.repositoryRoot) : undefined;
        const allowedRoots = [
          "project" in setup ? setup.project.repositoryRoot : undefined,
          realRepo,
          scope.repositoryRoot ?? undefined,
        ].filter((v): v is string => Boolean(v));
        if (
          !found ||
          !allowedRoots.some((root) => sameVerificationRepositoryRoot(found.repositoryRoot, root))
        )
          return yield* fail("No such receipt for this repository.");
        let receipt = found;
        if (found.status === "running") {
          yield* waitForSettled(receiptId, verificationWaitSeconds(waitSeconds));
          receipt = (yield* io(() => readReceipt(receiptStore, receiptId))) ?? found;
        }
        return yield* io(async () => {
          const targetCommit = scope.commit;
          let provesCommit =
            "project" in setup && !receipt.adHoc
              ? await provesOwnCommit(receiptStore, receipt, setup.project)
              : receipt.adHoc === true &&
                (await receiptProves(receiptStore, receipt, {
                  commit: receipt.commit,
                  commandHash: receipt.commandHash,
                }));
          // When viewing a receipt from an earlier commit during review, merge, or
          // deploy of a newer commit, prove it only if its content-hashed inputs match.
          if (targetCommit && receipt.commit !== targetCommit) {
            provesCommit = false;
            if (receipt.inputHash) {
              const hashProgram = makeProgramHasher();
              if ("project" in setup && !receipt.adHoc) {
                const command = setup.project.commands.find((c) => c.id === receipt.commandId);
                if (command) {
                  const fp = await fingerprintOnce(setup.project, targetCommit, (reader) =>
                    computeCommandFingerprint(reader, setup.project, command, hashProgram),
                  );
                  if (fp) {
                    provesCommit = await receiptProvesInputHash(receiptStore, receipt, {
                      commandHash: commandHash(setup.project, command),
                      inputHash: fp.inputHash,
                    });
                  }
                }
              } else if (receipt.adHoc) {
                const entry = await lookupLedgerEntry(receiptStore, {
                  repositoryRoot: receipt.repositoryRoot,
                  checkId: receipt.commandId,
                  inputHash: receipt.inputHash,
                });
                const adHoc = adHocHostReady(scope.repositoryRoot, scope.worktreePath);
                const gitSource =
                  "project" in setup
                    ? setup.project
                    : adHoc
                      ? await adHocGitSource(adHoc)
                      : undefined;
                if (entry?.adHocSpec && gitSource) {
                  const fp = await fingerprintOnce(gitSource, targetCommit, (reader) =>
                    computeAdHocSpecFingerprint(reader, entry, hashProgram),
                  );
                  if (fp) {
                    provesCommit = await receiptProvesInputHash(receiptStore, receipt, {
                      commandHash: receipt.commandHash,
                      inputHash: fp.inputHash,
                    });
                  }
                }
              }
            }
          }
          return {
            receipt,
            provesCommit,
            artifacts: await Promise.all(
              receipt.artifacts.map(async (artifact) => {
                const data = await readArtifact(
                  receiptStore,
                  receipt,
                  artifact.name,
                  MAX_ARTIFACT_TEXT,
                );
                return data
                  ? { name: artifact.name, text: data.toString("utf8") }
                  : { name: artifact.name };
              }),
            ),
          };
        });
      });

    const run: VibeVerificationShape["run"] = (threadId, commandId, requestedWait) =>
      Effect.gen(function* () {
        const waitSeconds = verificationWaitSeconds(requestedWait);
        const scope = yield* scopeFor(threadId);
        if (scope.kind === "merge") {
          return yield* fail("Merge Agent chats have read-only access to the verification runner.");
        }
        if (!scope.canRun) {
          return yield* fail(
            scope.kind === "deploy"
              ? "Only an actively running deployment can start a verification run."
              : "Only the open review can start a run.",
          );
        }
        const commit = scope.commit;
        if (!commit) {
          return yield* fail(
            scope.kind === "deploy"
              ? "This deployment has no exact commit to verify."
              : "This review has no exact commit to verify.",
          );
        }
        const setup = configured(scope.repositoryRoot, scope.worktreePath);
        if (!("project" in setup)) return yield* fail(setup.reason);
        const { project } = setup;
        const command = project.commands.find((entry) => entry.id === commandId);
        if (!command) return yield* fail("No such command for this repository.");
        const hash = commandHash(project, command);
        const key = receiptKey(project, command, commit);
        // Checking and taking the reservation happen with no yield between
        // them, so two requests can never both start this command.
        const reserved = inFlight.get(key);
        if (reserved) {
          yield* waitForSettled(reserved.receiptId, waitSeconds);
          const current = yield* io(() => readReceipt(setup.store, reserved.receiptId));
          if (!current) return yield* fail("A run of this command is starting; try again shortly.");
          return { receipt: yield* io(() => summary(setup.store, current, project)), reused: true };
        }
        // Reservations count, so concurrent requests cannot overfill the queue.
        if (inFlight.size >= MAX_QUEUED_RUNS)
          return yield* fail("The runner already has a full queue; try again when a run finishes.");
        const receiptId = newReceiptId();
        reserve(key, receiptId);
        let accepted = false;
        return yield* Effect.gen(function* () {
          // A passed receipt for the same commit and definition is reused once its artifacts recheck.
          const existing = yield* io(async () =>
            findAsync(
              (await listReceipts(setup.store)).filter((receipt) => receipt.key === key),
              (receipt) => receiptProves(setup.store, receipt, { commit, commandHash: hash }),
            ),
          );
          if (existing) {
            if (scope.stage === "deploy" && existing.inputHash && existing.inputScope) {
              const fp = yield* Effect.promise(() =>
                fingerprintOnce(project, commit, (reader) =>
                  computeCommandFingerprint(reader, project, command, makeProgramHasher()),
                ),
              );
              if (fp && fp.inputHash === existing.inputHash) {
                const toolSha256 = fp.toolSha256 ?? existing.tool?.sha256;
                yield* io(() =>
                  recordLedgerEntry(setup.store, {
                    version: 1,
                    repositoryRoot: existing.repositoryRoot,
                    checkId: existing.commandId,
                    inputHash: existing.inputHash!,
                    inputScope: existing.inputScope!,
                    commandHash: existing.commandHash,
                    ...(toolSha256 ? { toolSha256 } : {}),
                    receiptId: existing.receiptId,
                    commit: existing.commit,
                    tree: existing.tree ?? fp.tree,
                    criteria: [...(command.criteria ?? [])],
                    stage: "deploy",
                    verifiedAt: existing.finishedAt ?? existing.startedAt,
                    ...(fp.inputManifestTruncated ? { inputManifestTruncated: true } : {}),
                    inputBlobs: [...fp.inputBlobs],
                  }),
                ).pipe(Effect.ignore);
              }
            }
            return {
              receipt: yield* io(() => summary(setup.store, existing, project)),
              reused: true,
            };
          }
          // Content-hashed carry-forward from the durable ledger when inputs are unchanged.
          const fingerprint = yield* Effect.promise(() =>
            fingerprintOnce(project, commit, (reader) =>
              computeCommandFingerprint(reader, project, command, makeProgramHasher()),
            ),
          );
          if (fingerprint) {
            const carried = yield* io(() =>
              lookupVerifiedLedgerMatch(setup.store, {
                repositoryRoot: project.repositoryRoot,
                checkId: command.id,
                commandHash: hash,
                inputHash: fingerprint.inputHash,
              }),
            );
            if (carried) {
              if (scope.stage === "deploy" && carried.entry.stage !== "deploy") {
                yield* io(() =>
                  recordLedgerEntry(setup.store, {
                    ...carried.entry,
                    stage: "deploy",
                  }),
                ).pipe(Effect.ignore);
              }
              const fromCommit =
                carried.receipt.commit !== commit ? carried.receipt.commit : undefined;
              return {
                receipt: yield* io(() =>
                  summary(setup.store, carried.receipt, project, false, {
                    ...(fromCommit ? { carriedForwardFromCommit: fromCommit } : {}),
                    provesCommitOverride: true,
                  }),
                ),
                reused: true,
              };
            }
          }
          const place = yield* placeRunsFor(scope.projectId, project.repositoryRoot);
          const request: AdHocRequest = {
            store: setup.store,
            runsDirectory: place.runsDirectory,
            reserveBytes: place.reserveBytes,
            stateDir,
            ...(baseDir ? { baseDir } : {}),
            project,
            command,
            commit,
            key,
            receiptId,
            ...(fingerprint
              ? { inputHash: fingerprint.inputHash, inputScope: fingerprint.inputScope }
              : {}),
            now,
            onLowDisk,
          };
          const first = startingReceipt(request);
          yield* Effect.try({
            try: () => saveReceipt(setup.store, first),
            catch: () => fail("The runner's receipts could not be read or written."),
          });
          enqueue(
            request,
            undefined,
            fingerprint ? { fingerprint, stage: scope.stage } : undefined,
          );
          accepted = true;
          yield* waitForSettled(receiptId, waitSeconds);
          const latest = (yield* io(() => readReceipt(setup.store, receiptId))) ?? first;
          return {
            receipt: yield* io(() => summary(setup.store, latest, project)),
            reused: false,
          };
        }).pipe(
          // A request that ends without queueing a run gives the command back.
          Effect.ensuring(Effect.sync(() => accepted || release(key, receiptId))),
        );
      });

    /**
     * Starts a run in its own checkout of `commit`, or finds the run or receipt
     * that already answers it. `receipt` is set only for a finished one.
     */
    const launch = Effect.fn("VibeVerification.launch")(function* (input: {
      readonly item: {
        readonly projectId: ProjectId;
        readonly worktreePath?: string | null | undefined;
      };
      readonly store: ReceiptStore;
      readonly project: VerificationProject;
      readonly command: VerificationCommand;
      readonly commit: string;
      /** Whether an earlier receipt of the same command and commit still counts. */
      readonly reusable: typeof conclusive;
      readonly options: Pick<
        AdHocRequest,
        "linkNodeModules" | "nodeModulesFrom" | "handIn" | "cwdRelative" | "extraPath"
      >;
      readonly admit?: Effect.Effect<RunAdmission>;
      readonly adHocSpec?: LedgerAdHocSpec;
    }): Effect.fn.Return<
      {
        readonly receiptId: string;
        readonly reused: boolean;
        readonly receipt?: VerificationReceipt;
        readonly carriedForwardFromCommit?: string;
      },
      VibeVerificationError
    > {
      const { item, project, command, commit } = input;
      const key = receiptKey(project, command, commit);
      const hash = commandHash(project, command);
      const reserved = inFlight.get(key);
      if (reserved) return { receiptId: reserved.receiptId, reused: true };
      if (inFlight.size >= MAX_QUEUED_RUNS)
        return yield* fail("The runner already has a full queue; try again when a run finishes.");
      const receiptId = newReceiptId();
      reserve(key, receiptId);
      let accepted = false;
      return yield* Effect.gen(function* () {
        const existing = yield* io(async () =>
          findAsync(
            (await listReceipts(input.store)).filter(
              (receipt) => receipt.adHoc === true && receipt.key === key,
            ),
            (receipt) => input.reusable(input.store, receipt, { commit, commandHash: hash }),
          ),
        );
        if (existing) return { receiptId: existing.receiptId, reused: true, receipt: existing };
        const fingerprint = !input.options.handIn
          ? yield* Effect.promise(() =>
              fingerprintOnce(project, commit, (reader) =>
                computeCommandFingerprint(
                  reader,
                  project,
                  command,
                  makeProgramHasher(),
                  input.options.cwdRelative,
                ),
              ),
            )
          : undefined;
        if (fingerprint) {
          const carried = yield* io(() =>
            lookupVerifiedLedgerMatch(input.store, {
              repositoryRoot: project.repositoryRoot,
              checkId: command.id,
              commandHash: hash,
              inputHash: fingerprint.inputHash,
            }),
          );
          if (carried) {
            return {
              receiptId: carried.receipt.receiptId,
              reused: true,
              receipt: carried.receipt,
              ...(carried.receipt.commit !== commit
                ? { carriedForwardFromCommit: carried.receipt.commit }
                : {}),
            };
          }
        }
        const place = yield* placeRunsFor(item.projectId, project.repositoryRoot);
        const request: AdHocRequest = {
          store: input.store,
          runsDirectory: place.runsDirectory,
          reserveBytes: place.reserveBytes,
          checkRoom: checkRoomFor(project.repositoryRoot, commit, place.strict),
          stateDir,
          ...(baseDir ? { baseDir } : {}),
          project,
          command,
          commit,
          key,
          receiptId,
          ...(fingerprint
            ? { inputHash: fingerprint.inputHash, inputScope: fingerprint.inputScope }
            : {}),
          now,
          adHoc: true,
          executionMode: "host-worktree",
          ...(item.worktreePath ? { builderWorktreePath: item.worktreePath } : {}),
          ...input.options,
          onLowDisk,
        };
        yield* Effect.try({
          try: () => saveReceipt(input.store, startingReceipt(request)),
          catch: () => fail("The runner's receipts could not be read or written."),
        });
        enqueue(
          request,
          input.admit,
          fingerprint
            ? {
                fingerprint,
                stage: "adhoc",
                ...(input.adHocSpec ? { adHocSpec: input.adHocSpec } : {}),
              }
            : undefined,
        );
        accepted = true;
        return { receiptId, reused: false };
      }).pipe(
        // A request that ends without queueing a run gives the command back.
        Effect.ensuring(Effect.sync(() => accepted || release(key, receiptId))),
      );
    });

    const runAdHoc: VibeVerificationShape["runAdHoc"] = (threadId, input) =>
      Effect.gen(function* () {
        const scope = yield* scopeFor(threadId);
        if (scope.kind !== "review") {
          return yield* fail("Only a Vibe reviewer can start an ad-hoc verification run.");
        }
        const { review, item } = scope;
        if (!scope.canRun) return yield* fail("Only the open review can start a run.");
        const commit = review.reviewedCommit;
        if (!commit) return yield* fail("This review has no exact commit to verify.");
        const setup = configured(item.repositoryRoot, item.worktreePath);
        if (!("project" in setup) && setup.broken) return yield* fail(setup.reason);
        if (!(yield* hasFullAccessForItem(item))) {
          return yield* fail(
            "Ad-hoc verification runs require Full access on this Vibe board or a configured command in vibe-verification.json.",
          );
        }
        const host = adHocHostReady(item.repositoryRoot, item.worktreePath);
        if (!host) {
          return yield* fail(
            "Ad-hoc verification requires Git installed outside the repository and a private receipt store.",
          );
        }
        // The run is bound to these criteria for good: they are part of its identity,
        // so a receipt started for C1 is never reused for C2.
        const criteria = yield* checkedCriteria(input.criteria);
        if (input.cwd !== undefined) {
          const cwdProblem = repoPathProblem(input.cwd);
          if (cwdProblem) return yield* fail(`Invalid cwd: ${cwdProblem}.`);
        }
        if (input.includeRoots !== undefined) {
          if (input.includeRoots.length === 0 || input.includeRoots.length > 64) {
            return yield* fail("includeRoots must contain between 1 and 64 repository paths.");
          }
          for (const rootPath of input.includeRoots) {
            const rootProblem = repoPathProblem(rootPath);
            if (rootProblem)
              return yield* fail(`Invalid includeRoots entry '${rootPath}': ${rootProblem}.`);
          }
        }
        if (input.watchPaths !== undefined) {
          if (input.watchPaths.length === 0 || input.watchPaths.length > 64) {
            return yield* fail("watchPaths must contain between 1 and 64 repository paths.");
          }
          if (new Set(input.watchPaths).size !== input.watchPaths.length) {
            return yield* fail("watchPaths must contain unique repository paths.");
          }
          for (const watchPath of input.watchPaths) {
            const watchProblem = repoPathProblem(watchPath);
            if (watchProblem)
              return yield* fail(`Invalid watchPaths entry '${watchPath}': ${watchProblem}.`);
          }
        }
        const resolved = resolveAdHocInvocation({
          rawArgv: input.argv,
          repositoryRoot: host.repositoryRoot,
          checkouts: [item.repositoryRoot, item.worktreePath],
        });
        if (!resolved.ok) return yield* fail(resolved.reason);

        const gitSha = yield* io(() => hashFile(host.gitPath, 2 * 1024 * 1024 * 1024));
        if (!gitSha) {
          return yield* fail("Could not verify host Git binary.");
        }
        const timeoutSeconds = Math.min(1800, Math.max(5, Math.floor(input.timeoutSeconds ?? 300)));
        const waitSeconds = verificationWaitSeconds(
          input.waitSeconds,
          VERIFICATION_DEFAULT_WAIT_SECONDS,
        );
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        const commandId = `adhoc-${sha256Hex(JSON.stringify([resolved.argv, input.cwd ?? "", input.includeRoots ?? [], criteria, ...(input.watchPaths ? [input.watchPaths] : [])])).slice(0, 16)}`;
        const command: VerificationCommand = {
          id: commandId,
          argv: [...resolved.argv],
          criteria,
          ...(input.includeRoots ? { includeRoots: [...input.includeRoots] } : {}),
          ...(input.watchPaths ? { watchPaths: [...input.watchPaths] } : {}),
          timeoutSeconds,
          resultFiles: [],
          captureStdout: true,
        };
        const project: VerificationProject = {
          repositoryRoot: host.repositoryRoot,
          codex: { path: "host-worktree", sha256: "0".repeat(64) },
          git: { path: host.gitPath, sha256: gitSha },
          ...(resolved.readRoots.length > 0 ? { readRoots: [...resolved.readRoots] } : {}),
          ...(resolved.extraEnv ? { env: resolved.extraEnv } : {}),
          commands: [command],
        };
        const launched = yield* launch({
          item,
          store: host.store,
          project,
          command,
          commit,
          reusable: receiptProves,
          adHocSpec: {
            argv: [...command.argv],
            ...(input.cwd ? { cwdRelative: input.cwd } : {}),
            ...(input.includeRoots ? { includeRoots: [...input.includeRoots] } : {}),
            ...(input.watchPaths ? { watchPaths: [...input.watchPaths] } : {}),
            ...(resolved.extraEnv ? { env: resolved.extraEnv } : {}),
          },
          options: {
            linkNodeModules: resolved.linkNodeModules,
            ...(input.cwd ? { cwdRelative: input.cwd } : {}),
            ...(resolved.extraPath.length > 0 ? { extraPath: resolved.extraPath } : {}),
          },
        });
        if (!launched.receipt) yield* waitForSettled(launched.receiptId, waitSeconds);
        const latest =
          launched.receipt ?? (yield* io(() => readReceipt(host.store, launched.receiptId)));
        if (!latest)
          return yield* fail(
            launched.reused
              ? "A run of this command is starting; try again shortly."
              : "The verification receipt could not be read.",
          );
        return {
          receipt: yield* io(() =>
            summary(
              host.store,
              latest,
              undefined,
              true,
              launched.carriedForwardFromCommit
                ? {
                    carriedForwardFromCommit: launched.carriedForwardFromCommit,
                    provesCommitOverride: true,
                  }
                : undefined,
            ),
          ),
          reused: launched.reused,
        };
      });

    const runHandIn = Effect.fn("VibeVerification.runHandIn")(function* (
      item: HandInItem,
      input: HandInRunInput,
    ) {
      const setup = configured(item.repositoryRoot, item.worktreePath);
      if (!("project" in setup) && setup.broken) return yield* fail(setup.reason);
      if (!(yield* hasFullAccessForItem(item)))
        return yield* fail("this board does not run in Full access");
      const host = adHocHostReady(item.repositoryRoot, item.worktreePath);
      if (!host)
        return yield* fail(
          "it needs Git installed outside the repository and a private receipt store",
        );
      const resolved = resolveAdHocInvocation({
        rawArgv: input.argv,
        repositoryRoot: host.repositoryRoot,
        checkouts: [item.repositoryRoot, item.worktreePath],
      });
      if (!resolved.ok) return yield* fail(resolved.reason);
      const gitSha = yield* io(() => hashFile(host.gitPath, 2 * 1024 * 1024 * 1024));
      if (!gitSha) return yield* fail("the host's Git could not be verified");
      const command: VerificationCommand = {
        // The dependencies are part of what was checked, so they are part of its identity.
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        id: `typecheck-${sha256Hex(JSON.stringify([resolved.argv, input.dependencies])).slice(0, 16)}`,
        argv: [...resolved.argv],
        timeoutSeconds: HAND_IN_TIMEOUT_SECONDS,
        resultFiles: [],
        captureStdout: true,
      };
      const project: VerificationProject = {
        repositoryRoot: host.repositoryRoot,
        codex: { path: "host-worktree", sha256: "0".repeat(64) },
        git: { path: host.gitPath, sha256: gitSha },
        ...(resolved.readRoots.length > 0 ? { readRoots: [...resolved.readRoots] } : {}),
        env: HAND_IN_ENV,
        commands: [command],
      };
      const launched = yield* launch({
        item,
        store: host.store,
        project,
        command,
        commit: input.commit,
        reusable: conclusive,
        options: {
          linkNodeModules: true,
          nodeModulesFrom: input.nodeModulesFrom,
          handIn: true,
          ...(resolved.extraPath.length > 0 ? { extraPath: resolved.extraPath } : {}),
        },
        admit: admitHandIn(item, input.wanted),
      });
      if (!launched.receipt)
        yield* waitForSettled(launched.receiptId, Duration.toSeconds(HAND_IN_CHECK_LIMIT));
      const receipt =
        launched.receipt ?? (yield* io(() => readReceipt(host.store, launched.receiptId)));
      if (!receipt) return yield* fail("its receipt could not be read");
      const usable = yield* io(() =>
        conclusive(host.store, receipt, {
          commit: input.commit,
          commandHash: commandHash(project, command),
        }),
      );
      const output =
        usable && receipt.status === "failed"
          ? yield* io(() => readArtifact(host.store, receipt, "stdout.txt", HAND_IN_OUTPUT_BYTES))
          : undefined;
      if (receipt.status === "passed" && !usable)
        return yield* fail("its receipt could not be verified");
      return { receipt, output: output?.toString("utf8") ?? null };
    });

    const memoryShort = makeHostMemoryShort(yield* HostMemoryProbe);
    /** Asked when the check's turn comes, so nothing is held while it is only queued. */
    const admitHandIn = (item: HandInItem, wanted: () => boolean): Effect.Effect<RunAdmission> =>
      Effect.gen(function* () {
        if (!wanted()) return { ok: false, reason: "nothing waits for this check any more" };
        if (yield* memoryShort.any)
          return { ok: false, reason: "this computer is low on memory right now" };
        return options.reserveMemory && item.workerThreadId !== null
          ? yield* options.reserveMemory(item.workerThreadId)
          : { ok: true, release: Effect.void };
      });

    const handIn = makeHandInTypecheck({ git, scope: yield* Effect.scope, run: runHandIn });

    const citeHandIn: VibeVerificationShape["citeHandIn"] = (threadId, receiptId, requested) =>
      Effect.gen(function* () {
        const scope = yield* scopeFor(threadId);
        if (scope.kind !== "review") {
          return yield* fail("Only a Vibe reviewer can cite the hand-in typecheck.");
        }
        const { review, item } = scope;
        if (!scope.canRun) return yield* fail("Only the open review can cite this check.");
        const criteria = yield* checkedCriteria(requested);
        const setup = configured(item.repositoryRoot, item.worktreePath);
        if (!("project" in setup) && setup.broken) return yield* fail(setup.reason);
        const root = item.repositoryRoot;
        const receipts = store;
        if (!receipts || !root) return yield* fail("The receipt store is unavailable.");
        const source = yield* io(() => readReceipt(receipts, receiptId));
        if (!source || !sameVerificationRepositoryRoot(source.repositoryRoot, root))
          return yield* fail("No such receipt for this repository.");
        if (!source.handIn)
          return yield* fail(
            "Only Solla's typecheck at hand-in can be bound to criteria afterwards. Every other receipt keeps the criteria it was started with.",
          );
        const expected = { commit: review.reviewedCommit ?? "", commandHash: source.commandHash };
        if (!(yield* io(() => receiptProves(receipts, source, expected))))
          return yield* fail("This receipt did not pass at the commit under review.");
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        const key = sha256Hex(JSON.stringify([source.key, criteria]));
        const cited = yield* io(async () => {
          const existing = await findAsync(
            (await listReceipts(receipts, { commit: source.commit, known: receiptCommits })).filter(
              (receipt) => receipt.key === key,
            ),
            (receipt) => receiptProves(receipts, receipt, expected),
          );
          if (existing) return existing;
          const { handIn: _own, ...result } = source;
          const receiptId = newReceiptId();
          const copy: VerificationReceipt = {
            ...result,
            receiptId,
            key,
            criteria,
            artifacts: [],
          };
          // Unfinished until its files are copied, so a stop in between never leaves proof behind.
          saveReceipt(receipts, { ...copy, status: "running" });
          try {
            const artifacts: ReceiptArtifact[] = [];
            for (const { name, bytes } of source.artifacts) {
              const data = await readArtifact(receipts, source, name, bytes);
              if (!data) throw new Error("a result file changed");
              artifacts.push(storeArtifact(receipts, receiptId, name, data));
            }
            const finished = { ...copy, artifacts };
            saveReceipt(receipts, finished);
            return finished;
          } catch (error) {
            saveReceipt(receipts, {
              ...copy,
              status: "failed",
              reason: "its result files could not be copied",
            });
            throw error;
          }
        });
        return yield* io(() => summary(receipts, cited, undefined, true));
      });

    const evaluateCommitChecks: VibeVerificationShape["evaluateCommitChecks"] = Effect.fn(
      "VibeVerification.evaluateCommitChecks",
    )(function* (input: EvaluateCommitChecksInput) {
      const stage: LedgerStage = input.stage ?? "review";
      const commit = input.commit ?? "";
      if (!commit) {
        return {
          enabled: false,
          reason: "No exact commit to evaluate.",
          commit: "",
          stage,
          checks: [],
        } satisfies CommitChecksReport;
      }
      const setup = configured(input.repositoryRoot, input.worktreePath);
      if (!("project" in setup) && setup.broken) {
        return {
          enabled: false,
          reason: setup.reason,
          commit,
          stage,
          checks: [],
        } satisfies CommitChecksReport;
      }
      const adHoc = adHocHostReady(input.repositoryRoot, input.worktreePath);
      if (!("project" in setup) && !adHoc) {
        return {
          enabled: false,
          reason: setup.reason,
          commit,
          stage,
          checks: [],
        } satisfies CommitChecksReport;
      }

      const receiptStore = "project" in setup ? setup.store : adHoc!.store;
      const repoRoot = "project" in setup ? setup.project.repositoryRoot : adHoc!.repositoryRoot;
      const gitSource =
        "project" in setup
          ? setup.project
          : yield* Effect.promise((signal) => adHocGitSource(adHoc!, signal));
      const opened = gitSource
        ? yield* Effect.promise((signal) => openCommitStoreAndReader(gitSource, commit, signal))
        : undefined;
      const reader = opened?.reader;
      yield* closeWithScope(reader);
      const objectStore = opened?.store;
      const enrichHunks = makeHunkEnricher(objectStore, commit);
      const hashProgram = makeProgramHasher();
      const checks: EvaluatedCommitCheck[] = [];
      const exactReceipts = (yield* io(() =>
        listReceipts(receiptStore, { commit, known: receiptCommits }),
      )).filter((receipt) => sameVerificationRepositoryRoot(receipt.repositoryRoot, repoRoot));

      if ("project" in setup) {
        const { project } = setup;
        for (const command of project.commands) {
          const hash = commandHash(project, command);
          const scope = commandScope(command);
          const costTier = commandCostTier(command);
          const entrypointMeta = command.entrypointRoots
            ? { entrypointRoots: command.entrypointRoots }
            : {};
          if (command.unsupported) {
            checks.push({
              checkId: command.id,
              scope,
              costTier,
              ...entrypointMeta,
              adHoc: false,
              required: command.required === true,
              criteria: command.criteria ?? [],
              status: "missing",
              unsupported: command.unsupported,
            });
            continue;
          }
          const fingerprint = reader
            ? yield* Effect.promise((signal) =>
                computeCommandFingerprint(reader, project, command, hashProgram, undefined, signal),
              )
            : undefined;
          const exactPassed = yield* io(() =>
            findAsync(
              exactReceipts.filter((r) => !r.adHoc && r.commandId === command.id),
              (r) => receiptProves(receiptStore, r, { commit, commandHash: hash }),
            ),
          );
          const carried =
            !exactPassed && fingerprint
              ? yield* io(() =>
                  lookupVerifiedLedgerMatch(receiptStore, {
                    repositoryRoot: repoRoot,
                    checkId: command.id,
                    commandHash: hash,
                    inputHash: fingerprint.inputHash,
                  }),
                )
              : undefined;
          const matchedReceipt = exactPassed ?? carried?.receipt;
          if (matchedReceipt) {
            const fromCommit = matchedReceipt.commit !== commit ? matchedReceipt.commit : undefined;
            checks.push({
              checkId: command.id,
              scope,
              costTier,
              ...entrypointMeta,
              adHoc: false,
              required: command.required === true,
              criteria: command.criteria ?? [],
              status: "valid",
              ...(fingerprint
                ? {
                    inputHash: fingerprint.inputHash,
                    inputScope: fingerprint.inputScope,
                    ...(fingerprint.fallbackReason
                      ? { fallbackReason: fingerprint.fallbackReason }
                      : {}),
                  }
                : {}),
              receiptId: matchedReceipt.receiptId,
              verifiedCommit: matchedReceipt.commit,
              ...(fromCommit ? { carriedForwardFromCommit: fromCommit } : {}),
              verifiedAt: matchedReceipt.finishedAt ?? matchedReceipt.startedAt,
            });
            continue;
          }
          const prior = yield* io(() =>
            latestLedgerEntry(receiptStore, {
              repositoryRoot: repoRoot,
              checkId: command.id,
              ...(stage === "deploy" ? { stage: "deploy" as const } : {}),
            }),
          );
          if (prior && fingerprint && prior.inputHash !== fingerprint.inputHash) {
            const rawDiff = diffInputManifests(prior, fingerprint);
            const nonCommandChanges = rawDiff.changedInputs.filter(
              (c) => c.path !== "<command>" && c.path !== "<tool>",
            );
            const finalDiff =
              nonCommandChanges.length === 0 && rawDiff.truncated && gitSource
                ? yield* Effect.promise((signal) =>
                    fallbackDiffFromChangedPaths(
                      gitSource,
                      prior.commit,
                      commit,
                      objectStore,
                      signal,
                    ).then((fb) => ({
                      changedInputs: [
                        ...fb.changedInputs,
                        ...rawDiff.changedInputs.filter(
                          (c) => c.path === "<command>" || c.path === "<tool>",
                        ),
                      ],
                      truncated: fb.truncated,
                      commandChanged: rawDiff.commandChanged,
                    })),
                  )
                : rawDiff;
            const enrichedChangedInputs = yield* Effect.promise((signal) =>
              enrichHunks(prior.commit, finalDiff.changedInputs, signal),
            );
            checks.push({
              checkId: command.id,
              scope,
              costTier,
              ...entrypointMeta,
              adHoc: false,
              required: command.required === true,
              criteria: command.criteria ?? [],
              status: "stale",
              inputHash: fingerprint.inputHash,
              inputScope: fingerprint.inputScope,
              ...(fingerprint.fallbackReason ? { fallbackReason: fingerprint.fallbackReason } : {}),
              receiptId: prior.receiptId,
              verifiedCommit: prior.commit,
              verifiedAt: prior.verifiedAt,
              changedInputs: enrichedChangedInputs,
              changedInputsTruncated: finalDiff.truncated,
              commandChanged: finalDiff.commandChanged,
            });
            continue;
          }
          checks.push({
            checkId: command.id,
            scope,
            costTier,
            ...entrypointMeta,
            adHoc: false,
            required: command.required === true,
            criteria: command.criteria ?? [],
            status: "missing",
            ...(fingerprint
              ? {
                  inputHash: fingerprint.inputHash,
                  inputScope: fingerprint.inputScope,
                  ...(fingerprint.fallbackReason
                    ? { fallbackReason: fingerprint.fallbackReason }
                    : {}),
                }
              : {}),
          });
        }
      }

      // Include recorded ad-hoc checks from the ledger (with diff attribution when stale).
      const latestEntries = yield* io(() => listLatestLedgerEntries(receiptStore, repoRoot));
      const seenAdHocCheckIds = new Set<string>();
      for (const entry of latestEntries) {
        if (!entry.adHoc || !entry.adHocSpec) continue;
        seenAdHocCheckIds.add(entry.checkId);
        const fingerprint = reader
          ? yield* Effect.promise((signal) =>
              computeAdHocSpecFingerprint(reader, entry, hashProgram, signal),
            )
          : undefined;
        const exactPassed = yield* io(() =>
          findAsync(
            exactReceipts.filter(
              (r) =>
                r.adHoc === true &&
                r.commandId === entry.checkId &&
                r.commandHash === entry.commandHash,
            ),
            (r) => receiptProves(receiptStore, r, { commit, commandHash: r.commandHash }),
          ),
        );
        const carried =
          !exactPassed && fingerprint
            ? yield* io(() =>
                lookupVerifiedLedgerMatch(receiptStore, {
                  repositoryRoot: repoRoot,
                  checkId: entry.checkId,
                  commandHash: entry.commandHash,
                  inputHash: fingerprint.inputHash,
                }),
              )
            : undefined;
        const matchedReceipt = exactPassed ?? carried?.receipt;
        if (matchedReceipt) {
          const fromCommit = matchedReceipt.commit !== commit ? matchedReceipt.commit : undefined;
          checks.push({
            checkId: entry.checkId,
            scope: "item",
            costTier: "fast",
            adHoc: true,
            required: false,
            criteria: matchedReceipt.criteria ?? entry.criteria,
            status: "valid",
            ...(fingerprint
              ? {
                  inputHash: fingerprint.inputHash,
                  inputScope: fingerprint.inputScope,
                  ...(fingerprint.fallbackReason
                    ? { fallbackReason: fingerprint.fallbackReason }
                    : {}),
                }
              : {}),
            receiptId: matchedReceipt.receiptId,
            verifiedCommit: matchedReceipt.commit,
            ...(fromCommit ? { carriedForwardFromCommit: fromCommit } : {}),
            verifiedAt: matchedReceipt.finishedAt ?? matchedReceipt.startedAt,
          });
        } else if (fingerprint && entry.inputHash !== fingerprint.inputHash) {
          const rawDiff = diffInputManifests(entry, fingerprint);
          const nonCommandChanges = rawDiff.changedInputs.filter(
            (c) => c.path !== "<command>" && c.path !== "<tool>",
          );
          const finalDiff =
            nonCommandChanges.length === 0 && rawDiff.truncated && gitSource
              ? yield* Effect.promise((signal) =>
                  fallbackDiffFromChangedPaths(
                    gitSource,
                    entry.commit,
                    commit,
                    objectStore,
                    signal,
                  ).then((fb) => ({
                    changedInputs: [
                      ...fb.changedInputs,
                      ...rawDiff.changedInputs.filter(
                        (c) => c.path === "<command>" || c.path === "<tool>",
                      ),
                    ],
                    truncated: fb.truncated,
                    commandChanged: rawDiff.commandChanged,
                  })),
                )
              : rawDiff;
          const enrichedChangedInputs = yield* Effect.promise((signal) =>
            enrichHunks(entry.commit, finalDiff.changedInputs, signal),
          );
          checks.push({
            checkId: entry.checkId,
            scope: "item",
            costTier: "fast",
            adHoc: true,
            required: false,
            criteria: entry.criteria,
            status: "stale",
            inputHash: fingerprint.inputHash,
            inputScope: fingerprint.inputScope,
            ...(fingerprint.fallbackReason ? { fallbackReason: fingerprint.fallbackReason } : {}),
            receiptId: entry.receiptId,
            verifiedCommit: entry.commit,
            verifiedAt: entry.verifiedAt,
            changedInputs: enrichedChangedInputs,
            changedInputsTruncated: finalDiff.truncated,
            commandChanged: finalDiff.commandChanged,
          });
        } else if (fingerprint) {
          checks.push({
            checkId: entry.checkId,
            scope: "item",
            costTier: "fast",
            adHoc: true,
            required: false,
            criteria: entry.criteria,
            status: "missing",
            inputHash: fingerprint.inputHash,
            inputScope: fingerprint.inputScope,
            ...(fingerprint.fallbackReason ? { fallbackReason: fingerprint.fallbackReason } : {}),
          });
        }
      }

      // Include any exact-commit passing ad-hoc receipts not yet represented in the ledger.
      for (const receipt of exactReceipts) {
        if (!receipt.adHoc || receipt.handIn || seenAdHocCheckIds.has(receipt.commandId)) continue;
        if (
          yield* io(() =>
            receiptProves(receiptStore, receipt, { commit, commandHash: receipt.commandHash }),
          )
        ) {
          seenAdHocCheckIds.add(receipt.commandId);
          checks.push({
            checkId: receipt.commandId,
            scope: "item",
            costTier: "fast",
            adHoc: true,
            required: false,
            criteria: receipt.criteria ?? [],
            status: "valid",
            ...(receipt.inputHash ? { inputHash: receipt.inputHash } : {}),
            ...(receipt.inputScope ? { inputScope: receipt.inputScope } : {}),
            receiptId: receipt.receiptId,
            verifiedCommit: receipt.commit,
            verifiedAt: receipt.finishedAt ?? receipt.startedAt,
          });
        }
      }

      return {
        enabled: true,
        commit,
        ...(reader ? { tree: reader.identity.tree } : {}),
        stage,
        checks,
      } satisfies CommitChecksReport;
    }, Effect.scoped);

    const gate: VibeVerificationShape["gate"] = (input) =>
      Effect.tryPromise({
        try: (signal) => evaluateGate(input, signal),
        catch: (error) =>
          isUnanswered(error)
            ? new RunnerGateUnanswered({ input })
            : new VibeVerificationError({
                detail: "The runner's receipts could not be read; approvals wait until they can",
              }),
      }).pipe(
        Effect.catchTag("VibeVerificationError", ({ detail }) =>
          Effect.succeed({
            provenReceipts: new Map<string, ProvenReceipt>(),
            blockers: [detail],
            available: false,
          }),
        ),
      );

    /** Passing ad-hoc receipts from other commits whose inputs are the same at this one. */
    const carriedAdHocReceipts = async (
      from: ReceiptStore,
      repositoryRoot: string,
      hashes: ReturnType<typeof openGateHashes>,
      signal: AbortSignal,
    ) => {
      const carried: VerificationReceipt[] = [];
      for (const entry of await listLatestLedgerEntries(from, repositoryRoot, signal)) {
        if (!entry.adHoc || !entry.adHocSpec) continue;
        const inputHash = await hashes.inputHash(adHocHashRequest(entry, entry.adHocSpec));
        if (!inputHash) continue;
        const { checkId, commandHash: hash } = entry;
        const match = await lookupVerifiedLedgerMatch(
          from,
          { repositoryRoot, checkId, commandHash: hash, inputHash },
          signal,
        );
        if (match) carried.push(match.receipt);
      }
      return carried;
    };

    /** Stops reading once `signal` aborts, so an abandoned gate leaves no scan behind. */
    const evaluateGate = async (
      { repositoryRoot, worktreePath, commit }: RunnerGateInput,
      signal: AbortSignal,
    ): Promise<RunnerGate> => {
      const setup = configured(repositoryRoot, worktreePath);
      if (!("project" in setup)) {
        if (setup.broken) {
          return {
            provenReceipts: new Map<string, ProvenReceipt>(),
            blockers: [`${setup.reason} Approvals wait until this is fixed`],
            available: false,
          };
        }
        const adHoc = adHocHostReady(repositoryRoot, worktreePath);
        const proven = new Map<string, ProvenReceipt>();
        if (adHoc && commit) {
          const receipts = (
            await listReceipts(adHoc.store, { commit, known: receiptCommits, signal })
          ).filter(
            (receipt) =>
              receipt.adHoc === true &&
              sameVerificationRepositoryRoot(receipt.repositoryRoot, adHoc.repositoryRoot),
          );
          for (const receipt of receipts) {
            if (
              await receiptProves(
                adHoc.store,
                receipt,
                { commit, commandHash: receipt.commandHash },
                signal,
              )
            ) {
              proven.set(receipt.receiptId, adHocProof(receipt));
            }
          }
          // Carry forward intact passing ad-hoc ledger receipts whose content-hashed inputs match.
          const hashes = openGateHashes(commit, () => adHocGitSource(adHoc, signal), signal);
          try {
            for (const receipt of await carriedAdHocReceipts(
              adHoc.store,
              adHoc.repositoryRoot,
              hashes,
              signal,
            ))
              if (!proven.has(receipt.receiptId))
                proven.set(receipt.receiptId, adHocProof(receipt));
          } finally {
            await hashes.close();
          }
        }
        return {
          provenReceipts: proven,
          blockers: [],
          available: adHoc !== null,
        };
      }
      const required = setup.project.commands.filter(
        (command) => command.required && commandScope(command) !== "whole-system",
      );
      if (!commit)
        return {
          provenReceipts: new Map<string, ProvenReceipt>(),
          blockers: required.map(
            (command) =>
              `Required runner check ${command.id} needs an exact commit; this review has none`,
          ),
          available: hostSupportsSandbox(),
        };
      const { project } = setup;
      const proven = new Map<string, ProvenReceipt>();
      const blockers: string[] = [];
      const receipts = (
        await listReceipts(setup.store, { commit, known: receiptCommits, signal })
      ).filter((receipt) =>
        sameVerificationRepositoryRoot(receipt.repositoryRoot, project.repositoryRoot),
      );
      const hashes = openGateHashes(commit, () => Promise.resolve(project), signal);
      try {
        for (const command of project.commands) {
          const hash = commandHash(project, command);
          const passed: VerificationReceipt[] = [];
          for (const receipt of receipts)
            if (
              !receipt.adHoc &&
              receipt.commandId === command.id &&
              (await receiptProves(setup.store, receipt, { commit, commandHash: hash }, signal))
            )
              passed.push(receipt);
          // Also carry forward an intact passing ledger receipt whose `(checkId, inputHash)` matches.
          if (!command.unsupported) {
            const inputHash = await hashes.inputHash(commandHashRequest(project, command));
            const carried = inputHash
              ? await lookupVerifiedLedgerMatch(
                  setup.store,
                  {
                    repositoryRoot: project.repositoryRoot,
                    checkId: command.id,
                    commandHash: hash,
                    inputHash,
                  },
                  signal,
                )
              : undefined;
            if (carried && !passed.some((r) => r.receiptId === carried.receipt.receiptId)) {
              passed.push(carried.receipt);
            }
          }
          for (const receipt of passed)
            proven.set(receipt.receiptId, {
              commandId: command.id,
              adHoc: false,
              criteria: command.criteria ?? [],
            });
          if (command.required && commandScope(command) !== "whole-system" && passed.length === 0) {
            const latest = receipts.find(
              (receipt) =>
                !receipt.adHoc && receipt.commandId === command.id && receipt.commandHash === hash,
            );
            blockers.push(
              `Required runner check ${command.id} has no passed receipt for ${commit.slice(0, 12)}` +
                (latest
                  ? ` (latest: ${latest.status}${latest.reason ? `, ${latest.reason}` : ""})`
                  : ""),
            );
          }
        }
        // Also include any Solla-proven ad-hoc receipts recorded for this exact commit or carried forward.
        for (const receipt of receipts) {
          if (
            receipt.adHoc === true &&
            (await receiptProves(
              setup.store,
              receipt,
              { commit, commandHash: receipt.commandHash },
              signal,
            ))
          ) {
            proven.set(receipt.receiptId, adHocProof(receipt));
          }
        }
        for (const receipt of await carriedAdHocReceipts(
          setup.store,
          project.repositoryRoot,
          hashes,
          signal,
        ))
          if (!proven.has(receipt.receiptId)) proven.set(receipt.receiptId, adHocProof(receipt));
        return {
          provenReceipts: proven,
          blockers,
          available: hostSupportsSandbox() || adHocHostReady(repositoryRoot, worktreePath) !== null,
        };
      } finally {
        await hashes.close();
      }
    };

    const check: VibeVerificationShape["check"] = Effect.gen(function* () {
      const steps: ConfigCheckStep[] = [];
      const report = yield* Effect.promise((signal) =>
        checkVerificationConfig({
          stateDir,
          runsDirectory,
          signal,
          onStep: (step) => steps.push(step),
        }).catch(
          (): VerificationConfigReport => ({
            file: "error",
            host: hostCheck(),
            projects: [],
            problems: 1,
            reason: "The check could not complete; try again.",
          }),
        ),
      );
      // Names the slow step when an owner reports a slow check.
      yield* Effect.logInfo("vibe.verification.config-checked", {
        notChecked: report.notChecked?.length ?? 0,
        steps,
      });
      return report;
    });

    return VibeVerification.of({
      list,
      get,
      run,
      runAdHoc,
      citeHandIn,
      typecheckHandIn: handIn.typecheckHandIn,
      latestTypecheck: (itemId) => Effect.sync(() => handIn.latestTypecheck(itemId)),
      check,
      evaluateCommitChecks,
      gate,
    });
  });

export const make = makeWith();

export const VibeVerificationLive = Layer.effect(VibeVerification, make);

/** The gate when the service is not provided, as in tests: no runner, nothing proven. */
export const noRunnerGate: RunnerGate = {
  provenReceipts: new Map(),
  blockers: [],
  available: false,
};

/** How long prompt-injection ledger evaluation may take before degrading cleanly. */
export const PROMPT_VERIFICATION_TIMEOUT_MS = 5_000;

/**
 * Evaluates commit checks for prompt injection with a short bounded timeout,
 * degrading cleanly to `null` whenever verification is unconfigured,
 * unavailable, errors, or times out so turn dispatch is never stalled.
 */
export const evaluateCommitChecksForPrompt = (
  input: EvaluateCommitChecksInput,
  timeoutMs: number = PROMPT_VERIFICATION_TIMEOUT_MS,
): Effect.Effect<CommitChecksReport | null> =>
  Effect.serviceOption(VibeVerification).pipe(
    Effect.flatMap((service) =>
      Option.isSome(service)
        ? service.value.evaluateCommitChecks(input).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(timeoutMs),
              orElse: () => Effect.succeed(null),
            }),
            Effect.catchCause(() => Effect.succeed(null)),
          )
        : Effect.succeed(null),
    ),
  );

/**
 * The runner's answer for one commit, or `RunnerGateUnanswered` when it does
 * not come in time. Every approval and release goes through here.
 */
export const runnerGateFor = (input: RunnerGateInput, timeoutMs = RUNNER_GATE_TIMEOUT_MS) =>
  Effect.serviceOption(VibeVerification).pipe(
    Effect.flatMap((service) =>
      Option.isSome(service)
        ? service.value.gate(input).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(timeoutMs),
              orElse: () => Effect.fail(new RunnerGateUnanswered({ input, timeoutMs })),
            }),
          )
        : Effect.succeed(noRunnerGate),
    ),
  );
