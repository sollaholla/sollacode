import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadUsageLocked } from "@t3tools/client-runtime/state/thread-activity";
import {
  getThreadNotifications,
  notificationDisplayText,
  usageLimitNotificationKey,
} from "@t3tools/client-runtime/state/thread-notifications";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { isBrowserPushEnabled } from "../../browser/webPush";
import { useAllEnvironmentShellsBootstrapped, useThreadShells } from "../../state/entities";
import {
  useNotificationDismissals,
  useNotificationHighlight,
} from "../../state/threadNotifications";
import { buildThreadRouteParams } from "../../threadRoutes";
import { toastManager } from "../ui/toast";

const MAX_SEEN_USAGE_KEYS = 1_024;

export interface UsageLimitNotice {
  readonly key: string;
  readonly thread: EnvironmentThreadShell;
  readonly instanceId: string;
}

/**
 * Finds usage-locked chats that have not yet been announced in this session,
 * ordered newest first so a multi-chat burst opens the most recently paused one.
 */
export function newUsageLimitNotices(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  seenKeys: ReadonlySet<string>,
): ReadonlyArray<UsageLimitNotice> {
  const fresh: UsageLimitNotice[] = [];
  for (const thread of threads) {
    if (!isThreadUsageLocked(thread)) continue;
    const key = usageLimitNotificationKey(thread);
    if (seenKeys.has(key)) continue;
    fresh.push({
      key,
      thread,
      instanceId: String(thread.session?.providerInstanceId ?? thread.modelSelection.instanceId),
    });
  }
  return fresh.toSorted((left, right) => {
    const leftAt = left.thread.session?.updatedAt ?? left.thread.updatedAt;
    const rightAt = right.thread.session?.updatedAt ?? right.thread.updatedAt;
    return rightAt.localeCompare(leftAt) || left.key.localeCompare(right.key);
  });
}

function recordSeenKeys(seen: Set<string>, keys: ReadonlyArray<string>): void {
  for (const key of keys) {
    seen.add(key);
  }
  while (seen.size > MAX_SEEN_USAGE_KEYS) {
    const oldest = seen.values().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}

/**
 * Announces newly usage-locked chats across all connected environments:
 * shows a clickable toast when viewing another chat in the foreground, and a
 * native desktop notification when Solla Code is in the background (unless
 * browser web push already delivers it).
 */
export function UsageLimitNotificationHost() {
  const bootstrapped = useAllEnvironmentShellsBootstrapped();
  const threads = useThreadShells();
  const pathname = useLocation({ select: (location) => location.pathname });
  const navigate = useNavigate();

  const seenKeysRef = useRef<Set<string>>(new Set());
  const seededBootRef = useRef(false);

  useEffect(() => {
    // Seed existing usage-locked chats silently during bootstrap so page loads
    // and reconnects never replay historical pauses.
    if (!seededBootRef.current) {
      for (const thread of threads) {
        if (isThreadUsageLocked(thread)) {
          seenKeysRef.current.add(usageLimitNotificationKey(thread));
        }
      }
      if (bootstrapped) {
        seededBootRef.current = true;
      }
      return;
    }

    const notices = newUsageLimitNotices(threads, seenKeysRef.current);
    if (notices.length === 0) return;
    recordSeenKeys(
      seenKeysRef.current,
      notices.map((notice) => notice.key),
    );

    const openThread = (thread: EnvironmentThreadShell) => {
      const entry = getThreadNotifications([thread], new Map()).find(
        (item) => item.kind === "usage",
      );
      if (entry) useNotificationHighlight.getState().show(entry);
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
      });
    };

    const inBackground = document.visibilityState !== "visible" || !document.hasFocus();

    if (!inBackground) {
      const awayNotices = notices.filter(({ thread }) => {
        const directPath = `/${thread.environmentId}/${thread.id}`;
        return pathname !== directPath && !pathname.startsWith(`${directPath}/`);
      });
      const lead = awayNotices[0];
      if (lead) {
        const title =
          awayNotices.length === 1
            ? "Paused on a usage limit"
            : `${awayNotices.length} chats paused on a usage limit`;
        const leadName = notificationDisplayText(lead.thread.title);
        const description =
          awayNotices.length === 1
            ? `${leadName} paused on a usage limit. Open to switch models or accounts.`
            : `${leadName} and ${awayNotices.length - 1} more paused. Open to switch models or accounts.`;
        const dismissKeys = awayNotices.map((notice) => notice.key);
        const toastId = toastManager.add({
          type: "warning",
          title,
          description,
          data: {
            onClose: () => useNotificationDismissals.getState().hide(dismissKeys),
          },
          actionProps: {
            children: "Open",
            onClick: () => {
              toastManager.close(toastId);
              openThread(lead.thread);
            },
          },
        });
      }
      return;
    }

    if (typeof Notification === "undefined" || Notification.permission !== "granted") {
      return;
    }

    // Coalesce simultaneous pauses per host + provider account so several chats
    // hitting the same exhausted quota produce one clear native banner.
    const groups = new Map<string, UsageLimitNotice[]>();
    for (const notice of notices) {
      if (isBrowserPushEnabled(notice.thread.environmentId)) continue;
      const groupKey = `${notice.thread.environmentId}:${notice.instanceId}`;
      const existing = groups.get(groupKey);
      if (existing) existing.push(notice);
      else groups.set(groupKey, [notice]);
    }

    for (const [groupKey, group] of groups) {
      const lead = group[0];
      if (!lead) continue;
      const title =
        group.length === 1
          ? "Paused on a usage limit"
          : `${group.length} chats paused on a usage limit`;
      const leadName = notificationDisplayText(lead.thread.title);
      const body =
        group.length === 1
          ? `${leadName} paused on a usage limit. Open to switch models or accounts.`
          : `${leadName} and ${group.length - 1} more paused. Open to switch models or accounts.`;
      const options: NotificationOptions & { readonly renotify?: boolean } = {
        body,
        tag: `usage-limit:${groupKey}`,
        renotify: true,
      };
      const notification = new Notification(title, options);
      notification.addEventListener("click", () => {
        window.focus();
        openThread(lead.thread);
        notification.close();
      });
    }
  }, [bootstrapped, navigate, pathname, threads]);

  return null;
}
