import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  AuthTerminalOperateScope,
  EnvironmentAuthorizationError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { enforceRpcGroupScopes, makeWsRpcSessionContext } from "./shared.ts";

function makeSession(
  scopes: ReadonlyArray<EnvironmentAuth.AuthenticatedSession["scopes"][number]>,
): EnvironmentAuth.AuthenticatedSession {
  return {
    sessionId: AuthSessionId.make("sess-test"),
    subject: "paired-client",
    method: "bearer-access-token",
    scopes: [...scopes],
  };
}

describe("enforceRpcGroupScopes", () => {
  it.effect(
    "blocks unwrapped shell.runExecutable and shell.inspectExecutable handlers when required scopes are missing",
    () =>
      Effect.gen(function* () {
        let runInvoked = false;
        let inspectInvoked = false;

        const readOnlyCtx = yield* makeWsRpcSessionContext(makeSession([AuthAccessReadScope]));

        const rawHandlers = {
          [WS_METHODS.shellInspectExecutable]: (_input: { readonly path: string }) =>
            Effect.sync(() => {
              inspectInvoked = true;
              return { executable: false as const };
            }) as Effect.Effect<{ readonly executable: false }, EnvironmentAuthorizationError>,
          [WS_METHODS.shellRunExecutable]: (_input: {
            readonly confirmationId: string;
            readonly fileName: string;
          }) =>
            Effect.sync(() => {
              runInvoked = true;
              return undefined;
            }) as Effect.Effect<void, EnvironmentAuthorizationError>,
        };

        const guarded = enforceRpcGroupScopes(readOnlyCtx, rawHandlers);

        const inspectExit = yield* Effect.exit(
          guarded[WS_METHODS.shellInspectExecutable]({ path: "/bin/sh" }),
        );
        expect(inspectExit._tag).toBe("Failure");
        expect(inspectInvoked).toBe(false);
        if (inspectExit._tag === "Failure") {
          const firstReason = inspectExit.cause.reasons[0];
          expect(firstReason?._tag).toBe("Fail");
          const err = firstReason?._tag === "Fail" ? firstReason.error : null;
          expect(err).toBeInstanceOf(EnvironmentAuthorizationError);
          expect((err as EnvironmentAuthorizationError).requiredScope).toBe(
            AuthOrchestrationReadScope,
          );
        }

        const runExit = yield* Effect.exit(
          guarded[WS_METHODS.shellRunExecutable]({ confirmationId: "id", fileName: "run.sh" }),
        );
        expect(runExit._tag).toBe("Failure");
        expect(runInvoked).toBe(false);
        if (runExit._tag === "Failure") {
          const firstReason = runExit.cause.reasons[0];
          const err = firstReason?._tag === "Fail" ? firstReason.error : null;
          expect(err).toBeInstanceOf(EnvironmentAuthorizationError);
          expect((err as EnvironmentAuthorizationError).requiredScope).toBe(
            AuthTerminalOperateScope,
          );
        }

        // With required scopes granted, both handlers execute normally.
        const privilegedCtx = yield* makeWsRpcSessionContext(
          makeSession([AuthOrchestrationReadScope, AuthTerminalOperateScope]),
        );
        const privilegedGuarded = enforceRpcGroupScopes(privilegedCtx, rawHandlers);
        yield* privilegedGuarded[WS_METHODS.shellInspectExecutable]({ path: "/bin/sh" });
        yield* privilegedGuarded[WS_METHODS.shellRunExecutable]({
          confirmationId: "id",
          fileName: "run.sh",
        });
        expect(inspectInvoked).toBe(true);
        expect(runInvoked).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects unauthorized stream RPCs with Stream.fail rather than running the handler",
    () =>
      Effect.gen(function* () {
        let streamInvoked = false;
        const ctx = yield* makeWsRpcSessionContext(makeSession([AuthAccessReadScope]));
        const rawStreamHandlers = {
          [WS_METHODS.subscribeServerConfig]: (_input: Record<string, never>) => {
            streamInvoked = true;
            return Stream.empty as Stream.Stream<never, EnvironmentAuthorizationError>;
          },
        };

        const guarded = enforceRpcGroupScopes(ctx, rawStreamHandlers);

        const stream = guarded[WS_METHODS.subscribeServerConfig]({});
        const exit = yield* Effect.exit(Stream.runDrain(stream));
        expect(streamInvoked).toBe(false);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          const firstReason = exit.cause.reasons[0];
          const err = firstReason?._tag === "Fail" ? firstReason.error : null;
          expect(err).toBeInstanceOf(EnvironmentAuthorizationError);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
