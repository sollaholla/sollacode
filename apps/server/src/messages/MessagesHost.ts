// @effect-diagnostics nodeBuiltinImport:off
/**
 * The Mac side of the agent Messages bridge: reads the Messages history
 * read-only, watches it for new texts, and sends through the Messages app.
 *
 * Reading needs Full Disk Access for Solla Code (the history is in a
 * protected folder); sending needs the Automation permission to control
 * Messages. Both belong to the app, which the server inherits as its child.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeSqlite from "node:sqlite";
import * as NodeTimers from "node:timers";
import * as NodeTimersPromises from "node:timers/promises";

import type { MessagesPrivacyPane, VmAgentMessagesAccess } from "@t3tools/contracts";
import { scrubServerProcessEnv } from "@t3tools/shared/processEnv";

import { normalizeHandle, type MessagesRow } from "./messagesLogic.ts";
import {
  querySqliteReadOnly,
  type SqliteReadQuery,
  type SqliteReadRow,
} from "./sqliteReadWorker.ts";

export interface MessagesChat {
  readonly guid: string;
  readonly style: number | null;
  readonly identifier: string | null;
  readonly service: string | null;
  /** Group chat display name from Messages, or null when unnamed / 1:1. */
  readonly displayName?: string | null;
  /** Participant handles in this chat (populated for group chats). */
  readonly participants?: ReadonlyArray<string>;
  /** Unix milliseconds of its newest text, 0 when it has none. */
  readonly lastDate: number;
}

export class MessagesReadError extends Error {
  readonly access: VmAgentMessagesAccess;
  constructor(access: VmAgentMessagesAccess, detail: string) {
    super(detail);
    this.access = access;
  }
}

export class MessagesSendError extends Error {
  readonly access: VmAgentMessagesAccess;
  constructor(access: VmAgentMessagesAccess, detail: string) {
    super(detail);
    this.access = access;
  }
}

export interface MessagesHost {
  /** Messages exists here (a Mac). */
  readonly supported: boolean;
  readonly latestRowId: () => Promise<number> | number;
  readonly readSince: (
    rowId: number,
    limit: number,
  ) => Promise<ReadonlyArray<MessagesRow>> | ReadonlyArray<MessagesRow>;
  readonly recentInChat: (
    chatGuid: string,
    limit: number,
  ) => Promise<ReadonlyArray<MessagesRow>> | ReadonlyArray<MessagesRow>;
  /**
   * Texts in these chats sent within [sinceMs, untilMs], newest first, at
   * most `limit`: the haystack an agent's history search scans.
   */
  readonly rowsInChats: (
    chatGuids: ReadonlyArray<string>,
    range: { readonly sinceMs: number; readonly untilMs: number; readonly limit: number },
  ) => Promise<ReadonlyArray<MessagesRow>> | ReadonlyArray<MessagesRow>;
  /** The user's own addresses, as raw handles. */
  readonly ownAddresses: () => Promise<ReadonlyArray<string>> | ReadonlyArray<string>;
  readonly oneToOneChats: () => Promise<ReadonlyArray<MessagesChat>> | ReadonlyArray<MessagesChat>;
  /** Group chats (`chat.style = 43`) with their participant handles from `chat_handle_join`. */
  readonly groupChats?: () => Promise<ReadonlyArray<MessagesChat>> | ReadonlyArray<MessagesChat>;
  readonly send: (input: {
    readonly chatGuid: string | null;
    readonly handle: string | null;
    readonly text: string;
  }) => Promise<void>;
  /** Where files are copied for Messages to send: a folder Messages can read. */
  readonly attachmentStagingDir: string;
  /**
   * Sends one file, as its own bubble, the way `send` sends a text, then
   * watches the history for it: "sent" once Messages reports it sent,
   * "sending" while a large file is still uploading. Throws when Messages
   * marks it failed. `name` is the file's name, which the history keeps.
   */
  readonly sendFile: (input: {
    readonly chatGuid: string | null;
    readonly handle: string | null;
    readonly path: string;
    readonly name: string;
  }) => Promise<"sent" | "sending">;
  /** Asks Messages something harmless; macOS shows its permission prompt the first time. */
  readonly probeSend: () => Promise<VmAgentMessagesAccess>;
  /**
   * The Automation decision for Solla controlling Messages, read from the
   * user's TCC.db (readable with Full Disk Access) without prompting.
   */
  readonly sendAccess: () => Promise<VmAgentMessagesAccess> | VmAgentMessagesAccess;
  /** Names from the user's Contacts, with optional unified contact key grouping linked cards and multi-handle cards. */
  readonly contacts: () =>
    | Promise<
        ReadonlyArray<{
          readonly handle: string;
          readonly name: string;
          readonly contactKey?: string;
        }>
      >
    | ReadonlyArray<{
        readonly handle: string;
        readonly name: string;
        readonly contactKey?: string;
      }>;
  /** Opens System Settings › Privacy & Security at the page that grants `pane`. */
  readonly openPrivacySettings: (pane: MessagesPrivacyPane) => Promise<void>;
  /** Calls `onChange` whenever the history may have new rows; returns a stop function. */
  readonly watch: (onChange: () => void) => () => void;
}

const MESSAGES_DIR = NodePath.join(NodeOS.homedir(), "Library", "Messages");
const DATABASE_PATH = NodePath.join(MESSAGES_DIR, "chat.db");
/** A safety net under the file watcher, which can miss events. */
const POLL_INTERVAL_MS = 2_000;
const TCC_DATABASE_PATH = NodePath.join(
  NodeOS.homedir(),
  "Library",
  "Application Support",
  "com.apple.TCC",
  "TCC.db",
);
const ADDRESS_BOOK_DIR = NodePath.join(
  NodeOS.homedir(),
  "Library",
  "Application Support",
  "AddressBook",
);

/** Every Contacts store: the local one and one per account (iCloud, Google…). */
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

const displayName = (row: RawRow): string | null => {
  const first = asString(row["first"])?.trim() ?? "";
  const last = asString(row["last"])?.trim() ?? "";
  const full = `${first} ${last}`.trim();
  if (full.length > 0) return full;
  const nickname = asString(row["nickname"])?.trim() ?? "";
  if (nickname.length > 0) return nickname;
  const organization = asString(row["organization"])?.trim() ?? "";
  return organization.length > 0 ? organization : null;
};

/**
 * `message.date` is nanoseconds since 2001-01-01 (seconds on very old rows),
 * which does not fit a JavaScript number, so node:sqlite would refuse the
 * row. Converted to Unix milliseconds inside the query instead.
 */
const unixMs = (column: string) =>
  `(CASE WHEN abs(${column}) > 100000000000000 THEN ${column} / 1000000 ELSE ${column} * 1000 END + 978307200000)`;

const ROW_COLUMNS = `
  m.ROWID AS rowId,
  m.guid AS guid,
  m.text AS text,
  m.attributedBody AS attributedBody,
  m.is_from_me AS isFromMe,
  ${unixMs("m.date")} AS sentAtMs,
  m.service AS service,
  m.associated_message_type AS associatedMessageType,
  m.item_type AS itemType,
  m.is_auto_reply AS isAutoReply,
  m.cache_has_attachments AS hasAttachments,
  h.id AS sender,
  c.ROWID AS chatId,
  c.guid AS chatGuid,
  c.style AS chatStyle,
  c.chat_identifier AS chatIdentifier,
  c.display_name AS chatName,
  m.destination_caller_id AS ownAddress
`;
const ROW_JOINS = `
  FROM message m
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  LEFT JOIN chat_message_join j ON j.message_id = m.ROWID
  LEFT JOIN chat c ON c.ROWID = j.chat_id
`;

type RawRow = SqliteReadRow;

const asNumber = (value: NodeSqlite.SQLOutputValue | undefined): number =>
  typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : 0;
const asString = (value: NodeSqlite.SQLOutputValue | undefined): string | null =>
  typeof value === "string" ? value : null;

const expandHome = (path: string): string =>
  path.startsWith("~/") ? NodePath.join(NodeOS.homedir(), path.slice(2)) : path;

const classifyReadError = (error: unknown): MessagesReadError => {
  const detail = error instanceof Error ? error.message : String(error);
  // Without Full Disk Access the open itself is refused.
  const denied =
    /authori[sz]ation denied|unable to open|operation not permitted|EPERM|EACCES/i.test(detail);
  return new MessagesReadError(
    denied ? "denied" : "unknown",
    denied
      ? "Solla Code can't read your Messages. Turn on Full Disk Access for Solla Code in System Settings › Privacy & Security."
      : `Couldn't read Messages: ${detail}`,
  );
};

const queryMessagesDb = async (
  queries: ReadonlyArray<SqliteReadQuery>,
): Promise<ReadonlyArray<ReadonlyArray<RawRow>>> => {
  try {
    return await querySqliteReadOnly(DATABASE_PATH, queries);
  } catch (error) {
    throw classifyReadError(error);
  }
};

const toRows = async (raws: ReadonlyArray<RawRow>): Promise<ReadonlyArray<MessagesRow>> => {
  const withAttachments = raws
    .filter((raw) => asNumber(raw["hasAttachments"]) === 1)
    .map((raw) => asNumber(raw["rowId"]));
  const groupChatIds = [
    ...new Set(
      raws
        .filter((raw) => asNumber(raw["chatStyle"]) === 43 && raw["chatId"] !== null)
        .map((raw) => asNumber(raw["chatId"]))
        .filter((id) => id > 0),
    ),
  ];

  const secondaryQueries: Array<SqliteReadQuery> = [];
  let attachmentQueryIndex = -1;
  let participantQueryIndex = -1;
  if (withAttachments.length > 0) {
    attachmentQueryIndex = secondaryQueries.length;
    const placeholders = withAttachments.map(() => "?").join(",");
    secondaryQueries.push({
      sql: `SELECT maj.message_id AS messageId, a.filename AS filename
         FROM message_attachment_join maj
         JOIN attachment a ON a.ROWID = maj.attachment_id
         WHERE maj.message_id IN (${placeholders})`,
      params: withAttachments,
    });
  }
  if (groupChatIds.length > 0) {
    participantQueryIndex = secondaryQueries.length;
    const placeholders = groupChatIds.map(() => "?").join(",");
    secondaryQueries.push({
      sql: `SELECT chj.chat_id AS chatId, h.id AS handle
         FROM chat_handle_join chj
         JOIN handle h ON h.ROWID = chj.handle_id
         WHERE chj.chat_id IN (${placeholders})`,
      params: groupChatIds,
    });
  }

  const secondaryResults =
    secondaryQueries.length > 0 ? await queryMessagesDb(secondaryQueries) : [];

  const attachments = new Map<number, Array<string>>();
  if (attachmentQueryIndex >= 0) {
    for (const row of secondaryResults[attachmentQueryIndex] ?? []) {
      const filename = asString(row["filename"]);
      if (filename === null) continue;
      const id = asNumber(row["messageId"]);
      attachments.set(id, [...(attachments.get(id) ?? []), expandHome(filename)]);
    }
  }
  const participantsByChatId = new Map<number, Array<string>>();
  if (participantQueryIndex >= 0) {
    for (const row of secondaryResults[participantQueryIndex] ?? []) {
      const handle = asString(row["handle"]);
      if (handle === null || handle.trim().length === 0) continue;
      const chatId = asNumber(row["chatId"]);
      const list = participantsByChatId.get(chatId) ?? [];
      if (!list.includes(handle)) list.push(handle);
      participantsByChatId.set(chatId, list);
    }
  }
  return raws.map((raw) => {
    const body = raw["attributedBody"];
    const chatId = asNumber(raw["chatId"]);
    const chatParticipants = participantsByChatId.get(chatId);
    return {
      rowId: asNumber(raw["rowId"]),
      guid: asString(raw["guid"]) ?? "",
      text: asString(raw["text"]),
      attributedBody: body instanceof Uint8Array ? body : null,
      isFromMe: asNumber(raw["isFromMe"]) === 1,
      sentAtMs: asNumber(raw["sentAtMs"]),
      service: asString(raw["service"]),
      associatedMessageType: asNumber(raw["associatedMessageType"]),
      itemType: asNumber(raw["itemType"]),
      isAutoReply: asNumber(raw["isAutoReply"]) === 1,
      sender: asString(raw["sender"]),
      chatGuid: asString(raw["chatGuid"]),
      chatStyle: raw["chatStyle"] === null ? null : asNumber(raw["chatStyle"]),
      chatIdentifier: asString(raw["chatIdentifier"]),
      chatName: asString(raw["chatName"]),
      ownAddress: asString(raw["ownAddress"]),
      attachments: attachments.get(asNumber(raw["rowId"])) ?? [],
      ...(chatParticipants !== undefined ? { chatParticipants } : {}),
    };
  });
};

/**
 * Sends by chat id when there is one (it keeps the reply on the chat's own
 * service, iMessage, RCS or SMS), else — only when Messages has no such chat —
 * to the person over iMessage. Text, file paths and
 * ids arrive as arguments, never spliced into the script.
 */
const SEND_SCRIPT = `on run argv
  -- A file is coerced here, outside the Messages block, from its POSIX path.
  if (count of argv) > 3 and item 4 of argv is "file" then
    set theText to (POSIX file (item 1 of argv)) as alias
  else
    set theText to item 1 of argv
  end if
  set chatGuid to item 2 of argv
  set theHandle to item 3 of argv
  with timeout of 30 seconds
    tell application "Messages"
      if chatGuid is not "" then
        try
          send theText to chat id chatGuid
          return "chat"
        on error errorText number errorNumber
          -- Only "no such chat" falls back: after a timeout the first send may
          -- still go out, and sending again would text them twice.
          if theHandle is "" or errorNumber is not -1728 then error errorText number errorNumber
        end try
      end if
      set targetService to 1st account whose service type = iMessage
      send theText to participant theHandle of targetService
      return "participant"
    end tell
  end timeout
end run`;

/**
 * Messages is sandboxed and reads files only from places it is allowed to,
 * the Pictures folder among them; a hidden folder there keeps the copies out
 * of sight.
 */
const ATTACHMENT_STAGING_DIR = NodePath.join(NodeOS.homedir(), "Pictures", ".solla-code-messages");
/** How long a sent file is watched for before it counts as still sending. */
const FILE_SEND_WATCH_MS = 20_000;
const FILE_SEND_POLL_MS = 500;

/** The newest sent attachment named `name`: its message's error and sent flag. */
const sentFileState = async (
  name: string,
): Promise<{ readonly error: number; readonly isSent: boolean } | null> => {
  const [rows] = await queryMessagesDb([
    {
      sql: `SELECT m.error AS error, m.is_sent AS isSent
         FROM attachment a
         JOIN message_attachment_join maj ON maj.attachment_id = a.ROWID
         JOIN message m ON m.ROWID = maj.message_id
         WHERE m.is_from_me = 1 AND a.transfer_name = ?
         ORDER BY m.ROWID DESC LIMIT 1`,
      params: [name],
    },
  ]);
  const row = rows?.[0];
  return row === undefined
    ? null
    : { error: asNumber(row["error"]), isSent: asNumber(row["isSent"]) === 1 };
};

const PRIVACY_SETTINGS_URLS: Readonly<Record<MessagesPrivacyPane, string>> = {
  "full-disk-access": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
  automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  contacts: "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts",
};

const PROBE_SCRIPT = `with timeout of 60 seconds
  tell application "Messages" to get count of accounts
end timeout`;

const runOsascript = (script: string, args: ReadonlyArray<string>, timeoutMs: number) =>
  new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      "/usr/bin/osascript",
      ["-e", script, ...args],
      { timeout: timeoutMs, maxBuffer: 64 * 1024, env: scrubServerProcessEnv(process.env) },
      (error, stdout, stderr) => {
        if (error === null) resolve(String(stdout).trim());
        else reject(new Error(String(stderr).trim() || error.message));
      },
    );
  });

const classifySendError = (error: unknown): MessagesSendError => {
  const detail = error instanceof Error ? error.message : String(error);
  if (/-1743|not authori[sz]ed/i.test(detail)) {
    return new MessagesSendError(
      "denied",
      "Solla Code isn't allowed to control Messages. Turn on Messages for Solla Code in System Settings › Privacy & Security › Automation.",
    );
  }
  if (/-1712|timed out/i.test(detail)) {
    return new MessagesSendError(
      "unknown",
      "Messages didn't answer. If macOS is asking whether Solla Code may control Messages, choose Allow.",
    );
  }
  return new MessagesSendError("unknown", `Messages couldn't send it: ${detail}`);
};

/** `platform` is the host's (HostProcessPlatform); Messages exists only on "darwin". */
export const makeMacMessagesHost = (platform: NodeJS.Platform): MessagesHost => ({
  supported: platform === "darwin",
  latestRowId: async () => {
    const [rows] = await queryMessagesDb([{ sql: "SELECT MAX(ROWID) AS rowId FROM message" }]);
    return asNumber(rows?.[0]?.["rowId"]);
  },
  readSince: async (rowId, limit) => {
    const [rows] = await queryMessagesDb([
      {
        sql: `SELECT ${ROW_COLUMNS} ${ROW_JOINS} WHERE m.ROWID > ? ORDER BY m.ROWID LIMIT ?`,
        params: [rowId, limit],
      },
    ]);
    return toRows(rows ?? []);
  },
  recentInChat: async (chatGuid, limit) => {
    const [rows] = await queryMessagesDb([
      {
        sql: `SELECT ${ROW_COLUMNS} ${ROW_JOINS} WHERE c.guid = ? ORDER BY m.ROWID DESC LIMIT ?`,
        params: [chatGuid, limit],
      },
    ]);
    return (await toRows(rows ?? [])).toReversed();
  },
  rowsInChats: async (chatGuids, range) => {
    if (chatGuids.length === 0) return [];
    const [rows] = await queryMessagesDb([
      {
        sql: `SELECT ${ROW_COLUMNS} ${ROW_JOINS}
              WHERE c.guid IN (${chatGuids.map(() => "?").join(",")})
                AND ${unixMs("m.date")} BETWEEN ? AND ?
              ORDER BY m.ROWID DESC LIMIT ?`,
        params: [...chatGuids, range.sinceMs, range.untilMs, range.limit],
      },
    ]);
    return toRows(rows ?? []);
  },
  ownAddresses: async () => {
    const [messageRows, chatRows] = await queryMessagesDb([
      {
        sql: `SELECT DISTINCT destination_caller_id AS address FROM message
              WHERE is_from_me = 1 AND destination_caller_id IS NOT NULL`,
      },
      {
        sql: "SELECT DISTINCT account_login AS login FROM chat WHERE account_login IS NOT NULL",
      },
    ]);
    const addresses = new Set<string>();
    for (const row of messageRows ?? []) {
      const address = asString(row["address"]);
      if (address !== null && address.length > 0) addresses.add(address);
    }
    for (const row of chatRows ?? []) {
      // "E:me@example.com" / "P:+15550100": the prefix names the kind.
      const login = asString(row["login"])?.replace(/^[A-Z]:/, "");
      if (login !== undefined && login.length > 0) addresses.add(login);
    }
    return [...addresses];
  },
  oneToOneChats: async () => {
    const [rows] = await queryMessagesDb([
      {
        sql: `SELECT c.guid AS guid, c.style AS style, c.chat_identifier AS identifier,
                c.service_name AS service,
                COALESCE(${unixMs("latest.maxDate")}, 0) AS lastDate
              FROM chat c
              LEFT JOIN (
                SELECT chat_id, MAX(message_date) AS maxDate
                FROM chat_message_join
                GROUP BY chat_id
              ) latest ON latest.chat_id = c.ROWID
              WHERE c.style = 45`,
      },
    ]);
    return (rows ?? []).map((row) => ({
      guid: asString(row["guid"]) ?? "",
      style: asNumber(row["style"]),
      identifier: asString(row["identifier"]),
      service: asString(row["service"]),
      displayName: null,
      participants: [],
      lastDate: asNumber(row["lastDate"]),
    }));
  },
  groupChats: async () => {
    const [chats, joinRows] = await queryMessagesDb([
      {
        sql: `SELECT c.ROWID AS chatId, c.guid AS guid, c.style AS style,
                c.chat_identifier AS identifier, c.service_name AS service,
                c.display_name AS displayName,
                COALESCE(${unixMs("latest.maxDate")}, 0) AS lastDate
              FROM chat c
              LEFT JOIN (
                SELECT chat_id, MAX(message_date) AS maxDate
                FROM chat_message_join
                GROUP BY chat_id
              ) latest ON latest.chat_id = c.ROWID
              WHERE c.style = 43`,
      },
      {
        sql: `SELECT chj.chat_id AS chatId, h.id AS handle
              FROM chat_handle_join chj
              JOIN chat c ON c.ROWID = chj.chat_id
              JOIN handle h ON h.ROWID = chj.handle_id
              WHERE c.style = 43`,
      },
    ]);
    const participantsByChatId = new Map<number, Array<string>>();
    for (const row of joinRows ?? []) {
      const handle = asString(row["handle"]);
      if (handle === null || handle.trim().length === 0) continue;
      const chatId = asNumber(row["chatId"]);
      const list = participantsByChatId.get(chatId) ?? [];
      if (!list.includes(handle)) list.push(handle);
      participantsByChatId.set(chatId, list);
    }
    return (chats ?? []).map((row) => {
      const chatId = asNumber(row["chatId"]);
      const rawName = asString(row["displayName"])?.trim() ?? "";
      return {
        guid: asString(row["guid"]) ?? "",
        style: asNumber(row["style"]),
        identifier: asString(row["identifier"]),
        service: asString(row["service"]),
        displayName: rawName.length > 0 ? rawName : null,
        participants: participantsByChatId.get(chatId) ?? [],
        lastDate: asNumber(row["lastDate"]),
      };
    });
  },
  send: async ({ chatGuid, handle, text }) => {
    try {
      await runOsascript(SEND_SCRIPT, [text, chatGuid ?? "", handle ?? ""], 40_000);
    } catch (error) {
      throw classifySendError(error);
    }
  },
  attachmentStagingDir: ATTACHMENT_STAGING_DIR,
  sendFile: async ({ chatGuid, handle, path, name }) => {
    try {
      await runOsascript(SEND_SCRIPT, [path, chatGuid ?? "", handle ?? "", "file"], 40_000);
    } catch (error) {
      throw classifySendError(error);
    }
    const deadline = performance.now() + FILE_SEND_WATCH_MS;
    while (performance.now() < deadline) {
      let state: Awaited<ReturnType<typeof sentFileState>> = null;
      try {
        state = await sentFileState(name);
      } catch {
        // The history unreadable for a moment: keep watching.
      }
      if (state !== null && state.error !== 0) {
        throw new MessagesSendError(
          "unknown",
          `Messages couldn't send ${name} (error ${state.error}).`,
        );
      }
      if (state?.isSent) return "sent";
      await NodeTimersPromises.setTimeout(FILE_SEND_POLL_MS);
    }
    return "sending";
  },
  probeSend: async () => {
    try {
      await runOsascript(PROBE_SCRIPT, [], 70_000);
      return "granted";
    } catch (error) {
      return classifySendError(error).access;
    }
  },
  sendAccess: async () => {
    try {
      const [rows] = await querySqliteReadOnly(TCC_DATABASE_PATH, [
        {
          sql: `SELECT auth_value AS value FROM access
                WHERE service = 'kTCCServiceAppleEvents'
                  AND client LIKE 'com.sollacode.%'
                  AND indirect_object_identifier = 'com.apple.MobileSMS'
                ORDER BY last_modified DESC LIMIT 1`,
        },
      ]);
      const row = rows?.[0];
      if (row === undefined) return "unknown";
      const value = asNumber(row["value"]);
      return value === 2 ? "granted" : value === 0 ? "denied" : "unknown";
    } catch {
      return "unknown";
    }
  },
  contacts: async () => {
    const contacts: Array<{ handle: string; name: string; contactKey?: string }> = [];
    const seen = new Set<string>();
    for (const [storeIndex, path] of (await addressBookPaths()).entries()) {
      try {
        const [tableInfo] = await querySqliteReadOnly(path, [
          { sql: "PRAGMA table_info(ZABCDRECORD)" },
        ]);
        const columns = new Set((tableInfo ?? []).map((column) => column["name"]));
        const select = (column: string, alias: string) =>
          `${columns.has(column) ? `r.${column}` : "NULL"} AS ${alias}`;
        const people = `SELECT ${select("Z_PK", "recordId")}, ${select("ZLINKID", "linkId")},
          ${select("ZFIRSTNAME", "first")},
          ${select("ZLASTNAME", "last")}, ${select("ZNICKNAME", "nickname")},
          ${select("ZORGANIZATION", "organization")}`;
        const [phoneRows, emailRows] = await querySqliteReadOnly(path, [
          {
            sql: `${people}, p.ZFULLNUMBER AS address FROM ZABCDPHONENUMBER p
                  JOIN ZABCDRECORD r ON r.Z_PK = p.ZOWNER`,
            ignoreError: true,
          },
          {
            sql: `${people}, e.ZADDRESS AS address FROM ZABCDEMAILADDRESS e
                  JOIN ZABCDRECORD r ON r.Z_PK = e.ZOWNER`,
            ignoreError: true,
          },
        ]);
        for (const row of [...(phoneRows ?? []), ...(emailRows ?? [])]) {
          const address = asString(row["address"]);
          const name = displayName(row);
          if (address === null || name === null) continue;
          const key = normalizeHandle(address);
          if (key.length === 0 || seen.has(key)) continue;
          seen.add(key);
          const linkId = asString(row["linkId"])?.trim() ?? "";
          const recordId = asNumber(row["recordId"]);
          const contactKey =
            linkId.length > 0
              ? `link:${linkId}`
              : recordId > 0
                ? `card:${storeIndex}:${recordId}`
                : undefined;
          contacts.push({
            handle: address,
            name: name.slice(0, 120),
            ...(contactKey !== undefined ? { contactKey } : {}),
          });
        }
      } catch {
        // A store this process can't read is skipped.
      }
    }
    return contacts;
  },
  openPrivacySettings: (pane) =>
    new Promise<void>((resolve, reject) => {
      NodeChildProcess.execFile(
        "/usr/bin/open",
        [PRIVACY_SETTINGS_URLS[pane]],
        { env: scrubServerProcessEnv(process.env) },
        (error) => (error === null ? resolve() : reject(error)),
      );
    }),
  watch: (onChange) => {
    let watcher: NodeFS.FSWatcher | null = null;
    try {
      watcher = NodeFS.watch(MESSAGES_DIR, { persistent: false }, (_event, filename) => {
        if (filename === null || String(filename).startsWith("chat.db")) onChange();
      });
      watcher.on("error", () => undefined);
    } catch {
      watcher = null;
    }
    // @effect-diagnostics-next-line globalTimers:off - This host watcher exposes a synchronous unsubscribe callback.
    const poll = NodeTimers.setInterval(onChange, POLL_INTERVAL_MS);
    poll.unref?.();
    return () => {
      NodeTimers.clearInterval(poll);
      watcher?.close();
    };
  },
});
