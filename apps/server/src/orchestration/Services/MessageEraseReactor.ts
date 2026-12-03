/**
 * MessageEraseReactor - scrubs every stored copy of a message the person erased.
 *
 * @module MessageEraseReactor
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export interface MessageEraseReactorShape {
  /** Start reacting to erase markers, and finish any a restart cut short. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  /** Resolves when the queue is empty and idle. For tests. */
  readonly drain: Effect.Effect<void>;
}

export class MessageEraseReactor extends Context.Service<
  MessageEraseReactor,
  MessageEraseReactorShape
>()("t3/orchestration/Services/MessageEraseReactor") {}
