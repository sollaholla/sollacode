import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  getThreadNotifications,
  type ThreadNotification,
  type InboxAttention,
} from "@t3tools/client-runtime/state/thread-notifications";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { environmentCatalog } from "../connection/catalog";
import { environmentThreadShells } from "./threads";
import { vmAgentEnvironment } from "./vmAgents";

export const inboxAttentionAtom = Atom.make((get) => {
  const attention = new Map<EnvironmentId, InboxAttention>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const result = get(vmAgentEnvironment.attention({ environmentId, input: {} }));
    const snapshot = Option.getOrNull(AsyncResult.value(result));
    if (snapshot?.type === "snapshot" && snapshot.items) {
      attention.set(environmentId, {
        items: snapshot.items,
        total: snapshot.inboxTotal ?? snapshot.items.length,
      });
    }
  }
  return attention;
}).pipe(Atom.withLabel("inbox-attention"));

export const inboxNotificationsAtom = Atom.make((get) => {
  const live = get(inboxAttentionAtom);
  return getThreadNotifications(
    get(environmentThreadShells.threadShellsAtom),
    new Map([...live].map(([environmentId, attention]) => [environmentId, attention.items])),
  );
}).pipe(Atom.withLabel("inbox-notifications"));

export const useNotificationDismissals = create<{
  dismissed: ReadonlyArray<string>;
  hide: (keys: ReadonlyArray<string>) => void;
  restore: (keys: ReadonlyArray<string>) => void;
}>()(
  persist(
    (set) => ({
      dismissed: [],
      hide: (keys) =>
        set((state) => ({
          dismissed: [...new Set([...state.dismissed, ...keys])].slice(-2_048),
        })),
      restore: (keys) => {
        const failed = new Set(keys);
        set((state) => ({ dismissed: state.dismissed.filter((key) => !failed.has(key)) }));
      },
    }),
    {
      name: "solla-notification-dismissals",
      partialize: (state) => ({ dismissed: state.dismissed }),
    },
  ),
);

export function useInboxNotifications() {
  const notifications = useAtomValue(inboxNotificationsAtom);
  const dismissed = useNotificationDismissals((state) => state.dismissed);
  return useMemo(() => {
    if (dismissed.length === 0) return notifications;
    const hidden = new Set(dismissed);
    return notifications.filter((entry) => !hidden.has(entry.key));
  }, [dismissed, notifications]);
}

export function useInboxNotificationCount() {
  const notifications = useInboxNotifications();
  const live = useAtomValue(inboxAttentionAtom);
  let unloaded = 0;
  for (const { items, total } of live.values()) unloaded += Math.max(0, total - items.length);
  return notifications.length + unloaded;
}

export const useNotificationHighlight = create<{
  selected: ThreadNotification | null;
  show: (selected: ThreadNotification | null) => void;
}>((set) => ({ selected: null, show: (selected) => set({ selected }) }));
