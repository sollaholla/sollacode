import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const OPENAI_LIVE_MODEL = "gpt-live-1";
export const OPENAI_LIVE_VOICES = [
  "marin",
  "quartz",
  "ripple",
  "vesper",
  "willow",
  "stone",
  "gleam",
  "meridian",
  "bossa",
  "tempo",
  "beacon",
  "delta",
  "cinder",
] as const;
export const ORCHESTRATOR_LIVE_SESSION_PATH = "/api/orchestrator/live/session";
export const ORCHESTRATOR_LIVE_DELEGATION_PATH = "/api/orchestrator/live/delegation";
export const ORCHESTRATOR_LIVE_SPEECH_PATH = "/api/orchestrator/live/speech";

export const OrchestratorLiveHistoryEntry = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String.check(Schema.isMaxLength(4_000)),
  /** When it was said, so an old request is not taken for one just made. */
  createdAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export const OrchestratorLiveStartInput = Schema.Struct({
  sdp: TrimmedNonEmptyString.check(Schema.isMaxLength(65_536)),
  history: Schema.Array(OrchestratorLiveHistoryEntry).check(Schema.isMaxLength(24)),
});
export type OrchestratorLiveStartInput = typeof OrchestratorLiveStartInput.Type;
export const OrchestratorLiveStartResult = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  sdp: TrimmedNonEmptyString,
  model: TrimmedNonEmptyString,
  voice: TrimmedNonEmptyString,
  agentName: TrimmedNonEmptyString,
});
export const OrchestratorLiveDelegationInput = Schema.Struct({
  sessionId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  delegationId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  sequence: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(256),
  ),
  context: TrimmedNonEmptyString.check(Schema.isMaxLength(24_000)),
  /** A new job, not a change to running work: a busy chat need not hold it up. */
  alongside: Schema.optional(Schema.Boolean),
});
export type OrchestratorLiveDelegationInput = typeof OrchestratorLiveDelegationInput.Type;
/** What the person went on to say after a delegation, for the work it started. */
export const OrchestratorLiveSpeechInput = Schema.Struct({
  sessionId: OrchestratorLiveDelegationInput.fields.sessionId,
  delegationId: OrchestratorLiveDelegationInput.fields.delegationId,
  context: OrchestratorLiveDelegationInput.fields.context,
});
export type OrchestratorLiveSpeechInput = typeof OrchestratorLiveSpeechInput.Type;
/** One NDJSON event per durable work revision, ending with a terminal status. */
export const OrchestratorLiveWorkEvent = Schema.Struct({
  delegationId: TrimmedNonEmptyString,
  status: Schema.Literals([
    "pending-approval",
    "queued",
    "running",
    "waiting-input",
    "completed",
    "failed",
    "cancelled",
    "expired",
  ]),
  text: Schema.String,
  /** Whether the person wants news of other chats, once they have said so on this call. */
  otherNews: Schema.optionalKey(Schema.Boolean),
});
export type OrchestratorLiveWorkEvent = typeof OrchestratorLiveWorkEvent.Type;
