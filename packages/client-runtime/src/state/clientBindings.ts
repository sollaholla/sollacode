import type { EnvironmentPresentation } from "../connection/index.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentCacheStore } from "../platform/persistence.ts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { createAgentModeAutoAnswerEnvironmentAtoms } from "./agentModeAutoAnswers.ts";
import { createAuthEnvironmentAtoms } from "./auth.ts";
import { createFilesystemEnvironmentAtoms } from "./filesystem.ts";
import { createGitEnvironmentAtoms } from "./git.ts";
import { createHostApprovalEnvironmentAtoms } from "./hostApproval.ts";
import { createOrchestrationEnvironmentAtoms } from "./orchestration.ts";
import { createPreviewEnvironmentAtoms } from "./preview.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";
import { type AtomCommandOptions, isEnvironmentQueryPending } from "./runtime.ts";
import { createSourceControlEnvironmentAtoms } from "./sourceControl.ts";
import { createTerminalEnvironmentAtoms } from "./terminal.ts";
import { createThreadArtifactEnvironmentAtoms } from "./threadArtifacts.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threads.ts";
import { createVcsActionManager, createVcsEnvironmentAtoms } from "./vcs.ts";
import { createVmAgentEnvironmentAtoms } from "./vmAgents.ts";

export interface EnvironmentQueryView<A> {
  readonly data: A | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
}

export interface ResolvedAtomCommandOptions {
  readonly label: string;
  readonly reportFailure: boolean;
  readonly reportDefect: boolean;
}

export function resolveAtomCommandOptions(
  options: string | AtomCommandOptions | undefined,
  fallbackLabel: string,
): ResolvedAtomCommandOptions {
  return {
    label: typeof options === "string" ? options : (options?.label ?? fallbackLabel),
    reportFailure: typeof options === "string" ? true : (options?.reportFailure ?? true),
    reportDefect: typeof options === "string" ? true : (options?.reportDefect ?? true),
  };
}

export function resolveAtomQueryRunnerOptions(
  options: string | AtomCommandOptions | undefined,
  atom: Pick<Atom.Atom<unknown>, "label">,
): ResolvedAtomCommandOptions {
  const explicitLabel = typeof options === "string" ? options : options?.label;
  return {
    label: explicitLabel ?? atom.label?.[0] ?? "atom query",
    reportFailure: typeof options === "string" ? true : (options?.reportFailure ?? true),
    reportDefect: typeof options === "string" ? true : (options?.reportDefect ?? true),
  };
}

export function formatEnvironmentQueryError(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "The environment request failed.";
}

export function buildEnvironmentQueryView<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
  result: AsyncResult.AsyncResult<A, E>,
  refresh: () => void,
): EnvironmentQueryView<A> {
  return {
    data: Option.getOrNull(AsyncResult.value(result)),
    error: result._tag === "Failure" ? formatEnvironmentQueryError(result.cause) : null,
    isPending: isEnvironmentQueryPending(atom, result),
    refresh,
  };
}

export function createEmptyEnvironmentQueryAtom(labelPrefix: string) {
  return Atom.make(AsyncResult.initial<never, never>(false)).pipe(
    Atom.withLabel(`${labelPrefix}-environment-query:empty`),
  );
}

export function createEmptyEnvironmentThreadAtom(labelPrefix: string) {
  return Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState, never>>(
    AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
  ).pipe(Atom.withLabel(`${labelPrefix}-environment-thread:empty`));
}

export function createEmptyThreadCreatorLabelAtom(labelPrefix: string) {
  return Atom.make<string | null>(null).pipe(
    Atom.withLabel(`${labelPrefix}-thread-creator-label:none`),
  );
}

export function createEmptyEnvironmentPresentationAtom(labelPrefix: string) {
  return Atom.make<EnvironmentPresentation | null>(null).pipe(
    Atom.withLabel(`${labelPrefix}-environment-presentation:empty`),
  );
}

/**
 * Single shared factory for all domain environment atom bindings shared across
 * web and mobile clients so neither client maintains drifting wiring copies.
 */
export function createClientEnvironmentBindings<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | EnvironmentCacheStore | R, E>,
) {
  return {
    agentModeAutoAnswers: createAgentModeAutoAnswerEnvironmentAtoms(runtime),
    auth: createAuthEnvironmentAtoms(runtime),
    filesystem: createFilesystemEnvironmentAtoms(runtime),
    git: createGitEnvironmentAtoms(runtime),
    hostApproval: createHostApprovalEnvironmentAtoms(runtime),
    orchestration: createOrchestrationEnvironmentAtoms(runtime),
    preview: createPreviewEnvironmentAtoms(runtime),
    review: createReviewEnvironmentAtoms(runtime),
    sourceControl: createSourceControlEnvironmentAtoms(runtime),
    terminal: createTerminalEnvironmentAtoms(runtime),
    threadArtifacts: createThreadArtifactEnvironmentAtoms(runtime),
    vcs: createVcsEnvironmentAtoms(runtime),
    vcsActionManager: createVcsActionManager(runtime),
    vmAgents: createVmAgentEnvironmentAtoms(runtime),
  };
}
