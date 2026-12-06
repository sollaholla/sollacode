import { RegistryContext } from "@effect/atom-react";
import {
  normalizeAtomQueryRunnerOptions,
  runAtomQueryTarget,
} from "@t3tools/client-runtime/state/client-bindings";
import type { AtomCommandOptions, AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { type AsyncResult, type Atom } from "effect/unstable/reactivity";
import { useCallback, useContext } from "react";

export function useAtomQueryRunner<T, A, E>(
  family: (target: T) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  options?: string | AtomCommandOptions,
): (target: T) => Promise<AtomCommandResult<A, E>> {
  const registry = useContext(RegistryContext);
  const { label, reportFailure, reportDefect } = normalizeAtomQueryRunnerOptions(options);

  return useCallback(
    (target: T) =>
      runAtomQueryTarget(registry, family, target, { label, reportFailure, reportDefect }),
    [family, label, registry, reportDefect, reportFailure],
  );
}
