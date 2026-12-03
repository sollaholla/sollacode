import { describe, expect, it } from "vite-plus/test";

import {
  cleanAppleLabel,
  contactRecordToProfileFields,
  findContactInList,
  formatAppleBirthday,
  searchContactsInList,
  type MacContactRecord,
} from "./ContactsHost.ts";

const CONTACTS: ReadonlyArray<MacContactRecord> = [
  {
    id: "c-1",
    displayName: "Alex Rivera",
    firstName: "Alex",
    lastName: "Rivera",
    nickname: "Al",
    organization: "Acme Studio",
    jobTitle: "Producer",
    birthday: "1992-08-15",
    note: "Prefers evening calls",
    phones: [{ label: "mobile", value: "+1 (555) 010-1111" }],
    emails: [{ label: "work", value: "alex@example.com" }],
    addresses: [{ label: "home", street: "100 Main St", city: "Austin", state: "TX" }],
  },
  {
    id: "c-2",
    displayName: "Jordan Lee",
    firstName: "Jordan",
    lastName: "Lee",
    nickname: null,
    organization: null,
    jobTitle: null,
    birthday: null,
    note: null,
    phones: [{ label: "mobile", value: "555-010-2222" }],
    emails: [],
    addresses: [],
  },
];

describe("ContactsHost pure helpers", () => {
  it("unwraps Apple AddressBook label markers cleanly", () => {
    expect(cleanAppleLabel("_$!<Mobile>!$_")).toBe("Mobile");
    expect(cleanAppleLabel("_$!<Home>!$_")).toBe("Home");
    expect(cleanAppleLabel("custom")).toBe("custom");
    expect(cleanAppleLabel("  ")).toBeUndefined();
  });

  it("formats Apple Core Data birthday timestamps", () => {
    // 2001-01-01T12:00:00Z = 43200s after epoch
    expect(formatAppleBirthday(43200, 2001)).toBe("2001-01-01");
    expect(formatAppleBirthday(43200, 1604)).toBe("--01-01");
    expect(formatAppleBirthday(null, null)).toBeNull();
  });

  it("matches contacts by normalized phone/email handle before falling back to name", () => {
    expect(findContactInList(CONTACTS, { handle: "+15550101111" })?.id).toBe("c-1");
    expect(findContactInList(CONTACTS, { handle: "5550102222" })?.id).toBe("c-2");
    expect(findContactInList(CONTACTS, { handle: "ALEX@EXAMPLE.COM" })?.id).toBe("c-1");
    expect(findContactInList(CONTACTS, { name: "Jordan Lee" })?.id).toBe("c-2");
    expect(findContactInList(CONTACTS, { name: "Al" })?.id).toBe("c-1");
  });

  it("searches across phone, name, organization, and notes", () => {
    expect(searchContactsInList(CONTACTS, "5550102222").map((c) => c.id)).toEqual(["c-2"]);
    expect(searchContactsInList(CONTACTS, "Acme").map((c) => c.id)).toEqual(["c-1"]);
    expect(searchContactsInList(CONTACTS, "evening").map((c) => c.id)).toEqual(["c-1"]);
  });

  it("converts a MacContactRecord into ContactProfileFields for update diffs", () => {
    const profile = contactRecordToProfileFields(CONTACTS[0]!);
    expect(profile.firstName).toBe("Alex");
    expect(profile.birthday).toBe("1992-08-15");
    expect(profile.address?.city).toBe("Austin");
  });
});
