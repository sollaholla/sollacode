// @effect-diagnostics globalDate:off
import type { UserInputQuestion } from "@t3tools/contracts";

/**
 * An agent's recommendation to add a new contact or update an existing contact
 * in macOS Contacts.
 *
 * Carried on a durable `user-input.requested` activity so desktop, web, remote
 * browsers, mobile, and Spark all mirror the approval securely. Name fields are
 * shown immediately; all other personal details (phone, email, birthday, age,
 * address, company, notes) are marked `sensitive: true` and blurred by default
 * until the user explicitly clicks Reveal.
 */
export const CONTACT_CHANGE_QUESTION_ID = "t3_contact_change";
export const CONTACT_CHANGE_REQUEST_ID_PREFIX = "contact-change:";
export const CONTACT_CHANGE_APPROVE_CHOICE = "Approve";
export const CONTACT_CHANGE_DENY_CHOICE = "Deny";

export type ContactChangeAction = "add" | "update";

export interface ContactLabeledValue {
  readonly label?: string | undefined;
  readonly value: string;
}

export interface ContactPostalAddress {
  readonly label?: string | undefined;
  readonly street?: string | undefined;
  readonly city?: string | undefined;
  readonly state?: string | undefined;
  readonly postalCode?: string | undefined;
  readonly country?: string | undefined;
}

export interface ContactProfileFields {
  readonly firstName?: string | undefined;
  readonly lastName?: string | undefined;
  readonly nickname?: string | undefined;
  readonly phones?: ReadonlyArray<ContactLabeledValue> | undefined;
  readonly emails?: ReadonlyArray<ContactLabeledValue> | undefined;
  readonly birthday?: string | undefined;
  readonly age?: number | undefined;
  readonly address?: ContactPostalAddress | undefined;
  readonly organization?: string | undefined;
  readonly jobTitle?: string | undefined;
  readonly relationship?: string | undefined;
  readonly note?: string | undefined;
}

export interface ContactChangeRequest {
  readonly action: ContactChangeAction;
  /** Visible unblurred header identifying who this suggestion is for. */
  readonly displayName: string;
  /** Matched existing contact name when updating, or null when adding. */
  readonly matchedContactName?: string | null | undefined;
  /** Match hint used by the server when applying the update to Contacts. */
  readonly matchHandle?: string | null | undefined;
  /** Short, non-sensitive reason describing why the agent suggested this change. */
  readonly reason: string;
  /** Proposed new or updated fields. */
  readonly fields: ContactProfileFields;
  /** Current values already saved in Contacts when updating, for diff display. */
  readonly existingFields?: ContactProfileFields | null | undefined;
}

export interface ContactChangeDisplayField {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly previousValue?: string | undefined;
  /** True for all personal info other than Name — blurred by default in UI. */
  readonly sensitive: boolean;
}

export type ContactChangeAnswer =
  | { readonly status: "approved" }
  | { readonly status: "changes_requested"; readonly feedback: string }
  | { readonly status: "cancelled" };

export function isContactChangeRequestId(requestId: string): boolean {
  return requestId.startsWith(CONTACT_CHANGE_REQUEST_ID_PREFIX);
}

export function isContactChangeQuestion(
  question: Pick<UserInputQuestion, "id"> | null | undefined,
): boolean {
  return question?.id === CONTACT_CHANGE_QUESTION_ID;
}

export function contactChangeAnswerFromUnknown(
  answers: Readonly<Record<string, unknown>>,
): ContactChangeAnswer {
  const raw = answers[CONTACT_CHANGE_QUESTION_ID];
  if (typeof raw !== "string" || raw.trim().length === 0) return { status: "cancelled" };
  const answer = raw.trim();
  if (answer.toLowerCase() === CONTACT_CHANGE_DENY_CHOICE.toLowerCase()) {
    return { status: "cancelled" };
  }
  return answer.toLowerCase() === CONTACT_CHANGE_APPROVE_CHOICE.toLowerCase()
    ? { status: "approved" }
    : { status: "changes_requested", feedback: answer };
}

export function formatContactName(fields: ContactProfileFields): string {
  const full = [fields.firstName?.trim(), fields.lastName?.trim()].filter(Boolean).join(" ");
  if (full.length > 0) return full;
  if (fields.nickname?.trim()) return fields.nickname.trim();
  if (fields.organization?.trim()) return fields.organization.trim();
  return "Unknown Contact";
}

export function formatPostalAddress(address: ContactPostalAddress | undefined): string {
  if (!address) return "";
  const cityStateZip = [
    address.city?.trim(),
    [address.state?.trim(), address.postalCode?.trim()].filter(Boolean).join(" "),
  ]
    .filter(Boolean)
    .join(", ");
  return [address.street?.trim(), cityStateZip, address.country?.trim()].filter(Boolean).join(", ");
}

/** Computes whole years from `YYYY-MM-DD`, or null for yearless/invalid dates. */
export function computeAgeFromBirthday(
  birthday: string | undefined,
  now: Date = new Date(),
): number | null {
  if (!birthday) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(birthday.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  let age = now.getUTCFullYear() - year;
  const currentMonth = now.getUTCMonth() + 1;
  const currentDay = now.getUTCDate();
  if (currentMonth < month || (currentMonth === month && currentDay < day)) {
    age -= 1;
  }
  return age >= 0 && age <= 130 ? age : null;
}

function formatLabeledValues(values: ReadonlyArray<ContactLabeledValue> | undefined): string {
  if (!values || values.length === 0) return "";
  return values
    .map((entry) => {
      const label = entry.label?.trim();
      return label ? `${entry.value} (${label})` : entry.value;
    })
    .join(", ");
}

/**
 * Ordered field list for approval UIs on desktop, web, mobile, and Spark.
 * Only name fields have `sensitive: false`; every personal detail (phone,
 * email, birthday, age, address, organization, role, relationship, notes) is
 * `sensitive: true` and blurred by default until explicitly revealed.
 */
export function contactChangeDisplayFields(
  request: ContactChangeRequest,
  now?: Date,
): ReadonlyArray<ContactChangeDisplayField> {
  const { fields, existingFields } = request;
  const out: Array<ContactChangeDisplayField> = [];

  const push = (
    key: string,
    label: string,
    value: string,
    previousValue: string | undefined,
    sensitive: boolean,
  ) => {
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    const prevTrimmed = previousValue?.trim();
    out.push({
      key,
      label,
      value: trimmed,
      ...(prevTrimmed && prevTrimmed !== trimmed ? { previousValue: prevTrimmed } : {}),
      sensitive,
    });
  };

  const proposedName = [fields.firstName?.trim(), fields.lastName?.trim()]
    .filter(Boolean)
    .join(" ");
  const existingName = [existingFields?.firstName?.trim(), existingFields?.lastName?.trim()]
    .filter(Boolean)
    .join(" ");
  if (proposedName.length > 0) {
    push("name", "Name", proposedName, existingName || undefined, false);
  }
  if (fields.nickname?.trim()) {
    push("nickname", "Nickname", fields.nickname, existingFields?.nickname, false);
  }
  if (fields.phones && fields.phones.length > 0) {
    push(
      "phones",
      fields.phones.length === 1 ? "Phone" : "Phones",
      formatLabeledValues(fields.phones),
      formatLabeledValues(existingFields?.phones) || undefined,
      true,
    );
  }
  if (fields.emails && fields.emails.length > 0) {
    push(
      "emails",
      fields.emails.length === 1 ? "Email" : "Emails",
      formatLabeledValues(fields.emails),
      formatLabeledValues(existingFields?.emails) || undefined,
      true,
    );
  }
  if (fields.birthday?.trim()) {
    const computedAge = computeAgeFromBirthday(fields.birthday, now);
    const formattedDob =
      computedAge !== null ? `${fields.birthday.trim()} (age ${computedAge})` : fields.birthday;
    push("birthday", "Date of Birth", formattedDob, existingFields?.birthday, true);
  }
  if (fields.age !== undefined) {
    push(
      "age",
      "Age",
      String(fields.age),
      existingFields?.age !== undefined ? String(existingFields.age) : undefined,
      true,
    );
  }
  const formattedAddress = formatPostalAddress(fields.address);
  if (formattedAddress.length > 0) {
    const prevAddress = formatPostalAddress(existingFields?.address);
    push("address", "Address", formattedAddress, prevAddress || undefined, true);
  }
  if (fields.organization?.trim()) {
    push("organization", "Company", fields.organization, existingFields?.organization, true);
  }
  if (fields.jobTitle?.trim()) {
    push("jobTitle", "Job Title", fields.jobTitle, existingFields?.jobTitle, true);
  }
  if (fields.relationship?.trim()) {
    push("relationship", "Relationship", fields.relationship, existingFields?.relationship, true);
  }
  if (fields.note?.trim()) {
    push("note", "Notes", fields.note, existingFields?.note, true);
  }

  return out;
}

export function contactChangeFingerprint(request: ContactChangeRequest): string {
  const fields = contactChangeDisplayFields(request);
  return [
    "contact-change",
    request.action,
    request.displayName.trim().toLowerCase(),
    request.matchHandle?.trim().toLowerCase() ?? "",
    ...fields.map((field) => `${field.key}=${field.value}`),
  ].join("\n");
}

function parseLabeledValues(raw: unknown): ReadonlyArray<ContactLabeledValue> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<ContactLabeledValue> = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.value !== "string" || record.value.trim().length === 0) continue;
    const label =
      typeof record.label === "string" && record.label.trim() ? record.label.trim() : undefined;
    out.push({ value: record.value.trim(), ...(label ? { label } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function parseAddress(raw: unknown): ContactPostalAddress | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const read = (key: string) =>
    typeof record[key] === "string" && record[key].trim().length > 0
      ? record[key].trim()
      : undefined;
  const parsed: ContactPostalAddress = {
    ...(read("label") ? { label: read("label") } : {}),
    ...(read("street") ? { street: read("street") } : {}),
    ...(read("city") ? { city: read("city") } : {}),
    ...(read("state") ? { state: read("state") } : {}),
    ...(read("postalCode") ? { postalCode: read("postalCode") } : {}),
    ...(read("country") ? { country: read("country") } : {}),
  };
  return formatPostalAddress(parsed).length > 0 ? parsed : undefined;
}

function parseProfileFields(raw: unknown): ContactProfileFields | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const read = (key: string) =>
    typeof record[key] === "string" && record[key].trim().length > 0
      ? record[key].trim()
      : undefined;
  const phones = parseLabeledValues(record.phones);
  const emails = parseLabeledValues(record.emails);
  const address = parseAddress(record.address);
  const age =
    typeof record.age === "number" &&
    Number.isInteger(record.age) &&
    record.age >= 0 &&
    record.age <= 130
      ? record.age
      : undefined;
  return {
    ...(read("firstName") ? { firstName: read("firstName") } : {}),
    ...(read("lastName") ? { lastName: read("lastName") } : {}),
    ...(read("nickname") ? { nickname: read("nickname") } : {}),
    ...(phones ? { phones } : {}),
    ...(emails ? { emails } : {}),
    ...(read("birthday") ? { birthday: read("birthday") } : {}),
    ...(age !== undefined ? { age } : {}),
    ...(address ? { address } : {}),
    ...(read("organization") ? { organization: read("organization") } : {}),
    ...(read("jobTitle") ? { jobTitle: read("jobTitle") } : {}),
    ...(read("relationship") ? { relationship: read("relationship") } : {}),
    ...(read("note") ? { note: read("note") } : {}),
  };
}

/** Parses a `contactChangeRequest` from a `user-input.requested` activity payload. */
export function parseContactChangeRequest(payload: unknown): ContactChangeRequest | null {
  if (typeof payload !== "object" || payload === null) return null;
  const raw = (payload as Record<string, unknown>).contactChangeRequest;
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const action = record.action;
  if (action !== "add" && action !== "update") return null;
  const displayName = typeof record.displayName === "string" ? record.displayName.trim() : "";
  const reason = typeof record.reason === "string" ? record.reason.trim() : "";
  const fields = parseProfileFields(record.fields);
  if (displayName.length === 0 || fields === null) return null;
  const existingFields =
    record.existingFields !== undefined && record.existingFields !== null
      ? parseProfileFields(record.existingFields)
      : null;
  return {
    action,
    displayName,
    matchedContactName:
      typeof record.matchedContactName === "string" && record.matchedContactName.trim().length > 0
        ? record.matchedContactName.trim()
        : null,
    matchHandle:
      typeof record.matchHandle === "string" && record.matchHandle.trim().length > 0
        ? record.matchHandle.trim()
        : null,
    reason,
    fields,
    ...(existingFields ? { existingFields } : {}),
  };
}
