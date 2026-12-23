import { notificationForAgentCallRequest } from "@t3tools/client-runtime/state/thread-notifications";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ORCHESTRATOR_THREAD_ID, type AgentCall, type EnvironmentId } from "@t3tools/contracts";
import { isOrchestratorCaller } from "@t3tools/shared/orchestratorCaller";
import { useNavigate } from "@tanstack/react-router";

import { useNotificationHighlight } from "../state/threadNotifications";
import { buildThreadRouteParams } from "../threadRoutes";

export function useOpenAgentCallRequest() {
  const navigate = useNavigate();

  return (input: {
    readonly environmentId: EnvironmentId;
    readonly call: AgentCall;
    readonly agentName: string;
    readonly decline: () => void;
  }) => {
    const { environmentId, call, agentName } = input;
    input.decline();
    const notification = notificationForAgentCallRequest(environmentId, call, agentName);
    if (notification !== null) {
      useNotificationHighlight.getState().show(notification);
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, notification.threadId)),
      });
      return;
    }
    if (isOrchestratorCaller(call.vmAgentId)) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: ORCHESTRATOR_THREAD_ID },
      });
      return;
    }
    void navigate({
      to: "/agents/$environmentId/$agentId",
      params: { environmentId, agentId: call.vmAgentId },
    });
  };
}
