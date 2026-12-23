import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeBoardSteeringState,
} from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";
import { useCallback, useContext, useMemo, useSyncExternalStore } from "react";

import { subscribeNowMinute } from "../../hooks/useNowMinute";
import { environmentThreadShells } from "../../state/threads";
import { selectActiveAutoIntakeThreads } from "./VibeAutoIntakeCard";
import { resolveEffectiveBoardSteering } from "./VibeBoardSteerControl";

const NO_CHAT_ATOM = Atom.make(null).pipe(Atom.withLabel("vibe-board-chat:none"));

/**
 * A value read off an atom and the minute clock (for background work that went
 * quiet), re-rendering only when the answer changes. The board is large and its
 * chats update on every tool call, so it must not follow the chats themselves.
 */
function useChatValue<A, T extends string | boolean>(
  atom: Atom.Atom<A>,
  select: (value: A, nowMs: number) => T,
): T {
  const registry = useContext(RegistryContext);
  const subscribe = useCallback(
    (onChange: () => void) => {
      const stopAtom = registry.subscribe(atom, onChange);
      const stopClock = subscribeNowMinute(onChange);
      return () => {
        stopAtom();
        stopClock();
      };
    },
    [registry, atom],
  );
  const getSelected = () => select(registry.get(atom), Date.now());
  return useSyncExternalStore(subscribe, getSelected, getSelected);
}

/** Whether the board's steering run is still working. */
export function useBoardSteeringActive(
  environmentId: EnvironmentId,
  steering: VibeBoardSteeringState | null,
): boolean {
  const threadId = steering?.threadId ?? null;
  const atom = useMemo(
    () =>
      threadId === null
        ? NO_CHAT_ATOM
        : environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
    [environmentId, threadId],
  );
  return useChatValue(
    atom,
    (threadShell, nowMs) =>
      resolveEffectiveBoardSteering({ snapshotSteering: steering, threadShell, nowMs })?.active ??
      false,
  );
}

export interface ActiveAutoIntake {
  readonly threadId: ThreadId;
  readonly activeTurnId: string | null;
}

/** The project's working Auto-route chats, newest first. Each card follows its own chat's text. */
export function useActiveAutoIntakes(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): ReadonlyArray<ActiveAutoIntake> {
  const atom = useMemo(
    () =>
      environmentThreadShells.threadShellsForProjectRefsAtom([
        scopeProjectRef(environmentId, projectId),
      ]),
    [environmentId, projectId],
  );
  const key = useChatValue(atom, (threads, nowMs) =>
    JSON.stringify(
      selectActiveAutoIntakeThreads(threads, nowMs).map(
        (thread): ActiveAutoIntake => ({
          threadId: thread.id,
          activeTurnId: thread.session?.activeTurnId ?? null,
        }),
      ),
    ),
  );
  return useMemo(() => JSON.parse(key) as ReadonlyArray<ActiveAutoIntake>, [key]);
}
