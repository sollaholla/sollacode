import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { agentPresence } from "@t3tools/client-runtime/state/agent-appearance";
import type { EnvironmentId, VmAgent } from "@t3tools/contracts";
import { useMemo } from "react";

import { isAgentCallPhaseOpen } from "../../agentCall/agentCallLogic";
import { useAgentCallContext } from "../../agentCall/AgentCallProvider";
import { useConnectionLossShown } from "../../hooks/useConnectionLossShown";
import { useClientSettings, useSidebarV2Enabled } from "../../hooks/useSettings";
import { deriveWorkingSideChatsByParent, sideChatParentActivityKey } from "../../sideChat";
import { useStartupResumeStore } from "../../startupResumeStore";
import { useThreadShell, useThreadShells } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { environmentServerConfigsAtom } from "../../state/server";
import { useUiStateStore } from "../../uiStateStore";
import { promoteAgentRowStatus, resolveSidebarV2Status } from "../Sidebar.logic";
import { hasAgentThreadCompletedCheckmark } from "../sidebarReadState";

/**
 * Derives an agent sidebar row's live presence, thread/side-chat status,
 * read/completed checkmark state, and active-call link state.
 */
export function useAgentSidebarRowState(props: {
  readonly agent: VmAgent;
  readonly environmentId: EnvironmentId;
}) {
  const { agent, environmentId } = props;
  // The agent's chat thread is the truth about whether it is mid-turn; the
  // status dot only says its VM is up. Icon-only on purpose — these rows have
  // no room for the thread list's "Working 2m" pill.
  const threadShell = useThreadShell(
    agent.threadId ? { environmentId, threadId: agent.threadId } : null,
  );
  const rowEnvironment = useEnvironment(environmentId);
  // Display only: a brief reconnect does not flash the row as unreachable.
  const connectionLossShown = useConnectionLossShown(rowEnvironment?.connection);
  const environmentUnreachable = rowEnvironment == null || connectionLossShown;
  const presence = agentPresence(agent.status);
  // An agent delegates its real work to side chats, and its own chat thread
  // sits "ready" while they run — so reading only its own shell lit nothing at
  // all while the agent was plainly busy. An ordinary thread row already gets
  // this promotion (SidebarV2); the agent row was the one surface that did
  // not, which is what "agent side-chats should show the working icon just
  // like normal working does" is asking for.
  const threadShells = useThreadShells();
  const sidebarV2Enabled = useSidebarV2Enabled();
  const autoSettleAfterDays = useClientSettings((settings) => settings.sidebarAutoSettleAfterDays);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const markThreadVisited = useUiStateStore((state) => state.markThreadVisited);
  const markThreadsVisited = useUiStateStore((state) => state.markThreadsVisited);
  const markThreadUnread = useUiStateStore((state) => state.markThreadUnread);
  const startupResumePendingByThreadKey = useStartupResumeStore(
    (state) => state.pendingStartedAtByThreadKey,
  );
  const workingSideChatsByParent = useMemo(
    () => deriveWorkingSideChatsByParent(threadShells, startupResumePendingByThreadKey),
    [startupResumePendingByThreadKey, threadShells],
  );
  const sideChatActivity = useMemo(() => {
    if (!agent.threadId) return null;
    return (
      workingSideChatsByParent.get(sideChatParentActivityKey(environmentId, agent.threadId)) ?? null
    );
  }, [agent.threadId, environmentId, workingSideChatsByParent]);
  const ownStatus =
    threadShell === null
      ? null
      : resolveSidebarV2Status({ ...threadShell, environmentUnreachable });
  const status = promoteAgentRowStatus({
    ownStatus,
    hasWorkingSideChat: sideChatActivity !== null,
    environmentUnreachable,
  });
  const working = status === "working";
  // An agent parked on an approval or a question is the one state on this row
  // the user has to act on, so it outranks "working" here exactly as it does
  // in resolveSidebarV2Status. Without it these rows read as busy, and a
  // background agent could sit waiting for a yes indefinitely, unnoticed.
  const needsApproval = status === "approval";
  const needsInput = status === "input";
  // "Done" on the same terms as a thread row: a turn that finished after the
  // last time this conversation was opened. Same store, same helper, so an
  // agent and its thread can never disagree about having finished.
  const agentThreadKey =
    agent.threadId === null ? null : scopedThreadKey({ environmentId, threadId: agent.threadId });
  const lastVisitedAt = useUiStateStore((state) =>
    agentThreadKey === null ? undefined : state.threadLastVisitedAtById[agentThreadKey],
  );
  const done =
    threadShell !== null &&
    hasAgentThreadCompletedCheckmark({
      thread: threadShell,
      lastVisitedAt,
      hasWorkingSideChat: sideChatActivity !== null,
      environmentUnreachable,
    });

  // This device's call with the agent, shown on its row wherever the person
  // goes in the app; tapping it brings the call screen back.
  const agentCalls = useAgentCallContext();
  const activeCall = agentCalls?.activeCall ?? null;
  const onCall =
    activeCall !== null &&
    isAgentCallPhaseOpen(activeCall.phase) &&
    activeCall.environmentId === environmentId &&
    activeCall.agent.vmAgentId === agent.vmAgentId;
  const returnToCall = () => agentCalls?.setMinimised(false);

  return {
    agentThreadKey,
    autoSettleAfterDays,
    done,
    markThreadUnread,
    markThreadVisited,
    markThreadsVisited,
    needsApproval,
    needsInput,
    onCall,
    presence,
    returnToCall,
    serverConfigs,
    sidebarV2Enabled,
    startupResumePendingByThreadKey,
    status,
    threadShell,
    threadShells,
    working,
    workingSideChatsByParent,
  };
}
