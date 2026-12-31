import { useAtomValue } from "@effect/atom-react";
import {
  createInboxNotificationAtoms,
  type ThreadNotification,
} from "@t3tools/client-runtime/state/thread-notifications";
import { useMemo } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { environmentCatalog } from "../connection/catalog";
import { createSafeLocalStorage } from "../lib/storage";
import { environmentThreadShells } from "./threads";
import { vmAgentEnvironment } from "./vmAgents";

export const { inboxAttentionAtom, inboxNotificationsAtom } = createInboxNotificationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  attentionAtom: (environmentId) => vmAgentEnvironment.attention({ environmentId, input: {} }),
});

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
      storage: createJSONStorage(createSafeLocalStorage),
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
