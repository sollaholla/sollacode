import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
  GitCommandError,
  SourceControlRepositoryError,
  VcsRepositoryDetectionError,
  type GitActionProgressEvent,
  type GitManagerServiceError,
  WS_METHODS,
} from "@t3tools/contracts";

import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as ReviewService from "../../review/ReviewService.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as VcsProvisioningService from "../../vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import { type WorkspaceWsHandlers, type WsRpcSessionContext } from "../shared.ts";
import { type WorkspaceAuthorizer } from "../workspaceAuthorization.ts";

type VcsWorkspaceHandlers = Pick<
  WorkspaceWsHandlers,
  | typeof WS_METHODS.sourceControlLookupRepository
  | typeof WS_METHODS.sourceControlCloneRepository
  | typeof WS_METHODS.sourceControlPublishRepository
  | typeof WS_METHODS.vcsRefreshStatus
  | typeof WS_METHODS.vcsPull
  | typeof WS_METHODS.gitRunStackedAction
  | typeof WS_METHODS.gitResolvePullRequest
  | typeof WS_METHODS.gitPreparePullRequestThread
  | typeof WS_METHODS.vcsListRefs
  | typeof WS_METHODS.vcsCreateWorktree
  | typeof WS_METHODS.vcsRemoveWorktree
  | typeof WS_METHODS.vcsCreateRef
  | typeof WS_METHODS.vcsSwitchRef
  | typeof WS_METHODS.vcsDiscardFile
  | typeof WS_METHODS.vcsInit
  | typeof WS_METHODS.reviewGetDiffPreview
>;

export const makeVcsWorkspaceHandlers = (
  ctx: WsRpcSessionContext,
  workspaceAuth: WorkspaceAuthorizer,
) =>
  Effect.gen(function* () {
    const { observeRpcEffect, observeRpcStream } = ctx;
    const { verifyAuthorizedWorkspaceCwd } = workspaceAuth;
    const path = yield* Path.Path;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const review = yield* ReviewService.ReviewService;
    const vcsProvisioning = yield* VcsProvisioningService.VcsProvisioningService;
    const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    const sourceControlRepositories =
      yield* SourceControlRepositoryService.SourceControlRepositoryService;

    const requireGitWorkspace = (operation: string, cwd: string) =>
      Effect.gen(function* () {
        const check = yield* verifyAuthorizedWorkspaceCwd(cwd);
        if (!check.authorized) {
          return yield* new GitCommandError({
            operation,
            command: operation,
            cwd,
            detail: "Workspace directory is not authorized.",
          });
        }
      });

    const refreshGitStatus = (cwd: string) =>
      vcsStatusBroadcaster
        .refreshStatus(cwd)
        .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

    const handlers: VcsWorkspaceHandlers = {
      [WS_METHODS.sourceControlLookupRepository]: (input) =>
        observeRpcEffect(
          WS_METHODS.sourceControlLookupRepository,
          Effect.gen(function* () {
            if (input.cwd !== undefined) {
              const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
              if (!check.authorized) {
                return yield* new SourceControlRepositoryError({
                  operation: "lookupRepository",
                  provider: input.provider,
                  detail: "Workspace directory is not authorized.",
                });
              }
            }
            return yield* sourceControlRepositories.lookupRepository(input);
          }),
          {
            "rpc.aggregate": "source-control",
          },
        ),
      [WS_METHODS.sourceControlCloneRepository]: (input) =>
        observeRpcEffect(
          WS_METHODS.sourceControlCloneRepository,
          sourceControlRepositories.cloneRepository(input),
          {
            "rpc.aggregate": "source-control",
          },
        ),
      [WS_METHODS.sourceControlPublishRepository]: (input) =>
        observeRpcEffect(
          WS_METHODS.sourceControlPublishRepository,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new SourceControlRepositoryError({
                operation: "publishRepository",
                provider: input.provider,
                detail: "Workspace directory is not authorized.",
              });
            }
            return yield* sourceControlRepositories
              .publishRepository(input)
              .pipe(Effect.tap(() => refreshGitStatus(input.cwd)));
          }),
          {
            "rpc.aggregate": "source-control",
          },
        ),
      [WS_METHODS.vcsRefreshStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsRefreshStatus,
          requireGitWorkspace("vcs.refreshStatus", input.cwd).pipe(
            Effect.andThen(vcsStatusBroadcaster.refreshStatus(input.cwd)),
          ),
          {
            "rpc.aggregate": "vcs",
          },
        ),
      [WS_METHODS.vcsPull]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsPull,
          requireGitWorkspace("vcs.pull", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow.pullCurrentBranch(input.cwd).pipe(
                Effect.matchCauseEffect({
                  onFailure: (cause) => Effect.failCause(cause),
                  onSuccess: (result) =>
                    refreshGitStatus(input.cwd).pipe(
                      Effect.ignore({ log: true }),
                      Effect.as(result),
                    ),
                }),
              ),
            ),
          ),
          { "rpc.aggregate": "git" },
        ),
      [WS_METHODS.gitRunStackedAction]: (input) =>
        observeRpcStream(
          WS_METHODS.gitRunStackedAction,
          Stream.unwrap(
            requireGitWorkspace("git.runStackedAction", input.cwd).pipe(
              Effect.as(
                Stream.callback<GitActionProgressEvent, GitManagerServiceError>((queue) =>
                  gitWorkflow
                    .runStackedAction(input, {
                      actionId: input.actionId,
                      progressReporter: {
                        publish: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
                      },
                    })
                    .pipe(
                      Effect.matchCauseEffect({
                        onFailure: (cause) => Queue.failCause(queue, cause),
                        onSuccess: () =>
                          refreshGitStatus(input.cwd).pipe(
                            Effect.andThen(Queue.end(queue).pipe(Effect.asVoid)),
                          ),
                      }),
                    ),
                ),
              ),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.gitResolvePullRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.gitResolvePullRequest,
          requireGitWorkspace("git.resolvePullRequest", input.cwd).pipe(
            Effect.andThen(gitWorkflow.resolvePullRequest(input)),
          ),
          {
            "rpc.aggregate": "git",
          },
        ),
      [WS_METHODS.gitPreparePullRequestThread]: (input) =>
        observeRpcEffect(
          WS_METHODS.gitPreparePullRequestThread,
          requireGitWorkspace("git.preparePullRequestThread", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow
                .preparePullRequestThread(input)
                .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "git" },
        ),
      [WS_METHODS.vcsListRefs]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsListRefs,
          requireGitWorkspace("vcs.listRefs", input.cwd).pipe(
            Effect.andThen(gitWorkflow.listRefs(input)),
          ),
          {
            "rpc.aggregate": "vcs",
          },
        ),
      [WS_METHODS.vcsCreateWorktree]: (input) => {
        const resolvedPath = input.path ? path.resolve(input.cwd, input.path) : null;
        return observeRpcEffect(
          WS_METHODS.vcsCreateWorktree,
          requireGitWorkspace("vcs.createWorktree", input.cwd).pipe(
            Effect.andThen(() =>
              resolvedPath ? requireGitWorkspace("vcs.createWorktree", resolvedPath) : Effect.void,
            ),
            Effect.andThen(() =>
              gitWorkflow
                .createWorktree(resolvedPath ? { ...input, path: resolvedPath } : input)
                .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        );
      },
      [WS_METHODS.vcsRemoveWorktree]: (input) => {
        const resolvedPath = path.resolve(input.cwd, input.path);
        return observeRpcEffect(
          WS_METHODS.vcsRemoveWorktree,
          requireGitWorkspace("vcs.removeWorktree", input.cwd).pipe(
            Effect.andThen(() => requireGitWorkspace("vcs.removeWorktree", resolvedPath)),
            Effect.andThen(() =>
              gitWorkflow
                .removeWorktree({ ...input, path: resolvedPath })
                .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        );
      },
      [WS_METHODS.vcsCreateRef]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsCreateRef,
          requireGitWorkspace("vcs.createRef", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow.createRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsSwitchRef]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsSwitchRef,
          requireGitWorkspace("vcs.switchRef", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow.switchRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsDiscardFile]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsDiscardFile,
          requireGitWorkspace("vcs.discardFile", input.cwd).pipe(
            Effect.andThen(
              gitWorkflow
                .discardFile(input)
                .pipe(
                  Effect.tap(() =>
                    Effect.all(
                      [
                        refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true })),
                        workspaceEntries.refresh(input.cwd).pipe(Effect.ignore({ log: true })),
                      ],
                      { discard: true },
                    ),
                  ),
                ),
            ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsInit]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsInit,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new VcsRepositoryDetectionError({
                operation: "vcs.init",
                cwd: input.cwd,
                detail: "Workspace directory is not authorized.",
              });
            }
            return yield* vcsProvisioning
              .initRepository(input)
              .pipe(Effect.tap(() => refreshGitStatus(input.cwd)));
          }),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.reviewGetDiffPreview]: (input) =>
        observeRpcEffect(
          WS_METHODS.reviewGetDiffPreview,
          Effect.gen(function* () {
            const check = yield* verifyAuthorizedWorkspaceCwd(input.cwd);
            if (!check.authorized) {
              return yield* new VcsRepositoryDetectionError({
                operation: "ReviewService.getDiffPreview",
                cwd: input.cwd,
                detail: "Workspace directory is not authorized.",
              });
            }
            return yield* review.getDiffPreview(input);
          }),
          { "rpc.aggregate": "review" },
        ),
    };
    return handlers;
  });
