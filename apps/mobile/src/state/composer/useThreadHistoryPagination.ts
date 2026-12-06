import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  OrchestrationMessage,
  OrchestrationThread,
  OrchestrationThreadActivity,
  OrchestrationThreadHistoryWindow,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useLatestRef } from "../../hooks/useLatestRef";
import { loadThreadHistory } from "../threads";
import { useAtomCommand } from "../use-atom-command";

export function useThreadHistoryPagination(input: {
  readonly selectedThreadShell: EnvironmentThreadShell | null;
  readonly selectedThreadKey: string | null;
  readonly recentSelectedThreadDetail: OrchestrationThread | null;
  readonly initialHistoryWindow: OrchestrationThreadHistoryWindow | null;
}) {
  const {
    initialHistoryWindow,
    recentSelectedThreadDetail,
    selectedThreadKey,
    selectedThreadShell,
  } = input;
  const loadThreadHistoryCommand = useAtomCommand(loadThreadHistory, { reportFailure: false });
  const [loadedHistory, setLoadedHistory] = useState<{
    readonly key: string | null;
    readonly messages: ReadonlyArray<OrchestrationMessage>;
    readonly activities: ReadonlyArray<OrchestrationThreadActivity>;
    readonly window: OrchestrationThreadHistoryWindow | null;
  }>(() => ({
    key: selectedThreadKey,
    messages: [],
    activities: [],
    window: initialHistoryWindow,
  }));
  const historyLoadInFlightRef = useRef(false);
  const selectedHistoryKeyRef = useLatestRef(selectedThreadKey);

  useEffect(() => {
    historyLoadInFlightRef.current = false;
    setLoadedHistory((current) => {
      if (current.key !== selectedThreadKey) {
        return {
          key: selectedThreadKey,
          messages: [],
          activities: [],
          window: initialHistoryWindow,
        };
      }
      if (current.messages.length === 0 && current.activities.length === 0) {
        return { ...current, window: initialHistoryWindow };
      }
      return current;
    });
  }, [initialHistoryWindow, selectedThreadKey]);

  const selectedThreadDetail = useMemo(() => {
    if (
      recentSelectedThreadDetail === null ||
      loadedHistory.key !== selectedThreadKey ||
      (loadedHistory.messages.length === 0 && loadedHistory.activities.length === 0)
    ) {
      return recentSelectedThreadDetail;
    }
    const recentMessageIds = new Set(
      recentSelectedThreadDetail.messages.map((message) => message.id),
    );
    const recentActivityIds = new Set(
      recentSelectedThreadDetail.activities.map((activity) => activity.id),
    );
    return {
      ...recentSelectedThreadDetail,
      messages: [
        ...loadedHistory.messages.filter((message) => !recentMessageIds.has(message.id)),
        ...recentSelectedThreadDetail.messages,
      ],
      activities: [
        ...loadedHistory.activities.filter((activity) => !recentActivityIds.has(activity.id)),
        ...recentSelectedThreadDetail.activities,
      ],
    };
  }, [loadedHistory, recentSelectedThreadDetail, selectedThreadKey]);

  const olderHistoryWindow =
    loadedHistory.key === selectedThreadKey ? loadedHistory.window : initialHistoryWindow;
  const hasOlderHistory =
    olderHistoryWindow !== null &&
    (olderHistoryWindow.messageCursor !== null || olderHistoryWindow.activityCursor !== null);
  const olderHistoryMessageCount = Math.max(
    0,
    (olderHistoryWindow?.totalMessages ?? 0) -
      (recentSelectedThreadDetail?.messages.length ?? 0) -
      loadedHistory.messages.length,
  );
  const [olderHistoryLoading, setOlderHistoryLoading] = useState(false);

  const onLoadOlderHistory = useCallback(async () => {
    if (
      selectedThreadShell === null ||
      olderHistoryWindow === null ||
      historyLoadInFlightRef.current ||
      (olderHistoryWindow.messageCursor === null && olderHistoryWindow.activityCursor === null)
    ) {
      return;
    }
    historyLoadInFlightRef.current = true;
    setOlderHistoryLoading(true);
    const requestedKey = selectedThreadKey;
    try {
      const result = await loadThreadHistoryCommand({
        environmentId: selectedThreadShell.environmentId,
        input: {
          threadId: selectedThreadShell.id,
          page: {
            ...(olderHistoryWindow.messageCursor === null
              ? {}
              : {
                  beforeMessageCreatedAt: olderHistoryWindow.messageCursor.createdAt,
                  beforeMessageId: olderHistoryWindow.messageCursor.messageId,
                }),
            ...(olderHistoryWindow.activityCursor === null
              ? {}
              : {
                  beforeActivityCreatedAt: olderHistoryWindow.activityCursor.createdAt,
                  beforeActivityId: olderHistoryWindow.activityCursor.activityId,
                }),
            limit: 150,
          },
        },
      });
      const commandValue = AsyncResult.value(result);
      if (Option.isNone(commandValue) || Option.isNone(commandValue.value)) return;
      const page = commandValue.value.value;
      if (selectedHistoryKeyRef.current !== requestedKey) return;
      setLoadedHistory((current) => {
        if (current.key !== requestedKey) return current;
        const knownMessages = new Set(current.messages.map((message) => message.id));
        const knownActivities = new Set(current.activities.map((activity) => activity.id));
        return {
          ...current,
          messages: [
            ...page.messages.filter((message) => !knownMessages.has(message.id)),
            ...current.messages,
          ],
          activities: [
            ...page.activities.filter((activity) => !knownActivities.has(activity.id)),
            ...current.activities,
          ],
          window: page.history,
        };
      });
    } finally {
      historyLoadInFlightRef.current = false;
      if (selectedHistoryKeyRef.current === requestedKey) setOlderHistoryLoading(false);
    }
  }, [
    loadThreadHistoryCommand,
    olderHistoryWindow,
    selectedHistoryKeyRef,
    selectedThreadKey,
    selectedThreadShell,
  ]);

  return {
    selectedThreadDetail,
    hasOlderHistory,
    olderHistoryMessageCount,
    olderHistoryLoading,
    onLoadOlderHistory,
  };
}
