import { useAtomValue } from "@effect/atom-react";
import { ORCHESTRATOR_THREAD_TITLE, type AgentCall, type EnvironmentId } from "@t3tools/contracts";
import { isOrchestratorCaller } from "@t3tools/shared/orchestratorCaller";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useMemo } from "react";

import { vmAgentEnvironment } from "../../state/vmAgents";

export function useAgentCalls(environmentId: EnvironmentId): ReadonlyArray<AgentCall> | null {
  const atom = useMemo(
    () => vmAgentEnvironment.calls({ environmentId, input: { presentComposerCalls: true } }),
    [environmentId],
  );
  return Option.getOrNull(AsyncResult.value(useAtomValue(atom)))?.calls ?? null;
}

export function useAgentName(
  environmentId: EnvironmentId,
  vmAgentId: string | null,
): string | null {
  const atom = useMemo(
    () => vmAgentEnvironment.agents({ environmentId, input: {} }),
    [environmentId],
  );
  const latest = Option.getOrNull(AsyncResult.value(useAtomValue(atom)));
  if (isOrchestratorCaller(vmAgentId)) return ORCHESTRATOR_THREAD_TITLE;
  if (vmAgentId === null || latest?.type !== "snapshot") return null;
  return latest.agents.find((agent) => agent.vmAgentId === vmAgentId)?.name ?? null;
}
