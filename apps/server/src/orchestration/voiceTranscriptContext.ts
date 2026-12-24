import { isOrchestratorThreadId, isVoiceRequestMessageId } from "@t3tools/shared/orchestratorIds";
import { pastConversationNote } from "@t3tools/shared/pastConversation";
import { type OrchestrationMessage } from "@t3tools/contracts";

/**
 * Folds the orchestrator's spoken conversation into the next text turn.
 *
 * Voice exchanges are recorded as turn-less `voiceTranscript` message rows, so
 * the projected thread shows one continuous conversation — but the text
 * provider's CLI session only ever receives the prompts delivered to it. Left
 * alone, typing after a spoken exchange would hit an agent that never heard any
 * of it. This prefixes the undelivered spoken turns to the outgoing prompt, the
 * same trick the provider-handoff digest uses.
 *
 * "Undelivered" is bounded by the last delivered PROMPT — the newest non-voice
 * user message: every earlier voice row was folded into that prompt's digest
 * when it went out, and everything after it has, by construction, never
 * reached the provider. Anchoring on the assistant reply instead would lose
 * utterances spoken between prompt delivery and the reply's first token (a
 * window that spans CLI spawn and long tool calls). The cost of this anchor is
 * that an interrupted turn may digest a row twice — rare, bounded, and
 * strictly better than the agent losing the exchange.
 *
 * A live voice session's own requests carry their words themselves, so they go
 * out without a digest; `earlierSpeech` gives the session what was spoken
 * before it started.
 */

const MAX_VOICE_DIGEST_CHARS = 6_000;
const OMISSION_NOTE = "[Earlier spoken turns omitted to stay within budget.]";

/** Rows spoken after the last prompt the chat was given, oldest first. */
function undeliveredSpeech(
  messages: ReadonlyArray<OrchestrationMessage>,
  isOutgoing: (message: OrchestrationMessage, index: number) => boolean = () => false,
): ReadonlyArray<OrchestrationMessage> {
  const lastPrompt = messages.findLastIndex(
    (message, index) =>
      message.role === "user" && message.voiceTranscript !== true && !isOutgoing(message, index),
  );
  return messages.filter(
    (message, index) =>
      index > lastPrompt &&
      message.voiceTranscript === true &&
      !isOutgoing(message, index) &&
      message.text.trim().length > 0,
  );
}

/** Spoken rows as lines, the newest that fit. */
function speechLines(spoken: ReadonlyArray<OrchestrationMessage>): ReadonlyArray<string> {
  const lines = spoken.map(
    (message) =>
      `${message.role === "user" ? "User (spoken)" : "Orchestrator (spoken)"}: ${message.text}`,
  );

  // Budget from the newest line backwards: the tail of a conversation is worth
  // more than its opening when something has to go.
  const kept: Array<string> = [];
  let total = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === undefined) continue;
    if (total + line.length > MAX_VOICE_DIGEST_CHARS && kept.length > 0) {
      kept.unshift(OMISSION_NOTE);
      break;
    }
    kept.unshift(line);
    total += line.length;
  }
  return kept;
}

/**
 * What was spoken before a live voice session and never reached the chat: the
 * end of a call that dropped, or one the voice handled itself. "" when the
 * chat has it all.
 */
export function earlierSpeech(
  messages: ReadonlyArray<OrchestrationMessage>,
  nowMs: number,
): string {
  const spoken = undeliveredSpeech(messages);
  if (spoken.length === 0) return "";
  return [
    `Spoken before this call, and new to you. ${pastConversationNote(spoken.at(-1)?.createdAt, nowMs)}`.trim(),
    ...speechLines(spoken),
  ].join("\n");
}

export interface VoiceTranscriptTurnInput {
  readonly threadId: string;
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  /** The message being delivered right now — excluded from the digest. */
  readonly outgoingMessageId: string | undefined;
  readonly outgoingText: string;
  readonly nowMs: number;
}

export function buildVoiceTranscriptTurnInput(input: VoiceTranscriptTurnInput): string | null {
  if (!isOrchestratorThreadId(input.threadId)) {
    return null;
  }
  if (input.outgoingMessageId !== undefined && isVoiceRequestMessageId(input.outgoingMessageId)) {
    return null;
  }

  // The message being delivered right now is already projected by the time the
  // reactor builds the request; identify it by id, falling back to the same
  // tail text match the provider-handoff digest uses when no id was threaded.
  const isOutgoingMessage = (message: OrchestrationMessage, index: number): boolean =>
    input.outgoingMessageId !== undefined
      ? message.id === input.outgoingMessageId
      : index === input.messages.length - 1 &&
        message.role === "user" &&
        message.text === input.outgoingText;

  const spoken = undeliveredSpeech(input.messages, isOutgoingMessage);
  if (spoken.length === 0) {
    return null;
  }

  return [
    `[Voice conversation] Since your last reply the user spoke with this workspace's voice orchestrator. Treat the transcript below as part of this conversation and continue from it. ${pastConversationNote(spoken.at(-1)?.createdAt, input.nowMs)}`.trim(),
    ...speechLines(spoken),
    "[End of voice conversation]",
    "",
    input.outgoingText,
  ].join("\n");
}
