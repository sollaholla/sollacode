/**
 * The person's Agent mode switches (Settings › General › Threads):
 * - `agentModeAnswers` (default off): Agent mode answers questions and approves
 *   actions for them. Off, those wait for the person as in any other mode.
 * - `agentModeAutoShip` (default on): Agent mode automatically approves
 *   `present_ship_it` deploy actions instead of pausing for confirmation. Off,
 *   Agent mode displays the Ship it button and waits for the person.
 * - `startChatsInAgentMode` (default off): chats Solla starts on its own begin
 *   in Agent mode. Off, they begin in Default mode.
 * A settings read that fails fails closed (`false`).
 * Agent mode never approves actions for {@link isVibeOwnerQuestionThread}, and
 * answers their questions only inside the Vibe safety boundary
 * (`vibe/questionPolicy.ts`).
 */
import {
  isVibeAdvisorThreadId,
  isVibeReviewThreadId,
  isVibeWorkerThreadId,
  type ProviderInteractionMode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ServerSettingsService } from "../serverSettings.ts";

type SettingsReader = Pick<typeof ServerSettingsService.Service, "getSettings">;

export const agentModeAnswersFrom = (settings: SettingsReader) =>
  settings.getSettings.pipe(
    Effect.map((current) => current.agentModeAnswers),
    Effect.orElseSucceed(() => false),
  );

export const agentModeAutoShipFrom = (settings: SettingsReader) =>
  settings.getSettings.pipe(
    Effect.map((current) => current.agentModeAutoShip),
    Effect.orElseSucceed(() => false),
  );

/** The mode for a chat Solla starts on its own. */
export const startedChatInteractionModeFrom = (settings: SettingsReader) =>
  settings.getSettings.pipe(
    Effect.map(
      (current): ProviderInteractionMode => (current.startChatsInAgentMode ? "agent" : "default"),
    ),
    Effect.orElseSucceed((): ProviderInteractionMode => "default"),
  );

export const agentModeAnswersEnabled = ServerSettingsService.pipe(
  Effect.flatMap(agentModeAnswersFrom),
);

export const agentModeAutoShipEnabled = ServerSettingsService.pipe(
  Effect.flatMap(agentModeAutoShipFrom),
);

export const startedChatInteractionMode = ServerSettingsService.pipe(
  Effect.flatMap(startedChatInteractionModeFrom),
);

/**
 * Vibe Builder, Reviewer and Advisor chats run in Agent mode, but what they
 * ask the person is often the owner's decision (accept, pause, grant access).
 * Agent mode never approves actions for them, and answers a question only when
 * `vibeQuestionDecision` allows it; anything else waits for the owner, with the
 * item kept in its lane and a Question tag on the board.
 */
export function isVibeOwnerQuestionThread(threadId: string): boolean {
  return (
    isVibeWorkerThreadId(threadId) ||
    isVibeReviewThreadId(threadId) ||
    isVibeAdvisorThreadId(threadId)
  );
}
