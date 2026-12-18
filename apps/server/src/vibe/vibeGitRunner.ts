import { GitCommandError, SafeGitRefName } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { GIT_TIMED_OUT_DETAIL_PREFIX } from "../vcs/gitDriver/failureDetail.ts";
import { WORKTREE_ADD_TIMEOUT_MS } from "../vcs/gitDriver/parsers.ts";
import { VibeGitError, type VibeGitRunner } from "./vibeGit.ts";
import { openVibeRefTransaction } from "./vibeRefTransaction.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
// Strictly longer than git's own limit for `worktree add`, so git's timeout
// (which names what timed out) wins, with room for submodules and config.
const WORKTREE_CREATE_TIMEOUT_MS = WORKTREE_ADD_TIMEOUT_MS + 2 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

const decodeRef = Schema.decodeUnknownEffect(SafeGitRefName);
const isVibeGitError = Schema.is(VibeGitError);
const isGitCommandError = Schema.is(GitCommandError);
const minutes = (ms: number) => Math.round(ms / 60_000);

/** Just the reason: the operation and repository path in `message` are noise on a Vibe card. */
function createWorktreeFailureDetail(error: unknown): string {
  if (isGitCommandError(error)) {
    return error.detail.startsWith(GIT_TIMED_OUT_DETAIL_PREFIX)
      ? `Checking out the item's files took longer than ${minutes(WORKTREE_ADD_TIMEOUT_MS)} minutes, so Git was stopped. Retry clears the partial checkout first.`
      : error.detail;
  }
  return error instanceof Error ? error.message : String(error);
}

/** The Vibe loop's git access, through the host's own git driver. */
export function makeVibeGitRunner(driver: GitVcsDriver["Service"]): VibeGitRunner {
  return {
    run: (cwd, args, options) =>
      driver
        .execute({
          operation: `Vibe.git.${args[0] ?? "command"}`,
          cwd,
          args,
          ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
          ...(options?.env ? { env: options.env } : {}),
          ...(options?.consumeStdout ? { consumeStdout: options.consumeStdout } : {}),
          allowNonZeroExit: true,
          timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxOutputBytes: options?.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
          ...(options?.allowTruncation === true ? { appendTruncationMarker: true } : {}),
        })
        .pipe(
          Effect.map((result) => ({
            exitCode: Number(result.exitCode),
            stdout: result.stdout,
            stderr: result.stderr,
            ...(result.stdoutTruncated ? { stdoutTruncated: true } : {}),
          })),
          Effect.mapError(
            (error) =>
              new VibeGitError({ operation: `git ${args[0] ?? ""}`, detail: error.message }),
          ),
        ),
    createWorktree: ({ cwd, baseBranch, branch, startCommit, path }) =>
      Effect.gen(function* () {
        const refName = yield* decodeRef(baseBranch);
        const newRefName = yield* decodeRef(branch);
        const created = yield* driver
          .createWorktree({
            cwd,
            refName: startCommit ? yield* decodeRef(startCommit) : refName,
            newRefName,
            baseRefName: refName,
            path: path ?? null,
          })
          .pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(WORKTREE_CREATE_TIMEOUT_MS),
              orElse: () =>
                Effect.fail(
                  new VibeGitError({
                    operation: "creating the item's worktree",
                    detail: `Creating the worktree took longer than ${minutes(WORKTREE_CREATE_TIMEOUT_MS)} minutes and was stopped. Retry clears the partial checkout first.`,
                  }),
                ),
            }),
          );
        return created.worktree.path;
      }).pipe(
        Effect.mapError((error) =>
          isVibeGitError(error)
            ? error
            : new VibeGitError({
                operation: "creating the item's worktree",
                detail: createWorktreeFailureDetail(error),
              }),
        ),
      ),
    openRefTransaction: ({ cwd, ref, oldCommit, newCommit }) =>
      openVibeRefTransaction(cwd, ref, oldCommit, newCommit),
  };
}
