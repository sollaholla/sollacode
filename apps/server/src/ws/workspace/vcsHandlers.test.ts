import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  GitCommandError,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsRemoveWorktreeInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as ReviewService from "../../review/ReviewService.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as VcsProvisioningService from "../../vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import type { WsRpcSessionContext } from "../shared.ts";
import { makeVcsWorkspaceHandlers } from "./vcsHandlers.ts";

describe("makeVcsWorkspaceHandlers worktree path authorization", () => {
  it.effect(
    "resolves relative worktree paths against input.cwd before authorizing and forwarding vcs.removeWorktree",
    () => {
      const authorizedLookups: Array<string> = [];
      const removeWorktree = vi.fn(() => Effect.void);
      const createWorktree = vi.fn(
        (input: { readonly path: string | null; readonly refName: string }) =>
          Effect.succeed({
            worktree: {
              path: input.path ?? "/workspace/acme/.worktrees/feature",
              refName: input.refName,
            },
          }),
      );

      const testLayer = Layer.mergeAll(
        Layer.succeed(GitWorkflowService.GitWorkflowService, {
          removeWorktree,
          createWorktree,
        } as never),
        Layer.succeed(ReviewService.ReviewService, {} as never),
        Layer.succeed(VcsProvisioningService.VcsProvisioningService, {} as never),
        Layer.succeed(VcsStatusBroadcaster.VcsStatusBroadcaster, {
          refreshStatus: () => Effect.void,
        } as never),
        Layer.succeed(WorkspaceEntries.WorkspaceEntries, {} as never),
        Layer.succeed(SourceControlRepositoryService.SourceControlRepositoryService, {} as never),
      ).pipe(Layer.provideMerge(NodeServices.layer));

      const observeRpcEffect: WsRpcSessionContext["observeRpcEffect"] = (_method, effect) => effect;

      return Effect.gen(function* () {
        const path = yield* Path.Path;
        const repoCwd = "/workspace/acme/repo";
        const expectedWorktreePath = path.resolve(repoCwd, "../wt-feature");
        const disallowedPath = path.resolve(repoCwd, "../../outside-repo");

        const handlers = yield* makeVcsWorkspaceHandlers(
          { observeRpcEffect } as never,
          {
            verifyAuthorizedWorkspaceCwd: (candidate: string) =>
              Effect.sync(() => {
                authorizedLookups.push(candidate);
                const authorized = candidate === repoCwd || candidate === expectedWorktreePath;
                return { authorized, canonicalCwd: candidate };
              }),
          } as never,
        );

        const callRemove = handlers[WS_METHODS.vcsRemoveWorktree] as (
          input: VcsRemoveWorktreeInput,
        ) => Effect.Effect<void, GitCommandError>;
        const callCreate = handlers[WS_METHODS.vcsCreateWorktree] as (
          input: VcsCreateWorktreeInput,
        ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;

        // Relative path inside authorized root resolves against input.cwd, not process.cwd().
        yield* callRemove({ cwd: repoCwd, path: "../wt-feature", force: false });
        expect(authorizedLookups).toEqual([repoCwd, expectedWorktreePath]);
        expect(removeWorktree).toHaveBeenCalledWith({
          cwd: repoCwd,
          path: expectedWorktreePath,
          force: false,
        });

        // Relative path escaping authorized root is rejected before reaching gitWorkflow.
        authorizedLookups.length = 0;
        removeWorktree.mockClear();
        const rejectedError = yield* callRemove({
          cwd: repoCwd,
          path: "../../outside-repo",
          force: true,
        }).pipe(Effect.flip);
        expect(rejectedError._tag).toBe("GitCommandError");
        expect(authorizedLookups).toEqual([repoCwd, disallowedPath]);
        expect(removeWorktree).not.toHaveBeenCalled();

        // vcs.createWorktree also forwards the resolved path that was authorized.
        authorizedLookups.length = 0;
        yield* callCreate({
          cwd: repoCwd,
          refName: "main",
          path: "../wt-feature",
        });
        expect(authorizedLookups).toEqual([repoCwd, expectedWorktreePath]);
        expect(createWorktree).toHaveBeenCalledWith({
          cwd: repoCwd,
          refName: "main",
          path: expectedWorktreePath,
        });
      }).pipe(Effect.provide(testLayer));
    },
  );
});
