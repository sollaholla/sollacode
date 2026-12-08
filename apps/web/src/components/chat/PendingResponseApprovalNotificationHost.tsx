import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  getThreadNotifications,
  notificationDisplayText,
} from "@t3tools/client-runtime/state/thread-notifications";
import type { EnvironmentId, ThreadId, VmAgentId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useMemo, useRef, useState } from "react";

import { isIosWebKit } from "../../browser/isIosWebKit";
import { isBrowserPushEnabled } from "../../browser/webPush";
import { derivePendingUserInputs } from "../../session-logic";
import {
  useAllEnvironmentShellsBootstrapped,
  useThreadDetail,
  useThreadShells,
} from "../../state/entities";
import { vmAgentEnvironment } from "../../state/vmAgents";
import {
  useNotificationDismissals,
  useNotificationHighlight,
} from "../../state/threadNotifications";
import { NotificationPreview } from "../NotificationPreview";
import { toastManager } from "../ui/toast";
import {
  newResponseApprovalNotices,
  type ResponseApprovalNotice,
} from "../useResponseApprovalNotice";

const MAX_WATCHED_PENDING_THREADS = 8;
// Each watched thread keeps a full `useThreadDetail` subscription and message
// snapshot alive in JS memory; cap tightly on iOS WebKit to avoid Jetsam kills.
const IOS_MAX_WATCHED_PENDING_THREADS = 2;

export function showResponseApprovalToast(
  notice: ResponseApprovalNotice,
  open: () => void,
  dismiss?: () => void,
) {
  const toastId = toastManager.add({
    type: "warning",
    title: notificationDisplayText(notice.title),
    description: <NotificationPreview text={notice.summary} className="mt-0" />,
    data: {
      expandableContent: <NotificationPreview text={notice.context} expanded />,
      expandableLabels: { expand: "Show context", collapse: "Hide context" },
      actionLayout: "stacked-end",
      onClose: dismiss,
    },
    actionProps: {
      children: "Open",
      onClick: () => {
        toastManager.close(toastId);
        open();
      },
    },
  });
}

interface ActiveResponseApprovalWatcherProps {
  readonly thread: EnvironmentThreadShell;
  readonly seedSilently: boolean;
  readonly seenRequestIds: Set<string>;
  readonly pathname: string;
  readonly onOpenTarget: (target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly vmAgentId: VmAgentId | null;
  }) => void;
}

function ThreadResponseApprovalWatcher({
  thread,
  seedSilently,
  seenRequestIds,
  pathname,
  onOpenTarget,
}: ActiveResponseApprovalWatcherProps) {
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const threadKey = scopedThreadKey(threadRef);
  const detail = useThreadDetail(threadRef);
  const agentsAtom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId: thread.environmentId, input: {} }),
    [thread.environmentId],
  );
  const agentsResult = useAtomValue(agentsAtom);
  const agentsItem = Option.getOrNull(AsyncResult.value(agentsResult));
  const owningAgent = useMemo(() => {
    const agents = agentsItem?.type === "snapshot" ? agentsItem.agents : [];
    return agents.find((agent) => agent.threadId === thread.id) ?? null;
  }, [agentsItem, thread.id]);
  const initializedRef = useRef(false);

  const pendingUserInputs = useMemo(
    () => (detail ? derivePendingUserInputs(detail.activities) : []),
    [detail],
  );

  useEffect(() => {
    if (!detail) return;
    if (!initializedRef.current) {
      initializedRef.current = true;
      if (seedSilently) {
        for (const prompt of pendingUserInputs) {
          if (prompt.responseApproval) {
            seenRequestIds.add(`${threadKey}:${String(prompt.requestId)}`);
          }
        }
        return;
      }
    }

    const threadScopedSeen = new Set<string>();
    for (const prompt of pendingUserInputs) {
      const scopedId = `${threadKey}:${String(prompt.requestId)}`;
      if (seenRequestIds.has(scopedId)) {
        threadScopedSeen.add(String(prompt.requestId));
      }
    }

    const displayTitle = owningAgent?.name ?? thread.title;
    const notices = newResponseApprovalNotices(pendingUserInputs, threadScopedSeen, displayTitle);
    if (notices.length === 0) return;

    const directThreadPath = `/${thread.environmentId}/${thread.id}`;
    const agentPath = owningAgent
      ? `/agents/${thread.environmentId}/${owningAgent.vmAgentId}`
      : null;
    const isViewingThread =
      pathname === directThreadPath ||
      pathname.startsWith(`${directThreadPath}/`) ||
      (agentPath !== null && (pathname === agentPath || pathname.startsWith(`${agentPath}/`)));
    const inBackground = document.visibilityState !== "visible" || !document.hasFocus();
    const target = {
      environmentId: thread.environmentId,
      threadId: thread.id,
      vmAgentId: owningAgent?.vmAgentId ?? null,
    };

    for (const notice of notices) {
      seenRequestIds.add(`${threadKey}:${notice.requestId}`);
      const entry = getThreadNotifications([thread], new Map()).find(
        (item) => item.kind === "input",
      );
      const openTarget = () => {
        if (entry) useNotificationHighlight.getState().show(entry);
        onOpenTarget(target);
      };

      if (!isViewingThread && !inBackground) {
        showResponseApprovalToast(notice, openTarget, () => {
          if (entry) useNotificationDismissals.getState().hide([entry.key]);
        });
      }

      if (
        inBackground &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted" &&
        !isBrowserPushEnabled(thread.environmentId)
      ) {
        const options: NotificationOptions & { readonly renotify?: boolean } = {
          body: notificationDisplayText(notice.body),
          tag: `response-approval:${threadKey}`,
          renotify: true,
        };
        const notification = new Notification(notificationDisplayText(notice.title), options);
        notification.addEventListener("click", () => {
          window.focus();
          openTarget();
          notification.close();
        });
      }
    }
  }, [
    detail,
    onOpenTarget,
    owningAgent,
    pathname,
    pendingUserInputs,
    seedSilently,
    seenRequestIds,
    thread.environmentId,
    thread.id,
    thread.title,
    threadKey,
    thread,
  ]);

  return null;
}

/**
 * Announces newly created auto-captured "Waiting for approval" cards across
 * all threads (named agents and ordinary chats alike): shows a clickable toast
 * when viewing another chat, and a native desktop notification when Solla Code
 * is in the background (unless web push already delivers it).
 */
export function PendingResponseApprovalNotificationHost() {
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const threads = useThreadShells();
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();

  const [seenRequestIds] = useState<Set<string>>(() => new Set());

  const maxWatchedPendingThreads = isIosWebKit()
    ? IOS_MAX_WATCHED_PENDING_THREADS
    : MAX_WATCHED_PENDING_THREADS;
  const candidateThreads = useMemo(
    () =>
      threads
        .filter((thread) => thread.hasPendingUserInput && thread.archivedAt === null)
        .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, maxWatchedPendingThreads),
    [maxWatchedPendingThreads, threads],
  );

  // Any thread already waiting at initial bootstrap is seeded silently so page
  // loads and reconnects never replay old approval alerts.
  const [bootSeedState, setBootSeedState] = useState<{
    readonly seeded: boolean;
    readonly keys: ReadonlySet<string>;
  }>(() => ({
    seeded: bootstrapped,
    keys: new Set(candidateThreads.map((thread) => `${thread.environmentId}:${thread.id}`)),
  }));
  let effectiveBootSeedState = bootSeedState;
  if (!bootSeedState.seeded) {
    const missingKeys = candidateThreads
      .map((thread) => `${thread.environmentId}:${thread.id}`)
      .filter((key) => !bootSeedState.keys.has(key));
    if (bootstrapped || missingKeys.length > 0) {
      const nextKeys = new Set(bootSeedState.keys);
      for (const key of missingKeys) {
        nextKeys.add(key);
      }
      effectiveBootSeedState = { seeded: bootstrapped, keys: nextKeys };
      setBootSeedState(effectiveBootSeedState);
    }
  }

  const handleOpenTarget = useMemo(
    () =>
      (target: {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly vmAgentId: VmAgentId | null;
      }) => {
        if (target.vmAgentId !== null) {
          void navigate({
            to: "/agents/$environmentId/$agentId",
            params: {
              environmentId: target.environmentId,
              agentId: target.vmAgentId,
            },
          });
          return;
        }
        void navigate({
          to: "/$environmentId/$threadId",
          params: {
            environmentId: target.environmentId,
            threadId: target.threadId,
          },
        });
      },
    [navigate],
  );

  return (
    <>
      {candidateThreads.map((thread) => {
        const key = `${thread.environmentId}:${thread.id}`;
        const seedSilently = !effectiveBootSeedState.seeded || effectiveBootSeedState.keys.has(key);
        return (
          <ThreadResponseApprovalWatcher
            key={key}
            thread={thread}
            seedSilently={seedSilently}
            seenRequestIds={seenRequestIds}
            pathname={pathname}
            onOpenTarget={handleOpenTarget}
          />
        );
      })}
    </>
  );
}
