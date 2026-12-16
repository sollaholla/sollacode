import { useAtomValue } from "@effect/atom-react";
import {
  EMPTY_SHARED_BACKEND_DRAFT,
  type SharedBackendDraft,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";
import { useCallback } from "react";

import { appAtomRegistry } from "../rpc/atomRegistry";

// Kept alive so a staged edit survives Settings tabs, a Chat Mode flip, or the
// provider cards unmounting. It is only ever applied or discarded on purpose.
const sharedBackendDraftAtom = Atom.family((environmentKey: string) =>
  Atom.make<SharedBackendDraft>(EMPTY_SHARED_BACKEND_DRAFT).pipe(
    Atom.keepAlive,
    Atom.withLabel(`shared-backend-draft:${environmentKey}`),
  ),
);

function draftKey(environmentId: EnvironmentId | null): string {
  return environmentId ?? "local";
}

/**
 * Unapplied Shared Backend provider edits for one environment, plus a setter
 * that takes the next draft or an updater.
 */
export function useSharedBackendDraft(
  environmentId: EnvironmentId | null,
): readonly [
  SharedBackendDraft,
  (next: SharedBackendDraft | ((current: SharedBackendDraft) => SharedBackendDraft)) => void,
] {
  const atom = sharedBackendDraftAtom(draftKey(environmentId));
  const draft = useAtomValue(atom);
  const setDraft = useCallback(
    (next: SharedBackendDraft | ((current: SharedBackendDraft) => SharedBackendDraft)) => {
      const value = typeof next === "function" ? next(appAtomRegistry.get(atom)) : next;
      appAtomRegistry.set(atom, value);
    },
    [atom],
  );
  return [draft, setDraft] as const;
}
