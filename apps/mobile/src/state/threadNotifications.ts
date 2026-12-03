import type { EnvironmentId } from "@t3tools/contracts";
import {
  getThreadNotifications,
  type ThreadNotification,
  type InboxAttention,
} from "@t3tools/client-runtime/state/thread-notifications";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { environmentThreadShells } from "./threads";
import { vmAgentEnvironment } from "./vmAgents";

export const mobileNotificationHighlightAtom = Atom.make<ThreadNotification | null>(null).pipe(
  Atom.keepAlive,
);

export const mobileInboxAttentionAtom = Atom.make((get) => {
  const attention = new Map<EnvironmentId, InboxAttention>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const snapshot = Option.getOrNull(
      AsyncResult.value(get(vmAgentEnvironment.attention({ environmentId, input: {} }))),
    );
    if (snapshot?.type === "snapshot" && snapshot.items) {
      attention.set(environmentId, {
        items: snapshot.items,
        total: snapshot.inboxTotal ?? snapshot.items.length,
      });
    }
  }
  return attention;
}).pipe(Atom.withLabel("mobileInbox-attention"));

export const mobileInboxNotificationsAtom = Atom.make((get) => {
  const live = get(mobileInboxAttentionAtom);
  return getThreadNotifications(
    get(environmentThreadShells.threadShellsAtom),
    new Map([...live].map(([environmentId, attention]) => [environmentId, attention.items])),
  );
}).pipe(Atom.withLabel("mobileInbox-notifications"));
