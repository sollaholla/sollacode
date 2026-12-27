import { isVibeWorkerThreadId, type VibeError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { VibeBoardsShape } from "./VibeBoards.ts";
import type { BuilderMessage } from "./waits.ts";

export type SendOrHoldResult<A> =
  | { readonly held: true; readonly itemTitle: string }
  | { readonly held: false; readonly sent: A };

/** What a chat is told about a message that was kept. */
export const heldMessageDetail = (itemTitle: string) =>
  `Saved, so do not send it again. The Vibe ticket "${itemTitle}" is waiting without an agent slot, and its Builder reads this when the ticket goes on.`;

/**
 * Hands one chat's message to `send`, unless it is for the Builder of a ticket that waits. That one
 * is kept and read when the ticket goes on, so it starts no work outside the board's agent slots.
 * Every way for a chat to write to another has to go through here. `boards` is absent in tests and
 * on servers without Vibe, where nothing waits.
 */
export const sendOrHold = <A, E, R, E2>(input: {
  readonly boards: Option.Option<Pick<VibeBoardsShape, "relayToBuilder">>;
  readonly message: BuilderMessage;
  readonly send: Effect.Effect<A, E, R>;
  /** The board refused to keep the message, or could not be read. */
  readonly onBoardError: (error: VibeError) => E2;
}): Effect.Effect<SendOrHoldResult<A>, E | E2, R> =>
  Effect.gen(function* () {
    const { boards, message, send, onBoardError } = input;
    if (Option.isNone(boards) || !isVibeWorkerThreadId(message.threadId)) {
      return { held: false, sent: yield* send };
    }
    // The send's own failure stays apart from the board's.
    const outcome = yield* boards.value
      .relayToBuilder(message, Effect.result(send))
      .pipe(Effect.mapError(onBoardError));
    return outcome.held ? outcome : { held: false, sent: yield* Effect.fromResult(outcome.sent) };
  });
