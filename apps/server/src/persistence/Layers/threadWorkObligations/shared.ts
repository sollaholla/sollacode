import { IsoDateTime, ProviderInstanceId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class ThreadWorkHandoffConflict extends Schema.TaggedErrorClass<ThreadWorkHandoffConflict>()(
  "ThreadWorkHandoffConflict",
  {},
) {}

export const ReturnedId = Schema.Struct({ obligationId: Schema.String });
export const ReturnedThreadRow = Schema.Struct({
  obligationId: Schema.String,
  threadId: Schema.String,
});
export const YieldSleepingWorkInput = Schema.Struct({ now: Schema.String });
export const ReturnedThreadRef = Schema.Struct({
  obligationId: Schema.String,
  threadId: Schema.String,
});
export const ReturnedProviderInstanceId = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
});
export const GetByIdInput = Schema.Struct({ obligationId: Schema.String });
export const SummarizeSchedulableInput = Schema.Struct({ now: IsoDateTime });

/**
 * Keep every timestamp this repository writes inside the trigger contract.
 *
 * The validation triggers from migration 042 accept only 24-character
 * millisecond ISO-8601 stamps (`????-??-??T??:??:??.???Z`). Callers hand this
 * repository timestamps that originated with providers, and an external
 * bridge stamps its events at microsecond precision (27 characters). Live
 * 2026-09-02 such a stamp aborted the transition that retires a turn's resume
 * owner, which rolled back the session-set settling the turn and left the
 * thread on "Working" after its reply had finished; the same stamp made the
 * boot-time resume inserts for that thread fail silently. Normalizing at the
 * write boundary keeps every caller, and every provider, inside the contract.
 */
export const iso = (value: string): string => {
  if (value.length === 24) return value;
  return Option.match(DateTime.make(value), {
    onNone: () => value,
    onSome: (parsed) => DateTime.formatIso(parsed),
  });
};

export const isoOrNull = (value: string | null | undefined): string | null =>
  value === null || value === undefined ? null : iso(value);
