import { GitCommandError } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { makeVibeGitRunner } from "./vibeGitRunner.ts";

const createInput = {
  cwd: "/work/acme",
  baseBranch: "main",
  branch: "vibe/fix-login-timeout-1a2b3c4d",
  path: "/work/worktrees/acme/vibe-fix-login-timeout-1a2b3c4d",
};

const runnerWith = (createWorktree: GitVcsDriver["Service"]["createWorktree"]) =>
  makeVibeGitRunner({ createWorktree } as unknown as GitVcsDriver["Service"]);

const gitError = (detail: string) =>
  new GitCommandError({
    operation: "GitVcsDriver.createWorktree",
    command: "git",
    cwd: "/work/acme",
    detail,
  });

describe("Vibe worktree creation failures", () => {
  it.effect("passes git's reason through without the operation and repository preamble", () =>
    Effect.gen(function* () {
      const detail =
        "A folder already exists at ~/x. Move or delete it, then Retry.\nGit said: fatal: '~/x' already exists";
      const error = yield* runnerWith(() => Effect.fail(gitError(detail)))
        .createWorktree(createInput)
        .pipe(Effect.flip);
      expect(error.detail).toBe(detail);
    }),
  );

  it.effect("says plainly when git's own checkout limit stopped it", () =>
    Effect.gen(function* () {
      const error = yield* runnerWith(() =>
        Effect.fail(gitError("Git command timed out after 10 minutes and was stopped.")),
      )
        .createWorktree(createInput)
        .pipe(Effect.flip);
      expect(error.detail).toBe(
        "Checking out the item's files took longer than 10 minutes, so Git was stopped. Retry clears the partial checkout first.",
      );
    }),
  );

  it.effect("stops a creation that outlasts git's limit plus its margin", () =>
    Effect.gen(function* () {
      const fiber = yield* runnerWith(() => Effect.never)
        .createWorktree(createInput)
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(Duration.minutes(11));
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.minutes(1));
      const error = yield* Fiber.join(fiber);
      expect(error.detail).toBe(
        "Creating the worktree took longer than 12 minutes and was stopped. Retry clears the partial checkout first.",
      );
    }),
  );
});
