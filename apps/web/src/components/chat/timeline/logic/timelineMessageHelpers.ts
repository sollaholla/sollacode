import type { TurnFileReference } from "@t3tools/client-runtime/state/turn-file-references";
import {
  type MessageId,
  type OrchestrationLatestTurn,
  type OrchestrationSession,
} from "@t3tools/contracts";
import { withoutShownProposedPlanBlocks } from "@t3tools/shared/proposedPlans";
import { type TimelineEntry } from "../../../../session-logic";
import { type ChatMessage } from "../../../../types";
import { type TimelineDurationMessage } from "./timelineTypes";

export function computeMessageDurationStart(
  messages: ReadonlyArray<TimelineDurationMessage>,
): Map<string, string> {
  const result = new Map<string, string>();
  let lastBoundary: string | null = null;

  for (const message of messages) {
    if (message.role === "user") {
      lastBoundary = message.createdAt;
    }
    result.set(message.id, lastBoundary ?? message.createdAt);
    if (message.role === "assistant" && !message.streaming) {
      lastBoundary = message.updatedAt;
    }
  }

  return result;
}

export function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
  streaming,
  shownPlanMarkdowns,
}: {
  text: string | null;
  showCopyButton: boolean;
  streaming: boolean;
  shownPlanMarkdowns?: ReadonlySet<string>;
}): { text: string | null; visible: boolean } {
  const visibleText = visibleAssistantMessageText(text, shownPlanMarkdowns);
  const hasText = visibleText.length > 0;
  return {
    text: hasText ? visibleText : null,
    visible: showCopyButton && hasText && !streaming,
  };
}

const NO_SHOWN_PLAN_MARKDOWNS: ReadonlySet<string> = new Set();

/**
 * Grok often opens a turn with `"\\n"` chunks. Those must not draw a card. Nor
 * may a `<proposed_plan>` block whose plan card already shows it.
 */
export function visibleAssistantMessageText(
  text: string | null | undefined,
  shownPlanMarkdowns: ReadonlySet<string> = NO_SHOWN_PLAN_MARKDOWNS,
): string {
  return withoutShownProposedPlanBlocks(text ?? "", shownPlanMarkdowns)
    .replace(/^\s+|\s+$/g, "")
    .replace(/\n{3,}/g, "\n\n");
}

export function assistantMessageHasVisibleBody(
  message: Pick<ChatMessage, "text" | "attachments">,
  shownPlanMarkdowns: ReadonlySet<string> = NO_SHOWN_PLAN_MARKDOWNS,
): boolean {
  if ((message.attachments?.length ?? 0) > 0) return true;
  // Trimming leaves something exactly when a non-space character exists, so
  // test for one instead of building the visible text of every reply.
  return /\S/.test(withoutShownProposedPlanBlocks(message.text ?? "", shownPlanMarkdowns));
}

/**
 * Identify the one assistant message that can safely offer a same-thread
 * resume. The server projection owns this decision: a stopped provider
 * session settles an actively running turn as `incomplete`, while a clean
 * provider completion is `completed`. Do not infer incompleteness from a stale
 * per-message streaming bit after the turn itself has completed.
 */
export function deriveResumableAssistantMessageId(input: {
  messages: ReadonlyArray<ChatMessage>;
  latestTurn: OrchestrationLatestTurn | null;
  session: Pick<OrchestrationSession, "status" | "activeTurnId"> | null;
}): MessageId | null {
  const { latestTurn, session } = input;
  if (!latestTurn || !session || latestTurn.state === "running" || latestTurn.state === "error") {
    return null;
  }
  if (session.status === "running" || session.status === "starting" || session.activeTurnId) {
    return null;
  }
  if (latestTurn.state === "interrupted") {
    return null;
  }

  const candidate =
    (latestTurn.assistantMessageId
      ? input.messages.find(
          (message) =>
            message.id === latestTurn.assistantMessageId &&
            message.role === "assistant" &&
            message.turnId === latestTurn.turnId,
        )
      : undefined) ??
    input.messages.findLast(
      (message) => message.role === "assistant" && message.turnId === latestTurn.turnId,
    );
  if (!candidate) {
    return null;
  }

  const candidateIndex = input.messages.lastIndexOf(candidate);
  if (
    candidateIndex < 0 ||
    input.messages.slice(candidateIndex + 1).some((message) => message.role === "user")
  ) {
    return null;
  }

  return latestTurn.state === "incomplete" ? candidate.id : null;
}

/**
 * Identify a terminal runtime-error row that can safely start a fresh
 * continuation turn. The error must be the final visible timeline entry, and
 * both the projected turn and provider session must agree that no work is
 * still running.
 */
export function deriveResumableRuntimeErrorActivityId(input: {
  timelineEntries: ReadonlyArray<TimelineEntry>;
  latestTurn: OrchestrationLatestTurn | null;
  session: Pick<OrchestrationSession, "status" | "activeTurnId"> | null;
}): string | null {
  const { latestTurn, session } = input;
  if (!latestTurn || latestTurn.state !== "error") {
    return null;
  }
  if (session?.status === "running" || session?.status === "starting" || session?.activeTurnId) {
    return null;
  }

  const lastEntry = input.timelineEntries.at(-1);
  if (
    lastEntry?.kind !== "work" ||
    lastEntry.entry.sourceActivityKind !== "runtime.error" ||
    (lastEntry.entry.turnId !== null &&
      lastEntry.entry.turnId !== undefined &&
      lastEntry.entry.turnId !== latestTurn.turnId)
  ) {
    return null;
  }

  return lastEntry.entry.id;
}

/** Whether two sets hold the same values in the same order. */
export function sameSetContents<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  const others = b.values();
  for (const value of a) {
    if (others.next().value !== value) return false;
  }
  return true;
}

/** Whether two turn file reference maps list the same files, in the same order. */
export function sameTurnFileReferences(
  a: ReadonlyMap<string, ReadonlyArray<TurnFileReference>>,
  b: ReadonlyMap<string, ReadonlyArray<TurnFileReference>>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  const others = b.entries();
  for (const [turnId, references] of a) {
    const other = others.next();
    if (other.done === true) return false;
    const [otherTurnId, otherReferences] = other.value;
    if (otherTurnId !== turnId || otherReferences.length !== references.length) return false;
    for (let index = 0; index < references.length; index += 1) {
      const reference = references[index]!;
      const otherReference = otherReferences[index]!;
      if (
        reference !== otherReference &&
        (reference.path !== otherReference.path ||
          reference.name !== otherReference.name ||
          reference.kind !== otherReference.kind ||
          reference.sourceMessageId !== otherReference.sourceMessageId ||
          reference.sourceActivityId !== otherReference.sourceActivityId)
      ) {
        return false;
      }
    }
  }
  return true;
}
