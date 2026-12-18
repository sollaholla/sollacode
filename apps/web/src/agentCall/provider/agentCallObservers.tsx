import type { AgentCall, EnvironmentId, VmAgent } from "@t3tools/contracts";
import { useEffect } from "react";

import { useEnvironmentAgentCalls, useEnvironmentAgents } from "../agentCallData";

/** Keeps the open call's host's agents at hand, for a transfer, without re-rendering the provider. */
export function AgentsObserver(props: {
  readonly environmentId: EnvironmentId;
  readonly onAgents: (environmentId: EnvironmentId, agents: ReadonlyArray<VmAgent> | null) => void;
}) {
  const { environmentId, onAgents } = props;
  const agents = useEnvironmentAgents(environmentId);
  useEffect(() => {
    onAgents(environmentId, agents);
  }, [agents, environmentId, onAgents]);
  return null;
}

/** Keeps one host's call snapshot flowing into the provider. */
export function AgentCallsObserver(props: {
  readonly environmentId: EnvironmentId;
  readonly onCalls: (environmentId: EnvironmentId, calls: ReadonlyArray<AgentCall> | null) => void;
}) {
  const { environmentId, onCalls } = props;
  const calls = useEnvironmentAgentCalls(environmentId);
  useEffect(() => {
    onCalls(environmentId, calls);
  }, [calls, environmentId, onCalls]);
  useEffect(() => () => onCalls(environmentId, null), [environmentId, onCalls]);
  return null;
}
