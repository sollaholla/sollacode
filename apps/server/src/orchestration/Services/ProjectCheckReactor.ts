/**
 * ProjectCheckReactor - runs a project's "Check before finishing" action after
 * a non-Claude turn that edited files, sending failure output back to the agent
 * so every provider honors the check.
 *
 * @module ProjectCheckReactor
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export interface ProjectCheckReactorShape {
  /** Start observing provider runtime events for completed file-editing turns. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  /** Resolves when queued events and any in-flight project checks have finished. For tests. */
  readonly drain: Effect.Effect<void>;
}

export class ProjectCheckReactor extends Context.Service<
  ProjectCheckReactor,
  ProjectCheckReactorShape
>()("t3/orchestration/Services/ProjectCheckReactor") {}
