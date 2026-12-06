// @effect-diagnostics nodeBuiltinImport:off globalDate:off
/**
 * Mac Contacts integration: reads existing Contacts read-only from the Mac's
 * AddressBook SQLite stores (using Full Disk Access) so agents can correlate
 * phone numbers/emails and inspect existing details, and applies approved (or
 * Full-Access auto-approved) add/update changes through Contacts.app via JXA.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { VmAgentMessagesAccess } from "@t3tools/contracts";
import {
  formatContactName,
  type ContactChangeRequest,
  type ContactLabeledValue,
  type ContactPostalAddress,
  type ContactProfileFields,
} from "@t3tools/shared/contactChangeRequest";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { normalizeHandle } from "./messagesLogic.ts";

export interface MacContactRecord {
  readonly id: string;
  readonly displayName: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly nickname: string | null;
  readonly organization: string | null;
  readonly jobTitle: string | null;
  /** `YYYY-MM-DD` or `--MM-DD` when stored without a year. */
  readonly birthday: string | null;
  readonly note: string | null;
  readonly phones: ReadonlyArray<ContactLabeledValue>;
  readonly emails: ReadonlyArray<ContactLabeledValue>;
  readonly addresses: ReadonlyArray<ContactPostalAddress>;
}

export interface AppliedContactChange {
  readonly action: "add" | "update";
  readonly displayName: string;
  readonly fieldsUpdated: ReadonlyArray<string>;
}

export class ContactsAccessError extends Error {
  readonly access: VmAgentMessagesAccess;
  constructor(access: VmAgentMessagesAccess, detail: string) {
    super(detail);
    this.access = access;
  }
}

export interface ContactsHost {
  readonly supported: boolean;
  readonly listContacts: () =>
    | Promise<ReadonlyArray<MacContactRecord>>
    | ReadonlyArray<MacContactRecord>;
  readonly findContact: (query: {
    readonly handle?: string | null | undefined;
    readonly name?: string | null | undefined;
  }) => Promise<MacContactRecord | null> | MacContactRecord | null;
  readonly searchContacts: (
    query: string,
    limit?: number,
  ) => Promise<ReadonlyArray<MacContactRecord>> | ReadonlyArray<MacContactRecord>;
  readonly applyContactChange: (request: ContactChangeRequest) => Promise<AppliedContactChange>;
  readonly contactsAccess: () => VmAgentMessagesAccess;
}

export interface AgentContactsShape {
  readonly supported: boolean;
  /** Monotonic revision incremented after every successful contact write. */
  readonly revision: Effect.Effect<number>;
  readonly contactsAccess: Effect.Effect<VmAgentMessagesAccess>;
  readonly listContacts: Effect.Effect<ReadonlyArray<MacContactRecord>>;
  readonly findContact: (query: {
    readonly handle?: string | null | undefined;
    readonly name?: string | null | undefined;
  }) => Effect.Effect<MacContactRecord | null>;
  readonly searchContacts: (
    query: string,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<MacContactRecord>>;
  readonly applyContactChange: (
    request: ContactChangeRequest,
  ) => Effect.Effect<AppliedContactChange, ContactsAccessError>;
}

export class AgentContacts extends Context.Service<AgentContacts, AgentContactsShape>()(
  "t3/messages/ContactsHost/AgentContacts",
) {}

const ADDRESS_BOOK_DIR = NodePath.join(
  NodeOS.homedir(),
  "Library",
  "Application Support",
  "AddressBook",
);
const TCC_DATABASE_PATH = NodePath.join(
  NodeOS.homedir(),
  "Library",
  "Application Support",
  "com.apple.TCC",
  "TCC.db",
);
/** Core Data / Apple reference date: 2001-01-01T00:00:00Z in Unix ms. */
const APPLE_EPOCH_MS = 978_307_200_000;

type RawRow = Record<string, NodeSqlite.SQLOutputValue>;

const asString = (value: NodeSqlite.SQLOutputValue | undefined): string | null =>
  typeof value === "string" ? value : null;
const asNumber = (value: NodeSqlite.SQLOutputValue | undefined): number | null =>
  typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : null;

/** Unwraps Apple's `_$!<Mobile>!$_` label syntax into `"mobile"`. */
export const cleanAppleLabel = (raw: string | null | undefined): string | undefined => {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const unwrapped = /^_\$!<(.+?)>!\$_$/u.exec(trimmed)?.[1] ?? trimmed;
  return unwrapped.trim() || undefined;
};

/** Converts Core Data `ZBIRTHDAY` seconds + optional `ZBIRTHDAYYEAR` into `YYYY-MM-DD` / `--MM-DD`. */
export const formatAppleBirthday = (
  secondsSince2001: number | null,
  yearColumn: number | null,
): string | null => {
  if (secondsSince2001 === null || !Number.isFinite(secondsSince2001)) return null;
  const date = new Date(APPLE_EPOCH_MS + secondsSince2001 * 1000);
  if (Number.isNaN(date.getTime())) return null;
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  if (yearColumn === 1604 || yearColumn === 1) return `--${month}-${day}`;
  const year =
    yearColumn !== null && yearColumn > 1800 && yearColumn < 2200
      ? yearColumn
      : date.getUTCFullYear();
  if (year <= 1604 || year === 1) return `--${month}-${day}`;
  return `${String(year).padStart(4, "0")}-${month}-${day}`;
};

/** Converts a `MacContactRecord` into `ContactProfileFields` for diff previews. */
export const contactRecordToProfileFields = (record: MacContactRecord): ContactProfileFields => ({
  ...(record.firstName ? { firstName: record.firstName } : {}),
  ...(record.lastName ? { lastName: record.lastName } : {}),
  ...(record.nickname ? { nickname: record.nickname } : {}),
  ...(record.phones.length > 0 ? { phones: record.phones } : {}),
  ...(record.emails.length > 0 ? { emails: record.emails } : {}),
  ...(record.birthday ? { birthday: record.birthday } : {}),
  ...(record.addresses[0] ? { address: record.addresses[0] } : {}),
  ...(record.organization ? { organization: record.organization } : {}),
  ...(record.jobTitle ? { jobTitle: record.jobTitle } : {}),
  ...(record.note ? { note: record.note } : {}),
});

const addressBookPaths = async (): Promise<ReadonlyArray<string>> => {
  const candidates = [NodePath.join(ADDRESS_BOOK_DIR, "AddressBook-v22.abcddb")];
  try {
    for (const source of await NodeFSP.readdir(NodePath.join(ADDRESS_BOOK_DIR, "Sources"))) {
      candidates.push(NodePath.join(ADDRESS_BOOK_DIR, "Sources", source, "AddressBook-v22.abcddb"));
    }
  } catch {
    // No account stores.
  }
  const existing: Array<string> = [];
  for (const candidate of candidates) {
    try {
      await NodeFSP.access(candidate);
      existing.push(candidate);
    } catch {
      // Store does not exist.
    }
  }
  return existing;
};

const readContactsFromDatabase = (dbPath: string): ReadonlyArray<MacContactRecord> => {
  const database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const query = (sql: string): ReadonlyArray<RawRow> => {
      try {
        return database.prepare(sql).all();
      } catch {
        return [];
      }
    };
    const phonesByOwner = new Map<number, Array<ContactLabeledValue>>();
    for (const row of query(
      `SELECT ZOWNER AS owner, ZLABEL AS label, ZFULLNUMBER AS value
       FROM ZABCDPHONENUMBER WHERE ZFULLNUMBER IS NOT NULL`,
    )) {
      const owner = asNumber(row["owner"]);
      const value = asString(row["value"])?.trim();
      if (owner === null || !value) continue;
      const label = cleanAppleLabel(asString(row["label"]));
      const list = phonesByOwner.get(owner) ?? [];
      list.push({ value, ...(label ? { label } : {}) });
      phonesByOwner.set(owner, list);
    }

    const emailsByOwner = new Map<number, Array<ContactLabeledValue>>();
    for (const row of query(
      `SELECT ZOWNER AS owner, ZLABEL AS label, ZADDRESS AS value
       FROM ZABCDEMAILADDRESS WHERE ZADDRESS IS NOT NULL`,
    )) {
      const owner = asNumber(row["owner"]);
      const value = asString(row["value"])?.trim();
      if (owner === null || !value) continue;
      const label = cleanAppleLabel(asString(row["label"]));
      const list = emailsByOwner.get(owner) ?? [];
      list.push({ value, ...(label ? { label } : {}) });
      emailsByOwner.set(owner, list);
    }

    const addressesByOwner = new Map<number, Array<ContactPostalAddress>>();
    for (const row of query(
      `SELECT ZOWNER AS owner, ZLABEL AS label, ZSTREET AS street, ZCITY AS city,
              ZSTATE AS state, ZZIPCODE AS postalCode, ZCOUNTRYNAME AS country
       FROM ZABCDPOSTALADDRESS`,
    )) {
      const owner = asNumber(row["owner"]);
      if (owner === null) continue;
      const street = asString(row["street"])?.trim() || undefined;
      const city = asString(row["city"])?.trim() || undefined;
      const state = asString(row["state"])?.trim() || undefined;
      const postalCode = asString(row["postalCode"])?.trim() || undefined;
      const country = asString(row["country"])?.trim() || undefined;
      if (!street && !city && !state && !postalCode && !country) continue;
      const label = cleanAppleLabel(asString(row["label"]));
      const list = addressesByOwner.get(owner) ?? [];
      list.push({
        ...(label ? { label } : {}),
        ...(street ? { street } : {}),
        ...(city ? { city } : {}),
        ...(state ? { state } : {}),
        ...(postalCode ? { postalCode } : {}),
        ...(country ? { country } : {}),
      });
      addressesByOwner.set(owner, list);
    }

    const notesByOwner = new Map<number, string>();
    for (const row of query(
      `SELECT ZCONTACT AS owner, ZTEXT AS text FROM ZABCDNOTE WHERE ZTEXT IS NOT NULL`,
    )) {
      const owner = asNumber(row["owner"]);
      const text = asString(row["text"])?.trim();
      if (owner !== null && text) notesByOwner.set(owner, text);
    }

    const records: Array<MacContactRecord> = [];
    for (const row of query(
      `SELECT Z_PK AS pk, ZFIRSTNAME AS firstName, ZLASTNAME AS lastName,
              ZNICKNAME AS nickname, ZORGANIZATION AS organization,
              ZJOBTITLE AS jobTitle, ZBIRTHDAY AS birthday,
              ZBIRTHDAYYEAR AS birthdayYear, ZUNIQUEID AS uniqueId
       FROM ZABCDRECORD`,
    )) {
      const pk = asNumber(row["pk"]);
      if (pk === null) continue;
      const firstName = asString(row["firstName"])?.trim() || null;
      const lastName = asString(row["lastName"])?.trim() || null;
      const nickname = asString(row["nickname"])?.trim() || null;
      const organization = asString(row["organization"])?.trim() || null;
      const jobTitle = asString(row["jobTitle"])?.trim() || null;
      const phones = phonesByOwner.get(pk) ?? [];
      const emails = emailsByOwner.get(pk) ?? [];
      const addresses = addressesByOwner.get(pk) ?? [];
      const note = notesByOwner.get(pk) ?? null;
      const birthday = formatAppleBirthday(
        asNumber(row["birthday"]),
        asNumber(row["birthdayYear"]),
      );
      if (
        firstName === null &&
        lastName === null &&
        nickname === null &&
        organization === null &&
        phones.length === 0 &&
        emails.length === 0
      ) {
        continue;
      }
      const displayName = formatContactName({
        ...(firstName ? { firstName } : {}),
        ...(lastName ? { lastName } : {}),
        ...(nickname ? { nickname } : {}),
        ...(organization ? { organization } : {}),
      });
      records.push({
        id: asString(row["uniqueId"]) ?? `${dbPath}:${pk}`,
        displayName,
        firstName,
        lastName,
        nickname,
        organization,
        jobTitle,
        birthday,
        note,
        phones,
        emails,
        addresses,
      });
    }
    return records;
  } finally {
    database.close();
  }
};

export const findContactInList = (
  contacts: ReadonlyArray<MacContactRecord>,
  query: {
    readonly handle?: string | null | undefined;
    readonly name?: string | null | undefined;
  },
): MacContactRecord | null => {
  const rawHandle = query.handle?.trim() ?? "";
  if (rawHandle.length > 0) {
    const wanted = normalizeHandle(rawHandle);
    const byHandle = contacts.find(
      (contact) =>
        contact.phones.some((phone) => normalizeHandle(phone.value) === wanted) ||
        contact.emails.some((email) => normalizeHandle(email.value) === wanted),
    );
    if (byHandle) return byHandle;
  }
  const rawName = query.name?.trim().toLowerCase() ?? "";
  if (rawName.length > 0) {
    const exact = contacts.find(
      (contact) =>
        contact.displayName.toLowerCase() === rawName ||
        (contact.nickname?.toLowerCase() ?? "") === rawName,
    );
    if (exact) return exact;
    const partial = contacts.find((contact) => contact.displayName.toLowerCase().includes(rawName));
    if (partial) return partial;
  }
  return null;
};

export const searchContactsInList = (
  contacts: ReadonlyArray<MacContactRecord>,
  rawQuery: string,
  limit = 15,
): ReadonlyArray<MacContactRecord> => {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) return contacts.slice(0, limit);
  const handleNeedle = normalizeHandle(query);
  const scored: Array<{ readonly record: MacContactRecord; readonly score: number }> = [];
  for (const record of contacts) {
    let score = 0;
    if (
      handleNeedle.length >= 4 &&
      (record.phones.some((phone) => normalizeHandle(phone.value).includes(handleNeedle)) ||
        record.emails.some((email) => normalizeHandle(email.value).includes(handleNeedle)))
    ) {
      score += 10;
    }
    const nameLower = record.displayName.toLowerCase();
    if (nameLower === query) score += 12;
    else if (nameLower.startsWith(query)) score += 8;
    else if (nameLower.includes(query)) score += 5;
    if (record.nickname?.toLowerCase().includes(query)) score += 4;
    if (record.organization?.toLowerCase().includes(query)) score += 3;
    if (record.jobTitle?.toLowerCase().includes(query)) score += 2;
    if (record.note?.toLowerCase().includes(query)) score += 1;
    if (score > 0) scored.push({ record, score });
  }
  return scored
    .toSorted((left, right) => right.score - left.score)
    .slice(0, limit)
    .map((entry) => entry.record);
};

/**
 * JXA script that safely adds or updates a contact in macOS Contacts.app.
 * All data arrives as one JSON argument in `argv[0]` so untrusted text is
 * never interpolated into script source.
 */
const APPLY_CONTACT_JXA = `
function normalize(value) {
  var trimmed = String(value || "").trim();
  if (trimmed.indexOf("@") !== -1) return trimmed.toLowerCase();
  var digits = trimmed.replace(/\\D/g, "");
  if (digits.length === 0) return trimmed.toLowerCase();
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function run(argv) {
  var payload = JSON.parse(argv[0]);
  var Contacts = Application("Contacts");
  var fields = payload.fields || {};
  var matchHandles = (payload.matchHandles || []).map(normalize).filter(Boolean);
  var matchName = String(payload.matchName || "").trim().toLowerCase();

  var target = null;
  if (payload.action === "update" || matchHandles.length > 0) {
    var people = Contacts.people();
    for (var i = 0; i < people.length; i++) {
      var person = people[i];
      var hit = false;
      if (matchHandles.length > 0) {
        try {
          var phones = person.phones();
          for (var p = 0; p < phones.length; p++) {
            if (matchHandles.indexOf(normalize(phones[p].value())) !== -1) { hit = true; break; }
          }
        } catch (e) {
          // JXA throws AppleEvent -1728 when a contact has no phones collection.
          void e;
        }
        if (!hit) {
          try {
            var emails = person.emails();
            for (var em = 0; em < emails.length; em++) {
              if (matchHandles.indexOf(normalize(emails[em].value())) !== -1) { hit = true; break; }
            }
          } catch (e) {
            // JXA throws when a contact has no emails collection.
            void e;
          }
        }
      }
      if (!hit && payload.action === "update" && matchName.length > 0) {
        try {
          var fullName = String(person.name() || "").trim().toLowerCase();
          if (fullName === matchName) hit = true;
        } catch (e) {
          // JXA throws when a contact record lacks a name property.
          void e;
        }
      }
      if (hit) { target = person; break; }
    }
  }

  var actualAction = target ? "update" : "add";
  if (!target) {
    var props = {};
    if (fields.firstName) props.firstName = fields.firstName;
    if (fields.lastName) props.lastName = fields.lastName;
    if (fields.nickname) props.nickname = fields.nickname;
    if (fields.organization) props.organization = fields.organization;
    if (fields.jobTitle) props.jobTitle = fields.jobTitle;
    target = Contacts.Person(props);
    Contacts.people.push(target);
  } else {
    if (fields.firstName) target.firstName = fields.firstName;
    if (fields.lastName) target.lastName = fields.lastName;
    if (fields.nickname) target.nickname = fields.nickname;
    if (fields.organization) target.organization = fields.organization;
    if (fields.jobTitle) target.jobTitle = fields.jobTitle;
  }

  var updated = [];
  if (fields.firstName || fields.lastName) updated.push("name");
  if (fields.nickname) updated.push("nickname");
  if (fields.organization) updated.push("organization");
  if (fields.jobTitle) updated.push("jobTitle");

  if (Array.isArray(fields.phones) && fields.phones.length > 0) {
    var existingPhones = [];
    try {
      existingPhones = target.phones().map(function(ph) { return normalize(ph.value()); });
    } catch (e) {
      // Newly created JXA contacts may not expose phones() before the first push.
      void e;
    }
    for (var pi = 0; pi < fields.phones.length; pi++) {
      var phone = fields.phones[pi];
      if (!phone || !phone.value) continue;
      if (existingPhones.indexOf(normalize(phone.value)) === -1) {
        target.phones.push(Contacts.Phone({ label: phone.label || "mobile", value: phone.value }));
        existingPhones.push(normalize(phone.value));
      }
    }
    updated.push("phones");
  }

  if (Array.isArray(fields.emails) && fields.emails.length > 0) {
    var existingEmails = [];
    try {
      existingEmails = target.emails().map(function(em) { return normalize(em.value()); });
    } catch (e) {
      // Newly created JXA contacts may not expose emails() before the first push.
      void e;
    }
    for (var ei = 0; ei < fields.emails.length; ei++) {
      var email = fields.emails[ei];
      if (!email || !email.value) continue;
      if (existingEmails.indexOf(normalize(email.value)) === -1) {
        target.emails.push(Contacts.Email({ label: email.label || "home", value: email.value }));
        existingEmails.push(normalize(email.value));
      }
    }
    updated.push("emails");
  }

  if (fields.birthday) {
    var m = /^(\\d{4})-(\\d{2})-(\\d{2})$/.exec(String(fields.birthday).trim());
    if (m) {
      // Noon local time prevents UTC midnight from slipping to the previous calendar day.
      target.birthDate = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
      updated.push("birthday");
    }
  }

  if (fields.address) {
    var addr = fields.address;
    var addrProps = { label: addr.label || "home" };
    if (addr.street) addrProps.street = addr.street;
    if (addr.city) addrProps.city = addr.city;
    if (addr.state) addrProps.state = addr.state;
    if (addr.postalCode) addrProps.zip = addr.postalCode;
    if (addr.country) addrProps.country = addr.country;
    target.addresses.push(Contacts.Address(addrProps));
    updated.push("address");
  }

  var noteParts = [];
  if (fields.relationship) noteParts.push("Relationship: " + fields.relationship);
  if (typeof fields.age === "number" && !fields.birthday) {
    noteParts.push("Age: " + String(fields.age) + " (noted " + String(new Date().getFullYear()) + ")");
  }
  if (fields.note) noteParts.push(fields.note);
  if (noteParts.length > 0) {
    var existingNote = "";
    try {
      existingNote = String(target.note() || "").trim();
    } catch (e) {
      // Contacts records without a note throw on note() in JXA.
      void e;
    }
    var additions = noteParts.filter(function(part) {
      return existingNote.toLowerCase().indexOf(part.toLowerCase()) === -1;
    });
    if (additions.length > 0) {
      target.note = existingNote ? existingNote + "\\n" + additions.join("\\n") : additions.join("\\n");
      updated.push("note");
    }
  }

  Contacts.save();
  var finalName = "";
  try {
    finalName = String(target.name() || "").trim();
  } catch (e) {
    // Fall back to payload.displayName when Contacts omits name().
    void e;
  }
  return JSON.stringify({
    action: actualAction,
    displayName: finalName || payload.displayName || "Contact",
    fieldsUpdated: updated
  });
}
`;

const classifyContactsError = (error: unknown): ContactsAccessError => {
  const detail = error instanceof Error ? error.message : String(error);
  if (/-1743|not authori[sz]ed|not permitted|TCC|denied/i.test(detail)) {
    return new ContactsAccessError(
      "denied",
      "Solla Code isn't allowed to update Contacts. Turn on Contacts (and Automation › Contacts) for Solla Code in System Settings › Privacy & Security.",
    );
  }
  return new ContactsAccessError("unknown", `Couldn't update macOS Contacts: ${detail}`);
};

const runJxa = (script: string, args: ReadonlyArray<string>, timeoutMs: number) =>
  new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", script, ...args],
      {
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        env: scrubServerProcessEnv(process.env),
      },
      (error, stdout, stderr) => {
        if (error === null) resolve(String(stdout).trim());
        else reject(new Error(String(stderr).trim() || error.message));
      },
    );
  });

export const makeMacContactsHost = (platform: NodeJS.Platform): ContactsHost => {
  const listContacts = async (): Promise<ReadonlyArray<MacContactRecord>> => {
    if (platform !== "darwin") return [];
    const seenIds = new Set<string>();
    const all: Array<MacContactRecord> = [];
    for (const dbPath of await addressBookPaths()) {
      try {
        for (const record of readContactsFromDatabase(dbPath)) {
          if (seenIds.has(record.id)) continue;
          seenIds.add(record.id);
          all.push(record);
        }
      } catch {
        // Skip unreadable AddressBook stores.
      }
    }
    return all;
  };

  return {
    supported: platform === "darwin",
    listContacts,
    findContact: async (query) => findContactInList(await listContacts(), query),
    searchContacts: async (query, limit = 15) =>
      searchContactsInList(await listContacts(), query, limit),
    applyContactChange: async (request) => {
      if (platform !== "darwin") {
        throw new ContactsAccessError("denied", "macOS Contacts is only available on a Mac.");
      }
      const matchHandles = [
        ...(request.matchHandle ? [request.matchHandle] : []),
        ...(request.fields.phones?.map((phone) => phone.value) ?? []),
        ...(request.fields.emails?.map((email) => email.value) ?? []),
      ];
      const payload = JSON.stringify({
        action: request.action,
        displayName: request.displayName,
        matchName: request.matchedContactName ?? request.displayName,
        matchHandles,
        fields: request.fields,
      });
      try {
        const raw = await runJxa(APPLY_CONTACT_JXA, [payload], 30_000);
        const parsed = JSON.parse(raw) as Partial<AppliedContactChange>;
        return {
          action: parsed.action === "update" ? "update" : "add",
          displayName: parsed.displayName?.trim() || request.displayName,
          fieldsUpdated: Array.isArray(parsed.fieldsUpdated) ? parsed.fieldsUpdated : [],
        };
      } catch (error) {
        throw classifyContactsError(error);
      }
    },
    contactsAccess: () => {
      if (platform !== "darwin") return "unknown";
      try {
        const database = new NodeSqlite.DatabaseSync(TCC_DATABASE_PATH, { readOnly: true });
        try {
          const row = database
            .prepare(
              `SELECT auth_value AS value FROM access
               WHERE client LIKE 'com.sollacode.%'
                 AND (service = 'kTCCServiceAddressBook'
                   OR (service = 'kTCCServiceAppleEvents' AND indirect_object_identifier = 'com.apple.AddressBook'))
               ORDER BY last_modified DESC LIMIT 1`,
            )
            .get();
          if (row === undefined) return "unknown";
          const value = asNumber(row["value"]);
          return value === 2 ? "granted" : value === 0 ? "denied" : "unknown";
        } finally {
          database.close();
        }
      } catch {
        return "unknown";
      }
    },
  };
};

export const makeAgentContacts = (host: ContactsHost): AgentContactsShape => {
  let writeRevision = 0;
  return {
    supported: host.supported,
    revision: Effect.sync(() => writeRevision),
    contactsAccess: Effect.sync(() => host.contactsAccess()),
    listContacts: Effect.promise(() => Promise.resolve(host.listContacts())),
    findContact: (query) => Effect.promise(() => Promise.resolve(host.findContact(query))),
    searchContacts: (query, limit) =>
      Effect.promise(() => Promise.resolve(host.searchContacts(query, limit))),
    applyContactChange: (request) =>
      Effect.tryPromise({
        try: () => host.applyContactChange(request),
        catch: (error) =>
          error instanceof ContactsAccessError ? error : classifyContactsError(error),
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            writeRevision += 1;
          }),
        ),
      ),
  };
};

export const layer = Layer.effect(
  AgentContacts,
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    return makeAgentContacts(makeMacContactsHost(platform));
  }),
);
