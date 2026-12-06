import {
  createInboxNotificationAtoms,
  type ThreadNotification,
} from "@t3tools/client-runtime/state/thread-notifications";
import { Atom } from "effect/unstable/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { environmentThreadShells } from "./threads";
import { vmAgentEnvironment } from "./vmAgents";

export const mobileNotificationHighlightAtom = Atom.make<ThreadNotification | null>(null).pipe(
  Atom.keepAlive,
);

export const {
  inboxAttentionAtom: mobileInboxAttentionAtom,
  inboxNotificationsAtom: mobileInboxNotificationsAtom,
} = createInboxNotificationAtoms({
  labelPrefix: "mobileInbox",
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  threadShellsAtom: environmentThreadShells.threadShellsAtom,
  attentionAtom: (environmentId) => vmAgentEnvironment.attention({ environmentId, input: {} }),
});
