/**
 * The `released` detail the web call page posts to the app hosting it
 * (`AgentCallNativeMessage`) when it hangs a call up to move the person to
 * another agent, so that app can tell a transfer from a hang-up.
 */
export const agentCallTransferDetail = (vmAgentId: string): string => `transfer:${vmAgentId}`;

/** Web route a notification or Spark opens to answer or join a call. */
export const agentCallRoutePath = (environmentId: string, callId: string): string =>
  `/call/${encodeURIComponent(environmentId)}/${encodeURIComponent(callId)}`;
