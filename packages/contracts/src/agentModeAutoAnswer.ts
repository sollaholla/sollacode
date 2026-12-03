import * as Schema from "effect/Schema";

import { IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Agent mode's countdown on an open question. When a chat is in Agent mode and
 * the person lets Agent mode answer for them (Settings), the server answers a
 * question with its recommended choice once the countdown runs out. The
 * deadline lives on the server, so it fires with no client open; clients only
 * show it and hold it while the person is looking at or working on the card.
 */

/** One question counting down. */
export const AgentModeAutoAnswer = Schema.Struct({
  threadId: ThreadId,
  requestId: Schema.String,
  /** When the server answers, by its clock. Null while held. */
  answerAt: Schema.NullOr(IsoDateTime),
  /**
   * Milliseconds left when the server sent this. Clients count down from the
   * moment they receive it, so a device's clock never skews the countdown.
   */
  remainingMs: Schema.Number,
  /** Someone is looking at or working on the question, so the countdown waits. */
  held: Schema.Boolean,
});
export type AgentModeAutoAnswer = typeof AgentModeAutoAnswer.Type;

/** Every question counting down on the host; a full snapshot on each change. */
export const AgentModeAutoAnswersSnapshot = Schema.Struct({
  serverTime: IsoDateTime,
  entries: Schema.Array(AgentModeAutoAnswer),
});
export type AgentModeAutoAnswersSnapshot = typeof AgentModeAutoAnswersSnapshot.Type;

/**
 * Holds (or releases) a countdown. A client sends `held: true` every few
 * seconds while the person hovers, focuses, or works on the card, and
 * `held: false` when they stop; a hold that stops arriving lapses on its own.
 * `holderId` names one card on one device, so two devices hold independently.
 */
export const AgentModeAutoAnswerHoldInput = Schema.Struct({
  threadId: ThreadId,
  requestId: TrimmedNonEmptyString,
  holderId: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  held: Schema.Boolean,
});
export type AgentModeAutoAnswerHoldInput = typeof AgentModeAutoAnswerHoldInput.Type;

/** How often a client repeats a hold while the person is on the card. */
export const AGENT_MODE_AUTO_ANSWER_HOLD_HEARTBEAT_MS = 3_000;
