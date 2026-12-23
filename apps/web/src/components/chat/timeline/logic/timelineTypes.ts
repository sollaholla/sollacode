import { type AutomaticAnswer } from "@t3tools/client-runtime/state/automatic-answers";
import {
  MAX_VISIBLE_WORK_LOG_ENTRIES,
  type TimelineLatestTurn,
} from "@t3tools/client-runtime/state/thread-timeline";
import { type WorkLogImage } from "@t3tools/client-runtime/state/work-log-images";
import { type TurnId } from "@t3tools/contracts";
import { type WorkLogEntry } from "../../../../session-logic";
import { type ChatMessage, type ProposedPlan, type TurnDiffSummary } from "../../../../types";

export { MAX_VISIBLE_WORK_LOG_ENTRIES, type TimelineLatestTurn };
export const TIMELINE_CONTENT_MAX_WIDTH = 768;
export const LOCAL_TIMELINE_DRAW_DISTANCE = 6_000;
// Wider than the 2 000 it shipped at: iOS Safari has no native scroll
// anchoring and ignores programmatic corrections mid-momentum, so every row
// that enters the viewport still unmeasured (estimated at 90px, often really
// hundreds) reads as the view "jumping" while scrolling up. A wider measured
// band trades a few more early image mounts for far fewer in-view
// measurements; still under the desktop distance for the original reason —
// remote threads fetch history over the network.
export const REMOTE_TIMELINE_DRAW_DISTANCE = 4_000;
// iOS WebKit WebContent processes face tight Jetsam limits on image-heavy
// threads (~28+ simultaneous decoded thumbnails at 4_000px). Keeping ~2.7
// phone viewports above and below stays well above the old 250px buffer that
// caused mid-gesture jumps while cutting simultaneously mounted rows & images
// nearly in half.
export const IOS_TIMELINE_DRAW_DISTANCE = 2_200;

export function resolveTimelineDrawDistance(hasDesktopBridge: boolean, isIos = false): number {
  if (hasDesktopBridge) return LOCAL_TIMELINE_DRAW_DISTANCE;
  return isIos ? IOS_TIMELINE_DRAW_DISTANCE : REMOTE_TIMELINE_DRAW_DISTANCE;
}

export interface TimelineEndState {
  readonly isAtEnd?: boolean;
  readonly isNearEnd?: boolean;
}

export function resolveTimelineIsAtEnd(state: TimelineEndState | undefined): boolean | undefined {
  return state?.isNearEnd ?? state?.isAtEnd;
}

/**
 * LegendList's `isNearEnd` is intentionally generous (roughly half a
 * viewport), which is useful for presentation but cannot decide ownership of
 * the scroll position. Returning to live-follow requires the exact signal so
 * an upward gesture that is still inside the near-end band is not mistaken for
 * a deliberate return to the bottom.
 */
export function resolveTimelineIsExactlyAtEnd(
  state: TimelineEndState | undefined,
): boolean | undefined {
  return state?.isAtEnd ?? state?.isNearEnd;
}

export function shouldMaintainTimelineScrollAtEnd(input: {
  readonly hasAnchoredEndSpace: boolean;
  readonly followEnd: boolean;
}): boolean {
  return !input.hasAnchoredEndSpace && input.followEnd;
}

export interface TimelineDurationMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt: string;
  updatedAt: string;
  streaming: boolean;
}

/**
 * Which edges a row draws of the bordered card it shares with its neighbours.
 * The timeline is a virtualized list of independent rows, so one visual box
 * per assistant turn has to be painted row by row: the first row draws the
 * top edge, the last the bottom, everything between only the sides.
 */
export type WorkCardEdge = "solo" | "start" | "middle" | "end";

type MessagesTimelineRowContent =
  | {
      kind: "work";
      id: string;
      createdAt: string;
      groupedEntries: WorkLogEntry[];
    }
  /**
   * The model thinking out loud, drawn in the timeline rather than inside the
   * work group. A thought explains the calls around it, so it has to be
   * readable without opening the disclosure that hides them — and it ends the
   * run of calls it was reasoning about, the way every other provider's
   * reasoning splits a tool-call chain.
   */
  | {
      kind: "thought";
      id: string;
      createdAt: string;
      text: string;
      /** The model's own working, drawn as one line until opened. */
      folded: boolean;
      /** Whether a folded thought is open. */
      expanded: boolean;
    }
  | {
      kind: "work-toggle";
      id: string;
      createdAt: string;
      groupId: string;
      hiddenCount: number;
      images: readonly WorkLogImage[];
      expanded: boolean;
      onlyToolEntries: boolean;
    }
  | {
      kind: "turn-fold";
      id: string;
      createdAt: string;
      /** The turn the row is keyed by: the first of `turnIds`. */
      turnId: TurnId;
      /**
       * Every turn the row stands for. More than one when folded turns with
       * nothing drawn between them were merged; opening the row opens them all.
       */
      turnIds: readonly TurnId[];
      label: string;
      expanded: boolean;
      /** How long the row's turns worked, when known. */
      elapsedMs: number | null;
      /** A plain "Worked for…" fold, which may merge with its neighbours. */
      mergeable: boolean;
    }
  | {
      kind: "message";
      id: string;
      createdAt: string;
      message: ChatMessage;
      durationStart: string;
      showAssistantMeta: boolean;
      showAssistantCopyButton: boolean;
      assistantCopyStreaming: boolean;
      settingsUpdateCompleted?: boolean;
      assistantTurnDiffSummary?: TurnDiffSummary | undefined;
      revertTurnCount?: number | undefined;
    }
  | {
      kind: "proposed-plan";
      id: string;
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      kind: "provider-transition";
      id: string;
      createdAt: string;
      label: string;
      detail: string | null;
    }
  | {
      kind: "solla-tool-update";
      id: string;
      createdAt: string;
      label: string;
      toolNames: ReadonlyArray<string>;
      prompt: string;
    }
  /** A question card Agent mode answered by itself, with a way to change the answer. */
  | {
      kind: "automatic-answer";
      id: string;
      createdAt: string;
      answer: AutomaticAnswer;
    }
  /**
   * A long silence, then the user came back. Drawn like a provider transition
   * because it means the same sort of thing: what follows is a fresh start,
   * not a continuation of the line above it.
   */
  | { kind: "conversation-boundary"; id: string; createdAt: string }
  | { kind: "working"; id: string; createdAt: string | null };

/**
 * Every row also carries which edges of its assistant-turn box it draws (see
 * `applyWorkCardEdges`); undefined means the row sits outside any box.
 */
export type MessagesTimelineRow = MessagesTimelineRowContent & {
  readonly cardEdge?: WorkCardEdge | undefined;
};

export interface StableMessagesTimelineRowsState {
  byId: Map<string, MessagesTimelineRow>;
  result: MessagesTimelineRow[];
}
