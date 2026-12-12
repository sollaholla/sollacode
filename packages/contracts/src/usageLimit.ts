import * as Schema from "effect/Schema";

import { IsoDateTime } from "./baseSchemas.ts";

export const UsageLimitReason = Schema.Literals(["usage-limit", "out-of-credits"]);
export type UsageLimitReason = typeof UsageLimitReason.Type;

export const UsageLimitErrorCode = Schema.Literals(["usage_limit", "out_of_credits"]);
export type UsageLimitErrorCode = typeof UsageLimitErrorCode.Type;

/**
 * Structured usage-limit state reported to calling agents when a target chat
 * or provider/account is paused on a usage limit or out of usage/credits.
 */
export const UsageLimitPauseInfo = Schema.Struct({
  reason: UsageLimitReason,
  providerInstanceId: Schema.String,
  providerName: Schema.String,
  /** Non-sensitive account label when available (never a raw email address). */
  accountLabel: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  /** ISO timestamp when usage is expected to reset, when known. */
  resetsAt: Schema.optional(IsoDateTime),
  /** Short provider error or usage-limit explanation, when available. */
  detail: Schema.optional(Schema.String),
  source: Schema.Literals(["session-paused", "provider-exhausted"]),
});
export type UsageLimitPauseInfo = typeof UsageLimitPauseInfo.Type;
