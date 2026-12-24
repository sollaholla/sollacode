/**
 * The message an agent gets in its main chat the moment the person turns its
 * texting on or off, on this computer or from a connected Mac. Clients fold it
 * into a chip by its message id.
 *
 * It is tagged `agent-loop` and names no sender: it is app housekeeping, so it
 * never approves a waiting plan or answers an open question.
 *
 * @module messages/textingNudge
 */
import {
  CommandId,
  MessageId,
  type OrchestrationThreadShell,
  type ThreadId,
  type VmAgent,
  type VmAgentMessagesSettings,
} from "@t3tools/contracts";
import {
  TEXTING_DISABLED_MESSAGE_ID_PREFIX,
  TEXTING_ENABLED_MESSAGE_ID_PREFIX,
} from "@t3tools/shared/automaticMessages";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";

type InteractionMode = OrchestrationThreadShell["interactionMode"];

export interface TextingNudgeTarget {
  readonly threadId: ThreadId;
  readonly runtimeMode: OrchestrationThreadShell["runtimeMode"];
  readonly interactionMode: InteractionMode;
}

/** Where to tell a running agent, or null: a stopped agent is never woken for this. */
export const findTextingNudgeTarget = Effect.fn("TextingNudge.findTarget")(function* (
  projection: Pick<ProjectionSnapshotQueryShape, "getThreadShellById">,
  agent: Pick<VmAgent, "status" | "threadId">,
) {
  const { status, threadId } = agent;
  if (status !== "running" || threadId === null) return null;
  const shell = yield* projection
    .getThreadShellById(threadId)
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("texting-nudge.chat-unavailable", { threadId, error }).pipe(
          Effect.as(Option.none<OrchestrationThreadShell>()),
        ),
      ),
    );
  if (Option.isNone(shell)) return null;
  const { runtimeMode, interactionMode } = shell.value;
  return { threadId, runtimeMode, interactionMode } satisfies TextingNudgeTarget;
});

/**
 * Sends the nudge and says whether it went out. It never fails: the setting is
 * already saved, and a chat that can't take a message must not undo that.
 * Reusing an `id` for the same change sends nothing more.
 */
export const dispatchTextingNudge = Effect.fn("TextingNudge.dispatch")(function* (
  engine: Pick<OrchestrationEngineShape, "dispatch">,
  target: TextingNudgeTarget,
  nudge: { readonly enabled: boolean; readonly id: string; readonly text: string },
) {
  const prefix = nudge.enabled
    ? TEXTING_ENABLED_MESSAGE_ID_PREFIX
    : TEXTING_DISABLED_MESSAGE_ID_PREFIX;
  const id = `${prefix}${nudge.id}`;
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  return yield* engine
    .dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make(id),
      threadId: target.threadId,
      message: {
        messageId: MessageId.make(id),
        role: "user",
        text: nudge.text,
        inputOrigin: "agent-loop",
        attachments: [],
      },
      runtimeMode: target.runtimeMode,
      interactionMode: target.interactionMode,
      createdAt,
    })
    .pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("texting-nudge.dispatch-failed", {
              threadId: target.threadId,
              enabled: nudge.enabled,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
      ),
    );
});

const people = (count: number) => (count === 1 ? "1 person" : `${count} people`);

/** Who the agent may text, in counts: the chat shows this text, so it names nobody. */
const reach = ({ noteToSelf, contacts }: VmAgentMessagesSettings) => {
  const listenOnly = contacts.filter((contact) => contact.mode === "listen").length;
  const reply = contacts.length - listenOnly;
  const parts = [
    `The user's note-to-self chat is ${noteToSelf ? "on" : "off"}.`,
    reply > 0 ? `You may text ${people(reply)}.` : null,
    listenOnly > 0 ? `You may read texts from ${people(listenOnly)} but not text them.` : null,
    contacts.length === 0 ? "No other people are set up yet." : null,
  ];
  return parts.filter((part) => part !== null).join(" ");
};

const closing = (interactionMode: InteractionMode) =>
  [
    "This is only a status update. Don't text anyone because of it.",
    "If you were in the middle of work, carry on with it; otherwise there is nothing to do.",
    ...(interactionMode === "agent"
      ? ["If nothing is left to do, end your reply with AGENT_STOP on a line by itself."]
      : []),
  ].join(" ");

const HOW_TO_TEXT =
  "Use agent_workspace list_chats to see the chats you may use, and send_text to text. If it says Messages isn't connected, setup is still finishing.";
const TEXTING_IS_OFF =
  "The agent_workspace texting actions (list_chats, read_texts, search_texts, send_text) will be refused until the user turns it back on. Don't retry them or ask for access.";

const nudgeText = (news: string, details: string, interactionMode: InteractionMode) =>
  `${news} ${details}\n\n${closing(interactionMode)}`;

/** For an agent on the Mac that runs Messages. */
export const localTextingNudgeText = (
  settings: VmAgentMessagesSettings,
  interactionMode: InteractionMode,
) =>
  settings.enabled
    ? nudgeText(
        "The user turned on texting (Messages) for you.",
        `${reach(settings)} ${HOW_TO_TEXT}`,
        interactionMode,
      )
    : nudgeText("The user turned off texting (Messages) for you.", TEXTING_IS_OFF, interactionMode);

/** For an agent that texts through another computer's Messages, which shares its people later. */
export const remoteTextingNudgeText = (enabled: boolean, interactionMode: InteractionMode) =>
  enabled
    ? nudgeText(
        "The user turned on texting (Messages) for you through a connected Mac.",
        HOW_TO_TEXT,
        interactionMode,
      )
    : nudgeText(
        "The user turned off texting (Messages) for you on the connected Mac.",
        TEXTING_IS_OFF,
        interactionMode,
      );
