import { useAtomValue } from "@effect/atom-react";
import { useParams, useRouter } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useMemo, useRef } from "react";

import { isBrowserPushEnabled } from "../../browser/webPush";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { shouldSendAgentDesktopNotification } from "./agentNotifications";
import { environmentIdFromUnknown } from "./agentRegistryState";

/**
 * Native alerts remain active even when the visual Agents section is folded.
 * This subscribes only to lightweight agent and attention summaries, never to
 * every agent's full workspace or notification bodies.
 */
export function AgentDesktopNotificationObserver(props: { readonly environmentId: EnvironmentId }) {
  const router = useRouter();
  const activeAgentId = useParams({
    strict: false,
    select: (params) => (params as { agentId?: string }).agentId ?? null,
  });
  const activeEnvironmentId = useParams({
    strict: false,
    select: (params) =>
      environmentIdFromUnknown((params as { environmentId?: unknown }).environmentId),
  });
  const agentsAtom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const attentionAtom = useMemo(
    () => vmAgentEnvironment.attention({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const agentsResult = useAtomValue(agentsAtom);
  const attentionResult = useAtomValue(attentionAtom);
  const agentsItem = Option.getOrNull(AsyncResult.value(agentsResult));
  const attentionItem = Option.getOrNull(AsyncResult.value(attentionResult));
  const agents = agentsItem?.type === "snapshot" ? agentsItem.agents : [];
  const attention = attentionItem?.type === "snapshot" ? attentionItem.agents : null;
  const previousUnreadCounts = useRef<ReadonlyMap<string, number> | null>(null);

  useEffect(() => {
    if (attention === null) return;
    const nextCounts = new Map(
      attention.map((entry) => [String(entry.vmAgentId), entry.unreadNotificationCount]),
    );
    const previous = previousUnreadCounts.current;
    previousUnreadCounts.current = nextCounts;
    if (previous === null) return;

    for (const entry of attention) {
      const agent = agents.find((candidate) => candidate.vmAgentId === entry.vmAgentId);
      if (!agent) continue;
      const isAgentFocused =
        entry.vmAgentId === activeAgentId &&
        props.environmentId === activeEnvironmentId &&
        document.visibilityState === "visible" &&
        document.hasFocus();
      if (
        !shouldSendAgentDesktopNotification({
          enabled: !isBrowserPushEnabled(props.environmentId),
          permission: typeof Notification === "undefined" ? "unsupported" : Notification.permission,
          previousUnreadCount: previous.get(String(entry.vmAgentId)) ?? 0,
          unreadCount: entry.unreadNotificationCount,
          isAgentFocused,
        })
      ) {
        continue;
      }
      const notification = new Notification(`${agent.name} has a new alert`, {
        body:
          entry.unreadNotificationCount === 1
            ? "Open the agent chat to read it."
            : `${entry.unreadNotificationCount} unread alerts. Open the agent chat to read the newest one.`,
        tag: `agent-alert:${props.environmentId}:${agent.vmAgentId}`,
      });
      notification.addEventListener("click", () => {
        window.focus();
        void router.navigate({
          to: "/agents/$environmentId/$agentId",
          params: {
            environmentId: props.environmentId,
            agentId: agent.vmAgentId,
          },
        });
        notification.close();
      });
    }
  }, [activeAgentId, activeEnvironmentId, agents, attention, props.environmentId, router]);

  return null;
}
