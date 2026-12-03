import { ApprovalRequestId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const ContactLabeledValueInput = Schema.Struct({
  label: Schema.optional(Schema.String.check(Schema.isMaxLength(40))).annotate({
    description: 'Label such as "mobile", "home", or "work".',
  }),
  value: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
    description: "Phone number or email address.",
  }),
});

export const ContactPostalAddressInput = Schema.Struct({
  label: Schema.optional(Schema.String.check(Schema.isMaxLength(40))),
  street: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  city: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  state: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  postalCode: Schema.optional(Schema.String.check(Schema.isMaxLength(40))),
  country: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
});

export const LookupContactInput = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
    description: "Phone number, email address, name, nickname, or company to search in Contacts.",
  }),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 25 }))).annotate({
    description: "Maximum contacts to return (default 10).",
  }),
});
export type LookupContactInput = typeof LookupContactInput.Type;

export const LookupContactRecord = Schema.Struct({
  displayName: Schema.String,
  firstName: Schema.NullOr(Schema.String),
  lastName: Schema.NullOr(Schema.String),
  nickname: Schema.NullOr(Schema.String),
  organization: Schema.NullOr(Schema.String),
  jobTitle: Schema.NullOr(Schema.String),
  birthday: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  phones: Schema.Array(ContactLabeledValueInput),
  emails: Schema.Array(ContactLabeledValueInput),
  addresses: Schema.Array(ContactPostalAddressInput),
});

export const LookupContactResult = Schema.Struct({
  contacts: Schema.Array(LookupContactRecord),
});

export const RecommendContactChangeInput = Schema.Struct({
  action: Schema.Literals(["add", "update"]).annotate({
    description:
      '"add" to create a new contact (e.g. for an unknown phone number), or "update" to add/update fields on an existing contact.',
  }),
  matchHandle: Schema.optional(Schema.String.check(Schema.isMaxLength(200))).annotate({
    description:
      "Existing phone number or email address used to locate the contact when updating (or deduplicating an add).",
  }),
  matchName: Schema.optional(Schema.String.check(Schema.isMaxLength(120))).annotate({
    description: "Existing contact display name when updating without a phone/email handle.",
  }),
  firstName: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  lastName: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  nickname: Schema.optional(Schema.String.check(Schema.isMaxLength(120))),
  phones: Schema.optional(
    Schema.Array(ContactLabeledValueInput).check(Schema.isMaxLength(8)),
  ).annotate({
    description: "Phone numbers to attach or add.",
  }),
  emails: Schema.optional(
    Schema.Array(ContactLabeledValueInput).check(Schema.isMaxLength(8)),
  ).annotate({
    description: "Email addresses to attach or add.",
  }),
  birthday: Schema.optional(Schema.String.check(Schema.isMaxLength(20))).annotate({
    description: 'Date of birth as "YYYY-MM-DD" (preferred) or "--MM-DD" when the year is unknown.',
  }),
  age: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 130 }))).annotate({
    description: "Age in whole years when only age (not exact date of birth) is known.",
  }),
  address: Schema.optional(ContactPostalAddressInput).annotate({
    description: "Mailing/home/work postal address.",
  }),
  organization: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  jobTitle: Schema.optional(Schema.String.check(Schema.isMaxLength(160))),
  relationship: Schema.optional(Schema.String.check(Schema.isMaxLength(120))).annotate({
    description: 'Relationship to the user (e.g. "Cousin", "Pediatrician", "Realtor").',
  }),
  note: Schema.optional(Schema.String.check(Schema.isMaxLength(1_000))).annotate({
    description: "Short helpful contact note.",
  }),
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)).annotate({
    description:
      'Brief non-sensitive reason describing where you learned this (e.g. "Introduced themselves in the family group chat"). Do not put phone numbers, addresses, or birthdays in reason because reason is shown unblurred.',
  }),
});
export type RecommendContactChangeInput = typeof RecommendContactChangeInput.Type;

export const RecommendContactChangeResult = Schema.Struct({
  status: Schema.Literals(["applied", "pending", "disabled", "unsupported"]),
  action: Schema.Literals(["add", "update"]),
  displayName: Schema.String,
  requestId: Schema.optional(ApprovalRequestId),
  fieldsUpdated: Schema.optional(Schema.Array(Schema.String)),
  message: Schema.String,
});

export class ContactsToolError extends Schema.TaggedErrorClass<ContactsToolError>()(
  "ContactsToolError",
  {
    threadId: ThreadId,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
