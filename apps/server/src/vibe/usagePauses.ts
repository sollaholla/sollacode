import type {
  ModelSelection,
  ServerProvider,
  VibeBoard,
  VibeItem,
  VibeModelRole,
} from "@t3tools/contracts";
import { vibeUsagePauseCovers, type VibeModelUse } from "@t3tools/shared/vibe";

import type { VibeItemRecord } from "../persistence/Services/VibeStore.ts";
import { isProviderUsable } from "../provider/providerUsagePolicy.ts";
import { isPureQueuedSteeringNote } from "./vibePrompts.ts";

/** A ticket paused on a usage limit, with what its chat ran on. */
export interface VibePausedUse {
  readonly item: VibeItemRecord;
  readonly use: VibeModelUse;
}

/** The usage pauses on one board, as they stood when they were read. */
export interface VibeUsageHold {
  /** The paused ticket whose limit the next chats of `item` would run into, or `null`. */
  readonly keeping: (item: VibeItemRecord) => VibeItemRecord | null;
}

/** Where a ticket keeps its own model for each role. */
export const VIBE_ROLE_MODEL_FIELD = {
  builder: "builderModelSelection",
  advisor: "advisorModelSelection",
  reviewer: "reviewerModelSelection",
  release: "releaseModelSelection",
} as const satisfies Record<VibeModelRole, keyof VibeItem>;

/**
 * Why a paused ticket cannot be put on `modelSelection`, or `null` when it can. `provider` is
 * its account on this computer, if it still has one.
 */
export function switchTargetRefusal(
  provider: ServerProvider | undefined,
  modelSelection: ModelSelection,
): string | null {
  if (provider === undefined) {
    return "That account is no longer set up on this computer. Pick another one.";
  }
  if (provider.auth.status === "unauthenticated") {
    return "That account is signed out on this computer. Sign in to it first, or pick another one.";
  }
  if (!isProviderUsable(provider)) {
    return "That account is turned off or not available on this computer. Pick another one.";
  }
  return provider.models.some(({ slug }) => slug === modelSelection.model)
    ? null
    : "That account does not have this model. Pick another one.";
}

/** Whether a reset item has not had its first prompt since the reset. */
export const awaitsFirstPromptAfterReset = (item: VibeItemRecord) =>
  item.reset !== undefined && item.promptSeq === item.reset.promptSeq;

/** The Advisor model of an item: its own or the board's. `null` when the Advisor is off. */
export const resolveVibeAdvisorModel = (
  item: Pick<VibeItem, "advisorModelSelection">,
  board: Pick<VibeBoard, "advisorModelSelection">,
): ModelSelection | null => item.advisorModelSelection ?? board.advisorModelSelection ?? null;

/**
 * What an item's next chats run on, or `null` in the place of a model nobody chose. A cancelled
 * review resumes with its Reviewer. Otherwise the Builder goes on, after the Advisor when that
 * was asked something or will be before the first prompt. `boardBuilder` is the Builder model of
 * a ticket without its own.
 */
function nextChatModels(
  item: VibeItemRecord,
  board: Pick<VibeBoard, "advisorModelSelection" | "reviewerModelSelection">,
  boardBuilder: ModelSelection | null,
): ReadonlyArray<ModelSelection | null> {
  const builder = item.builderModelSelection ?? boardBuilder;
  if (item.activeReviewId !== null || (item.submittedAt !== null && item.resumeReviewId != null)) {
    return [item.reviewerModelSelection ?? board.reviewerModelSelection ?? builder];
  }
  const advisor = resolveVibeAdvisorModel(item, board);
  const asksAdvisor =
    item.advisorThreadId !== null ||
    ((item.promptSeq === 0 || awaitsFirstPromptAfterReset(item)) &&
      (item.resumeNote === null || isPureQueuedSteeringNote(item.resumeNote)) &&
      item.mergeResolution == null);
  return advisor !== null && asksAdvisor ? [advisor, builder] : [builder];
}

export const makeVibeUsageHold = (
  paused: ReadonlyArray<VibePausedUse>,
  board: Pick<VibeBoard, "advisorModelSelection" | "reviewerModelSelection">,
  boardBuilder: ModelSelection | null,
): VibeUsageHold => ({
  keeping: (item) => {
    const others = paused.filter((entry) => entry.item.itemId !== item.itemId);
    if (others.length === 0) return null;
    const next = nextChatModels(item, board, boardBuilder);
    return (
      others.find(({ use }) => next.some((model) => vibeUsagePauseCovers(use, model)))?.item ?? null
    );
  },
});
