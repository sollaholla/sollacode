import { useAtomValue } from "@effect/atom-react";
import { useParams } from "@tanstack/react-router";
import type { EnvironmentId, VmAgent } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useMemo } from "react";

import { useEnvironment, usePrimaryEnvironmentId } from "../../state/environments";
import { vmAgentEnvironment } from "../../state/vmAgents";
import { useUiStateStore } from "../../uiStateStore";
import { environmentIdFromUnknown, resolveAgentRegistryNotice } from "./agentRegistryState";
import { attentionForAgent } from "./agentStackSidebarHelpers";

/**
 * Subscribes to one environment's agent registry, collaboration, and attention
 * streams and derives folding, notice, and visible-agent state for its section.
 */
export function useAgentEnvironmentData(props: {
  readonly environmentId: EnvironmentId;
  readonly showEnvironmentLabel: boolean;
}) {
  const environment = useEnvironment(props.environmentId);
  const agentsAtom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const collaborationAtom = useMemo(
    () => vmAgentEnvironment.collaboration({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const attentionAtom = useMemo(
    () => vmAgentEnvironment.attention({ environmentId: props.environmentId, input: {} }),
    [props.environmentId],
  );
  const activeAgentId = useParams({
    strict: false,
    select: (params) => (params as { agentId?: string }).agentId ?? null,
  });
  const activeEnvironmentId = useParams({
    strict: false,
    select: (params) =>
      environmentIdFromUnknown((params as { environmentId?: unknown }).environmentId),
  });
  const result = useAtomValue(agentsAtom);
  const collaborationResult = useAtomValue(collaborationAtom);
  const attentionResult = useAtomValue(attentionAtom);
  const failureCause = AsyncResult.isFailure(result) ? result.cause : null;
  const latest = Option.getOrNull(AsyncResult.value(result));
  const snapshot = latest && latest.type === "snapshot" ? latest : null;
  const agents: ReadonlyArray<VmAgent> = snapshot?.agents ?? [];
  const collaborationItem = Option.getOrNull(AsyncResult.value(collaborationResult));
  const collaborationSnapshot = collaborationItem?.type === "snapshot" ? collaborationItem : null;
  const attentionItem = Option.getOrNull(AsyncResult.value(attentionResult));
  const attentionSnapshot = attentionItem?.type === "snapshot" ? attentionItem : null;
  const notice = resolveAgentRegistryNotice({
    hasSnapshot: snapshot !== null,
    agentCount: agents.length,
    failureCause,
    connectionPhase: environment?.connection.phase ?? null,
  });
  // This device's own host's first agent gets the intro instead of the plain
  // dialog; a remote computer with no agents gets neither the intro nor its
  // invitation. The choice is made while closed and held while open, so the
  // new agent landing in the registry doesn't swap the intro out mid-celebration.
  const isLocalHost = props.environmentId === usePrimaryEnvironmentId();
  const noAgents = isLocalHost && snapshot !== null && agents.length === 0;
  // Folding needs the computer's heading to click, so a single host never folds.
  const foldedPreference = useUiStateStore((state) =>
    state.collapsedAgentEnvironmentIds.includes(props.environmentId),
  );
  const setEnvironmentCollapsed = useUiStateStore((state) => state.setAgentEnvironmentCollapsed);
  const folded = props.showEnvironmentLabel && foldedPreference;
  const isActiveEnvironment = props.environmentId === activeEnvironmentId;
  const needsAttention = agents.some((agent) => {
    const attention = attentionForAgent(attentionSnapshot?.agents ?? [], agent.vmAgentId);
    return attention.openBlockerCount > 0 || attention.unreadNotificationCount > 0;
  });
  // The open agent stays in view under a folded heading, as an open thread does
  // under the settled shelf: folding must never hide where you are.
  const visibleAgents = folded
    ? agents.filter((agent) => isActiveEnvironment && agent.vmAgentId === activeAgentId)
    : agents;

  return {
    activeAgentId,
    activeEnvironmentId,
    agents,
    attentionSnapshot,
    collaborationSnapshot,
    folded,
    foldedPreference,
    isLocalHost,
    needsAttention,
    noAgents,
    notice,
    setEnvironmentCollapsed,
    snapshot,
    visibleAgents,
  };
}
