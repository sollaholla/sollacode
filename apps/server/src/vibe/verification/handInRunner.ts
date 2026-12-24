// @effect-diagnostics nodeBuiltinImport:off - Looks for installed dependencies in the host's checkouts.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ProjectId, ThreadId, VibeItemId } from "@t3tools/contracts";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

import type { VibeGitRunner } from "../vibeGit.ts";
import {
  type HandInTypecheck,
  type SettledTypecheck,
  type TypecheckPackage,
  affectsTypes,
  foldersAbove,
  newDiagnostics,
  packagesToCheck,
  parseChangedFiles,
  parseTypecheckOutput,
  typecheckArgv,
  typecheckScripts,
} from "./handInTypecheck.ts";
import type { VerificationReceipt } from "./receipts.ts";

/** How long one hand-in's check may take in all, waiting behind other runs included. */
export const HAND_IN_CHECK_LIMIT = Duration.minutes(10);
/** Items whose latest result is remembered. */
const MAX_REMEMBERED = 64;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_LISTING_BYTES = 16 * 1024 * 1024;

const LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
] as const;

export interface HandInItem {
  readonly itemId: VibeItemId;
  readonly projectId: ProjectId;
  readonly workerThreadId: ThreadId | null;
  readonly repositoryRoot: string;
  readonly worktreePath: string;
  readonly baseBranch: string;
  /** The submitted commit. */
  readonly commit: string;
}

export interface HandInRunInput {
  readonly commit: string;
  readonly argv: ReadonlyArray<string>;
  readonly nodeModulesFrom: string;
  /** Identifies the installed dependencies, which decide the result as much as the commit does. */
  readonly dependencies: string;
  /** False once nobody waits for the result, so a run still queued is dropped. */
  readonly wanted: () => boolean;
}

export interface HandInRun {
  readonly receipt: VerificationReceipt;
  /** What a failed check printed. Null when it did not end by itself or its output is gone. */
  readonly output: string | null;
}

/** The check has no answer for this hand-in. It goes ahead and says why. */
class CannotCheck extends Data.TaggedError("CannotCheck")<{ readonly reason: string }> {}

const cannot = (reason: string) => new CannotCheck({ reason });

interface CheckPlan {
  readonly packages: ReadonlyArray<TypecheckPackage>;
  readonly mergeBase: string;
  readonly renames: ReadonlyMap<string, string>;
  readonly nodeModulesFrom: string;
  readonly dependencies: string;
}

interface Remembered {
  readonly commit: string;
  readonly packages: ReadonlyArray<string>;
  readonly settled: Deferred.Deferred<SettledTypecheck>;
  result: SettledTypecheck | null;
}

const hasModules = (root: string, folders: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    for (const folder of [".", ...folders]) {
      const stat = await NodeFSP.lstat(NodePath.join(root, folder, "node_modules")).catch(
        () => undefined,
      );
      // The runner does not follow a linked folder either.
      if (stat?.isDirectory()) return true;
    }
    return false;
  });

/**
 * Typechecks the packages an item touched on its submitted commit and compares
 * the errors with the commit it branched from. Each item and commit is checked
 * once; a call that stops waiting leaves the check running.
 */
export const makeHandInTypecheck = (deps: {
  readonly git: Pick<VibeGitRunner, "run">;
  readonly scope: Scope.Scope;
  /** Runs one command at one commit in the verification runner, or finds the receipt it left. */
  readonly run: (
    item: HandInItem,
    input: HandInRunInput,
  ) => Effect.Effect<HandInRun, { readonly detail: string }>;
}) => {
  const git = (cwd: string, args: ReadonlyArray<string>, stdin?: string) =>
    deps.git
      .run(cwd, args, {
        env: { GIT_OPTIONAL_LOCKS: "0" },
        maxOutputBytes: MAX_LISTING_BYTES,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(
        Effect.map((result) =>
          result.exitCode === 0 && !result.stdoutTruncated ? result.stdout : null,
        ),
        Effect.orElseSucceed(() => null),
      );

  const mergeBaseOf = Effect.fn("handIn.mergeBase")(function* (item: HandInItem) {
    const refs = [`refs/heads/${item.baseBranch}`, `refs/remotes/${item.baseBranch}`];
    for (const ref of refs) {
      const found = (yield* git(item.worktreePath, ["merge-base", ref, item.commit]))?.trim();
      if (found) return found;
    }
    return yield* cannot("the commit it branched from could not be found");
  });

  /** Object id and size of each path that is a file at `commit`. */
  const blobsAt = Effect.fn("handIn.blobs")(function* (
    item: HandInItem,
    paths: ReadonlyArray<string>,
  ) {
    const asked = paths.filter((path) => !/[\r\n]/u.test(path));
    const listing = yield* git(
      item.worktreePath,
      ["cat-file", "--batch-check"],
      asked.map((path) => `${item.commit}:${path}\n`).join(""),
    );
    if (listing === null) return yield* cannot("its packages could not be read");
    const lines = listing.split("\n");
    const blobs = new Map<string, { readonly id: string; readonly bytes: number }>();
    asked.forEach((path, index) => {
      const blob = /^([0-9a-f]{40,64}) blob (\d+)$/u.exec(lines[index] ?? "");
      if (blob) blobs.set(path, { id: blob[1]!, bytes: Number(blob[2]) });
    });
    return blobs;
  });

  /**
   * The checkout whose dependencies match the commit: the main one while its
   * lockfile is the same, otherwise the item's own. Checking against the wrong
   * ones would blame the item for packages that are not installed.
   */
  const dependenciesFor = Effect.fn("handIn.dependencies")(function* (
    item: HandInItem,
    folders: ReadonlyArray<string>,
    lockfile: { readonly name: string; readonly id: string } | null,
    manifestChanged: boolean,
  ) {
    const installed =
      lockfile === null
        ? null
        : ((yield* git(item.repositoryRoot, ["hash-object", "--", lockfile.name]))?.trim() ?? null);
    const mainMatches = lockfile === null ? !manifestChanged : installed === lockfile.id;
    for (const root of mainMatches
      ? [item.repositoryRoot, item.worktreePath]
      : [item.worktreePath]) {
      if (yield* hasModules(root, folders))
        return { nodeModulesFrom: root, dependencies: `${root}\0${lockfile?.id ?? ""}` };
    }
    return yield* cannot("its dependencies are not installed");
  });

  /** What to check, or null when no touched package has a typecheck. */
  const planFor = Effect.fn("handIn.plan")(function* (item: HandInItem) {
    const mergeBase = yield* mergeBaseOf(item);
    const listing = yield* git(item.worktreePath, [
      "diff",
      "--name-status",
      "--no-ext-diff",
      "-z",
      "-M",
      mergeBase,
      item.commit,
    ]);
    if (listing === null) return yield* cannot("its changed files could not be listed");
    const changes = parseChangedFiles(listing);
    const typed = changes.paths.filter(affectsTypes);
    if (typed.length === 0) return null;
    const folders = [...new Set(typed.flatMap(foldersAbove))];
    const inFolder = (folder: string, name: string) => NodePath.posix.join(folder, name);
    const blobs = yield* blobsAt(item, [
      ...LOCKFILES,
      ...folders.flatMap((folder) => [
        inFolder(folder, "package.json"),
        inFolder(folder, "pnpm-workspace.yaml"),
      ]),
    ]);
    const read = (path: string) => {
      const blob = blobs.get(path);
      return blob && blob.bytes <= MAX_MANIFEST_BYTES
        ? git(item.worktreePath, ["cat-file", "blob", blob.id])
        : Effect.succeed(null);
    };
    const scripts = new Map<string, ReadonlyArray<string>>();
    yield* Effect.forEach(
      folders,
      Effect.fnUntraced(function* (folder) {
        const manifest = yield* read(inFolder(folder, "package.json"));
        if (manifest === null) return;
        const workspace = yield* read(inFolder(folder, "pnpm-workspace.yaml"));
        const found = typecheckScripts(manifest, workspace ?? undefined);
        if (found) scripts.set(folder, found);
      }),
      { concurrency: 4, discard: true },
    );
    const packages = packagesToCheck(typed, scripts);
    if (packages.length === 0) return null;
    const lockName = LOCKFILES.find((name) => blobs.has(name));
    const modules = yield* dependenciesFor(
      item,
      packages.map((entry) => entry.folder),
      lockName ? { name: lockName, id: blobs.get(lockName)!.id } : null,
      typed.some((path) => NodePath.posix.basename(path) === "package.json"),
    );
    return { packages, mergeBase, renames: changes.renames, ...modules } satisfies CheckPlan;
  });

  const check = Effect.fn("handIn.check")(function* (
    item: HandInItem,
    plan: CheckPlan,
    wanted: () => boolean,
  ) {
    const packages = plan.packages.map((entry) => entry.folder);
    const run = Effect.fnUntraced(function* (
      commit: string,
      subset: ReadonlyArray<TypecheckPackage>,
    ) {
      const argv = typecheckArgv(subset);
      if (!argv) return yield* cannot("it touches too many packages for one check");
      const { nodeModulesFrom, dependencies } = plan;
      const { receipt, output } = yield* deps
        .run(item, { commit, argv, nodeModulesFrom, dependencies, wanted })
        .pipe(Effect.mapError((error) => cannot(error.detail)));
      if (receipt.status === "passed") return { receipt, output: null };
      if (output === null) return yield* cannot(receipt.reason ?? "the check did not finish");
      return { receipt, output: parseTypecheckOutput(output) };
    });

    const head = yield* run(item.commit, plan.packages);
    const receiptId = head.receipt.receiptId;
    if (head.output === null)
      return { status: "clear", packages, existing: 0, receiptId } satisfies SettledTypecheck;
    const { results, failures } = head.output;
    const failed = plan.packages.filter((entry) => results.get(entry.folder) === "failed");
    const unread = packages.filter((folder) => (results.get(folder) ?? "unread") === "unread");
    const unreadable = cannot(
      `the typecheck of ${unread.join(", ")} failed without listing errors Solla can read`,
    );
    if (failed.length === 0) return yield* unreadable;

    // The commit it branched from, not the branch as it is now: those errors are not this item's either.
    const base = yield* run(plan.mergeBase, failed).pipe(
      Effect.mapError((error) =>
        cannot(`its errors could not be compared with the base branch (${error.reason})`),
      ),
    );
    const before = base.output;
    if (
      before !== null &&
      failed.some((entry) => (before.results.get(entry.folder) ?? "unread") === "unread")
    )
      return yield* cannot("its errors could not be compared with the base branch");
    const errors = newDiagnostics(failures, before?.all ?? [], plan.renames);
    const existing = failures.length - errors.length;
    if (errors.length > 0)
      return {
        status: "new-errors",
        packages,
        existing,
        receiptId,
        errors,
      } satisfies SettledTypecheck;
    if (unread.length > 0) return yield* unreadable;
    return { status: "clear", packages, existing, receiptId } satisfies SettledTypecheck;
  });

  const latest = new Map<VibeItemId, Remembered>();
  const remember = (itemId: VibeItemId, entry: Remembered) => {
    latest.delete(itemId);
    for (const [other, { result }] of latest) {
      if (latest.size < MAX_REMEMBERED) break;
      if (result !== null) latest.delete(other);
    }
    latest.set(itemId, entry);
  };
  const notRun = (packages: ReadonlyArray<string>, reason: string): SettledTypecheck => ({
    status: "not-run",
    packages,
    reason: reason.replace(/\.+$/u, ""),
  });
  const running = ({ packages }: Remembered): HandInTypecheck => ({ status: "running", packages });
  const answer = (entry: Remembered, waitSeconds: number): Effect.Effect<HandInTypecheck> =>
    entry.result !== null
      ? Effect.succeed(entry.result)
      : waitSeconds > 0
        ? Deferred.await(entry.settled).pipe(
            Effect.timeoutOption(Duration.seconds(waitSeconds)),
            Effect.map(Option.getOrElse(() => running(entry))),
          )
        : Effect.succeed(running(entry));

  /** The result for this commit, starting its check when there is none. Never fails a hand-in. */
  const typecheckHandIn = (item: HandInItem, waitSeconds: number): Effect.Effect<HandInTypecheck> =>
    Effect.gen(function* () {
      const known = latest.get(item.itemId);
      if (known?.commit === item.commit) return yield* answer(known, waitSeconds);
      const plan = yield* planFor(item);
      if (plan === null) return { status: "skipped" as const };
      // Another call may have started it while this one looked at the changes.
      const started = latest.get(item.itemId);
      if (started?.commit === item.commit) return yield* answer(started, waitSeconds);
      const packages = plan.packages.map((folder) => folder.folder);
      const entry: Remembered = {
        commit: item.commit,
        packages,
        settled: Deferred.makeUnsafe<SettledTypecheck>(),
        result: null,
      };
      remember(item.itemId, entry);
      const settle = (result: SettledTypecheck) =>
        Effect.sync(() => {
          if (entry.result !== null) return;
          entry.result = result;
          Deferred.doneUnsafe(entry.settled, Effect.succeed(result));
        });
      yield* check(item, plan, () => entry.result === null).pipe(
        Effect.timeoutOption(HAND_IN_CHECK_LIMIT),
        Effect.map(
          Option.getOrElse(() =>
            notRun(
              packages,
              `it took more than ${Duration.toMinutes(HAND_IN_CHECK_LIMIT)} minutes`,
            ),
          ),
        ),
        Effect.catchTag("CannotCheck", ({ reason }) => Effect.succeed(notRun(packages, reason))),
        Effect.flatMap(settle),
        // Interrupted or broken: whoever waits still gets an answer.
        Effect.ensuring(settle(notRun(packages, "the check stopped"))),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(deps.scope),
      );
      return yield* answer(entry, waitSeconds);
    }).pipe(
      Effect.catchTag("CannotCheck", ({ reason }) => Effect.succeed(notRun([], reason))),
      Effect.withSpan("VibeVerification.typecheckHandIn"),
    );

  /** The latest check of an item, without starting one. */
  const latestTypecheck = (
    itemId: VibeItemId,
  ): { readonly commit: string; readonly result: HandInTypecheck } | null => {
    const entry = latest.get(itemId);
    return entry ? { commit: entry.commit, result: entry.result ?? running(entry) } : null;
  };

  return { typecheckHandIn, latestTypecheck };
};
