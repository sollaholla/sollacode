import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/unstable/http";
import { describe, expect, it } from "vite-plus/test";

import {
  EnvironmentAuth,
  ServerAuthMissingCredentialError,
} from "../../../auth/EnvironmentAuth.ts";
import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { waitingBoard } from "../../../vibe/testing/waitingBoard.ts";
import type { BuilderMessage } from "../../../vibe/waits.ts";
import { ThreadHistoryQuery } from "../history/ThreadHistoryQuery.ts";
import { remoteConsultRouteLayer } from "./remoteRoute.ts";
import { REMOTE_CONSULT_PATH } from "./types.ts";

const caller = {
  environmentId: EnvironmentId.make("env-mac"),
  computer: "Mac",
  threadId: ThreadId.make("thread-on-mac"),
  label: "Scout",
  upstreamDepth: 0,
  waitingThreadIds: [],
  delegated: false,
};

function fixture(
  options: {
    readonly threads?: ReadonlyArray<unknown>;
    readonly providers?: ReadonlyArray<ServerProvider>;
    /** What the board keeps for a waiting ticket's Builder. */
    readonly kept?: Array<BuilderMessage>;
  } = {},
) {
  const dependencies = Layer.mergeAll(
    Layer.mock(EnvironmentAuth)({
      authenticateHttpRequest: (request) => {
        const authorization = request.headers.authorization ?? "";
        if (!authorization.startsWith("Bearer host")) {
          return Effect.fail(new ServerAuthMissingCredentialError());
        }
        return Effect.succeed({
          sessionId: AuthSessionId.make("host-session"),
          subject: "mac",
          method: "bearer-access-token",
          scopes: authorization.endsWith("read-only")
            ? [AuthOrchestrationReadScope]
            : [...AuthStandardClientScopes],
        });
      },
    }),
    Layer.mock(ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("env-windows")),
    }),
    Layer.mock(ProjectionSnapshotQuery)({
      getShellSnapshot: () =>
        Effect.succeed({
          snapshotSequence: 1,
          projects: [],
          threads: options.threads ?? [],
          updatedAt: "",
        } as never),
      getThreadMessageById: () => Effect.succeed(Option.none()),
      getThreadShellById: (threadId) =>
        Effect.succeed(
          (options.threads ?? []).find((t) => (t as { id: string }).id === threadId)
            ? ({
                _tag: "Some",
                value: (options.threads ?? []).find((t) => (t as { id: string }).id === threadId),
              } as never)
            : ({ _tag: "None" } as never),
        ),
    }),
    Layer.mock(OrchestrationEngineService)({}),
    waitingBoard(options.kept ?? []),
    Layer.mock(ThreadHistoryQuery)({}),
    Layer.mock(VmAgentStore)({
      list: () => Effect.succeed([]),
      getByThreadId: () => Effect.succeed({ _tag: "None" } as never),
    }),
    Layer.mock(ProviderRegistry)({
      getProviders: Effect.succeed(options.providers ?? []),
    }),
    Layer.succeed(
      Crypto.Crypto,
      Crypto.make({
        randomBytes: (size) => new Uint8Array(size),
        digest: (_algorithm, data) => Effect.succeed(data),
      }),
    ),
  );
  const app = HttpRouter.toWebHandler(
    remoteConsultRouteLayer.pipe(HttpRouter.provideRequest(dependencies)),
    { disableLogger: true },
  );
  const call = (body: unknown, authorization?: string) =>
    app.handler(
      new Request(`http://windows.test${REMOTE_CONSULT_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization === undefined ? {} : { authorization }),
        },
        body: JSON.stringify(body),
      }),
    );
  return { app, call };
}

describe("remote consult route", () => {
  it("answers a call from another computer's server", async () => {
    const { app, call } = fixture();
    try {
      const response = await call(
        { input: { action: "list_threads" }, caller },
        "Bearer host-token",
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        result: { action: "list_threads", threads: [] },
      });
    } finally {
      await app.dispose();
    }
  });

  it("passes a refusal back as an answer, not a transport failure", async () => {
    const { app, call } = fixture();
    try {
      const response = await call(
        {
          input: { action: "list_threads" },
          caller: { ...caller, environmentId: "env-windows" },
        },
        "Bearer host-token",
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { _tag: "WorkspaceConsultRefusedError" },
      });
    } finally {
      await app.dispose();
    }
  });

  it("refuses callers without a session or without operate access", async () => {
    const { app, call } = fixture();
    try {
      const body = { input: { action: "list_threads" }, caller };
      expect((await call(body)).status).toBe(401);
      expect((await call(body, "Bearer host-read-only")).status).toBe(403);
    } finally {
      await app.dispose();
    }
  });

  it("rejects something that is not a consult request and returns 413 for oversized bodies", async () => {
    const { app, call } = fixture();
    try {
      expect((await call({ hello: "world" }, "Bearer host-token")).status).toBe(400);
      expect(
        (
          await call(
            { input: { action: "list_threads" }, caller, pad: "x".repeat(600 * 1024) },
            "Bearer host-token",
          )
        ).status,
      ).toBe(413);
    } finally {
      await app.dispose();
    }
  });

  it("propagates structured usage-limit state on remote list_threads and ask refusals", async () => {
    const resetAt = "2099-08-20T12:00:00.000Z";
    const pausedThread = {
      id: ThreadId.make("thread-paused-win"),
      projectId: ProjectId.make("project-win"),
      title: "Windows build",
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      latestTurn: {
        turnId: "turn-1",
        state: "error",
        requestedAt: "2026-08-21T00:00:00.000Z",
        startedAt: "2026-08-21T00:00:00.000Z",
        completedAt: "2026-08-21T00:01:00.000Z",
        assistantMessageId: null,
      },
      createdAt: "2026-08-21T00:00:00.000Z",
      updatedAt: "2026-08-21T00:01:00.000Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      pendingWork: null,
      session: {
        threadId: ThreadId.make("thread-paused-win"),
        status: "error",
        providerName: "Claude",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: "You've hit your usage limit",
        updatedAt: "2026-08-21T00:01:00.000Z",
      },
      latestUserMessageAt: "2026-08-21T00:00:00.000Z",
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
    };
    const { app, call } = fixture({
      threads: [pausedThread],
      providers: [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          displayName: "Claude",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated", label: "Work" },
          checkedAt: "2026-08-21T00:01:00.000Z",
          availability: "available",
          accountUsageReportedAt: "2026-08-21T00:01:00.000Z",
          accountUsage: { rate_limits: { seven_day: { utilization: 100, resets_at: resetAt } } },
          models: [],
          slashCommands: [],
          skills: [],
        },
      ],
    });
    try {
      const listRes = await call(
        { input: { action: "list_threads" }, caller },
        "Bearer host-token",
      );
      expect(listRes.status).toBe(200);
      expect(await listRes.json()).toMatchObject({
        ok: true,
        result: {
          action: "list_threads",
          threads: [
            {
              threadId: "thread-paused-win",
              pausedOnUsageLimit: true,
              usageLimit: {
                reason: "usage-limit",
                providerInstanceId: "claudeAgent",
                resetsAt: resetAt,
              },
            },
          ],
        },
      });

      const askRes = await call(
        {
          input: { action: "ask", threadId: "thread-paused-win", question: "Any update?" },
          caller,
        },
        "Bearer host-token",
      );
      expect(askRes.status).toBe(200);
      const askBody = (await askRes.json()) as { ok: boolean; error: Record<string, unknown> };
      expect(askBody.ok).toBe(false);
      expect(askBody.error).toMatchObject({
        _tag: "WorkspaceConsultRefusedError",
        code: "usage_limit",
        usageLimit: {
          reason: "usage-limit",
          providerInstanceId: "claudeAgent",
          resetsAt: resetAt,
        },
      });
      expect(String(askBody.error.reason)).toContain("Do not keep retrying");
    } finally {
      await app.dispose();
    }
  });

  it("keeps a message for a waiting ticket, naming the computer and chat it came from", async () => {
    const builder = "vibe-item:item-1:abc";
    const kept: Array<BuilderMessage> = [];
    const { app, call } = fixture({
      kept,
      threads: [
        {
          id: builder,
          projectId: "project-1",
          title: "Publish the report",
          runtimeMode: "full-access",
          interactionMode: "agent",
          modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5" },
          archivedAt: null,
          latestTurn: null,
          session: null,
        },
      ],
    });
    try {
      const response = await call(
        { input: { action: "ask", threadId: builder, question: "All ten passed." }, caller },
        "Bearer host-token",
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        result: { action: "ask", delivery: "queued", answered: false },
      });
      expect(kept).toHaveLength(1);
      expect(kept[0]).toMatchObject({ threadId: builder, text: "All ten passed." });
      // This is what a wait for a chat on a connected computer is matched against.
      expect(parseRemoteThreadId(kept[0]!.senderThreadId)).toMatchObject({
        environmentId: "env-mac",
        threadId: "thread-on-mac",
      });
    } finally {
      await app.dispose();
    }
  });
});
