import { assert, it, afterEach, expect, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/unstable/process";

import { VcsProcessExitError, VcsProcessSpawnError } from "@t3tools/contracts";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

const mockedRun = vi.fn<VcsProcess.VcsProcess["Service"]["run"]>();
const layer = it.layer(
  GitLabCli.layer.pipe(
    Layer.provide(
      Layer.mock(VcsProcess.VcsProcess)({
        run: mockedRun,
      }),
    ),
  ),
);

function processOutput(stdout: string): VcsProcess.VcsProcessOutput {
  return {
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

afterEach(() => {
  mockedRun.mockReset();
});

layer("GitLabCli.layer", (it) => {
  it.effect("parses merge request view output", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              iid: 42,
              title: "Add MR thread creation",
              web_url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/42",
              target_branch: "main",
              source_branch: "feature/mr-threads",
              state: "opened",
              source_project_id: 101,
              target_project_id: 100,
              source_project: {
                path_with_namespace: "octocat/t3code",
              },
            }),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "42",
        });
      });

      assert.deepStrictEqual(result, {
        number: 42,
        title: "Add MR thread creation",
        url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/42",
        baseRefName: "main",
        headRefName: "feature/mr-threads",
        state: "open",
        isCrossRepository: true,
        headRepositoryNameWithOwner: "octocat/t3code",
        headRepositoryOwnerLogin: "octocat",
      });
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["mr", "view", "--output", "json", "--", "42"],
        }),
      );
    }),
  );

  it.effect("skips invalid entries when parsing MR lists", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify([
              {
                iid: 0,
                title: "invalid",
                web_url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/0",
                target_branch: "main",
                source_branch: "feature/invalid",
              },
              {
                iid: 43,
                title: "  Valid MR  ",
                web_url: " https://gitlab.com/pingdotgg/t3code/-/merge_requests/43 ",
                target_branch: " main ",
                source_branch: " feature/mr-list ",
                state: "merged",
              },
            ]),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.listMergeRequests({
          cwd: "/repo",
          headSelector: "feature/mr-list",
          state: "all",
        });
      });

      assert.deepStrictEqual(result, [
        {
          number: 43,
          title: "Valid MR",
          url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/43",
          baseRefName: "main",
          headRefName: "feature/mr-list",
          state: "merged",
        },
      ]);
      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "mr",
            "list",
            "--source-branch=feature/mr-list",
            "--all",
            "--per-page",
            "20",
            "--output",
            "json",
          ],
        }),
      );
    }),
  );

  it.effect("reads repository clone URLs", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(
        Effect.succeed(
          processOutput(
            // @effect-diagnostics-next-line preferSchemaOverJson:off
            JSON.stringify({
              path_with_namespace: "octocat/t3code",
              web_url: "https://gitlab.com/octocat/t3code",
              http_url_to_repo: "https://gitlab.com/octocat/t3code.git",
              ssh_url_to_repo: "git@gitlab.com:octocat/t3code.git",
            }),
          ),
        ),
      );

      const result = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getRepositoryCloneUrls({
          cwd: "/repo",
          repository: "octocat/t3code",
        });
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/t3code",
        url: "https://gitlab.com/octocat/t3code",
        sshUrl: "git@gitlab.com:octocat/t3code.git",
      });
    }),
  );

  it.effect("creates merge requests through the GitLab API without placing the body in argv", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));

      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.createMergeRequest({
        cwd: "/repo",
        baseBranch: "main",
        headSelector: "owner:feature/provider",
        title: "Provider MR",
        bodyFile: "/tmp/t3-mr-body.md",
      });

      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "api",
            "--method",
            "POST",
            "projects/:fullpath/merge_requests",
            "--raw-field",
            "source_branch=feature/provider",
            "--raw-field",
            "target_branch=main",
            "--raw-field",
            "title=Provider MR",
            "--field",
            "description=@/tmp/t3-mr-body.md",
          ],
        }),
      );
    }),
  );

  it.effect("creates repositories under an explicit namespace", () =>
    Effect.gen(function* () {
      mockedRun

        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify({ id: 1234 }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              // @effect-diagnostics-next-line preferSchemaOverJson:off
              JSON.stringify({
                path_with_namespace: "octocat/t3code",
                web_url: "https://gitlab.com/octocat/t3code",
                http_url_to_repo: "https://gitlab.com/octocat/t3code.git",
                ssh_url_to_repo: "git@gitlab.com:octocat/t3code.git",
              }),
            ),
          ),
        );

      const glab = yield* GitLabCli.GitLabCli;
      const result = yield* glab.createRepository({
        cwd: "/repo",
        repository: "octocat/t3code",
        visibility: "public",
      });

      assert.deepStrictEqual(result, {
        nameWithOwner: "octocat/t3code",
        url: "https://gitlab.com/octocat/t3code",
        sshUrl: "git@gitlab.com:octocat/t3code.git",
      });
      expect(mockedRun).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["api", "namespaces/octocat"],
        }),
      );
      expect(mockedRun).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: [
            "api",
            "--method",
            "POST",
            "projects",
            "--raw-field",
            "path=t3code",
            "--raw-field",
            "name=t3code",
            "--raw-field",
            "visibility=public",
            "--raw-field",
            "namespace_id=1234",
          ],
        }),
      );
    }),
  );

  it.effect("does not pass unsupported force flags when checking out merge requests", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("")));

      const glab = yield* GitLabCli.GitLabCli;
      yield* glab.checkoutMergeRequest({
        cwd: "/repo",
        reference: "42",
        force: true,
      });

      expect(mockedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "glab",
          cwd: "/repo",
          args: ["mr", "checkout", "--", "42"],
        }),
      );
    }),
  );

  it.effect("surfaces a friendly error when the merge request is not found", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "GET 404 merge request not found",
        failureKind: "not-found",
      });
      mockedRun.mockReturnValueOnce(Effect.fail(cause));

      const error = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getMergeRequest({
          cwd: "/repo",
          reference: "4888",
        });
      }).pipe(Effect.flip);

      assert.equal(error.message.includes("Merge request 4888 was not found"), true);
      assert.strictEqual(error._tag, "GitLabMergeRequestNotFoundError");
      assert.strictEqual(error.command, "glab");
      assert.strictEqual(error.cwd, "/repo");
      assert.strictEqual(error.cause, cause);
      assert.equal(error.message.includes(cause.detail), false);
    }),
  );

  it.effect("keeps non-merge-request not-found failures generic", () =>
    Effect.gen(function* () {
      const cause = new VcsProcessExitError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        exitCode: 1,
        detail: "GET 404 project not found",
        failureKind: "not-found",
      });
      mockedRun.mockReturnValueOnce(Effect.fail(cause));

      const error = yield* Effect.gen(function* () {
        const glab = yield* GitLabCli.GitLabCli;
        return yield* glab.getRepositoryCloneUrls({
          cwd: "/repo",
          repository: "missing/project",
        });
      }).pipe(Effect.flip);

      assert.strictEqual(error._tag, "GitLabCliCommandError");
      assert.strictEqual(error.cause, cause);
    }),
  );

  it.effect("rejects flag-like or whitespace-injected CLI operands before spawning glab", () =>
    Effect.gen(function* () {
      const glab = yield* GitLabCli.GitLabCli;
      const badMr = yield* glab
        .getMergeRequest({ cwd: "/repo", reference: "--web" })
        .pipe(Effect.flip);
      const badRepo = yield* glab
        .getRepositoryCloneUrls({ cwd: "/repo", repository: "-R" })
        .pipe(Effect.flip);
      const badCheckout = yield* glab
        .checkoutMergeRequest({ cwd: "/repo", reference: "--branch=evil" })
        .pipe(Effect.flip);
      const badCreateRepo = yield* glab
        .createRepository({ cwd: "/repo", repository: "group/--evil", visibility: "private" })
        .pipe(Effect.flip);
      const badCreateNamespace = yield* glab
        .createRepository({ cwd: "/repo", repository: "-group/repo", visibility: "private" })
        .pipe(Effect.flip);
      const badListBranch = yield* glab
        .listMergeRequests({ cwd: "/repo", headSelector: "--repo=evil/repo", state: "open" })
        .pipe(Effect.flip);
      const badCreateSourceBranch = yield* glab
        .createMergeRequest({
          cwd: "/repo",
          baseBranch: "main",
          headSelector: "--evil",
          title: "Valid MR",
          bodyFile: "/tmp/body.md",
        })
        .pipe(Effect.flip);
      const badCreateTitle = yield* glab
        .createMergeRequest({
          cwd: "/repo",
          baseBranch: "main",
          headSelector: "feature/valid",
          title: "bad\ntitle",
          bodyFile: "/tmp/body.md",
        })
        .pipe(Effect.flip);

      expect(badMr._tag).toBe("GitLabCliCommandError");
      expect(badRepo._tag).toBe("GitLabCliCommandError");
      expect(badCheckout._tag).toBe("GitLabCliCommandError");
      expect(badCreateRepo._tag).toBe("GitLabCliCommandError");
      expect(badCreateNamespace._tag).toBe("GitLabCliCommandError");
      expect(badListBranch._tag).toBe("GitLabCliCommandError");
      expect(badCreateSourceBranch._tag).toBe("GitLabCliCommandError");
      expect(badCreateTitle._tag).toBe("GitLabCliCommandError");
      expect(mockedRun).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "omits invalid source_project_id when provider parses owner:branch headSelector without a repository path",
    () =>
      Effect.gen(function* () {
        mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{}")));

        const provider = yield* GitLabSourceControlProvider.make;
        yield* provider.createChangeRequest({
          cwd: "/repo",
          baseRefName: "main",
          headSelector: "owner:feature/provider",
          title: "Provider MR",
          bodyFile: "/tmp/t3-mr-body.md",
        });

        expect(mockedRun).toHaveBeenCalledWith(
          expect.objectContaining({
            command: "glab",
            cwd: "/repo",
            args: [
              "api",
              "--method",
              "POST",
              "projects/:fullpath/merge_requests",
              "--raw-field",
              "source_branch=feature/provider",
              "--raw-field",
              "target_branch=main",
              "--raw-field",
              "title=Provider MR",
              "--field",
              "description=@/tmp/t3-mr-body.md",
            ],
          }),
        );
      }),
  );

  it.effect(
    "posts cross-repository fork MRs against the source project with numeric target_project_id",
    () =>
      Effect.gen(function* () {
        mockedRun
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                // @effect-diagnostics-next-line preferSchemaOverJson:off
                JSON.stringify({ id: 4242, path_with_namespace: "upstream/t3code" }),
              ),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(processOutput("{}")));

        const glab = yield* GitLabCli.GitLabCli;
        yield* glab.createMergeRequest({
          cwd: "/repo",
          baseBranch: "main",
          headSelector: "forker:feature/fork",
          source: { owner: "forker", repository: "forker/t3code", refName: "feature/fork" },
          title: "Fork MR",
          bodyFile: "/tmp/t3-mr-body.md",
        });

        expect(mockedRun).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            command: "glab",
            args: ["api", "projects/:fullpath"],
          }),
        );
        expect(mockedRun).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            command: "glab",
            args: [
              "api",
              "--method",
              "POST",
              "projects/forker%2Ft3code/merge_requests",
              "--raw-field",
              "source_branch=feature/fork",
              "--raw-field",
              "target_branch=main",
              "--raw-field",
              "target_project_id=4242",
              "--raw-field",
              "title=Fork MR",
              "--field",
              "description=@/tmp/t3-mr-body.md",
            ],
          }),
        );
      }),
  );

  it.effect("classifies non-missing-binary spawn errors as GitLabCliCommandError", () =>
    Effect.gen(function* () {
      const chdirCause = new VcsProcessSpawnError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/missing-repo",
        cause: PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          syscall: "chdir",
          pathOrDescriptor: "/missing-repo",
          description: "no such directory",
        }),
      });
      const permCause = new VcsProcessSpawnError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        cause: PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: "glab",
          description: "permission denied",
        }),
      });
      const missingBinaryCause = new VcsProcessSpawnError({
        operation: "GitLabCli.execute",
        command: "glab",
        cwd: "/repo",
        cause: PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: "glab",
          description: "not found",
        }),
      });
      mockedRun
        .mockReturnValueOnce(Effect.fail(chdirCause))
        .mockReturnValueOnce(Effect.fail(permCause))
        .mockReturnValueOnce(Effect.fail(missingBinaryCause));

      const glab = yield* GitLabCli.GitLabCli;
      const err1 = yield* glab
        .execute({ cwd: "/missing-repo", args: ["version"] })
        .pipe(Effect.flip);
      const err2 = yield* glab.execute({ cwd: "/repo", args: ["version"] }).pipe(Effect.flip);
      const err3 = yield* glab.execute({ cwd: "/repo", args: ["version"] }).pipe(Effect.flip);

      assert.strictEqual(err1._tag, "GitLabCliCommandError");
      assert.strictEqual(err2._tag, "GitLabCliCommandError");
      assert.strictEqual(err3._tag, "GitLabCliUnavailableError");
    }),
  );

  it.effect("attributes getDefaultBranch decode failures to getDefaultBranch", () =>
    Effect.gen(function* () {
      mockedRun.mockReturnValueOnce(Effect.succeed(processOutput("{not-valid-json")));
      const glab = yield* GitLabCli.GitLabCli;
      const err = yield* glab.getDefaultBranch({ cwd: "/repo" }).pipe(Effect.flip);
      assert.strictEqual(err._tag, "GitLabRepositoryDecodeError");
      assert.strictEqual(err.operation, "getDefaultBranch");
    }),
  );
});
