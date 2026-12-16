import { useAtom } from "@effect/atom-react";
import {
  EMPTY_SHARED_BACKEND_DRAFT,
  type SharedBackendDraft,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";

// Kept alive so a staged edit survives the settings search filtering the card
// away or the screen re-rendering. It is only ever applied or discarded on purpose.
const sharedBackendDraftAtom = Atom.family((environmentId: string) =>
  Atom.make<SharedBackendDraft>(EMPTY_SHARED_BACKEND_DRAFT).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-shared-backend-draft:${environmentId}`),
  ),
);

/** Unapplied Shared Backend provider edits for one environment. */
export function useSharedBackendDraft(environmentId: EnvironmentId) {
  return useAtom(sharedBackendDraftAtom(environmentId));
}
