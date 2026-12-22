import { VibeNoteId } from "@t3tools/contracts";

/** The activity note that shows an owner decision, one per decision so it is saved once. */
export const ownerDecisionNoteId = (decisionId: string) =>
  VibeNoteId.make(`owner-decision:${decisionId}`);
