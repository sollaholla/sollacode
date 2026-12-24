import type { ProviderSendTurnInput } from "@t3tools/contracts";
import { AGENT_CONTINUE_PROMPT, isAgentContinuePrompt } from "@t3tools/shared/agentMode";
import { automaticMessageChip, type AutomaticMessageKind } from "@t3tools/shared/automaticMessages";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { isSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";

import { PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS } from "../orchestration/Layers/ProviderCommandReactor.logic.ts";
import { providerHandoffTurnRequest } from "../orchestration/ProviderHandoff.ts";
import { builderInterruptedLead, sharedReplyMissingLead } from "./Errors.ts";

/**
 * What a chat's message means for the work it belongs to.
 *
 * - `goal`: it says what to do, so it becomes the request's goal.
 * - `reply`: it only makes sense next to the work before it ("yes", "carry on, but in blue",
 *   an answered question). The goal stays and the text is kept as steering.
 * - `continue`: it only restarts the work, and is usually written by Solla. It says nothing new.
 */
export type SharedMessageRole = "goal" | "reply" | "continue";

export interface SharedMessageReading {
  readonly role: SharedMessageRole;
  readonly text: string;
}

/** Notes Solla writes into a chat about work already under way. */
const REPLY_KINDS: ReadonlySet<AutomaticMessageKind> = new Set([
  "blocker-resolved",
  "approval-answer",
  "question-answer",
  "sign-in-answer",
  "tab-taken",
  "tab-returned",
  "texting-enabled",
  "texting-disabled",
  "chat-ended",
  "chat-waiting",
  "chat-blocked",
  "browser-tab-cleanup",
  "response-request-nudge",
  "solla-tool-update",
]);

const MAX_TYPED_REPLY_CHARS = 80;
const TYPED_REPLY =
  /^(?:please\s+)?(?:continue|resume|proceed|carry on|keep (?:going|working)|go (?:on|ahead|for it)|pick up where|yes|yep|yeah|ok|okay|sure|no|nope|do (?:it|that)|sounds good|looks good)\b/iu;
const BARE_CONTINUE =
  /^(?:please\s+)?(?:continue|resume|proceed|carry on|keep (?:going|working)|go (?:on|ahead))[.!]*$/iu;

/** Where Solla's own text starts again after the message it wrapped. */
const AFTER_MESSAGE =
  /\n<\/(?:side_chat|vm_agent)_user_message>|\n\n(?:\[Solla host tools\]|<solla_initialization>)/u;

/**
 * The message as written. `messageText` is it, but cut to a sample; the prompt holds the rest,
 * between the context Solla put around it. Without `messageText`, only a handoff is unwrapped.
 */
function writtenText({ input = "", messageText }: SharedMessageInput): string {
  const request = providerHandoffTurnRequest(input) ?? input;
  if (messageText === undefined) return request;
  const start =
    messageText.length < PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS ? -1 : request.indexOf(messageText);
  if (start === -1) return messageText;
  const whole = request.slice(start);
  const end = whole.search(AFTER_MESSAGE);
  return end === -1 ? whole : whole.slice(0, end);
}

function isAutomaticContinue(text: string): boolean {
  return (
    isAgentContinuePrompt(text) ||
    text.endsWith(AGENT_CONTINUE_PROMPT) ||
    text.startsWith(RESUME_PROMPT) ||
    isSettingsUpdatePrompt(text) ||
    text.startsWith(sharedReplyMissingLead) ||
    text.startsWith(builderInterruptedLead)
  );
}

export type SharedMessageInput = Pick<ProviderSendTurnInput, "input" | "messageText" | "messageId">;

export function readSharedMessage(input: SharedMessageInput): SharedMessageReading {
  const text = writtenText(input).trim();
  if (isAutomaticContinue(text) || BARE_CONTINUE.test(text)) return { role: "continue", text };
  const chip = automaticMessageChip({ id: input.messageId ?? "", text });
  if (chip ? REPLY_KINDS.has(chip.kind) : isTypedReply(text)) return { role: "reply", text };
  return { role: "goal", text };
}

/** A short answer to the message before it, or images sent without a word. */
function isTypedReply(text: string): boolean {
  return (
    text === "" ||
    (text.length <= MAX_TYPED_REPLY_CHARS && !text.includes("\n") && TYPED_REPLY.test(text))
  );
}
