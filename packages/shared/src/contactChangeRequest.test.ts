// @effect-diagnostics globalDate:off
import { describe, expect, it } from "vite-plus/test";

import {
  CONTACT_CHANGE_APPROVE_CHOICE,
  CONTACT_CHANGE_DENY_CHOICE,
  CONTACT_CHANGE_QUESTION_ID,
  computeAgeFromBirthday,
  contactChangeAnswerFromUnknown,
  contactChangeDisplayFields,
  parseContactChangeRequest,
  type ContactChangeRequest,
} from "./contactChangeRequest.ts";

describe("contactChangeRequest", () => {
  const sample: ContactChangeRequest = {
    action: "update",
    displayName: "Jordan Lee",
    matchedContactName: "Jordan Lee",
    matchHandle: "+15550109999",
    reason: "Shared their updated address and birthday in the group chat.",
    fields: {
      firstName: "Jordan",
      lastName: "Lee",
      phones: [{ label: "mobile", value: "+15550109999" }],
      emails: [{ label: "home", value: "jordan@example.com" }],
      birthday: "1994-05-12",
      address: {
        street: "123 Maple St",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
      },
      organization: "Acme Corp",
      note: "Prefers evening texts",
    },
    existingFields: {
      firstName: "Jordan",
      lastName: "Lee",
      address: {
        street: "99 Old Rd",
        city: "Austin",
        state: "TX",
        postalCode: "78702",
      },
    },
  };

  it("keeps only name fields unblurred and marks every other personal detail sensitive", () => {
    const fields = contactChangeDisplayFields(sample, new Date("2026-11-20T00:00:00Z"));
    const byKey = new Map(fields.map((field) => [field.key, field]));
    expect(byKey.get("name")?.sensitive).toBe(false);
    expect(byKey.get("name")?.value).toBe("Jordan Lee");
    expect(byKey.get("phones")?.sensitive).toBe(true);
    expect(byKey.get("emails")?.sensitive).toBe(true);
    expect(byKey.get("birthday")?.sensitive).toBe(true);
    expect(byKey.get("birthday")?.value).toBe("1994-05-12 (age 32)");
    expect(byKey.get("address")?.sensitive).toBe(true);
    expect(byKey.get("address")?.previousValue).toBe("99 Old Rd, Austin, TX 78702");
    expect(byKey.get("organization")?.sensitive).toBe(true);
    expect(byKey.get("note")?.sensitive).toBe(true);
  });

  it("parses valid contactChangeRequest payloads and rejects malformed ones", () => {
    const parsed = parseContactChangeRequest({ contactChangeRequest: sample });
    expect(parsed?.action).toBe("update");
    expect(parsed?.displayName).toBe("Jordan Lee");
    expect(parsed?.fields.phones?.[0]?.value).toBe("+15550109999");
    expect(parsed?.existingFields?.address?.street).toBe("99 Old Rd");
    expect(parseContactChangeRequest(null)).toBeNull();
    expect(parseContactChangeRequest({ contactChangeRequest: { action: "delete" } })).toBeNull();
  });

  it("decodes approve, deny, and feedback answers cleanly", () => {
    expect(
      contactChangeAnswerFromUnknown({
        [CONTACT_CHANGE_QUESTION_ID]: CONTACT_CHANGE_APPROVE_CHOICE,
      }),
    ).toEqual({ status: "approved" });
    expect(
      contactChangeAnswerFromUnknown({ [CONTACT_CHANGE_QUESTION_ID]: CONTACT_CHANGE_DENY_CHOICE }),
    ).toEqual({ status: "cancelled" });
    expect(
      contactChangeAnswerFromUnknown({ [CONTACT_CHANGE_QUESTION_ID]: "Use work email instead" }),
    ).toEqual({ status: "changes_requested", feedback: "Use work email instead" });
  });

  it("computes whole-year age accurately around birthdays", () => {
    expect(computeAgeFromBirthday("2000-11-21", new Date("2026-11-20T00:00:00Z"))).toBe(25);
    expect(computeAgeFromBirthday("2000-11-20", new Date("2026-11-20T00:00:00Z"))).toBe(26);
    expect(computeAgeFromBirthday("--05-12", new Date("2026-11-20T00:00:00Z"))).toBeNull();
  });
});
