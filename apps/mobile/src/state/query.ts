import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentQueryBinding,
  type EnvironmentQueryView,
} from "@t3tools/client-runtime/state/client-bindings";
import { type AsyncResult, type Atom } from "effect/unstable/reactivity";

export type { EnvironmentQueryView };

const queryBinding = createEnvironmentQueryBinding("mobile");

export function useEnvironmentQuery<A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
): EnvironmentQueryView<A> {
  const selectedAtom = queryBinding.selectAtom(atom);
  return queryBinding.buildView(atom, useAtomValue(selectedAtom), useAtomRefresh(selectedAtom));
}
