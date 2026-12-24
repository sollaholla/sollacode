import { ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX } from "./actionApproval.ts";
import { isAgentContinuePrompt } from "./agentMode.ts";
import { AUTOMATIC_ANSWER_MESSAGE_HEADER } from "./agentModeAnswer.ts";
import { parseArtifactRequestPrompt } from "./artifactRequestPrompt.ts";
import { isBrowserTabCleanupMessageId } from "./browserTabCleanup.ts";
import { isCredentialRequestId } from "./credentialRequest.ts";
import { HELD_MESSAGE_PREFIX } from "./heldMessages.ts";
import { parseNoSlopRequestMessage } from "./noSlop.ts";
import { parsePerfectRequestMessage } from "./perfect.ts";
import { isProjectCheckMessageId } from "./projectCheck.ts";
import { isResponseRequestNudgeMessageId } from "./responseApprovalPrompt.ts";
import { isResumePrompt } from "./resumePrompt.ts";
import {
  formatSollaToolUpdateChipLabel,
  parseSollaToolUpdatePrompt,
  SOLLA_TOOL_UPDATE_MESSAGE_ID_PREFIX,
} from "./sollaToolUpdate.ts";
import { parseSpawnedChatNoticeMessageId, spawnedChatNoticeLabel } from "./spawnedChats.ts";
import { USER_INPUT_RESPONSE_ID_PREFIX } from "./userMessagePresentation.ts";
import { isUserQuestionResponseMessageId } from "./userQuestionPrompt.ts";

/** Message-id prefix of a custom agent's scheduled task run. */
export const VM_AGENT_TASK_MESSAGE_ID_PREFIX = "vm-task:";
/** Message-id prefix of the note an agent gets when a blocker it raised is dealt with. */
export const BLOCKER_RESOLUTION_MESSAGE_ID_PREFIX = "blocker-resolved:";
/** Message-id prefixes of the notes a chat gets when the person takes or hands back its tab. */
export const TAB_CONTROL_TAKEN_MESSAGE_ID_PREFIX = "tab-control-taken:";
export const TAB_CONTROL_RETURNED_MESSAGE_ID_PREFIX = "tab-control-returned:";

/** Message-id prefixes of the notes an agent gets when the person turns its texting on or off. */
export const TEXTING_ENABLED_MESSAGE_ID_PREFIX = "texting-enabled:";
export const TEXTING_DISABLED_MESSAGE_ID_PREFIX = "texting-disabled:";
export const isTextingNudgeMessageId = (id: string) =>
  id.startsWith(TEXTING_ENABLED_MESSAGE_ID_PREFIX) ||
  id.startsWith(TEXTING_DISABLED_MESSAGE_ID_PREFIX);

export const PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX = `${HELD_MESSAGE_PREFIX}project-storage-cleanup:`;
export const isProjectStorageCleanupMessageId = (id: string) =>
  id.startsWith(PROJECT_STORAGE_CLEANUP_MESSAGE_ID_PREFIX);

/**
 * True for automated housekeeping notices persisted as `role: "user"` (browser
 * tab cleanup, project checks, storage cleanup, tool updates, tab-control
 * notices, texting on/off). These are never a human reply to a preceding
 * assistant prompt.
 */
export function isSyntheticHousekeepingUserMessageId(id: string): boolean {
  return (
    isBrowserTabCleanupMessageId(id) ||
    isProjectCheckMessageId(id) ||
    isProjectStorageCleanupMessageId(id) ||
    isResponseRequestNudgeMessageId(id) ||
    id.startsWith(SOLLA_TOOL_UPDATE_MESSAGE_ID_PREFIX) ||
    id.startsWith(TAB_CONTROL_TAKEN_MESSAGE_ID_PREFIX) ||
    id.startsWith(TAB_CONTROL_RETURNED_MESSAGE_ID_PREFIX) ||
    isTextingNudgeMessageId(id)
  );
}

const SCHEDULED_TASK_TITLE = /^\[Scheduled task: (.+)\]$/mu;
const ULTRATHINK_PROMPT_PREFIX = /^Ultrathink:\s*\r?\n/u;
const PROJECT_ACTION_PREFIX = "Create a project action:";
const PROJECT_ACTION_TOOL_MARKER = "\n\nUse the project_actions tool:";
const CHIP_TITLE_MAX_CHARS = 60;

export type AutomaticMessageKind =
  | "agent-continue"
  | "resume"
  | "artifact-request"
  | "artifact-revision"
  | "browser-tab-cleanup"
  | "no-slop"
  | "perfect"
  | "project-action"
  | "project-check"
  | "project-storage-cleanup"
  | "scheduled-task"
  | "blocker-resolved"
  | "approval-answer"
  | "question-answer"
  | "sign-in-answer"
  | "tab-taken"
  | "tab-returned"
  | "texting-enabled"
  | "texting-disabled"
  | "chat-ended"
  | "chat-waiting"
  | "chat-blocked"
  | "response-request-nudge"
  | "solla-tool-update";

export interface AutomaticMessageChip {
  readonly kind: AutomaticMessageKind;
  readonly label: string;
}

const shortened = (text: string) =>
  text.length <= CHIP_TITLE_MAX_CHARS ? text : `${text.slice(0, CHIP_TITLE_MAX_CHARS - 1)}…`;

/**
 * A message Solla wrote into the person's side of a chat, shown as a chip that
 * expands to the full text, so nobody wonders "I didn't type that". Null for
 * anything the person wrote, and for messages another chat sent, which show
 * who sent them instead.
 *
 * A notice about a chat started with `project_chat` is the one chip that has
 * a sender: Solla writes it, but it quotes that chat, so it is recorded as
 * coming from it and the turn it starts is trusted no further than that chat.
 */
export function automaticMessageChip(message: {
  readonly id: string;
  readonly text: string;
  readonly senderThreadId?: string | null | undefined;
}): AutomaticMessageChip | null {
  const spawnedChat = parseSpawnedChatNoticeMessageId(message.id);
  if (spawnedChat !== null) {
    return {
      kind: `chat-${spawnedChat.kind}`,
      label: shortened(spawnedChatNoticeLabel(message.text, spawnedChat.kind)),
    };
  }
  if (message.senderThreadId) return null;
  if (isBrowserTabCleanupMessageId(message.id)) {
    return { kind: "browser-tab-cleanup", label: "Browser tab cleanup" };
  }
  if (isProjectCheckMessageId(message.id)) {
    return { kind: "project-check", label: "Project check failed" };
  }
  if (isProjectStorageCleanupMessageId(message.id)) {
    return { kind: "project-storage-cleanup", label: "Project storage cleanup" };
  }
  if (isResponseRequestNudgeMessageId(message.id)) {
    return { kind: "response-request-nudge", label: "Suggested user card" };
  }
  if (message.id.startsWith(SOLLA_TOOL_UPDATE_MESSAGE_ID_PREFIX)) {
    const parsed = parseSollaToolUpdatePrompt(message.text);
    return {
      kind: "solla-tool-update",
      label: formatSollaToolUpdateChipLabel(parsed?.toolNames ?? []),
    };
  }
  if (message.id.startsWith(VM_AGENT_TASK_MESSAGE_ID_PREFIX)) {
    const title = SCHEDULED_TASK_TITLE.exec(message.text)?.[1]?.trim();
    return {
      kind: "scheduled-task",
      label: title ? `Scheduled task: ${shortened(title)}` : "Scheduled task",
    };
  }
  if (message.id.startsWith(TAB_CONTROL_TAKEN_MESSAGE_ID_PREFIX)) {
    return { kind: "tab-taken", label: "You took over a tab" };
  }
  if (message.id.startsWith(TAB_CONTROL_RETURNED_MESSAGE_ID_PREFIX)) {
    return { kind: "tab-returned", label: "You handed a tab back" };
  }
  if (message.id.startsWith(TEXTING_ENABLED_MESSAGE_ID_PREFIX)) {
    return { kind: "texting-enabled", label: "Texting enabled" };
  }
  if (message.id.startsWith(TEXTING_DISABLED_MESSAGE_ID_PREFIX)) {
    return { kind: "texting-disabled", label: "Texting disabled" };
  }
  if (message.id.startsWith(BLOCKER_RESOLUTION_MESSAGE_ID_PREFIX)) {
    return { kind: "blocker-resolved", label: "Request answered" };
  }
  if (
    (isUserQuestionResponseMessageId(message.id) ||
      message.id.startsWith(USER_INPUT_RESPONSE_ID_PREFIX)) &&
    message.text.startsWith(AUTOMATIC_ANSWER_MESSAGE_HEADER)
  ) {
    return { kind: "question-answer", label: "Automatic answer sent" };
  }
  if (isUserQuestionResponseMessageId(message.id)) {
    return { kind: "question-answer", label: "Question answered" };
  }
  if (message.id.startsWith(ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX)) {
    const requestId = message.id.slice(ACTION_APPROVAL_RESPONSE_MESSAGE_ID_PREFIX.length);
    return isCredentialRequestId(requestId)
      ? { kind: "sign-in-answer", label: "Sign-in answer" }
      : { kind: "approval-answer", label: "Approval answer" };
  }
  if (isAgentContinuePrompt(message.text)) {
    return { kind: "agent-continue", label: "Agent auto-resuming" };
  }
  if (isResumePrompt(message.text)) return { kind: "resume", label: "Resume" };
  const projectActionText = message.text.replace(ULTRATHINK_PROMPT_PREFIX, "");
  if (
    projectActionText.startsWith(PROJECT_ACTION_PREFIX) &&
    projectActionText.includes(PROJECT_ACTION_TOOL_MARKER)
  ) {
    const markerIndex = projectActionText.indexOf(PROJECT_ACTION_TOOL_MARKER);
    const request = projectActionText
      .slice(PROJECT_ACTION_PREFIX.length, markerIndex)
      .replace(/\s+/gu, " ")
      .trim();
    return {
      kind: "project-action",
      label: request ? `Create action: ${shortened(request)}` : "Create project action",
    };
  }
  const artifactRequest = parseArtifactRequestPrompt(message.text);
  if (artifactRequest !== null) {
    if (artifactRequest.kind === "create") {
      const summary = (artifactRequest.requestedTitle ?? artifactRequest.description)
        .replace(/\s+/gu, " ")
        .trim();
      return {
        kind: "artifact-request",
        label: summary ? `New artifact: ${shortened(summary)}` : "New artifact",
      };
    }
    const compactDescription = artifactRequest.description.replace(/\s+/gu, " ").trim();
    const summary = [artifactRequest.currentTitle.trim(), compactDescription]
      .filter(Boolean)
      .join(" · ");
    return {
      kind: "artifact-revision",
      label: summary ? `Revise artifact: ${shortened(summary)}` : "Revise artifact",
    };
  }
  const perfect = parsePerfectRequestMessage(message.text);
  if (perfect !== null) {
    const summary = perfect.request?.replace(/\s+/gu, " ").trim();
    return {
      kind: "perfect",
      label: summary ? `Perfect: ${shortened(summary)}` : "Perfect",
    };
  }
  const noSlop = parseNoSlopRequestMessage(message.text);
  if (noSlop !== null) {
    const summary = [noSlop.fields, noSlop.target].filter(Boolean).join(" · ");
    return {
      kind: "no-slop",
      label: summary ? `No slop: ${shortened(summary)}` : "No slop",
    };
  }
  const sollaToolUpdate = parseSollaToolUpdatePrompt(message.text);
  if (sollaToolUpdate !== null) {
    return {
      kind: "solla-tool-update",
      label: formatSollaToolUpdateChipLabel(sollaToolUpdate.toolNames),
    };
  }
  return null;
}
