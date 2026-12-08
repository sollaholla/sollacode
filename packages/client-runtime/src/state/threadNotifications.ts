import {
  type AgentCall,
  type ApprovalRequestId,
  type EnvironmentId,
  type ThreadId,
  type VmAgentAttentionItem,
  type VmAgentAttentionStreamItem,
  type VmAgentInboxCursor,
} from "@t3tools/contracts";
import { stripAgentStopToken } from "@t3tools/shared/agentMode";
import { redactEndpointHost } from "@t3tools/shared/endpointRedaction";
import { extractInlineSensitiveSegments } from "@t3tools/shared/sensitiveTextRedaction";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import type { EnvironmentCatalogState } from "./connections.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadUsageLocked } from "./threadActivity.ts";

interface NotificationBase {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly chatTitle: string;
  readonly title: string;
  readonly preview: string;
  readonly occurredAt: string;
}

export type ThreadNotification = NotificationBase &
  (
    | { readonly kind: "approval" | "usage" }
    | { readonly kind: "input"; readonly requestId?: ApprovalRequestId }
    | { readonly kind: "blocker"; readonly attention: VmAgentAttentionItem }
    | { readonly kind: "agent-alert"; readonly attention: VmAgentAttentionItem }
  );

/** Builds the same chat highlight as the inbox, scoped to the card that rang. */
export function notificationForAgentCallRequest(
  environmentId: EnvironmentId,
  call: AgentCall,
  agentName: string,
): ThreadNotification | null {
  const target = call.requestTarget;
  if (!target) return null;
  const common = {
    environmentId,
    threadId: target.threadId,
    chatTitle: agentName,
    occurredAt: call.createdAt,
    preview: call.context ?? call.topic ?? "",
  };
  const threadKey = `${environmentId}:${target.threadId}`;
  if (target.kind === "input") {
    return {
      ...common,
      kind: "input",
      key: `${threadKey}:input:${target.requestId}`,
      title: "Waiting for your input",
      requestId: target.requestId,
    };
  }
  return {
    ...common,
    kind: "blocker",
    key: `${threadKey}:blocker:${target.blockerId}`,
    title: target.title,
    attention: {
      kind: "blocker",
      id: target.blockerId,
      vmAgentId: call.vmAgentId,
      threadId: target.threadId,
      title: target.title,
      preview: common.preview,
      occurredAt: call.createdAt,
    },
  };
}

/** Keeps the linked card first while preserving the order of the other requests. */
export function prioritizeNotificationRequest<T extends { readonly requestId: ApprovalRequestId }>(
  requests: Array<T>,
  requestId: ApprovalRequestId | null,
): Array<T> {
  if (requestId === null) return requests;
  const target = requests.find((request) => request.requestId === requestId);
  return target && target !== requests[0]
    ? [target, ...requests.filter((request) => request !== target)]
    : requests;
}

/**
 * Whether a chat's highlighted notification banner still reflects live state.
 * Transient prompts (`input`, `approval`, `usage`, `blocker`) auto-dismiss as
 * soon as the underlying condition resolves instead of lingering as an empty
 * banner; `agent-alert` notifications can come from older inbox pages and stay
 * visible until explicitly dismissed or archived.
 */
export function isThreadNotificationHighlightActive(input: {
  readonly selected: ThreadNotification;
  readonly liveNotifications: ReadonlyArray<ThreadNotification>;
  readonly pendingInputRequestId: ApprovalRequestId | null;
}): boolean {
  const { selected, liveNotifications, pendingInputRequestId } = input;
  switch (selected.kind) {
    case "input": {
      if (selected.requestId !== undefined) {
        if (pendingInputRequestId !== null) {
          return pendingInputRequestId === selected.requestId;
        }
        return liveNotifications.some(
          (entry) =>
            entry.kind === "input" &&
            entry.environmentId === selected.environmentId &&
            entry.threadId === selected.threadId,
        );
      }
      return liveNotifications.some((entry) => entry.key === selected.key);
    }
    case "approval":
    case "usage":
    case "blocker":
      return liveNotifications.some((entry) => entry.key === selected.key);
    case "agent-alert":
      return true;
  }
}

/**
 * Stable identity for one usage-limit pause on a chat. Anchoring on the turn
 * or user message (instead of `session.updatedAt`) keeps dismissals stable if
 * the idle reaper updates the session row later, while issuing a fresh key
 * when the chat runs a new turn and hits a limit again.
 */
export function usageLimitNotificationKey(
  thread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "latestTurn" | "latestUserMessageAt" | "createdAt"
  >,
): string {
  const anchor = thread.latestTurn?.turnId ?? thread.latestUserMessageAt ?? thread.createdAt;
  return `${thread.environmentId}:${thread.id}:usage:${anchor}`;
}

export function getThreadNotifications(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  attentionByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<VmAgentAttentionItem>>,
): ThreadNotification[] {
  const notifications: ThreadNotification[] = [];
  const titles = new Map<string, string>();
  for (const thread of threads) {
    if (thread.archivedAt) continue;
    const key = `${thread.environmentId}:${thread.id}`;
    titles.set(key, thread.title);
    const common = {
      environmentId: thread.environmentId,
      threadId: thread.id,
      chatTitle: thread.title,
      occurredAt: thread.session?.updatedAt ?? thread.latestTurn?.requestedAt ?? thread.createdAt,
      preview: "",
    };
    const turn = thread.latestTurn?.turnId ?? thread.session?.activeTurnId ?? thread.createdAt;
    if (thread.hasPendingApprovals) {
      notifications.push({
        ...common,
        key: `${key}:approval:${turn}`,
        kind: "approval",
        title: "Waiting for approval",
      });
    }
    if (thread.hasPendingUserInput) {
      notifications.push({
        ...common,
        key: `${key}:input:${turn}`,
        kind: "input",
        title: "Waiting for your input",
      });
    }
    if (isThreadUsageLocked(thread)) {
      notifications.push({
        ...common,
        key: usageLimitNotificationKey(thread),
        kind: "usage",
        title: "Paused on a usage limit",
        preview: "Open the chat to switch accounts or resume when usage resets.",
      });
    }
  }
  for (const [environmentId, items] of attentionByEnvironment) {
    for (const item of items) {
      const threadKey = `${environmentId}:${item.threadId}`;
      const chatTitle = titles.get(threadKey);
      if (!chatTitle) continue;
      notifications.push({
        key: `${threadKey}:${item.kind}:${item.id}`,
        environmentId,
        threadId: item.threadId,
        chatTitle,
        kind: item.kind,
        title:
          stripAgentStopToken(item.title) ||
          (item.kind === "blocker" ? "Waiting on you" : "Agent update"),
        preview: stripAgentStopToken(item.preview),
        occurredAt: item.occurredAt,
        attention: item,
      });
    }
  }
  return notifications.sort(
    (left, right) =>
      right.occurredAt.localeCompare(left.occurredAt) || left.key.localeCompare(right.key),
  );
}

const URL_ENDPOINT_RE = /\b(?:https?|wss?):\/\/[^\s<>()"'`[\]]+/gi;
const HOST_RELATIVE_SIGNED_ASSET_RE =
  /(?:\/api\/relay\/[^/\s<>()"'`[\]]+)?\/api\/assets\/[^\s<>()"'`[\]?#]+(?:[?#][^\s<>()"'`[\]]*)?/gi;

export function notificationDisplayText(text: string): string {
  const withRedactedUrls = text
    .replace(URL_ENDPOINT_RE, redactEndpointHost)
    .replace(HOST_RELATIVE_SIGNED_ASSET_RE, redactEndpointHost);
  const segments = extractInlineSensitiveSegments(withRedactedUrls);
  if (segments.length === 0 || !segments.some((segment) => segment.sensitive)) {
    return withRedactedUrls;
  }
  return segments
    .map((segment) => {
      if (!segment.sensitive) return segment.text;
      return segment.text.includes("@") && !segment.text.startsWith("[")
        ? "[email hidden]"
        : "[address hidden]";
    })
    .join("");
}

export interface InboxAttention {
  readonly items: ReadonlyArray<VmAgentAttentionItem>;
  readonly total: number;
}

export type InboxAttentionByEnvironment = ReadonlyMap<EnvironmentId, InboxAttention>;
export type InboxPages = ReadonlyMap<EnvironmentId, ReadonlyArray<VmAgentAttentionItem>>;

function compareInboxItems(left: VmAgentAttentionItem, right: VmAgentAttentionItem) {
  if (left.occurredAt !== right.occurredAt) return left.occurredAt > right.occurredAt ? -1 : 1;
  if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
  return left.id === right.id ? 0 : left.id < right.id ? -1 : 1;
}

export function combineInboxAttention(
  live: InboxAttentionByEnvironment,
  older: InboxPages,
): InboxPages {
  return new Map(
    [...live].map(([environmentId, { items }]) => {
      const keyed = new Map(items.map((item) => [`${item.kind}:${item.id}`, item]));
      for (const item of older.get(environmentId) ?? []) {
        const key = `${item.kind}:${item.id}`;
        if (!keyed.has(key)) keyed.set(key, item);
      }
      return [environmentId, [...keyed.values()].sort(compareInboxItems)];
    }),
  );
}

export function countUnloadedInboxItems(live: InboxAttentionByEnvironment, loaded: InboxPages) {
  let count = 0;
  for (const [environmentId, attention] of live) {
    count += Math.max(0, attention.total - (loaded.get(environmentId)?.length ?? 0));
  }
  return count;
}

export async function loadOlderInboxItems(
  live: InboxAttentionByEnvironment,
  loaded: InboxPages,
  older: InboxPages,
  load: (
    environmentId: EnvironmentId,
    before: VmAgentInboxCursor,
  ) => Promise<ReadonlyArray<VmAgentAttentionItem>>,
) {
  const targets = [...live].flatMap(([environmentId, attention]) => {
    const items = loaded.get(environmentId) ?? [];
    const last = items.at(-1);
    return last && attention.total > items.length ? [{ environmentId, last }] : [];
  });
  const pages = await Promise.allSettled(
    targets.map(({ environmentId, last }) =>
      load(environmentId, { id: last.id, kind: last.kind, occurredAt: last.occurredAt }),
    ),
  );
  let failed = false;
  const byEnvironment = new Map(older);
  for (const [index, page] of pages.entries()) {
    const target = targets[index];
    if (!target) continue;
    if (page.status === "fulfilled") {
      byEnvironment.set(target.environmentId, [
        ...(older.get(target.environmentId) ?? []),
        ...page.value,
      ]);
    } else {
      failed = true;
    }
  }
  return { pages: byEnvironment, failed };
}

/**
 * Derives live per-environment agent attention snapshots across every
 * registered environment in the catalog.
 */
export function createInboxAttentionAtom<E>(input: {
  readonly labelPrefix?: string;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly attentionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<VmAgentAttentionStreamItem, E>>;
}) {
  const labelPrefix = input.labelPrefix ?? "inbox";
  return Atom.make((get) => {
    const attention = new Map<EnvironmentId, InboxAttention>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const result = get(input.attentionAtom(environmentId));
      const snapshot = Option.getOrNull(AsyncResult.value(result));
      if (snapshot?.type === "snapshot" && snapshot.items) {
        attention.set(environmentId, {
          items: snapshot.items,
          total: snapshot.inboxTotal ?? snapshot.items.length,
        });
      }
    }
    return attention;
  }).pipe(Atom.withLabel(`${labelPrefix}-attention`));
}

/**
 * Shared client inbox attention and derived thread notification atoms.
 */
export function createInboxNotificationAtoms<E>(input: {
  readonly labelPrefix?: string;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly attentionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<VmAgentAttentionStreamItem, E>>;
}) {
  const labelPrefix = input.labelPrefix ?? "inbox";
  const inboxAttentionAtom = createInboxAttentionAtom({
    labelPrefix,
    catalogValueAtom: input.catalogValueAtom,
    attentionAtom: input.attentionAtom,
  });
  const inboxNotificationsAtom = Atom.make((get) => {
    const live = get(inboxAttentionAtom);
    return getThreadNotifications(
      get(input.threadShellsAtom),
      new Map([...live].map(([environmentId, attention]) => [environmentId, attention.items])),
    );
  }).pipe(Atom.withLabel(`${labelPrefix}-notifications`));
  return {
    inboxAttentionAtom,
    inboxNotificationsAtom,
  };
}
