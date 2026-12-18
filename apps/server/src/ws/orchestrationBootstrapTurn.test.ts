import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";

import { makeBootstrapTurnStartDispatcher } from "./orchestrationBootstrapTurn.ts";

describe("makeBootstrapTurnStartDispatcher worktree authorization", () => {
  it.effect(
    "rejects unauthorized or mismatched bootstrap.prepareWorktree.projectCwd before invoking git",
    () =>
      Effect.gen(function* () {
        const fetchRemote = vi.fn(() => Effect.void);
        const createWorktree = vi.fn(() =>
          Effect.succeed({ worktree: { path: "/repo-wt", refName: "feat/x" } }),
        );
        const dispatch = vi.fn(() => Effect.succeed({ sequence: 1 }));
        const projectId = ProjectId.make("proj-acme");
        const threadId = ThreadId.make("thread-acme");

        const run = makeBootstrapTurnStartDispatcher({
          serverEventId: Effect.succeed(EventId.make("evt-1")),
          serverCommandId: (prefix) => Effect.succeed(CommandId.make(`${prefix}-1`)),
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.none()),
            getProjectShellById: (id: ProjectId) =>
              Effect.succeed(
                id === projectId
                  ? Option.some({
                      id: projectId,
                      workspaceRoot: "/Users/me/acme",
                    })
                  : Option.none(),
              ),
          } as never,
          orchestrationEngine: { dispatch } as never,
          gitWorkflow: {
            fetchRemote,
            resolveRemoteTrackingCommit: vi.fn(),
            createWorktree,
          } as never,
          vcsStatusBroadcaster: { refreshStatus: () => Effect.void } as never,
          projectSetupScriptRunner: { runForThread: vi.fn() } as never,
          workspaceAuth: {
            canonicalizePathBestEffort: (target) => Effect.succeed(target),
            verifyAuthorizedWorkspaceCwd: (cwd) =>
              Effect.succeed({
                authorized: cwd === "/Users/me/acme" || cwd === "/Users/me/other-repo",
                canonicalCwd: cwd,
              }),
          },
        });

        const error = yield* run({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-boot-1"),
          threadId,
          message: {
            messageId: MessageId.make("msg-1"),
            role: "user",
            text: "Start",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: "2026-12-06T00:00:00.000Z",
          bootstrap: {
            createThread: {
              projectId,
              title: "New thread",
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.4",
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: "2026-12-06T00:00:00.000Z",
            },
            prepareWorktree: {
              projectCwd: "/Users/me/other-repo",
              baseBranch: "main",
              branch: "feat/x",
              startFromOrigin: true,
            },
          },
        }).pipe(Effect.flip);

        expect(error._tag).toBe("OrchestrationDispatchCommandError");
        expect(error.message).toContain("not authorized for the target project workspace");
        expect(fetchRemote).not.toHaveBeenCalled();
        expect(createWorktree).not.toHaveBeenCalled();
      }),
  );
});
