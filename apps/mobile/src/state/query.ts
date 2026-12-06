import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  buildEnvironmentQueryView,
  createEmptyEnvironmentQueryAtom,
  type EnvironmentQueryView,
} from "@t3tools/client-runtime/state/client-bindings";
import { type AsyncResult, type Atom } from "effect/unstable/reactivity";

export type { EnvironmentQueryView };

const EMPTY_ASYNC_RESULT_ATOM = createEmptyEnvironmentQueryAtom("mobile");

export function useEnvironmentQuery<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
): EnvironmentQueryView<A> {
  const selectedAtom = atom ?? EMPTY_ASYNC_RESULT_ATOM;
  const result = useAtomValue(selectedAtom);
  const refresh = useAtomRefresh(selectedAtom);
  return buildEnvironmentQueryView(atom, result, refresh);
}
