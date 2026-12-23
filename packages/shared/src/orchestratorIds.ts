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

/** Starts the id of every message a live voice session puts into the orchestrator's chat. */
export const VOICE_REQUEST_MESSAGE_ID_PREFIX = "voice-request:";

/**
 * Whether a message carries the words of a live voice session. They are also
 * recorded one line at a time as `voiceTranscript` rows, so whoever reads both
 * would hear them twice.
 */
export const isVoiceRequestMessageId = (messageId: string): boolean =>
  messageId.startsWith(VOICE_REQUEST_MESSAGE_ID_PREFIX);
