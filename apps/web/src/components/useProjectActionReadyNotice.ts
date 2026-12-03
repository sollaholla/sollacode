import {
  PROJECT_ACTION_SAVED_ACTIVITY_KIND,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { isBrowserPushEnabled } from "../browser/webPush";
import { toastManager } from "./ui/toast";

/** The action-ready notices in `activities` not in `seen`, in order. */
export function newProjectActionNotices(
  activities: ReadonlyArray<Pick<OrchestrationThreadActivity, "id" | "kind" | "summary">>,
  seen: ReadonlySet<string>,
): ReadonlyArray<{ readonly id: string; readonly summary: string }> {
  return activities
    .filter(
      (activity) =>
        activity.kind === PROJECT_ACTION_SAVED_ACTIVITY_KIND && !seen.has(String(activity.id)),
    )
    .map((activity) => ({ id: String(activity.id), summary: activity.summary }));
}

/**
 * Tells the person when an agent in this chat saves a project action: a toast,
 * and a system notification while Solla Code is in the background (unless web
 * push already delivers one). Pass only live activities so the first snapshot
 * after opening or reconnecting can establish a baseline without replaying toasts.
 */
export function useProjectActionReadyNotice(input: {
  readonly environmentId: string | null;
  readonly threadKey: string | null;
  readonly activities: ReadonlyArray<OrchestrationThreadActivity> | undefined;
}): void {
  const seen = useRef<{ key: string | null; ids: Set<string> } | null>(null);
  const { activities, environmentId, threadKey } = input;

  useEffect(() => {
    if (activities === undefined) {
      seen.current = null;
      return;
    }
    if (seen.current === null || seen.current.key !== threadKey) {
      seen.current = {
        key: threadKey,
        ids: new Set(newProjectActionNotices(activities, new Set()).map((notice) => notice.id)),
      };
      return;
    }
    const notices = newProjectActionNotices(activities, seen.current.ids);
    for (const notice of notices) {
      seen.current.ids.add(notice.id);
      const body = "Run it from the Actions button in the top bar.";
      toastManager.add({ type: "success", title: notice.summary, description: body });
      const inBackground = document.visibilityState !== "visible" || !document.hasFocus();
      if (
        inBackground &&
        typeof Notification !== "undefined" &&
        Notification.permission === "granted" &&
        (environmentId === null || !isBrowserPushEnabled(environmentId))
      ) {
        // One per chat: a newer saved action replaces the older notice, and
        // `renotify` (Chromium, not in the DOM typings) still announces it.
        const options: NotificationOptions & { readonly renotify?: boolean } = {
          body,
          tag: `project-action:${threadKey ?? notice.id}`,
          renotify: true,
        };
        const notification = new Notification(notice.summary, options);
        notification.addEventListener("click", () => {
          window.focus();
          notification.close();
        });
      }
    }
  }, [activities, environmentId, threadKey]);
}
