import type {
  EnvironmentId,
  OrchestrationMessage,
  OrchestrationThreadHistoryWindow,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import * as Option from "effect/Option";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { loadThreadHistory } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { Thread } from "../../types";
import { useLatestRef } from "~/hooks/useLatestRef";

interface LoadedThreadHistory {
  readonly routeThreadKey: string;
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly activities: Thread["activities"];
  readonly window: OrchestrationThreadHistoryWindow | null;
}

export interface UseChatThreadHistoryInput {
  readonly routeKind: "server" | "draft";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly routeThreadKey: string;
  readonly recentServerThread: Thread | null;
  readonly initialHistoryWindow: OrchestrationThreadHistoryWindow | null;
}

export interface ChatThreadHistoryState {
  readonly serverThread: Thread | null;
  readonly hasOlderThreadHistory: boolean;
  readonly olderHistoryMessageCount: number;
  readonly olderHistoryLoading: boolean;
  readonly loadOlderThreadHistory: () => Promise<void>;
}

/**
 * Manages paginated older-history loading for an active server thread and
 * merges fetched pages cleanly ahead of the live bounded thread snapshot.
 */
export function useChatThreadHistory(input: UseChatThreadHistoryInput): ChatThreadHistoryState {
  const {
    routeKind,
    environmentId,
    threadId,
    routeThreadKey,
    recentServerThread,
    initialHistoryWindow,
  } = input;

  const loadThreadHistoryCommand = useAtomCommand(loadThreadHistory, {
    reportFailure: false,
  });

  const [loadedThreadHistory, setLoadedThreadHistory] = useState<LoadedThreadHistory>(() => ({
    routeThreadKey,
    messages: [],
    activities: [],
    window: initialHistoryWindow,
  }));
  const historyLoadInFlightRef = useRef(false);
  const historyRouteKeyRef = useLatestRef(routeThreadKey);

  useEffect(() => {
    historyLoadInFlightRef.current = false;
    setLoadedThreadHistory((current) => {
      if (current.routeThreadKey !== routeThreadKey) {
        return {
          routeThreadKey,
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
  }, [initialHistoryWindow, routeThreadKey]);

  const serverThread = useMemo(() => {
    if (recentServerThread === null || loadedThreadHistory.routeThreadKey !== routeThreadKey) {
      return recentServerThread;
    }
    if (loadedThreadHistory.messages.length === 0 && loadedThreadHistory.activities.length === 0) {
      return recentServerThread;
    }
    const recentMessageIds = new Set(recentServerThread.messages.map((message) => message.id));
    const recentActivityIds = new Set(recentServerThread.activities.map((activity) => activity.id));
    return {
      ...recentServerThread,
      messages: [
        ...loadedThreadHistory.messages.filter((message) => !recentMessageIds.has(message.id)),
        ...recentServerThread.messages,
      ],
      activities: [
        ...loadedThreadHistory.activities.filter((activity) => !recentActivityIds.has(activity.id)),
        ...recentServerThread.activities,
      ],
    };
  }, [loadedThreadHistory, recentServerThread, routeThreadKey]);

  const olderHistoryWindow =
    loadedThreadHistory.routeThreadKey === routeThreadKey
      ? loadedThreadHistory.window
      : initialHistoryWindow;

  const hasOlderThreadHistory =
    olderHistoryWindow !== null &&
    (olderHistoryWindow.messageCursor !== null || olderHistoryWindow.activityCursor !== null);

  const olderHistoryMessageCount = Math.max(
    0,
    (olderHistoryWindow?.totalMessages ?? 0) -
      (recentServerThread?.messages.length ?? 0) -
      loadedThreadHistory.messages.length,
  );

  const [olderHistoryLoading, setOlderHistoryLoading] = useState(false);

  const loadOlderThreadHistory = useCallback(async () => {
    if (
      routeKind !== "server" ||
      olderHistoryWindow === null ||
      historyLoadInFlightRef.current ||
      (olderHistoryWindow.messageCursor === null && olderHistoryWindow.activityCursor === null)
    ) {
      return;
    }
    historyLoadInFlightRef.current = true;
    setOlderHistoryLoading(true);
    const requestedRouteKey = routeThreadKey;
    try {
      const result = await loadThreadHistoryCommand({
        environmentId,
        input: {
          threadId,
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
      if (historyRouteKeyRef.current !== requestedRouteKey) return;
      setLoadedThreadHistory((current) => {
        if (current.routeThreadKey !== requestedRouteKey) return current;
        const knownMessageIds = new Set(current.messages.map((message) => message.id));
        const knownActivityIds = new Set(current.activities.map((activity) => activity.id));
        return {
          ...current,
          messages: [
            ...page.messages.filter((message) => !knownMessageIds.has(message.id)),
            ...current.messages,
          ],
          activities: [
            ...page.activities.filter((activity) => !knownActivityIds.has(activity.id)),
            ...current.activities,
          ],
          window: page.history,
        };
      });
    } finally {
      historyLoadInFlightRef.current = false;
      if (historyRouteKeyRef.current === requestedRouteKey) {
        setOlderHistoryLoading(false);
      }
    }
  }, [
    environmentId,
    loadThreadHistoryCommand,
    olderHistoryWindow,
    routeKind,
    routeThreadKey,
    threadId,
  ]);

  return {
    serverThread,
    hasOlderThreadHistory,
    olderHistoryMessageCount,
    olderHistoryLoading,
    loadOlderThreadHistory,
  };
}

export type { ScopedThreadRef };
