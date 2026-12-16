import { useAtomValue } from "@effect/atom-react";
import {
  createSharedBackendEnvironmentAtoms,
  INITIAL_SHARED_BACKEND_ENVIRONMENT_STATE,
  type SetSharedBackendInstanceModelInput,
  type SharedBackendEnvironmentState,
} from "@t3tools/client-runtime/state/shared-backend";
import type {
  ChatMode,
  EnvironmentId,
  SharedBackendRotatePoolInput,
  SharedBackendSetConcurrencyInput,
  SharedBackendStatusSnapshot,
  SharedBackendStopPoolInput,
} from "@t3tools/contracts";
import { Atom } from "effect/unstable/reactivity";
import { useCallback, useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useAtomCommand } from "./use-atom-command";

export const sharedBackendEnvironment = createSharedBackendEnvironmentAtoms(connectionAtomRuntime);

const EMPTY_SHARED_BACKEND_STATE_ATOM = Atom.make<SharedBackendEnvironmentState>(
  INITIAL_SHARED_BACKEND_ENVIRONMENT_STATE,
).pipe(Atom.withLabel("web-shared-backend:state:empty"));

const EMPTY_SHARED_BACKEND_SNAPSHOT_ATOM = Atom.make<SharedBackendStatusSnapshot | null>(null).pipe(
  Atom.withLabel("web-shared-backend:snapshot:empty"),
);

/**
 * Reads live Shared Backend environment state (support, stale flag, snapshot)
 * for one environment. When `enabled` is `false`, returns the idle initial
 * state without opening a live subscription.
 */
export function useSharedBackendEnvironmentState(
  environmentId: EnvironmentId | null,
  enabled = true,
): SharedBackendEnvironmentState {
  return useAtomValue(
    enabled && environmentId !== null
      ? sharedBackendEnvironment.stateValueAtom(environmentId)
      : EMPTY_SHARED_BACKEND_STATE_ATOM,
  );
}

/**
 * Reads the live `SharedBackendStatusSnapshot` for one environment. Pass
 * `enabled = false` in Standard mode so surfaces incur zero subscription overhead.
 */
export function useSharedBackendSnapshot(
  environmentId: EnvironmentId | null,
  enabled = true,
): SharedBackendStatusSnapshot | null {
  return useAtomValue(
    enabled && environmentId !== null
      ? sharedBackendEnvironment.statusValueAtom(environmentId)
      : EMPTY_SHARED_BACKEND_SNAPSHOT_ATOM,
  );
}

/**
 * Returns memoized Shared Backend command callbacks scoped to `environmentId`.
 * Reusable across main chats, draft chats, side chats, Settings, Command
 * Palette, and any future Solla Code surface.
 */
export function useSharedBackendCommands(environmentId: EnvironmentId | null) {
  const runSetChatMode = useAtomCommand(sharedBackendEnvironment.setChatMode);
  const runSetConcurrency = useAtomCommand(sharedBackendEnvironment.setSharedBackendConcurrency);
  const runSetInstanceModel = useAtomCommand(
    sharedBackendEnvironment.setSharedBackendInstanceModel,
  );
  const runRotatePool = useAtomCommand(sharedBackendEnvironment.rotateSharedBackendPool);
  const runStopPool = useAtomCommand(sharedBackendEnvironment.stopSharedBackendPool);

  const setChatMode = useCallback(
    async (mode: ChatMode) => {
      if (environmentId === null) return null;
      return runSetChatMode({ environmentId, input: { mode } });
    },
    [environmentId, runSetChatMode],
  );

  const setConcurrency = useCallback(
    async (input: SharedBackendSetConcurrencyInput) => {
      if (environmentId === null) return null;
      return runSetConcurrency({ environmentId, input });
    },
    [environmentId, runSetConcurrency],
  );

  const setInstanceModel = useCallback(
    async (input: SetSharedBackendInstanceModelInput) => {
      if (environmentId === null) return null;
      return runSetInstanceModel({ environmentId, input });
    },
    [environmentId, runSetInstanceModel],
  );

  const rotatePool = useCallback(
    async (input: SharedBackendRotatePoolInput = {}) => {
      if (environmentId === null) return null;
      return runRotatePool({ environmentId, input });
    },
    [environmentId, runRotatePool],
  );

  const stopPool = useCallback(
    async (input: SharedBackendStopPoolInput = {}) => {
      if (environmentId === null) return null;
      return runStopPool({ environmentId, input });
    },
    [environmentId, runStopPool],
  );

  return useMemo(
    () => ({
      setChatMode,
      setConcurrency,
      setInstanceModel,
      rotatePool,
      stopPool,
    }),
    [rotatePool, setChatMode, setConcurrency, setInstanceModel, stopPool],
  );
}
