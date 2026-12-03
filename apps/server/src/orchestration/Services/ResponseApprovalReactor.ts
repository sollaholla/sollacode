/**
 * ResponseApprovalReactor - automatically surfaces a "Waiting for approval"
 * card and notification when a settled agent or thread reply ends with or
 * contains a user-directed question.
 *
 * @module ResponseApprovalReactor
 */
import type * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import type * as Scope from "effect/Scope";

export interface ResponseApprovalReactorShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly drain: Effect.Effect<void>;
}

export class ResponseApprovalReactor extends Context.Service<
  ResponseApprovalReactor,
  ResponseApprovalReactorShape
>()("t3/orchestration/Services/ResponseApprovalReactor") {}
