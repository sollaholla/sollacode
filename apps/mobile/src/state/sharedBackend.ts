import { createSharedBackendEnvironmentAtoms } from "@t3tools/client-runtime/state/shared-backend";
import {
  selectThreadSharedBackendState,
  type ThreadSharedBackendState,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { Atom } from "effect/unstable/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

export const sharedBackendEnvironment = createSharedBackendEnvironmentAtoms(connectionAtomRuntime);

const KEY_SEPARATOR = "\u0000";

const threadStateFamily = Atom.family((key: string) => {
  const separatorIndex = key.indexOf(KEY_SEPARATOR);
  const environmentId = key.slice(0, separatorIndex) as EnvironmentId;
  const threadId = key.slice(separatorIndex + 1);
  return Atom.make((get): ThreadSharedBackendState | null =>
    selectThreadSharedBackendState(
      get(sharedBackendEnvironment.statusValueAtom(environmentId)),
      threadId,
    ),
  ).pipe(
    // The pool publishes a fresh snapshot on every pool change; structural
    // equality keeps subscribers quiet unless this thread's state moved.
    Atom.withEquality<ThreadSharedBackendState | null>(Equal.equals),
    Atom.withLabel(`environment-data:shared-backend:thread:${environmentId}:${threadId}`),
  );
});

const emptyThreadStateAtom = Atom.make<ThreadSharedBackendState | null>(null).pipe(
  Atom.withLabel("environment-data:shared-backend:thread:empty"),
);

/**
 * Shared Backend queue/slot state for one thread. Re-renders only when that
 * thread's own state changes, not on other threads' pool activity.
 */
export function sharedBackendThreadStateAtom(
  environmentId: EnvironmentId | null | undefined,
  threadId: ThreadId | string | null | undefined,
) {
  if (!environmentId || !threadId) {
    return emptyThreadStateAtom;
  }
  return threadStateFamily(`${environmentId}${KEY_SEPARATOR}${threadId}`);
}
