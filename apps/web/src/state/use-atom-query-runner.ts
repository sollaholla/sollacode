import { RegistryContext } from "@effect/atom-react";
import { resolveAtomQueryRunnerOptions } from "@t3tools/client-runtime/state/client-bindings";
import {
  executeAtomQuery,
  type AtomCommandOptions,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { type AsyncResult, type Atom } from "effect/unstable/reactivity";
import { useCallback, useContext } from "react";

export function useAtomQueryRunner<T, A, E>(
  family: (target: T) => Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  options?: string | AtomCommandOptions,
): (target: T) => Promise<AtomCommandResult<A, E>> {
  const registry = useContext(RegistryContext);
  const explicitLabel = typeof options === "string" ? options : options?.label;
  const reportFailure = typeof options === "string" ? true : (options?.reportFailure ?? true);
  const reportDefect = typeof options === "string" ? true : (options?.reportDefect ?? true);

  return useCallback(
    (target: T) => {
      const atom = family(target);
      return executeAtomQuery(
        registry,
        atom,
        resolveAtomQueryRunnerOptions(
          {
            ...(explicitLabel !== undefined ? { label: explicitLabel } : {}),
            reportFailure,
            reportDefect,
          },
          atom,
        ),
      );
    },
    [explicitLabel, family, registry, reportDefect, reportFailure],
  );
}
