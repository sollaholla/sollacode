import type {
  EnvironmentId,
  OrchestrationShellSnapshot,
  ScopedThreadRef,
  ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import type * as Crypto from "effect/Crypto";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/unstable/reactivity";

import type { EnvironmentPresentation } from "../connection/index.ts";
import type { SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { DeferredThreadCommandStore, EnvironmentCacheStore } from "../platform/persistence.ts";
import { createAgentModeAutoAnswerEnvironmentAtoms } from "./agentModeAutoAnswers.ts";
import { createAuthEnvironmentAtoms } from "./auth.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { createFilesystemEnvironmentAtoms } from "./filesystem.ts";
import { createGitEnvironmentAtoms } from "./git.ts";
import { createHostApprovalEnvironmentAtoms } from "./hostApproval.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { createOrchestrationEnvironmentAtoms } from "./orchestration.ts";
import { createEnvironmentPresentationAtoms } from "./presentation.ts";
import { createPreviewEnvironmentAtoms } from "./preview.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";
import {
  type AtomCommandOptions,
  type AtomCommandResult,
  executeAtomQuery,
  isEnvironmentQueryPending,
} from "./runtime.ts";
import { createSourceControlEnvironmentAtoms } from "./sourceControl.ts";
import { createTerminalEnvironmentAtoms } from "./terminal.ts";
import { createThreadArtifactEnvironmentAtoms } from "./threadArtifacts.ts";
import { createVibeEnvironmentAtoms } from "./vibe.ts";
import { createThreadCreatorLabelAtoms, type ThreadCreatorShell } from "./threadProvenance.ts";
import {
  createEnvironmentThreadActivityContentCommand,
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadHistoryCommand,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  createThreadEnvironmentAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  type ThreadSnapshotLoader,
} from "./threads.ts";
import { createVcsActionManager, createVcsEnvironmentAtoms } from "./vcs.ts";
import { createVmAgentEnvironmentAtoms, type VmAgentRegistryView } from "./vmAgents.ts";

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

export interface NormalizedAtomQueryRunnerOptions {
  readonly label: string | undefined;
  readonly reportFailure: boolean;
  readonly reportDefect: boolean;
}

export function normalizeAtomQueryRunnerOptions(
  options: string | AtomCommandOptions | NormalizedAtomQueryRunnerOptions | undefined,
): NormalizedAtomQueryRunnerOptions {
  return {
    label: typeof options === "string" ? options : options?.label,
    reportFailure: typeof options === "string" ? true : (options?.reportFailure ?? true),
    reportDefect: typeof options === "string" ? true : (options?.reportDefect ?? true),
  };
}

export function resolveAtomCommandOptions(
  options: string | AtomCommandOptions | undefined,
  fallbackLabel: string,
): ResolvedAtomCommandOptions {
  const normalized = normalizeAtomQueryRunnerOptions(options);
  return {
    label: normalized.label ?? fallbackLabel,
    reportFailure: normalized.reportFailure,
    reportDefect: normalized.reportDefect,
  };
}

export function resolveAtomQueryRunnerOptions(
  options: string | AtomCommandOptions | NormalizedAtomQueryRunnerOptions | undefined,
  atom: Pick<Atom.Atom<unknown>, "label">,
): ResolvedAtomCommandOptions {
  const normalized = normalizeAtomQueryRunnerOptions(options);
  return {
    label: normalized.label ?? atom.label?.[0] ?? "atom query",
    reportFailure: normalized.reportFailure,
    reportDefect: normalized.reportDefect,
  };
}

export function runAtomQueryTarget<T, A, E>(
  registry: AtomRegistry.AtomRegistry,
  family: (target: T) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  target: T,
  options?: string | AtomCommandOptions | NormalizedAtomQueryRunnerOptions,
): Promise<AtomCommandResult<A, E>> {
  const atom = family(target);
  return executeAtomQuery(registry, atom, resolveAtomQueryRunnerOptions(options, atom));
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

export function createEnvironmentQueryBinding(labelPrefix: string) {
  const emptyAtom: Atom.Atom<AsyncResult.AsyncResult<never, never>> =
    createEmptyEnvironmentQueryAtom(labelPrefix);
  return {
    emptyAtom,
    selectAtom: <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null) => atom ?? emptyAtom,
    buildView: buildEnvironmentQueryView,
  };
}

export function createEmptyEnvironmentThreadAtom(labelPrefix: string) {
  return Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState, never>>(
    AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
  ).pipe(Atom.withLabel(`${labelPrefix}-environment-thread:empty`));
}

export function readEnvironmentThreadState<E>(
  result: AsyncResult.AsyncResult<EnvironmentThreadState, E>,
): EnvironmentThreadState {
  return Option.getOrElse(AsyncResult.value(result), () => EMPTY_ENVIRONMENT_THREAD_STATE);
}

/**
 * Shared client-side thread atom and command wiring used by web and mobile
 * so thread state, detail, shell, and history bindings stay in sync.
 */
export function createClientThreadBindings<R, E>(input: {
  readonly labelPrefix: string;
  readonly runtime: Atom.AtomRuntime<
    | EnvironmentRegistry
    | EnvironmentCacheStore
    | ThreadSnapshotLoader
    | Crypto.Crypto
    | DeferredThreadCommandStore
    | R,
    E
  >;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationShellSnapshot | null>;
}) {
  const threadEnvironment = createThreadEnvironmentAtoms(input.runtime);
  const loadThreadHistory = createEnvironmentThreadHistoryCommand(input.runtime);
  const loadThreadActivityContent = createEnvironmentThreadActivityContentCommand(input.runtime);
  const environmentThreads = createEnvironmentThreadStateAtoms(input.runtime);
  const environmentThreadDetails = createEnvironmentThreadDetailAtoms(environmentThreads.stateAtom);
  const environmentThreadShells = createEnvironmentThreadShellAtoms({
    catalogValueAtom: input.catalogValueAtom,
    snapshotAtom: input.snapshotAtom,
  });
  const emptyThreadStateAtom: Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, never>> =
    createEmptyEnvironmentThreadAtom(input.labelPrefix);

  return {
    threadEnvironment,
    loadThreadHistory,
    loadThreadActivityContent,
    environmentThreads,
    environmentThreadDetails,
    environmentThreadShells,
    selectThreadStateAtom: (environmentId: EnvironmentId | null, threadId: ThreadId | null) =>
      environmentId !== null && threadId !== null
        ? environmentThreads.stateAtom(environmentId, threadId)
        : emptyThreadStateAtom,
  };
}

export function createEmptyThreadCreatorLabelAtom(labelPrefix: string) {
  return Atom.make<string | null>(null).pipe(
    Atom.withLabel(`${labelPrefix}-thread-creator-label:none`),
  );
}

export function createClientThreadCreatorLabelBinding(input: {
  readonly labelPrefix: string;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<ThreadCreatorShell | null>;
  readonly agents: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<VmAgentRegistryView, unknown>>;
}) {
  const creatorLabelAtom = createThreadCreatorLabelAtoms({
    threadShellAtom: input.threadShellAtom,
    agentsAtom: (environmentId) => input.agents({ environmentId, input: {} }),
  });
  const emptyAtom: Atom.Atom<string | null> = createEmptyThreadCreatorLabelAtom(input.labelPrefix);
  return {
    creatorLabelAtom,
    selectLabelAtom: (
      thread: Pick<EnvironmentThreadShell, "environmentId" | "createdByThreadId">,
    ): Atom.Atom<string | null> =>
      thread.createdByThreadId == null
        ? emptyAtom
        : creatorLabelAtom({
            environmentId: thread.environmentId,
            threadId: thread.createdByThreadId,
          }),
  };
}

export function createEmptyEnvironmentPresentationAtom(labelPrefix: string) {
  return Atom.make<EnvironmentPresentation | null>(null).pipe(
    Atom.withLabel(`${labelPrefix}-environment-presentation:empty`),
  );
}

export function createClientPresentationBindings<E>(input: {
  readonly labelPrefix: string;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const environmentPresentations = createEnvironmentPresentationAtoms({
    catalogValueAtom: input.catalogValueAtom,
    stateAtom: input.stateAtom,
    serverConfigValueAtom: input.serverConfigValueAtom,
  });
  const emptyPresentationAtom: Atom.Atom<EnvironmentPresentation | null> =
    createEmptyEnvironmentPresentationAtom(input.labelPrefix);
  const isReadyAtom = Atom.make((get) => get(input.catalogValueAtom).isReady).pipe(
    Atom.withLabel(`${input.labelPrefix}-environment-presentation:ready`),
  );
  return {
    environmentPresentations,
    isReadyAtom,
    selectPresentationAtom: (
      environmentId: EnvironmentId | null,
    ): Atom.Atom<EnvironmentPresentation | null> =>
      environmentId === null
        ? emptyPresentationAtom
        : environmentPresentations.presentationAtom(environmentId),
  };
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
    vibe: createVibeEnvironmentAtoms(runtime),
    vmAgents: createVmAgentEnvironmentAtoms(runtime),
  };
}
