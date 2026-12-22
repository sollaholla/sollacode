import { environmentShell, environmentSnapshotAtom } from "../state/shell";
import { useAtomValue } from "@effect/atom-react";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, OrchestrationThreadShell, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";

import { orchestrationEnvironment } from "../state/orchestration";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveArchivedThreadLookup } from "../threadRoutes";

const NO_ENVIRONMENT_IDS: ReadonlyArray<EnvironmentId> = Object.freeze([]);

function archivedSnapshotAtom(environmentId: EnvironmentId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: {},
  });
}

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  getPendingAtom: environmentShell.deferredAtom,
  getActiveSnapshotAtom: environmentSnapshotAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

export function useArchivedThreadSnapshots(environmentIds: ReadonlyArray<EnvironmentId>): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = makeArchivedThreadsEnvironmentKey(environmentIds);
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = () => {
    for (const environmentId of environmentIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
    }
  };

  return {
    ...result,
    refresh,
  };
}

/**
 * Finds a chat in its environment's archived list while `needed`. The server archives some
 * chats on its own without telling the list, so a miss refreshes it once before `pending`
 * gives way to "not found".
 */
export function useArchivedThreadLookup(
  threadRef: ScopedThreadRef | null,
  needed: boolean,
): { readonly thread: OrchestrationThreadShell | null; readonly pending: boolean } {
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;
  const environmentIds = useMemo(
    () => (needed && environmentId !== null ? [environmentId] : NO_ENVIRONMENT_IDS),
    [environmentId, needed],
  );
  const { snapshots, isLoading, error } = useArchivedThreadSnapshots(environmentIds);
  const thread = useMemo(
    () =>
      snapshots
        .find((entry) => entry.environmentId === environmentId)
        ?.snapshot.threads.find((candidate) => candidate.id === threadId) ?? null,
    [environmentId, snapshots, threadId],
  );
  const [refreshedFor, setRefreshedFor] = useState<ScopedThreadRef | null>(null);
  const { pending, shouldRefresh } = resolveArchivedThreadLookup({
    needed: needed && threadRef !== null,
    found: thread !== null,
    isLoading,
    failed: error !== null,
    loaded: snapshots.length > 0,
    refreshed:
      refreshedFor !== null &&
      refreshedFor.environmentId === environmentId &&
      refreshedFor.threadId === threadId,
  });
  useEffect(() => {
    if (!shouldRefresh || environmentId === null || threadId === null) return;
    refreshArchivedThreadsForEnvironment(environmentId);
    setRefreshedFor({ environmentId, threadId });
  }, [environmentId, shouldRefresh, threadId]);
  return { thread, pending };
}
