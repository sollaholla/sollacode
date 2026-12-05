import {
  ORCHESTRATOR_PROJECT_ID,
  ORCHESTRATOR_THREAD_ID,
  QUICK_CHAT_PROJECT_ID,
} from "@t3tools/contracts";

export const isOrchestratorThreadId = (threadId: string): boolean =>
  threadId === ORCHESTRATOR_THREAD_ID;

export const isOrchestratorProjectId = (projectId: string): boolean =>
  projectId === ORCHESTRATOR_PROJECT_ID;

export const isQuickChatProjectId = (projectId: string): boolean =>
  projectId === QUICK_CHAT_PROJECT_ID;
