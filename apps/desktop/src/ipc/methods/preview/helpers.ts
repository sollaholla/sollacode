import { DesktopPreviewTabInputSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as PreviewManager from "../../../preview/Manager.ts";
import * as DesktopIpc from "../../DesktopIpc.ts";

export const tabMethod = (
  channel: string,
  name: string,
  invoke: (
    manager: PreviewManager.PreviewManager["Service"],
    tabId: string,
  ) => Effect.Effect<void, PreviewManager.PreviewManagerError>,
) =>
  DesktopIpc.makeIpcMethod({
    channel,
    payload: DesktopPreviewTabInputSchema,
    result: Schema.Void,
    handler: Effect.fn(name)(function* ({ tabId }) {
      const manager = yield* PreviewManager.PreviewManager;
      yield* invoke(manager, tabId);
    }),
  });

/**
 * Interrupts focus-taking input when its server caller has already stopped
 * waiting. Without carrying the deadline across IPC, a request parked behind
 * push-to-talk could time out remotely and still click or type after release.
 */
export const runAutomationInputBeforeExpiry = <A, E, R>(input: {
  readonly operation: "click" | "drag" | "contextMenu" | "type" | "press" | "credentialFill";
  readonly tabId: string;
  readonly expiresAt: number | undefined;
  readonly effect: Effect.Effect<A, E, R>;
}): Effect.Effect<A, E | PreviewManager.PreviewOperationError, R> => {
  const expiresAt = input.expiresAt;
  if (expiresAt === undefined) return input.effect;
  return Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const remainingMs = expiresAt - now;
    if (remainingMs <= 0) {
      return yield* new PreviewManager.PreviewOperationError({
        operation: `automation.${input.operation}.requestExpired`,
        tabId: input.tabId,
        cause: new Error("Preview automation request expired before input could be dispatched."),
      });
    }
    const result = yield* input.effect.pipe(Effect.timeoutOption(remainingMs));
    return yield* Option.match(result, {
      onNone: () =>
        Effect.fail(
          new PreviewManager.PreviewOperationError({
            operation: `automation.${input.operation}.requestExpired`,
            tabId: input.tabId,
            cause: new Error(
              "Preview automation request expired before input could be dispatched.",
            ),
          }),
        ),
      onSome: Effect.succeed,
    });
  });
};
