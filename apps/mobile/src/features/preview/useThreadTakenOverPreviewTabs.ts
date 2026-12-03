import { takenOverPreviewTabs } from "@t3tools/client-runtime/preview/tab-control";
import { ThreadId, type EnvironmentId, type PreviewSessionSnapshot } from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";

import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Tracks browser/simulator preview tabs currently taken over by the user for a
 * chat (or its parent chat when viewing a side chat) and offers a one-tap
 * hand-back action back to the agent.
 */
export function useThreadTakenOverPreviewTabs(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}) {
  const { environmentId, threadId } = input;
  const listAtom = useMemo(
    () =>
      environmentId && threadId
        ? previewEnvironment.list({ environmentId, input: { threadId } })
        : null,
    [environmentId, threadId],
  );
  const eventsAtom = useMemo(
    () => (environmentId ? previewEnvironment.events({ environmentId, input: {} }) : null),
    [environmentId],
  );
  const previews = useEnvironmentQuery(listAtom);
  const latestPreviewEvent = useEnvironmentQuery(eventsAtom).data;
  const refreshPreviews = previews.refresh;

  useEffect(() => {
    if (threadId && latestPreviewEvent?.threadId === threadId) {
      refreshPreviews();
    }
  }, [latestPreviewEvent, refreshPreviews, threadId]);

  const reportActivity = useAtomCommand(previewEnvironment.reportActivity, {
    reportFailure: false,
  });

  const serverTakenOverTabs = useMemo(
    () => takenOverPreviewTabs(previews.data?.sessions ?? []),
    [previews.data?.sessions],
  );
  const serverKey = useMemo(
    () => serverTakenOverTabs.map((tab) => `${tab.threadId}:${tab.tabId}`).join(","),
    [serverTakenOverTabs],
  );

  const [optimisticallyReleasedIds, setOptimisticallyReleasedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [isHandingBack, setIsHandingBack] = useState(false);

  useEffect(() => {
    setOptimisticallyReleasedIds((current) => (current.size === 0 ? current : new Set()));
  }, [serverKey, environmentId, threadId]);

  const takenOverTabs = useMemo<readonly PreviewSessionSnapshot[]>(
    () => serverTakenOverTabs.filter((tab) => !optimisticallyReleasedIds.has(tab.tabId)),
    [optimisticallyReleasedIds, serverTakenOverTabs],
  );

  const handBackAll = useCallback(async () => {
    if (!environmentId || takenOverTabs.length === 0 || isHandingBack) return;
    const targets = [...takenOverTabs];
    setIsHandingBack(true);
    setOptimisticallyReleasedIds((current) => {
      const next = new Set(current);
      for (const tab of targets) next.add(tab.tabId);
      return next;
    });
    try {
      const results = await Promise.all(
        targets.map((tab) =>
          reportActivity({
            environmentId,
            input: {
              threadId: ThreadId.make(tab.threadId),
              tabId: tab.tabId,
              interacted: true,
              requestControl: "agent",
            },
          }),
        ),
      );
      const failedIds = targets
        .filter((_, index) => results[index]?._tag === "Failure")
        .map((tab) => tab.tabId);
      if (failedIds.length > 0) {
        setOptimisticallyReleasedIds((current) => {
          const next = new Set(current);
          for (const id of failedIds) next.delete(id);
          return next;
        });
      }
      refreshPreviews();
    } finally {
      setIsHandingBack(false);
    }
  }, [environmentId, isHandingBack, refreshPreviews, reportActivity, takenOverTabs]);

  return {
    takenOverTabs,
    isHandingBack,
    handBackAll,
  };
}
