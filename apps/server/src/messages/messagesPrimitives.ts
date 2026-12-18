/**
 * Shared types, text/handle normalization, contact correlation, and group-chat
 * authorization rules for the agent Messages bridge.
 */

import type { VmAgentMessagesContact, VmAgentMessagesSettings } from "@t3tools/contracts";

/** One row of the history, as the bridge queries it. */
export interface MessagesRow {
  readonly rowId: number;
  readonly guid: string;
  readonly text: string | null;
  readonly attributedBody: Uint8Array | null;
  readonly isFromMe: boolean;
  /** When it was sent, in Unix milliseconds (converted from `message.date` in the query). */
  readonly sentAtMs: number;
  readonly service: string | null;
  readonly associatedMessageType: number;
  readonly itemType: number;
  readonly isAutoReply: boolean;
  readonly sender: string | null;
  readonly chatGuid: string | null;
  readonly chatStyle: number | null;
  readonly chatIdentifier: string | null;
  readonly chatName: string | null;
  /** The user's own address this text went to or from (`destination_caller_id`). */
  readonly ownAddress: string | null;
  readonly attachments: ReadonlyArray<string>;
  /** Raw participant handles for group chats (`chat.style = 43`), from `chat_handle_join`. */
  readonly chatParticipants?: ReadonlyArray<string>;
}

export const ONE_TO_ONE_CHAT_STYLE = 45;
export const GROUP_CHAT_STYLE = 43;

/** Texts older than this when the bridge first sees them are history, not news. */
export const MAX_DELIVERY_AGE_MS = 10 * 60_000;
/** A row with no chat yet is waited for this long before it is skipped. */
export const CHATLESS_ROW_GRACE_MS = 5_000;

/**
 * A phone number or email in the form two spellings of it share: emails
 * lower-cased; phone numbers reduced to their last ten digits, so
 * "+1 (555) 010-2000" and "5550102000" match.
 */
export const normalizeHandle = (handle: string): string => {
  const trimmed = handle.trim();
  if (trimmed.includes("@")) return trimmed.toLowerCase();
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 0) return trimmed.toLowerCase();
  return digits.length > 10 ? digits.slice(-10) : digits;
};

/**
 * The text inside an `attributedBody` archive (a typedstream-encoded
 * NSAttributedString): the bytes after the first `NSString` class name, a
 * `+` marker, then a length (one byte, or 0x81 + 16-bit, or 0x82 + 32-bit,
 * little-endian), then that many UTF-8 bytes. Null when it is not there.
 */
export const decodeAttributedBody = (body: Uint8Array | null): string | null => {
  if (body === null || body.length === 0) return null;
  const marker = Buffer.from("NSString");
  const bytes = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const at = bytes.indexOf(marker);
  if (at < 0) return null;
  let index = bytes.indexOf(0x2b, at + marker.length);
  if (index < 0 || index - at > marker.length + 8) return null;
  index += 1;
  if (index >= bytes.length) return null;
  let length = bytes[index]!;
  index += 1;
  if (length === 0x81) {
    if (index + 2 > bytes.length) return null;
    length = bytes.readUInt16LE(index);
    index += 2;
  } else if (length === 0x82) {
    if (index + 4 > bytes.length) return null;
    length = bytes.readUInt32LE(index);
    index += 4;
  }
  if (length <= 0 || index + length > bytes.length) return null;
  const text = bytes.subarray(index, index + length).toString("utf8");
  return text.length > 0 ? text : null;
};

/** The words of a row, wherever the history kept them. U+FFFC marks an inline attachment. */
export const rowText = (row: MessagesRow): string => {
  const raw = row.text ?? decodeAttributedBody(row.attributedBody) ?? "";
  return raw.replace(/\uFFFC/g, "").trim();
};

/** The file names of a row's attachments, which its copies share: part of what makes it one text. */
export const attachmentNamesKey = (paths: ReadonlyArray<string>): string =>
  paths.map((path) => path.slice(path.lastIndexOf("/") + 1)).join("\u0001");

/** Collapses whitespace so an echo of a sent text matches it. */
export const comparableText = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A participant in a group chat, correlated against authorized contacts and macOS Contacts. */
export interface GroupChatParticipant {
  readonly handle: string;
  readonly name: string | null;
  readonly known: boolean;
  readonly authorized: boolean;
}

export type MessagesSender =
  /** The user: in their note-to-self chat, or texting the agents' inbox address. */
  | { readonly kind: "self"; readonly channel: "note-to-self" | "inbox" }
  | {
      readonly kind: "contact";
      readonly handle: string;
      readonly name: string | null;
      readonly mode: VmAgentMessagesContact["mode"];
      readonly instructions: string | null;
    }
  | {
      readonly kind: "group";
      readonly chatName: string | null;
      readonly senderIsUser: boolean;
      readonly senderHandle: string | null;
      readonly senderName: string | null;
      readonly senderKnown: boolean;
      readonly senderAuthorized: boolean;
      readonly mode: VmAgentMessagesContact["mode"];
      readonly participants: ReadonlyArray<GroupChatParticipant>;
      readonly instructions: ReadonlyArray<{ readonly name: string; readonly text: string }>;
    };

export type InboundRoute =
  | { readonly kind: "ignore"; readonly reason: string }
  | {
      readonly kind: "deliver";
      readonly vmAgentId: VmAgentMessagesSettings["vmAgentId"];
      readonly chatGuid: string;
      readonly from: MessagesSender;
      readonly text: string;
      readonly service: string;
      readonly attachments: ReadonlyArray<string>;
      readonly sentAtMs: number;
    };

export type ContactHandleAliases = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Builds a lookup from each normalized handle to all normalized handles on the
 * same unified macOS Contact (sharing a `contactKey` from one card or linked
 * `ZLINKID` cards).
 */
export const buildContactHandleAliases = (
  directory: ReadonlyArray<{ readonly handle: string; readonly contactKey?: string }>,
): ContactHandleAliases => {
  const byContact = new Map<string, Set<string>>();
  for (const entry of directory) {
    if (!entry.contactKey) continue;
    const key = normalizeHandle(entry.handle);
    if (key.length === 0) continue;
    const group = byContact.get(entry.contactKey) ?? new Set<string>();
    group.add(key);
    byContact.set(entry.contactKey, group);
  }
  const aliases = new Map<string, ReadonlySet<string>>();
  for (const group of byContact.values()) {
    if (group.size < 2) continue;
    for (const key of group) aliases.set(key, group);
  }
  return aliases;
};

/**
 * Every normalized handle representing the same person as `handle`: `handle`
 * itself plus any other phone numbers/emails on the same unified macOS Contact
 * (excluding the user's own addresses).
 */
export const contactHandleKeys = (
  handle: string,
  aliases?: ContactHandleAliases,
  ownAddresses?: ReadonlySet<string>,
): ReadonlySet<string> => {
  const key = normalizeHandle(handle);
  const group = aliases?.get(key);
  if (group === undefined) return new Set(key.length > 0 ? [key] : []);
  const result = new Set<string>();
  if (key.length > 0) result.add(key);
  for (const candidate of group) {
    if (candidate.length > 0 && !ownAddresses?.has(candidate)) result.add(candidate);
  }
  return result;
};

export const findContact = (
  contacts: ReadonlyArray<VmAgentMessagesContact>,
  handle: string,
  aliases?: ContactHandleAliases,
  ownAddresses?: ReadonlySet<string>,
): VmAgentMessagesContact | undefined => {
  const wanted = normalizeHandle(handle);
  return contacts.find((contact) =>
    contactHandleKeys(contact.handle, aliases, ownAddresses).has(wanted),
  );
};

/**
 * Resolves a single handle against the agent's configured contacts and macOS
 * Contacts directory so agents always know who is who in group chats.
 */
export const correlateHandle = (
  handle: string,
  contacts: ReadonlyArray<VmAgentMessagesContact>,
  contactNames?: ReadonlyMap<string, string>,
  contactHandleAliases?: ContactHandleAliases,
  ownAddresses?: ReadonlySet<string>,
): GroupChatParticipant => {
  const key = normalizeHandle(handle);
  const authorizedContact = findContact(contacts, handle, contactHandleAliases, ownAddresses);
  const configuredName = authorizedContact?.name?.trim() || null;
  const directoryName = contactNames?.get(key)?.trim() || null;
  const name = configuredName ?? directoryName;
  return {
    handle,
    name,
    known: name !== null,
    authorized: authorizedContact !== undefined,
  };
};

/**
 * Builds the correlated participant roster for a group chat, excluding the
 * user's own addresses and deduplicating by normalized handle.
 */
export const correlateGroupParticipants = (
  rawHandles: ReadonlyArray<string>,
  contacts: ReadonlyArray<VmAgentMessagesContact>,
  ownAddresses: ReadonlySet<string>,
  contactNames?: ReadonlyMap<string, string>,
  contactHandleAliases?: ContactHandleAliases,
): ReadonlyArray<GroupChatParticipant> => {
  const seen = new Set<string>();
  const participants: Array<GroupChatParticipant> = [];
  for (const raw of rawHandles) {
    const handle = raw.trim();
    if (handle.length === 0) continue;
    const key = normalizeHandle(handle);
    if (key.length === 0 || ownAddresses.has(key) || seen.has(key)) continue;
    seen.add(key);
    participants.push(
      correlateHandle(handle, contacts, contactNames, contactHandleAliases, ownAddresses),
    );
  }
  return participants;
};

/**
 * Checks whether an enabled agent is authorized for a group chat via at least
 * one participant whose `allowGroupChats` flag is enabled. If any matching
 * group-enabled contact is set to `listen`, the group stays `listen` so the
 * agent never replies in a group containing a listen-only contact.
 */
export const resolveGroupChatAuthorization = (
  settings: VmAgentMessagesSettings,
  rawParticipants: ReadonlyArray<string>,
  ownAddresses: ReadonlySet<string>,
  contactHandleAliases?: ContactHandleAliases,
): {
  readonly matchedContacts: ReadonlyArray<VmAgentMessagesContact>;
  readonly mode: VmAgentMessagesContact["mode"];
} | null => {
  const participantKeys = new Set(
    rawParticipants
      .map((handle) => normalizeHandle(handle))
      .filter((key) => key.length > 0 && !ownAddresses.has(key)),
  );
  const matchedContacts = settings.contacts.filter(
    (contact) =>
      contact.allowGroupChats === true &&
      [...contactHandleKeys(contact.handle, contactHandleAliases, ownAddresses)].some((key) =>
        participantKeys.has(key),
      ),
  );
  if (matchedContacts.length === 0) return null;
  const mode: VmAgentMessagesContact["mode"] = matchedContacts.every(
    (contact) => contact.mode === "reply",
  )
    ? "reply"
    : "listen";
  return { matchedContacts, mode };
};

/** Human-readable group name: explicit Messages display name, or its participants. */
export const formatGroupChatLabel = (
  chatName: string | null | undefined,
  participants: ReadonlyArray<Pick<GroupChatParticipant, "handle" | "name">>,
): string => {
  const trimmed = chatName?.trim() ?? "";
  if (trimmed.length > 0) return trimmed;
  if (participants.length === 0) return "Group chat";
  const shown = participants.slice(0, 4).map((p) => p.name ?? p.handle);
  const extra = participants.length - shown.length;
  return extra > 0 ? `${shown.join(", ")} +${extra} more` : shown.join(", ");
};

export const formatSpeakerLabel = (
  participant: Pick<GroupChatParticipant, "handle" | "name" | "known">,
): string =>
  participant.name !== null
    ? `${participant.name} (${participant.handle})`
    : `${participant.handle} (unknown number)`;

/** Whether a chat is the user's note-to-self chat. */
export const isNoteToSelfChat = (
  chat: { readonly style: number | null; readonly identifier: string | null },
  ownAddresses: ReadonlySet<string>,
): boolean =>
  chat.style === ONE_TO_ONE_CHAT_STYLE &&
  chat.identifier !== null &&
  ownAddresses.has(normalizeHandle(chat.identifier));

/**
 * How an agent signs what it texts the user, since in the note-to-self chat
 * both sides read as the user. Bracketed, not "Name:", because the user
 * starts a text with "Name," or "Name:" to pick an agent.
 */
export const agentSignature = (agentName: string): string => `[${agentName}] `;

export const noteToSelfReply = (agentName: string, text: string): string =>
  `${agentSignature(agentName)}${text}`;
