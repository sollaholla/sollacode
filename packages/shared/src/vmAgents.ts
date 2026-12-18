import { AGENT_BUILDER_THREAD_PREFIX, AGENTS_PROJECT_ID } from "@t3tools/contracts";

export const isAgentsProjectId = (projectId: string): boolean => projectId === AGENTS_PROJECT_ID;

export const isAgentBuilderThreadId = (threadId: string): boolean =>
  threadId.startsWith(AGENT_BUILDER_THREAD_PREFIX);

/** Derive the mention handle from a display name. Shared by client and server. */
export const toVmAgentHandle = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
