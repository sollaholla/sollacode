import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthAdministrativeScopes,
  AuthSessionId,
  CommandId,
  EnvironmentHttpApi,
  ProjectId,
  ThreadId,
  type OrchestrationCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Etag, HttpRouter } from "effect/unstable/http";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import { vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { authHttpApiLayer, environmentAuthenticatedAuthLayer } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  makeOrchestrationCommandLifecycleDispatcher,
  type OrchestrationDispatchLifecycleDeps,
} from "./dispatchCommandWithLifecycle.ts";
import { orchestrationHttpApiLayer } from "./http.ts";
import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";

describe("HTTP orchestration dispatch lifecycle parity", () => {
  it.effect(
    "queues commands through ServerRuntimeStartup and stops active session + closes terminals on thread.archive",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationCommand> = [];
        let enqueueCount = 0;
        const closeTerminals = vi.fn(() => Effect.void);

        const threadId = ThreadId.make("thread-archive-http");
        const projectId = ProjectId.make("project-archive-http");

        const runtimeLayer = Layer.mergeAll(
          Layer.mock(EnvironmentAuth.EnvironmentAuth)({
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: AuthSessionId.make("http-dispatch-session"),
                subject: "studio-mac",
                method: "bearer-access-token" as const,
                scopes: [...AuthAdministrativeScopes],
              }),
          }),
          Layer.mock(ProjectionSnapshotQuery)({
            getThreadShellById: (requestedId) =>
              Effect.succeed(
                requestedId === threadId
                  ? Option.some({
                      id: threadId,
                      projectId,
                      title: "Active Thread",
                      session: {
                        threadId,
                        status: "running",
                        providerName: "codex",
                        runtimeMode: "full-access",
                        activeTurnId: null,
                        lastError: null,
                        updatedAt: "2026-01-01T00:00:00.000Z",
                      },
                    } as never)
                  : Option.none(),
              ),
          }),
          Layer.mock(OrchestrationEngineService)({
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: dispatched.length };
              }),
          }),
          Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
            enqueueCommand: (effect) => {
              enqueueCount += 1;
              return effect;
            },
          }),
          Layer.mock(TerminalManager.TerminalManager)({
            close: closeTerminals,
          }),
        );

        const requestDepsLayer = Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-http-dispatch-test-" }),
          WorkspacePaths.layer,
        ).pipe(Layer.provideMerge(NodeServices.layer));

        const apiLayer = HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
          Layer.provide(orchestrationHttpApiLayer),
          Layer.provide(authHttpApiLayer),
          Layer.provide(
            HttpApiBuilder.group(EnvironmentHttpApi, "metadata", (handlers) =>
              handlers.handle("descriptor", () => Effect.die("unused")),
            ),
          ),
          Layer.provide(environmentAuthenticatedAuthLayer),
          Layer.provide(Layer.mock(SessionStore.SessionStore)({ cookieName: "t3_session" })),
          Layer.provide(runtimeLayer),
          HttpRouter.provideRequest(requestDepsLayer),
          Layer.provide(requestDepsLayer),
          Layer.provide(Etag.layerWeak),
          Layer.provide(NodeHttpPlatform.layer),
          Layer.provide(NodeServices.layer),
        );

        const app = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
        yield* Effect.ensuring(
          Effect.gen(function* () {
            const response = yield* Effect.promise(() =>
              app.handler(
                new Request("http://studio.test/api/orchestration/dispatch", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: "Bearer test-token",
                  },
                  body: `{"type":"thread.archive","commandId":"${CommandId.make("cmd-archive-1")}","threadId":"${threadId}","createdAt":"2026-01-01T00:00:00.000Z"}`,
                }),
              ),
            );
            expect(response.status).toBe(200);
            expect(enqueueCount).toBe(2);
            expect(dispatched.map((cmd) => cmd.type)).toEqual([
              "thread.archive",
              "thread.session.stop",
            ]);
            expect(closeTerminals).toHaveBeenCalledWith({ threadId });
          }),
          Effect.promise(() => app.dispose()),
        );
      }),
  );
});

it.effect("rechecks Vibe assignment after startup before manual and queued sends", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("vibe-item:one:run");
    const calls: string[] = [];
    let active = false;
    const dispatcher = makeOrchestrationCommandLifecycleDispatcher({
      orchestrationEngine: {
        dispatch: (command: OrchestrationCommand) =>
          Effect.sync(() => {
            calls.push(command.type);
            return { sequence: 1 };
          }),
      },
      startup: {
        enqueueCommand: (effect: Effect.Effect<unknown>) =>
          Effect.suspend(() => {
            active = true;
            return effect;
          }),
      },
      projectionSnapshotQuery: { getThreadShellById: () => Effect.succeed(Option.none()) },
      vibeStore: {
        getActiveComposerLockForThread: () =>
          Effect.succeed(active ? { message: "Sending is disabled." } : null),
      },
    } as unknown as OrchestrationDispatchLifecycleDeps);
    const send = (type: string) =>
      dispatcher.dispatchNormalizedCommandWithLifecycle({
        type,
        threadId,
        message: { messageId: "manual" },
      } as OrchestrationCommand);
    for (const type of ["thread.turn.start", "thread.queued-message.send-now"]) {
      active = false;
      yield* Effect.flip(send(type));
    }
    const allowed = [
      "thread.turn.interrupt",
      "thread.user-input.respond",
      "thread.approval.respond",
    ];
    for (const type of allowed) yield* send(type);
    expect(calls).toEqual(allowed);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-vibe-lock-" }),
        WorkspacePaths.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);
