import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, VibeBoardSteeringState } from "@t3tools/contracts";
import { useCallback, useContext, useMemo, useSyncExternalStore } from "react";

import { subscribeNowMinute } from "../../hooks/useNowMinute";
import { environmentThreadShells } from "../../state/threads";
import { resolveEffectiveBoardSteering } from "./VibeBoardSteerControl";

/**
 * Whether the board's steering run is still working. Follows the steering chat
 * and the minute clock (for stale background work), but re-renders only when
 * the answer changes, not on each of the chat's tool calls.
 */
export function useBoardSteeringActive(
  environmentId: EnvironmentId,
  steering: VibeBoardSteeringState | null,
): boolean {
  const registry = useContext(RegistryContext);
  const threadId = steering?.threadId ?? null;
  const shellAtom = useMemo(
    () =>
      threadId === null
        ? null
        : environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
    [environmentId, threadId],
  );
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (shellAtom === null) return () => {};
      const stopShell = registry.subscribe(shellAtom, onChange);
      const stopClock = subscribeNowMinute(onChange);
      return () => {
        stopShell();
        stopClock();
      };
    },
    [registry, shellAtom],
  );
  const isActive = () =>
    shellAtom !== null &&
    (resolveEffectiveBoardSteering({
      snapshotSteering: steering,
      threadShell: registry.get(shellAtom),
      nowMs: Date.now(),
    })?.active ??
      false);
  return useSyncExternalStore(subscribe, isActive, isActive);
}
