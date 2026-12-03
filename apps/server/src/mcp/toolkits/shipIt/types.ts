import { ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const ShipItInput = Schema.Struct({
  summary: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(240))).annotate({
    description:
      "Short description of what will be deployed or shipped (shown in the confirmation dialog, e.g. 'Deploy web app v2.4 to production').",
  }),
  label: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(40))).annotate({
    description: "Optional button label. Defaults to 'Ship it'.",
  }),
  prompt: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(280))).annotate({
    description: "Optional prompt sent to the chat when the user confirms. Defaults to 'Ship it'.",
  }),
});
export type ShipItInput = typeof ShipItInput.Type;

export const ShipItResult = Schema.Struct({
  status: Schema.Literals(["presented", "auto_shipped"]),
  ctaId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  summary: Schema.optional(TrimmedNonEmptyString),
  message: Schema.String,
});
export type ShipItResult = typeof ShipItResult.Type;

export class ShipItThreadNotFoundError extends Schema.TaggedErrorClass<ShipItThreadNotFoundError>()(
  "ShipItThreadNotFoundError",
  {
    threadId: ThreadId,
  },
) {
  override get message(): string {
    return `Thread '${this.threadId}' was not found.`;
  }
}

export class ShipItOperationFailedError extends Schema.TaggedErrorClass<ShipItOperationFailedError>()(
  "ShipItOperationFailedError",
  {
    operation: Schema.String,
  },
) {
  override get message(): string {
    return `present_ship_it failed while ${this.operation}.`;
  }
}

export const ShipItError = Schema.Union([ShipItThreadNotFoundError, ShipItOperationFailedError]);
export type ShipItError = typeof ShipItError.Type;
