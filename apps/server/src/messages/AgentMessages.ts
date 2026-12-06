/**
 * Messages for custom agents: the moment a text reaches this Mac, the agent
 * it belongs to hears it (a new turn in its main chat, or steered into the
 * turn it is running), and agents text back the people the user authorized.
 *
 * Settings live in `vm_agent_messages`; the routing rules are in
 * `messagesLogic.ts` and the Mac side in `MessagesHost.ts`.
 */
import { sparkTakesOverNoteToSelf } from "../spark/SparkPush.ts";
import {
  CommandId,
  MessageId,
  VmAgentMessagesContact,
  VmAgentMessagesError,
  VmAgentNotFoundError,
  type ContactsChangeApprovalMode,
  type VmAgentId,
  type VmAgentMessagesAccess,
  type VmAgentMessagesHostStatus,
  type MessagesActivity,
  type MessagesBridgeSettings,
  type MessagesConversationsResult,
  type MessagesPrivacyPane,
  type MessagesRemoteAgentSetInput,
  type MessagesOverview,
  type VmAgentMessagesSetInput,
  type VmAgentMessagesSettings,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { HttpClient } from "effect/unstable/http";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../persistence/Services/VmAgents.ts";
import { RelayedEnvironments } from "../relay/RelayedEnvironments.ts";
import { makeRemoteMessagesBridge, type RemoteMessagesTransport } from "./RemoteMessagesBridge.ts";
import { makeRemoteMessagesClient } from "./remoteMessagesClient.ts";
import { RemoteMessagesHistory } from "./RemoteMessagesHistory.ts";
import { makeRemoteMessagesStore } from "./RemoteMessagesStore.ts";
import {
  REMOTE_MESSAGES_CONTACT_PREFIX,
  type RemoteMessagesHistoryAnswer,
  type RemoteMessagesHistoryQuery,
  type RemoteMessagesImage,
} from "./remoteMessagesProtocol.ts";
import { prepareOutboundBridgeImages, stageReceivedBridgeImages } from "./remoteMessagesImages.ts";
import {
  makeMacMessagesHost,
  MessagesReadError,
  MessagesSendError,
  type MessagesChat,
  type MessagesHost,
} from "./MessagesHost.ts";
import {
  buildContactHandleAliases,
  CHATLESS_ROW_GRACE_MS,
  contactHandleKeys,
  correlateGroupParticipants,
  correlateHandle,
  formatGroupChatLabel,
  formatSpeakerLabel,
  INBOUND_LIMIT,
  inboundBatchPrompt,
  isNoteToSelfChat,
  MAX_OUTBOUND_TEXT_LENGTH,
  normalizeHandle,
  agentSignature,
  attachmentNamesKey,
  noteToSelfReply,
  OUTBOUND_LIMIT,
  RateLimiter,
  RecentTexts,
  resolveGroupChatAuthorization,
  TextBatcher,
  type ContactHandleAliases,
  type GroupChatParticipant,
  type TextBatch,
  parseTextSearch,
  routeInboundRow,
  rowText,
  searchTextExcerpts,
  type TextLine,
} from "./messagesLogic.ts";
import { AgentContacts } from "./ContactsHost.ts";
import { recordMessagesPermissionChange } from "./messagesPermissionNotices.ts";
import {
  agentAttachmentRoots,
  AttachmentRefusedError,
  pruneStagedAttachments,
  stageAttachments,
  type StagedAttachment,
} from "./messagesAttachments.ts";

export interface AgentTextLine {
  readonly from: string;
  readonly sentAt: string;
  readonly text: string;
}

export interface AgentChatSummary {
  readonly chatId: string;
  readonly label: string;
  readonly isGroup: boolean;
  readonly mode: "reply" | "listen";
  readonly service: string | null;
  readonly lastAt: string | null;
  readonly participants: ReadonlyArray<GroupChatParticipant>;
}

export interface AgentTextExcerpt {
  readonly chat: string;
  readonly lines: ReadonlyArray<AgentTextLine & { readonly match: boolean }>;
}

export interface AgentTextSearchResult {
  readonly excerpts: ReadonlyArray<AgentTextExcerpt>;
  /** How many texts were looked through. */
  readonly scanned: number;
  /** The range held more texts than one search reads; narrow the dates. */
  readonly truncated: boolean;
}

export interface SentText {
  readonly to: string;
  /** Files Messages reported sent. */
  readonly filesSent: number;
  /** Files still uploading when the send returned. */
  readonly filesSending: number;
  /** The other Mac will send this text once it pulls its queue. */
  readonly queued?: boolean;
  /** Participant handles in a group chat that aren't saved in Contacts yet. */
  readonly unknownParticipants?: ReadonlyArray<string>;
}

/** Where an agent's files may come from and where their copies go. */
export interface AgentMessagesFiles {
  /** The folders this agent may text files from. */
  readonly roots: (
    agentThreadId: string | null,
  ) => Promise<ReadonlyArray<string>> | ReadonlyArray<string>;
}

export interface AgentMessagesShape {
  /** What Settings › Messages (Mac) shows. */
  readonly overview: Effect.Effect<MessagesOverview>;
  /**
   * Connects Messages, checking both permissions (macOS shows its prompt to
   * control Messages the first time), or disconnects it. Nothing is read or
   * sent while it is disconnected.
   */
  readonly connect: (connected: boolean) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /** The rules every agent is given with each text. */
  readonly setRules: (rules: string) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /** The address the user texts to reach their agents; null clears it. */
  readonly setInbox: (
    address: string | null,
  ) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /** Sets how agent contact add/update recommendations are approved on this Mac. */
  readonly setContactsApprovalMode: (
    mode: ContactsChangeApprovalMode,
  ) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /** Current contact-change approval policy configured in Settings › Messages (Mac). */
  readonly contactsApprovalMode: Effect.Effect<ContactsChangeApprovalMode>;
  /** Clears the cached macOS Contacts names map after a contact is added or updated. */
  readonly invalidateContactNamesCache: Effect.Effect<void>;
  /** Lists every 1:1 and authorized group chat this agent may read or text. */
  readonly listChats: (
    vmAgentId: VmAgentId,
  ) => Effect.Effect<ReadonlyArray<AgentChatSummary>, VmAgentMessagesError>;
  readonly openPrivacySettings: (
    pane: MessagesPrivacyPane,
  ) => Effect.Effect<void, VmAgentMessagesError>;
  /** Recent one-to-one conversations and matching macOS Contacts, for picking people. */
  readonly conversations: (
    query?: string,
    refreshContacts?: boolean,
  ) => Effect.Effect<MessagesConversationsResult, VmAgentMessagesError>;
  /** Texts the note-to-self chat from an agent, so the user sees the loop work. */
  readonly sendTest: (
    vmAgentId: VmAgentId,
  ) => Effect.Effect<MessagesOverview, VmAgentNotFoundError | VmAgentMessagesError>;
  /** Authorizes an agent (or not) and sets the people it hears and texts. */
  readonly setAgent: (
    input: VmAgentMessagesSetInput,
  ) => Effect.Effect<MessagesOverview, VmAgentNotFoundError | VmAgentMessagesError>;
  readonly setRemoteAgent: (
    input: MessagesRemoteAgentSetInput,
  ) => Effect.Effect<MessagesOverview, VmAgentMessagesError>;
  /**
   * Texts `target` for the agent: "self" (the note-to-self chat), a chat id
   * the agent was given, or an authorized contact's handle. Anyone else is
   * refused.
   */
  readonly sendText: (input: {
    readonly vmAgentId: VmAgentId;
    readonly agentName: string;
    readonly target: string;
    /** May be empty when there are attachments. */
    readonly text: string;
    /**
     * Absolute paths of images or videos, each sent as its own bubble after
     * the text, from the agent's working folder or the temp folder.
     */
    readonly attachments?: ReadonlyArray<string>;
  }) => Effect.Effect<SentText, VmAgentMessagesError>;
  /**
   * Searches every chat the agent may read (the note-to-self chat and its
   * people, on every service), or one person's, across all of history or a
   * date range, returning each match with the texts around it.
   */
  readonly searchTexts: (input: {
    readonly vmAgentId: VmAgentId;
    readonly agentName: string;
    readonly query: string;
    readonly person: string | null;
    readonly since: string | null;
    readonly until: string | null;
    readonly limit: number;
    readonly context: number;
  }) => Effect.Effect<AgentTextSearchResult, VmAgentMessagesError>;
  /** The latest texts of one chat the agent is authorized for, oldest first. */
  readonly readTexts: (input: {
    readonly vmAgentId: VmAgentId;
    readonly agentName: string;
    readonly target: string;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<AgentTextLine>, VmAgentMessagesError>;
}

export class AgentMessages extends Context.Service<AgentMessages, AgentMessagesShape>()(
  "t3/messages/AgentMessages",
) {}

const ContactsJson = Schema.fromJsonString(Schema.Array(VmAgentMessagesContact));
const decodeContacts = Schema.decodeUnknownOption(ContactsJson);
const encodeContacts = Schema.encodeSync(ContactsJson);

const CURSOR_KEY = "cursor";
const CONNECTED_KEY = "connected";
const RULES_KEY = "rules";
const INBOX_KEY = "inbox";
const CONTACTS_APPROVAL_MODE_KEY = "contacts-approval-mode";
const BRIDGE_UPDATED_KEY = "bridge-updated-at";

const parseContactsApprovalMode = (raw: string | null): ContactsChangeApprovalMode =>
  raw === "always-ask" || raw === "disabled" || raw === "full-access-auto"
    ? raw
    : "full-access-auto";
/** On first start there is no history to catch up on; later starts catch up this far at most. */
const MAX_CATCH_UP_ROWS = 2_000;
const READ_BATCH = 200;
const OWN_ADDRESSES_TTL_MS = 10 * 60_000;
const WAKE_DEBOUNCE = Duration.millis(40);
const MAX_READ_LIMIT = 40;
/** One search reads at most this many texts; narrower dates reach further back. */
const SEARCH_SCAN_LIMIT = 25_000;
const MAX_SEARCH_EXCERPTS = 30;
const MAX_SEARCH_CONTEXT = 15;
const ACTIVITY_LIMIT = 20;
const ACTIVITY_PREVIEW = 140;
const MAX_CONVERSATIONS = 60;
const TEST_TEXT = "Messages is connected. Text me here any time.";

const SELF_TARGETS = new Set(["self", "me", "note-to-self", "user"]);

const fail = (detail: string) => new VmAgentMessagesError({ detail });

/** Trims, drops blanks, and keeps the first handle for each person/unified contact. */
const cleanContacts = (
  contacts: ReadonlyArray<VmAgentMessagesContact>,
  aliases?: ContactHandleAliases,
  ownAddresses?: ReadonlySet<string>,
): ReadonlyArray<VmAgentMessagesContact> => {
  const seen = new Set<string>();
  const cleaned: Array<VmAgentMessagesContact> = [];
  for (const contact of contacts) {
    const handle = contact.handle.trim();
    if (handle.length === 0) continue;
    const keys = contactHandleKeys(handle, aliases, ownAddresses);
    if ([...keys].some((key) => seen.has(key))) continue;
    for (const key of keys) seen.add(key);
    const name = contact.name?.trim() ?? "";
    const instructions = contact.instructions?.trim() ?? "";
    cleaned.push({
      handle,
      name: name.length > 0 ? name : null,
      mode: contact.mode,
      ...(contact.allowGroupChats === true ? { allowGroupChats: true } : {}),
      instructions: instructions.length > 0 ? instructions : null,
    });
  }
  return cleaned;
};

export const makeAgentMessages = (
  host: MessagesHost,
  files: AgentMessagesFiles,
  remoteTransport?: RemoteMessagesTransport,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const agents = yield* VmAgentStore;
    const projection = yield* ProjectionSnapshotQuery;
    const engine = yield* OrchestrationEngineService;
    const agentContacts = yield* Effect.serviceOption(AgentContacts);
    const remoteHistory = yield* RemoteMessagesHistory;

    const settingsById = new Map<VmAgentId, VmAgentMessagesSettings>();
    const settingsWrites = yield* Semaphore.make(1);
    const remoteOutbox = makeRemoteMessagesStore(sql);
    let localNoteHandles = new Set<string>();
    const updateLocalHandles = (list: ReadonlyArray<{ vmAgentId: VmAgentId; handle: string }>) => {
      localNoteHandles = new Set(
        list
          .filter(({ vmAgentId }) => {
            const settings = settingsById.get(vmAgentId);
            return settings?.enabled === true && settings.noteToSelf;
          })
          .map(({ handle }) => handle.toLowerCase()),
      );
    };
    const remote =
      host.supported && remoteTransport !== undefined
        ? yield* makeRemoteMessagesBridge(remoteTransport, () => localNoteHandles)
        : null;
    /**
     * Whether Spark has taken over the note-to-self chat (a paired iPhone is
     * receiving its notifications). Read at most every 10 seconds: the pump
     * asks on every new text.
     */
    let sparkHoldsCache: { readonly at: number; readonly holds: boolean } | null = null;
    const sparkHoldsNoteToSelf = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (sparkHoldsCache !== null && now - sparkHoldsCache.at < 10_000) {
        return sparkHoldsCache.holds;
      }
      const holds = yield* sparkTakesOverNoteToSelf(sql).pipe(Effect.orElseSucceed(() => false));
      sparkHoldsCache = { at: now, holds };
      return holds;
    });
    const recent = new RecentTexts();
    const inbound = new RateLimiter(INBOUND_LIMIT.count, INBOUND_LIMIT.windowMs);
    const batcher = new TextBatcher();
    /** When each chat was last reported as held back, so a flood is told once a window. */
    const heldReportedAt = new Map<string, number>();
    const outbound = new RateLimiter(OUTBOUND_LIMIT.count, OUTBOUND_LIMIT.windowMs);
    const status: {
      read: VmAgentMessagesAccess;
      send: VmAgentMessagesAccess;
      detail: string | null;
    } = { read: "unknown", send: "unknown", detail: null };
    let cursor: number | null = null;
    let stopWatching: (() => void) | null = null;
    /** Newest first: what the settings' live view shows. */
    const activity: Array<MessagesActivity> = [];
    const recordActivity = (entry: Omit<MessagesActivity, "at" | "preview"> & { text: string }) =>
      DateTime.now.pipe(
        Effect.map((now) => {
          const words = entry.text.replace(/\s+/g, " ").trim();
          activity.unshift({
            at: DateTime.formatIso(now),
            kind: entry.kind,
            vmAgentId: entry.vmAgentId,
            who: entry.who,
            preview:
              words.length > ACTIVITY_PREVIEW ? `${words.slice(0, ACTIVITY_PREVIEW - 1)}…` : words,
          });
          activity.length = Math.min(activity.length, ACTIVITY_LIMIT);
        }),
      );
    let namesCache: {
      readonly at: number;
      readonly revision: number;
      readonly directory: Awaited<ReturnType<MessagesHost["contacts"]>>;
      readonly names: ReadonlyMap<string, string>;
      readonly handleAliases: ContactHandleAliases;
      readonly contactKeyByHandle: ReadonlyMap<string, string>;
      readonly rawHandlesByKey: ReadonlyMap<string, ReadonlyArray<string>>;
    } | null = null;
    // Settings polls for changes; inbound routing can use the same snapshot.
    const contactDirectory = Effect.fn("AgentMessages.contactDirectory")(function* (
      refresh = false,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const rev = Option.isSome(agentContacts) ? yield* agentContacts.value.revision : 0;
      if (
        refresh ||
        namesCache === null ||
        namesCache.revision !== rev ||
        now - namesCache.at >= 10_000
      ) {
        const rawDirectory = host.supported ? host.contacts() : [];
        const directory =
          rawDirectory instanceof Promise
            ? yield* Effect.promise(() => rawDirectory)
            : rawDirectory;
        const names = new Map(directory.map(({ handle, name }) => [normalizeHandle(handle), name]));
        const handleAliases = buildContactHandleAliases(directory);
        const contactKeyByHandle = new Map<string, string>();
        const groupedRaw = new Map<string, Array<string>>();
        for (const entry of directory) {
          if (!entry.contactKey) continue;
          const key = normalizeHandle(entry.handle);
          if (key.length === 0) continue;
          contactKeyByHandle.set(key, entry.contactKey);
          const list = groupedRaw.get(entry.contactKey) ?? [];
          list.push(entry.handle);
          groupedRaw.set(entry.contactKey, list);
        }
        const rawHandlesByKey = new Map<string, ReadonlyArray<string>>();
        for (const [handleKey, contactKey] of contactKeyByHandle) {
          const list = groupedRaw.get(contactKey);
          if (list !== undefined && list.length > 1) rawHandlesByKey.set(handleKey, list);
        }
        namesCache = {
          at: now,
          revision: rev,
          directory,
          names,
          handleAliases,
          contactKeyByHandle,
          rawHandlesByKey,
        };
      }
      return namesCache;
    });
    const contactNames = contactDirectory().pipe(Effect.map(({ names }) => names));
    const contactHandleAliases = contactDirectory().pipe(
      Effect.map(({ handleAliases }) => handleAliases),
    );
    let ownAddressesCache: { readonly at: number; readonly addresses: ReadonlySet<string> } | null =
      null;

    const rows = yield* sql<{
      readonly vmAgentId: string;
      readonly enabled: number;
      readonly noteToSelf: number;
      readonly contactsJson: string;
      readonly updatedAt: string;
    }>`
      SELECT vm_agent_id AS "vmAgentId", enabled, note_to_self AS "noteToSelf",
        contacts_json AS "contactsJson", updated_at AS "updatedAt"
      FROM vm_agent_messages
    `.pipe(Effect.orElseSucceed(() => []));
    for (const row of rows) {
      const vmAgentId = row.vmAgentId as VmAgentId;
      settingsById.set(vmAgentId, {
        vmAgentId,
        enabled: row.enabled === 1,
        noteToSelf: row.noteToSelf === 1,
        contacts: Option.getOrElse(decodeContacts(row.contactsJson), () => []),
        updatedAt: row.updatedAt,
      });
    }

    const stateRows = yield* sql<{ readonly key: string; readonly value: string }>`
      SELECT key, value FROM vm_agent_messages_state
    `.pipe(Effect.orElseSucceed(() => []));
    const stateValue = (key: string) => stateRows.find((row) => row.key === key)?.value ?? null;
    let bridge: MessagesBridgeSettings = {
      connected: stateValue(CONNECTED_KEY) === "1",
      rules: stateValue(RULES_KEY) ?? "",
      inboxAddress: stateValue(INBOX_KEY) || null,
      contactsApprovalMode: parseContactsApprovalMode(stateValue(CONTACTS_APPROVAL_MODE_KEY)),
      updatedAt: stateValue(BRIDGE_UPDATED_KEY),
    };
    const saveState = (key: string, value: string) =>
      sql`
        INSERT INTO vm_agent_messages_state (key, value) VALUES (${key}, ${value})
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `;
    const saveBridge = (next: MessagesBridgeSettings) =>
      Effect.all([
        saveState(CONNECTED_KEY, next.connected ? "1" : "0"),
        saveState(RULES_KEY, next.rules),
        saveState(INBOX_KEY, next.inboxAddress ?? ""),
        saveState(CONTACTS_APPROVAL_MODE_KEY, next.contactsApprovalMode ?? "full-access-auto"),
        saveState(BRIDGE_UPDATED_KEY, next.updatedAt ?? ""),
      ]).pipe(
        Effect.mapError(() => fail("Couldn't save the Messages settings.")),
        Effect.tap(() =>
          Effect.sync(() => {
            bridge = next;
          }),
        ),
      );

    const hostStatus = (contactsAccess: VmAgentMessagesAccess): VmAgentMessagesHostStatus => ({
      supported: host.supported,
      read: status.read,
      send: status.send,
      contacts: contactsAccess,
      detail: status.detail,
      listening: stopWatching !== null,
    });

    const noteReadFailure = (error: unknown) => {
      const read = error instanceof MessagesReadError ? error.access : "unknown";
      const detail = error instanceof Error ? error.message : String(error);
      const changed = status.read !== read || status.detail !== detail;
      status.read = read;
      status.detail = detail;
      return changed
        ? Effect.logWarning("agent-messages.read-failed", { access: read, detail })
        : Effect.void;
    };

    const readHost = <A>(read: () => A) =>
      Effect.try({
        try: read,
        catch: (error) =>
          error instanceof MessagesReadError
            ? error
            : new MessagesReadError(
                "unknown",
                error instanceof Error ? error.message : String(error),
              ),
      }).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (status.read !== "granted") {
              status.read = "granted";
              if (status.send !== "denied") status.detail = null;
            }
          }),
        ),
        Effect.tapError(noteReadFailure),
      );

    const ownAddresses = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (ownAddressesCache !== null && now - ownAddressesCache.at < OWN_ADDRESSES_TTL_MS) {
        return ownAddressesCache.addresses;
      }
      const addresses = yield* readHost(() => host.ownAddresses()).pipe(
        Effect.map((list) => new Set(list.map(normalizeHandle))),
        Effect.orElseSucceed(() => ownAddressesCache?.addresses ?? new Set<string>()),
      );
      ownAddressesCache = { at: now, addresses };
      return addresses;
    });

    const saveCursor = (value: number) =>
      saveState(CURSOR_KEY, String(value)).pipe(Effect.ignoreCause({ log: true }));

    const startCursor = Effect.gen(function* () {
      const latest = yield* readHost(() => host.latestRowId());
      const saved = yield* sql<{ readonly value: string }>`
        SELECT value FROM vm_agent_messages_state WHERE key = ${CURSOR_KEY}
      `.pipe(Effect.orElseSucceed(() => []));
      const savedValue = Number(saved[0]?.value);
      // A saved place catches up on texts that came while Solla was closed
      // (the age limit drops old ones); without one, start from now.
      const start =
        Number.isFinite(savedValue) && savedValue <= latest
          ? Math.max(savedValue, latest - MAX_CATCH_UP_ROWS)
          : latest;
      if (start !== savedValue) yield* saveCursor(start);
      return start;
    });

    const deliver = Effect.fn("AgentMessages.deliver")(function* (batch: TextBatch) {
      const [first] = batch.texts;
      if (first === undefined) return;
      let route = first.route;
      const agent = yield* agents.getById(route.vmAgentId);
      if (Option.isNone(agent) || agent.value.threadId === null) return;
      if (agent.value.status !== "running") {
        yield* Effect.logInfo("agent-messages.agent-stopped", { vmAgentId: route.vmAgentId });
        return;
      }
      // The agent's own signed note-to-self replies coming back: dropped even
      // when the in-memory echo record is gone (a restart).
      const signature = agentSignature(agent.value.name);
      const texts = batch.texts.filter(
        (text) => !(text.route.from.kind === "self" && text.route.text.startsWith(signature)),
      );
      if (texts.length === 0) return;
      route = texts[0]!.route;
      const threadId = agent.value.threadId;
      const shell = yield* projection.getThreadShellById(threadId);
      if (Option.isNone(shell)) return;
      const names = yield* contactNames;
      const named = texts.map((text) => {
        const entryFrom = text.route.from;
        if (entryFrom.kind === "contact" && entryFrom.name === null) {
          const resolved = names.get(normalizeHandle(entryFrom.handle));
          if (resolved !== undefined) {
            return { ...text, route: { ...text.route, from: { ...entryFrom, name: resolved } } };
          }
        }
        return text;
      });
      const firstFrom = named[0]!.route.from;
      const now = DateTime.formatIso(yield* DateTime.now);
      const guid = texts[0]!.guid;
      const isExternalSender =
        firstFrom.kind === "contact" || (firstFrom.kind === "group" && !firstFrom.senderIsUser);
      const externalLabel =
        firstFrom.kind === "contact"
          ? `${firstFrom.name ?? firstFrom.handle} · Messages`
          : firstFrom.kind === "group"
            ? `${formatGroupChatLabel(firstFrom.chatName, firstFrom.participants)} · Messages`
            : "";
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`agent-messages:${guid}`),
        threadId,
        message: {
          messageId: MessageId.make(`agent-messages:${guid}`),
          role: "user",
          text: inboundBatchPrompt({ texts: named, overflow: batch.overflow }, bridge.rules),
          // The user's own note-to-self text (or explicit user invocation in a
          // group chat) is the user speaking. Another person's text is marked as
          // from another sender so it never approves a waiting plan and tasks it
          // adds wait for the user.
          ...(isExternalSender
            ? {
                senderThreadId: threadId,
                senderThreadTitle: externalLabel,
              }
            : {}),
          attachments: [],
        },
        runtimeMode: shell.value.runtimeMode,
        interactionMode: shell.value.interactionMode,
        createdAt: now,
      });
      const activityWho = (entryFrom: typeof firstFrom) => {
        if (entryFrom.kind === "self") return "you";
        if (entryFrom.kind === "contact") return entryFrom.name ?? entryFrom.handle;
        const groupLabel = formatGroupChatLabel(entryFrom.chatName, entryFrom.participants);
        const speaker = entryFrom.senderIsUser
          ? "you"
          : (entryFrom.senderName ?? entryFrom.senderHandle ?? "someone");
        return `${speaker} in ${groupLabel}`;
      };
      for (const text of named) {
        yield* recordActivity({
          kind: "heard",
          vmAgentId: route.vmAgentId,
          who: activityWho(text.route.from),
          text: text.route.text.length > 0 ? text.route.text : "(attachment)",
        });
      }
      if (batch.overflow > 0) {
        yield* recordActivity({
          kind: "held",
          vmAgentId: route.vmAgentId,
          who: activityWho(firstFrom),
          text: `${batch.overflow} more ${batch.overflow === 1 ? "text" : "texts"} in the same burst, not passed on`,
        });
      }
      yield* Effect.logInfo("agent-messages.delivered", {
        vmAgentId: route.vmAgentId,
        from: firstFrom.kind,
        texts: named.length,
        overflow: batch.overflow,
      });
    });

    /** Texts held back by the limit: told once a window per chat, never silently. */
    const reportHeld = Effect.fn("AgentMessages.reportHeld")(function* (
      route: TextBatch["texts"][number]["route"],
      nowMs: number,
    ) {
      const last = heldReportedAt.get(route.chatGuid);
      if (last !== undefined && nowMs - last < INBOUND_LIMIT.windowMs) return;
      heldReportedAt.set(route.chatGuid, nowMs);
      yield* recordActivity({
        kind: "held",
        vmAgentId: route.vmAgentId,
        who:
          route.from.kind === "self"
            ? "you"
            : route.from.kind === "group"
              ? formatGroupChatLabel(route.from.chatName, route.from.participants)
              : (route.from.name ?? route.from.handle),
        text: `Too many texts from this chat; the rest of the next ${Math.round(INBOUND_LIMIT.windowMs / 60_000)} minutes are not passed on`,
      });
    });

    /** Hands every batch that is ready to its agent. */
    const flushDue = Effect.gen(function* () {
      for (const batch of batcher.takeDue(yield* Clock.currentTimeMillis)) {
        yield* deliver(batch).pipe(Effect.ignoreCause({ log: true }));
      }
    });

    /** Reads every row past the cursor and hands new texts to their agents. */
    const pump = Effect.gen(function* () {
      if (stopWatching === null || cursor === null) return;
      // While Spark holds the note-to-self chat, texts there reach no agent.
      const sparkHolds = yield* sparkHoldsNoteToSelf;
      const settings = [...settingsById.values()].map((entry) =>
        sparkHolds ? { ...entry, noteToSelf: false } : entry,
      );
      // In creation order: a text without an agent's name goes to the first.
      const addressees = yield* agents.list().pipe(
        Effect.map((list) =>
          list.map((agent) => ({
            vmAgentId: agent.vmAgentId,
            name: agent.name,
            handle: agent.handle,
          })),
        ),
        Effect.orElseSucceed(() => []),
      );
      updateLocalHandles(addressees);
      for (let batch = 0; batch < 20; batch += 1) {
        const from: number = cursor;
        const found = yield* readHost(() => host.readSince(from, READ_BATCH));
        if (found.length === 0) return;
        const addresses = yield* ownAddresses;
        const { names, handleAliases } = yield* contactDirectory();
        let next = from;
        for (const row of found) {
          const now = yield* Clock.currentTimeMillis;
          // A row is written before the link to its chat; wait briefly for it.
          if (row.chatGuid === null && now - row.sentAtMs < CHATLESS_ROW_GRACE_MS) {
            break;
          }
          next = row.rowId;
          const remoteText = remote?.find(rowText(row));
          if (remoteText && remote !== null) {
            // Only the user's note-to-self chat can address an agent by its handle.
            const verified = routeInboundRow(row, {
              settings: [
                {
                  vmAgentId: remoteText.route.agent.vmAgentId,
                  enabled: true,
                  noteToSelf: true,
                  contacts: [],
                  updatedAt: null,
                },
              ],
              ownAddresses: addresses,
              nowMs: now,
            });
            if (
              verified.kind === "deliver" &&
              verified.from.kind === "self" &&
              verified.from.channel === "note-to-self"
            ) {
              if (
                recent.markDelivered({ ...verified, guid: row.guid }, now) &&
                inbound.take(verified.chatGuid, now)
              ) {
                yield* remote.enqueue(
                  remoteText.route,
                  row.guid,
                  remoteText.body ||
                    (row.attachments.length > 0
                      ? ""
                      : "The user addressed you without adding any text."),
                  null,
                  row.attachments,
                );
              }
              continue;
            }
          }
          const context = {
            ownAddresses: addresses,
            nowMs: now,
            inboxAddress: bridge.inboxAddress ?? null,
            addressees,
            contactNames: names,
            contactHandleAliases: handleAliases,
          };
          const route = routeInboundRow(row, { ...context, settings });
          if (route.kind !== "deliver") {
            const match = remote?.findContact(row, context);
            if (
              remote !== null &&
              match !== undefined &&
              match !== null &&
              recent.markDelivered({ ...match.delivered, guid: row.guid }, now) &&
              inbound.take(match.delivered.chatGuid, now)
            ) {
              yield* remote.enqueue(
                match.route,
                row.guid,
                match.delivered.text,
                match.entry.id,
                row.attachments,
              );
            }
            continue;
          }
          if (
            (route.from.kind === "self" ||
              (route.from.kind === "group" && route.from.senderIsUser)) &&
            recent.isEcho(route.chatGuid, route.text, now)
          ) {
            continue;
          }
          // A file an agent sent coming back: it has no signature to tell.
          if (
            route.from.kind === "self" &&
            route.text.length === 0 &&
            recent.areSentFiles(route.attachments, now)
          ) {
            continue;
          }
          if (
            !recent.markDelivered(
              {
                chatGuid: route.chatGuid,
                text: route.text,
                sentAtMs: route.sentAtMs,
                guid: row.guid,
                attachments: route.attachments,
              },
              now,
            )
          ) {
            continue;
          }
          if (!inbound.take(route.chatGuid, now)) {
            yield* Effect.logWarning("agent-messages.inbound-rate-limited", {
              vmAgentId: route.vmAgentId,
            });
            yield* reportHeld(route, now);
            continue;
          }
          // Batches are timed on the effect clock, which the wait below sleeps on.
          batcher.add({ route, guid: row.guid }, yield* Clock.currentTimeMillis);
        }
        if (next === from) return;
        cursor = next;
        yield* saveCursor(next);
        if (found.length < READ_BATCH) return;
      }
    }).pipe(Effect.ignoreCause({ log: false }));

    const wake = yield* Queue.dropping<void>(1);
    /**
     * Waits for a new row, or for the next waiting batch of texts to come
     * due, whichever is first; reads on a row, then passes on what is due.
     */
    const nextWork = Effect.gen(function* () {
      const dueInMs = batcher.nextDueInMs(yield* Clock.currentTimeMillis);
      const woke =
        dueInMs === null
          ? yield* Queue.take(wake).pipe(Effect.as(true))
          : yield* Queue.take(wake).pipe(
              Effect.timeoutOption(Duration.millis(dueInMs)),
              Effect.map(Option.isSome),
            );
      if (woke) {
        yield* Effect.sleep(WAKE_DEBOUNCE);
        yield* pump;
      }
      yield* flushDue;
    });
    yield* nextWork.pipe(Effect.forever, Effect.forkScoped({ startImmediately: true }));

    /** Listens while any agent has Messages on, on a Mac; stops otherwise. */
    const refreshListening = Effect.gen(function* () {
      const wanted =
        host.supported &&
        bridge.connected &&
        ((remote?.size() ?? 0) > 0 ||
          [...settingsById.values()].some((settings) => settings.enabled));
      if (!wanted) {
        if (stopWatching !== null) {
          stopWatching();
          stopWatching = null;
          yield* Effect.logInfo("agent-messages.stopped-listening");
        }
        return;
      }
      if (stopWatching !== null) return;
      const start = yield* startCursor.pipe(Effect.option);
      if (Option.isNone(start)) return;
      cursor = start.value;
      stopWatching = host.watch(() => {
        Queue.offerUnsafe(wake, undefined);
      });
      yield* Effect.logInfo("agent-messages.listening");
      Queue.offerUnsafe(wake, undefined);
    });

    yield* refreshListening;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        stopWatching?.();
        stopWatching = null;
      }),
    );

    const requireAgent = (vmAgentId: VmAgentId) =>
      agents.getById(vmAgentId).pipe(
        Effect.mapError(() => fail("Couldn't load the agent.")),
        Effect.flatMap((agent) =>
          Option.isSome(agent)
            ? Effect.succeed(agent.value)
            : Effect.fail(new VmAgentNotFoundError({ vmAgentId })),
        ),
      );

    /** Settings of agents that still exist; a deleted agent's are kept but never shown or used. */
    const liveAgentSettings = agents.list().pipe(
      Effect.map((list) => {
        updateLocalHandles(list);
        const ids = new Set(list.map((agent) => agent.vmAgentId));
        return [...settingsById.values()].filter((settings) => ids.has(settings.vmAgentId));
      }),
      Effect.orElseSucceed(() => [...settingsById.values()]),
    );

    const overview: AgentMessagesShape["overview"] = Effect.gen(function* () {
      // Reading once tells the user now, not on the first text, whether Full
      // Disk Access is missing; access granted since the last try starts the
      // listening that failed.
      if (host.supported && status.read !== "granted") {
        yield* readHost(() => host.latestRowId()).pipe(Effect.ignore);
      }
      yield* refreshListening;
      // Read without prompting, so the setup knows before anyone asks macOS.
      if (host.supported && status.send === "unknown") {
        const known = host.sendAccess();
        if (known !== "unknown") status.send = known;
      }
      const hasNoteToSelfChat = host.supported
        ? yield* Effect.gen(function* () {
            const chats = yield* readHost(() => host.oneToOneChats());
            const addresses = yield* ownAddresses;
            return chats.some((chat) =>
              isNoteToSelfChat({ style: chat.style, identifier: chat.identifier }, addresses),
            );
          }).pipe(Effect.orElseSucceed(() => false))
        : false;
      const contactsAccess: VmAgentMessagesAccess = Option.isSome(agentContacts)
        ? yield* agentContacts.value.contactsAccess
        : "unknown";
      const liveSettings = yield* liveAgentSettings;
      const needsDirectory =
        liveSettings.some((settings) => settings.contacts.length > 0) || (remote?.size() ?? 0) > 0;
      const dir = needsDirectory ? yield* contactDirectory() : null;
      const names = dir?.names ?? new Map<string, string>();
      const addresses = needsDirectory && host.supported ? yield* ownAddresses : new Set<string>();
      const rawHandlesByKey = new Map<string, ReadonlyArray<string>>();
      if (dir !== null) {
        for (const [key, list] of dir.rawHandlesByKey) {
          const filtered = list.filter((entry) => !addresses.has(normalizeHandle(entry)));
          if (filtered.length > 1) rawHandlesByKey.set(key, filtered);
        }
      }
      return {
        host: hostStatus(contactsAccess),
        bridge,
        ...(remote === null ? {} : { remoteAgents: yield* remote.list(names, rawHandlesByKey) }),
        agents: liveSettings.map((settings) => ({
          ...settings,
          contacts: settings.contacts.map((contact) => {
            const key = normalizeHandle(contact.handle);
            const resolvedName = names.get(key);
            const resolvedHandles = rawHandlesByKey.get(key);
            return {
              ...contact,
              ...(contact.name === null && resolvedName !== undefined ? { resolvedName } : {}),
              ...(resolvedHandles !== undefined && resolvedHandles.length > 1
                ? { resolvedHandles: [...resolvedHandles] }
                : {}),
            };
          }),
        })),
        activity: [...activity],
        hasNoteToSelfChat,
        noteToSelfHeldBySpark: yield* sparkHoldsNoteToSelf,
      } satisfies MessagesOverview;
    });

    const connect: AgentMessagesShape["connect"] = (connected) =>
      Effect.gen(function* () {
        if (connected && !host.supported) {
          return yield* fail("Messages is only available when Solla runs on a Mac.");
        }
        yield* saveBridge({
          ...bridge,
          connected,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        });
        if (!connected) {
          yield* refreshListening;
          return yield* overview;
        }
        yield* readHost(() => host.latestRowId()).pipe(Effect.ignore);
        const send = yield* Effect.promise(() => host.probeSend());
        status.send = send;
        if (send === "denied") {
          status.detail =
            "Solla Code isn't allowed to control Messages. Turn on Messages for Solla Code in System Settings › Privacy & Security › Automation.";
        } else if (send === "unknown") {
          status.detail =
            "Messages didn't answer. If macOS is asking whether Solla Code may control Messages, choose Allow.";
        } else if (status.read === "granted") {
          status.detail = null;
        }
        return yield* overview;
      });

    const openPrivacySettings: AgentMessagesShape["openPrivacySettings"] = (pane) =>
      host.supported
        ? Effect.tryPromise({
            try: () => host.openPrivacySettings(pane),
            catch: () => fail("Couldn't open System Settings on the Mac."),
          })
        : Effect.fail(fail("Messages is only available when Solla runs on a Mac."));

    const setInbox: AgentMessagesShape["setInbox"] = (address) =>
      Effect.gen(function* () {
        const trimmed = address?.trim() ?? "";
        if (trimmed.length > 0) {
          if (!/^(\+?[\d\s().-]{7,}|[^\s@]+@[^\s@]+\.[^\s@]+)$/.test(trimmed)) {
            return yield* fail("Enter the email or phone number you text to reach your agents.");
          }
          if ((yield* ownAddresses).has(normalizeHandle(trimmed))) {
            return yield* fail(
              "That's one of your own addresses, which is your note-to-self chat. Use an address from another Apple Account.",
            );
          }
          const taken = [...settingsById.values()].find((settings) =>
            settings.contacts.some(
              (contact) => normalizeHandle(contact.handle) === normalizeHandle(trimmed),
            ),
          );
          if (taken !== undefined) {
            return yield* fail(
              "That address is one of your agents' people. Remove it there first.",
            );
          }
        }
        yield* saveBridge({
          ...bridge,
          inboxAddress: trimmed.length > 0 ? trimmed : null,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        });
        return yield* overview;
      });

    const setRules: AgentMessagesShape["setRules"] = (rules) =>
      DateTime.now.pipe(
        Effect.flatMap((now) =>
          saveBridge({ ...bridge, rules: rules.trim(), updatedAt: DateTime.formatIso(now) }),
        ),
        Effect.andThen(overview),
      );

    const setContactsApprovalMode: AgentMessagesShape["setContactsApprovalMode"] = (mode) =>
      DateTime.now.pipe(
        Effect.flatMap((now) =>
          saveBridge({ ...bridge, contactsApprovalMode: mode, updatedAt: DateTime.formatIso(now) }),
        ),
        Effect.andThen(overview),
      );

    const contactsApprovalMode: AgentMessagesShape["contactsApprovalMode"] = Effect.sync(
      () => bridge.contactsApprovalMode ?? "full-access-auto",
    );

    const invalidateContactNamesCache: AgentMessagesShape["invalidateContactNamesCache"] =
      Effect.sync(() => {
        namesCache = null;
      });

    const setAgent: AgentMessagesShape["setAgent"] = (input) =>
      settingsWrites.withPermits(1)(
        Effect.gen(function* () {
          const vmAgentId = input.vmAgentId as VmAgentId;
          const agent = yield* requireAgent(vmAgentId);
          const previous = settingsById.get(vmAgentId) ?? null;
          const aliases = host.supported ? yield* contactHandleAliases : undefined;
          const addresses = host.supported ? yield* ownAddresses : undefined;
          const contacts = cleanContacts(input.contacts, aliases, addresses);
          if (input.enabled) {
            for (const contact of contacts) {
              const name = remote?.owner(contact.handle, undefined, aliases, addresses);
              if (name !== undefined)
                return yield* fail(
                  `This person already texts ${name}. One person can text one agent.`,
                );
            }
            for (const other of settingsById.values()) {
              if (other.vmAgentId === vmAgentId || !other.enabled) continue;
              const otherAgent = yield* agents.getById(other.vmAgentId).pipe(Effect.option);
              if (Option.isNone(otherAgent) || Option.isNone(otherAgent.value)) continue;
              const taken = contacts.find((contact) => {
                const contactKeys = contactHandleKeys(contact.handle, aliases, addresses);
                return other.contacts.some((theirs) =>
                  [...contactHandleKeys(theirs.handle, aliases, addresses)].some((key) =>
                    contactKeys.has(key),
                  ),
                );
              });
              if (taken !== undefined) {
                return yield* fail(
                  `${taken.name ?? taken.handle} already texts ${otherAgent.value.value.name}. One person can text one agent.`,
                );
              }
            }
          }
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          const next: VmAgentMessagesSettings = {
            vmAgentId,
            enabled: input.enabled,
            noteToSelf: input.noteToSelf,
            contacts,
            updatedAt,
          };
          yield* sql`
          INSERT INTO vm_agent_messages (vm_agent_id, enabled, note_to_self, contacts_json, updated_at)
          VALUES (${vmAgentId}, ${next.enabled ? 1 : 0}, ${next.noteToSelf ? 1 : 0},
            ${encodeContacts(contacts)}, ${updatedAt})
          ON CONFLICT(vm_agent_id) DO UPDATE SET
            enabled = excluded.enabled,
            note_to_self = excluded.note_to_self,
            contacts_json = excluded.contacts_json,
            updated_at = excluded.updated_at
        `.pipe(Effect.mapError(() => fail("Couldn't save the Messages settings.")));
          settingsById.set(vmAgentId, next);
          if (agent.threadId !== null) {
            recordMessagesPermissionChange(agent.threadId, previous, next);
          }
          return yield* overview;
        }),
      );

    const enabledSettings = (vmAgentId: VmAgentId) => {
      const settings = settingsById.get(vmAgentId);
      if (!bridge.connected) {
        return Effect.fail(
          fail("Messages isn't connected. The user connects it in Settings › Messages (Mac)."),
        );
      }
      return settings !== undefined && settings.enabled
        ? Effect.succeed(settings)
        : Effect.fail(
            fail(
              "This agent isn't authorized for Messages. The user authorizes it in Settings › Messages (Mac).",
            ),
          );
    };

    const newestChat = (chats: ReadonlyArray<MessagesChat>, prefer?: string | null) =>
      chats.toSorted(
        (left, right) =>
          Number(right.service === prefer) - Number(left.service === prefer) ||
          right.lastDate - left.lastDate,
      )[0];

    const selfDestination = (
      chats: ReadonlyArray<MessagesChat>,
      addresses: ReadonlySet<string>,
      target?: string,
    ) => {
      // Sending to the Apple Account email produces one incoming notification
      // on the phone. The phone number can show the Mac's sent copy as well.
      const selfChats = chats.filter(
        (chat) => chat.service === "iMessage" && isNoteToSelfChat(chat, addresses),
      );
      const ownEmailChat = newestChat(selfChats.filter((chat) => chat.identifier?.includes("@")));
      if (ownEmailChat !== undefined) {
        return { chatGuid: ownEmailChat.guid, handle: ownEmailChat.identifier };
      }
      const ownEmail = [...addresses].find((address) => address.includes("@"));
      if (ownEmail !== undefined) return { chatGuid: null, handle: ownEmail };
      const chat = selfChats.find((entry) => entry.guid === target) ?? newestChat(selfChats);
      return chat === undefined ? null : { chatGuid: chat.guid, handle: null };
    };

    /**
     * Resolves a target to the chat (and, for a contact, the handle) the
     * agent may text, refusing anyone the user has not authorized.
     */
    const resolveTarget = (settings: VmAgentMessagesSettings, rawTarget: string) =>
      Effect.gen(function* () {
        const target = rawTarget.trim();
        if (target.length === 0) return yield* fail("Say who to text: textChatId.");
        if (!host.supported) return yield* fail("Messages is only available on a Mac.");
        const chats = yield* readHost(() => host.oneToOneChats()).pipe(
          Effect.mapError((error) => fail(error instanceof Error ? error.message : String(error))),
        );
        const groups = yield* readHost(() => host.groupChats?.() ?? []).pipe(
          Effect.mapError((error) => fail(error instanceof Error ? error.message : String(error))),
        );
        const addresses = yield* ownAddresses;
        const { names, handleAliases } = yield* contactDirectory();
        const isSelf = (chat: MessagesChat) =>
          isNoteToSelfChat({ style: chat.style, identifier: chat.identifier }, addresses);
        if (
          SELF_TARGETS.has(target.toLowerCase()) ||
          chats.some((c) => c.guid === target && isSelf(c))
        ) {
          if (!settings.noteToSelf) {
            return yield* fail(
              "Texting the user's note-to-self chat is off for this agent. The user turns it on in Settings › Messages (Mac).",
            );
          }
          if (yield* sparkHoldsNoteToSelf) {
            return yield* fail(
              "The user reads you in Spark, their iPhone app, so the note-to-self chat is off. Answer in your chat instead: Spark notifies their phone when you reply. Use notify_user for something that can't wait.",
            );
          }
          const destination = selfDestination(chats, addresses, target);
          if (destination === null) {
            return yield* fail(
              "There's no note-to-self chat on this Mac yet. The user can start one by texting themselves once.",
            );
          }
          return {
            ...destination,
            kind: "self" as const,
            label: "the user",
            mode: "reply" as const,
          };
        }
        const byGroupGuid = groups.find((group) => group.guid === target);
        if (byGroupGuid !== undefined) {
          const auth = resolveGroupChatAuthorization(
            settings,
            byGroupGuid.participants ?? [],
            addresses,
            handleAliases,
          );
          if (auth === null) {
            return yield* fail(
              "Group chats aren't authorized for any member of that group on this agent. The user turns on Groups for a person in Settings › Messages (Mac). Call list_chats to see currently authorized 1:1 and group chats.",
            );
          }
          const participants = correlateGroupParticipants(
            byGroupGuid.participants ?? [],
            settings.contacts,
            addresses,
            names,
            handleAliases,
          );
          return {
            kind: "group" as const,
            chatGuid: byGroupGuid.guid,
            handle: null,
            label: formatGroupChatLabel(byGroupGuid.displayName, participants),
            mode: auth.mode,
            participants,
          };
        }
        const authorizedGroups = groups.flatMap((group) => {
          const auth = resolveGroupChatAuthorization(
            settings,
            group.participants ?? [],
            addresses,
            handleAliases,
          );
          if (auth === null) return [];
          const participants = correlateGroupParticipants(
            group.participants ?? [],
            settings.contacts,
            addresses,
            names,
            handleAliases,
          );
          const label = formatGroupChatLabel(group.displayName, participants);
          return [{ group, auth, label, participants }];
        });
        const targetLower = target.toLowerCase();
        const byGroupName = authorizedGroups.filter(
          (entry) =>
            (entry.group.displayName?.trim().toLowerCase() ?? "") === targetLower ||
            entry.label.toLowerCase() === targetLower,
        );
        if (byGroupName.length === 1) {
          const matched = byGroupName[0]!;
          return {
            kind: "group" as const,
            chatGuid: matched.group.guid,
            handle: null,
            label: matched.label,
            mode: matched.auth.mode,
            participants: matched.participants,
          };
        }
        const byChat = chats.find((chat) => chat.guid === target);
        const handle = byChat?.identifier ?? target;
        const normalizedTarget = normalizeHandle(handle);
        const contact = settings.contacts.find((candidate) =>
          contactHandleKeys(candidate.handle, handleAliases, addresses).has(normalizedTarget),
        );
        if (contact === undefined) {
          return yield* fail(
            `${handle} isn't someone the user authorized for this agent, so it can't text them. The user adds people in Settings › Messages (Mac). Call list_chats to see currently authorized 1:1 and group chats.`,
          );
        }
        const allowedKeys = contactHandleKeys(contact.handle, handleAliases, addresses);
        const matchingChats = chats.filter(
          (candidate) =>
            candidate.identifier !== null && allowedKeys.has(normalizeHandle(candidate.identifier)),
        );
        const chat = byChat ?? newestChat(matchingChats);
        return {
          kind: "contact" as const,
          chatGuid: chat?.guid ?? null,
          ...(byChat === undefined ? { chatGuids: matchingChats.map((entry) => entry.guid) } : {}),
          // The address as Messages stores it, when it has a chat with them.
          handle: chat?.identifier ?? contact.handle,
          label: contact.name ?? names.get(normalizeHandle(contact.handle)) ?? contact.handle,
          mode: contact.mode,
        };
      });

    const sendText: AgentMessagesShape["sendText"] = (input) =>
      Effect.gen(function* () {
        const words = input.text.trim();
        const paths = (input.attachments ?? []).filter((path) => path.trim().length > 0);
        if (words.length === 0 && paths.length === 0) {
          return yield* fail("The text is empty: give textBody, textAttachments, or both.");
        }
        if (words.length > MAX_OUTBOUND_TEXT_LENGTH) {
          return yield* fail(`Texts are limited to ${MAX_OUTBOUND_TEXT_LENGTH} characters.`);
        }
        const prepareRemoteImages = (
          vmAgentId: VmAgentId,
          attachmentPaths: ReadonlyArray<string>,
        ) =>
          attachmentPaths.length === 0
            ? Effect.succeed([] as ReadonlyArray<RemoteMessagesImage>)
            : Effect.gen(function* () {
                const agent = yield* agents
                  .getById(vmAgentId)
                  .pipe(Effect.orElseSucceed(() => Option.none()));
                const agentThreadId = Option.isSome(agent) ? agent.value.threadId : null;
                return yield* Effect.tryPromise({
                  try: async () =>
                    prepareOutboundBridgeImages({
                      paths: attachmentPaths,
                      roots: await files.roots(agentThreadId),
                    }),
                  catch: (error) =>
                    fail(
                      error instanceof AttachmentRefusedError
                        ? error.message
                        : `Couldn't prepare the images for the Mac bridge: ${error instanceof Error ? error.message : String(error)}`,
                    ),
                });
              });
        const targetId = input.target.trim();
        if (targetId.startsWith(REMOTE_MESSAGES_CONTACT_PREFIX)) {
          const contactId = targetId.slice(REMOTE_MESSAGES_CONTACT_PREFIX.length);
          const images = yield* prepareRemoteImages(input.vmAgentId, paths);
          if (!(yield* remoteOutbox.queueText(input.vmAgentId, words, contactId, images)))
            return yield* fail("The Mac's Messages connection is no longer active.");
          return {
            to: "the authorized contact",
            filesSent: 0,
            filesSending: images.length,
            queued: true,
          };
        }
        const local = settingsById.get(input.vmAgentId);
        if (
          SELF_TARGETS.has(input.target.trim().toLowerCase()) &&
          (!host.supported ||
            !bridge.connected ||
            !local?.enabled ||
            !local.noteToSelf ||
            (yield* sparkHoldsNoteToSelf))
        ) {
          const sender = yield* remoteOutbox
            .sender(input.vmAgentId, yield* Clock.currentTimeMillis)
            .pipe(Effect.mapError(() => fail("Couldn't read the remote Messages settings.")));
          if (sender !== null) {
            const images = yield* prepareRemoteImages(input.vmAgentId, paths);
            if (yield* remoteOutbox.queueText(input.vmAgentId, words, null, images)) {
              return {
                to: "the user's note-to-self chat",
                filesSent: 0,
                filesSending: images.length,
                queued: true,
              };
            }
          }
        }
        const settings = yield* enabledSettings(input.vmAgentId);
        const target = yield* resolveTarget(settings, input.target);
        if ((target.kind === "contact" || target.kind === "group") && target.mode === "listen") {
          return yield* fail(
            `The user set ${target.label} to listen only, so this agent doesn't text ${target.kind === "group" ? "this group" : "them"}. Tell the user instead.`,
          );
        }
        // Every file is checked and copied before anything goes out.
        let staged: ReadonlyArray<StagedAttachment> = [];
        if (paths.length > 0) {
          const agent = yield* agents
            .getById(input.vmAgentId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          const agentThreadId = Option.isSome(agent) ? agent.value.threadId : null;
          const nowMs = yield* Clock.currentTimeMillis;
          staged = yield* Effect.tryPromise({
            try: async () => {
              await pruneStagedAttachments(host.attachmentStagingDir, nowMs);
              return await stageAttachments({
                paths,
                roots: await files.roots(agentThreadId),
                stagingDir: host.attachmentStagingDir,
                nowMs,
              });
            },
            catch: (error) =>
              fail(
                error instanceof AttachmentRefusedError
                  ? error.message
                  : `Couldn't prepare the files: ${error instanceof Error ? error.message : String(error)}`,
              ),
          });
        }
        const bubbles = (words.length > 0 ? 1 : 0) + staged.length;
        const now = yield* Clock.currentTimeMillis;
        const limitKey = target.chatGuid ?? normalizeHandle(target.handle ?? "");
        if (!outbound.take(limitKey, now, bubbles)) {
          return yield* fail(
            bubbles > 1
              ? `Sending ${bubbles} bubbles would be too many texts to this chat in the last few minutes. Wait, or send fewer files.`
              : "Too many texts to this chat in the last few minutes. Wait before texting again.",
          );
        }
        const toSendError = (error: unknown) => {
          if (error instanceof MessagesSendError) {
            status.send = error.access === "unknown" ? status.send : error.access;
            status.detail = error.message;
            return fail(error.message);
          }
          return fail(error instanceof Error ? error.message : String(error));
        };
        const sendGranted = Effect.sync(() => {
          status.send = "granted";
          if (status.read === "granted") status.detail = null;
        });
        if (words.length > 0) {
          const text = target.kind === "self" ? noteToSelfReply(input.agentName, words) : words;
          if (target.chatGuid !== null) recent.markSent(target.chatGuid, text, now);
          yield* Effect.tryPromise({
            try: () => host.send({ chatGuid: target.chatGuid, handle: target.handle, text }),
            catch: toSendError,
          }).pipe(Effect.tap(() => sendGranted));
        }
        let filesSent = 0;
        let filesSending = 0;
        for (const [index, file] of staged.entries()) {
          recent.markSentFile(file.name, yield* Clock.currentTimeMillis);
          const outcome = yield* Effect.tryPromise({
            try: () =>
              host.sendFile({
                chatGuid: target.chatGuid,
                handle: target.handle,
                path: file.path,
                name: file.name,
              }),
            catch: toSendError,
          }).pipe(
            Effect.tap(() => sendGranted),
            Effect.mapError((failed) => {
              const went = [
                words.length > 0 ? "the text" : null,
                index > 0 ? `${index} of ${staged.length} files` : null,
              ].filter((part) => part !== null);
              return went.length === 0
                ? failed
                : fail(
                    `Sent ${went.join(" and ")}, then file ${index + 1} (${paths[index]?.trim()}) failed: ${failed.detail} The rest weren't sent. Don't resend what already went.`,
                  );
            }),
          );
          if (outcome === "sent") filesSent += 1;
          else filesSending += 1;
        }
        const fileCount = staged.length;
        const filesLabel =
          fileCount === 0 ? "" : fileCount === 1 ? "(1 file)" : `(${fileCount} files)`;
        yield* recordActivity({
          kind: "sent",
          vmAgentId: input.vmAgentId,
          who: target.kind === "self" ? "you" : target.label,
          text: [words, filesLabel].filter((part) => part.length > 0).join(" "),
        });
        yield* Effect.logInfo("agent-messages.sent", {
          vmAgentId: input.vmAgentId,
          to: target.kind,
          files: fileCount,
        });
        const unknownParticipants =
          target.kind === "group"
            ? target.participants
                .filter((participant) => !participant.known)
                .map((participant) => participant.handle)
            : [];
        return {
          to: target.label,
          filesSent,
          filesSending,
          ...(unknownParticipants.length > 0 ? { unknownParticipants } : {}),
        };
      });

    const readAuthorizedTexts = (
      settings: VmAgentMessagesSettings,
      target: Effect.Success<ReturnType<typeof resolveTarget>> & {
        readonly chatGuids?: ReadonlyArray<string>;
      },
      agentName: string,
      limit: number,
    ) =>
      Effect.gen(function* () {
        // The user writes in their note-to-self chat and replies go to their
        // email's: both are the conversation with the user.
        const chatGuids =
          target.kind === "self"
            ? yield* readHost(() => host.oneToOneChats()).pipe(
                Effect.zip(ownAddresses),
                Effect.map(([chats, addresses]) =>
                  chats
                    .filter((chat) =>
                      isNoteToSelfChat(
                        { style: chat.style, identifier: chat.identifier },
                        addresses,
                      ),
                    )
                    .map((chat) => chat.guid),
                ),
                Effect.mapError((error) =>
                  fail(error instanceof Error ? error.message : String(error)),
                ),
              )
            : target.chatGuids !== undefined
              ? target.chatGuids
              : target.chatGuid === null
                ? []
                : [target.chatGuid];
        if (chatGuids.length === 0) return [];
        const untilMs = (yield* Clock.currentTimeMillis) + 60_000;
        const found = yield* readHost(() =>
          host.rowsInChats(chatGuids, {
            sinceMs: 0,
            untilMs,
            limit: limit * 3,
          }),
        ).pipe(
          Effect.map((rows) => rows.toReversed()),
          Effect.mapError((error) => fail(error instanceof Error ? error.message : String(error))),
        );
        const signed = agentSignature(agentName);
        const names = yield* contactNames;
        const lines: Array<AgentTextLine> = [];
        const seen = new Set<string>();
        for (const row of found) {
          if (row.itemType !== 0 || row.associatedMessageType !== 0) continue;
          const text = rowText(row);
          if (text.length === 0 && row.attachments.length === 0) continue;
          const sentAt = DateTime.formatIso(DateTime.makeUnsafe(row.sentAtMs));
          if (target.kind === "self") {
            // A note-to-self text is a sent row, sometimes with received
            // copies of the same second; replies to the user's email are sent
            // rows only. Each is listed once.
            const key = `${sentAt.slice(0, 19)}\u0000${text}\u0000${attachmentNamesKey(row.attachments)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            if (text.length === 0) {
              lines.push({
                from: recent.areSentFiles(row.attachments, yield* Clock.currentTimeMillis)
                  ? "you (this agent)"
                  : "the user",
                sentAt,
                text: `(attachment: ${row.attachments.join(", ")})`,
              });
              continue;
            }
            lines.push(
              text.startsWith(signed)
                ? { from: "you (this agent)", sentAt, text: text.slice(signed.length) }
                : { from: "the user", sentAt, text },
            );
            continue;
          }
          const fromLabel = row.isFromMe
            ? "the user"
            : target.kind === "group"
              ? row.sender
                ? formatSpeakerLabel(correlateHandle(row.sender, settings.contacts, names))
                : "unknown participant"
              : target.label;
          lines.push({
            from: fromLabel,
            sentAt,
            text: text.length > 0 ? text : `(attachment: ${row.attachments.join(", ")})`,
          });
        }
        return lines.slice(-limit);
      });

    const parseDate = (value: string | null, field: string) => {
      if (value === null || value.trim() === "") return Effect.succeed(null);
      const ms = Date.parse(value.trim());
      return Number.isFinite(ms)
        ? Effect.succeed(ms)
        : Effect.fail(
            fail(`${field} isn't a date. Use a form like 2025-03-14 or 2025-03-14T18:00.`),
          );
    };

    const searchAuthorizedTexts = (
      settings: VmAgentMessagesSettings,
      input: Omit<Parameters<AgentMessagesShape["searchTexts"]>[0], "vmAgentId">,
      oneToOneOnly = false,
    ) =>
      Effect.gen(function* () {
        if (!host.supported) return yield* fail("Messages is only available on a Mac.");
        const sinceMs = (yield* parseDate(input.since, "textSince")) ?? 0;
        const untilMs =
          (yield* parseDate(input.until, "textUntil")) ?? (yield* Clock.currentTimeMillis) + 60_000;
        const chats = yield* readHost(() => host.oneToOneChats()).pipe(
          Effect.mapError((error) => fail(error instanceof Error ? error.message : String(error))),
        );
        const groups = oneToOneOnly
          ? []
          : yield* readHost(() => host.groupChats?.() ?? []).pipe(
              Effect.mapError((error) =>
                fail(error instanceof Error ? error.message : String(error)),
              ),
            );
        const addresses = yield* ownAddresses;
        const { names, handleAliases } = yield* contactDirectory();
        const person = input.person?.trim().toLowerCase() ?? "";
        const wantsSelf =
          (person === "" || SELF_TARGETS.has(person)) && !(yield* sparkHoldsNoteToSelf);
        // Every chat the agent may read, on every service, labelled for it.
        const allowed = new Map<string, { label: string; self: boolean; group: boolean }>();
        for (const chat of chats) {
          if (chat.identifier === null) continue;
          if (isNoteToSelfChat({ style: chat.style, identifier: chat.identifier }, addresses)) {
            if (settings.noteToSelf && wantsSelf) {
              allowed.set(chat.guid, {
                label: "note to self (the user)",
                self: true,
                group: false,
              });
            }
            continue;
          }
          const key = normalizeHandle(chat.identifier);
          const inbox = bridge.inboxAddress?.trim() ?? "";
          if (inbox.length > 0 && key === normalizeHandle(inbox)) {
            if (settings.noteToSelf && wantsSelf) {
              allowed.set(chat.guid, {
                label: "agents' inbox (the user)",
                self: false,
                group: false,
              });
            }
            continue;
          }
          const contact = settings.contacts.find((c) =>
            contactHandleKeys(c.handle, handleAliases, addresses).has(key),
          );
          if (contact === undefined) continue;
          const contactKeys = contactHandleKeys(contact.handle, handleAliases, addresses);
          const label =
            contact.name ??
            names.get(key) ??
            names.get(normalizeHandle(contact.handle)) ??
            contact.handle;
          if (
            person !== "" &&
            !contactKeys.has(normalizeHandle(person)) &&
            !label.toLowerCase().includes(person) &&
            chat.guid.toLowerCase() !== person
          ) {
            continue;
          }
          allowed.set(chat.guid, { label, self: false, group: false });
        }
        for (const group of groups) {
          const auth = resolveGroupChatAuthorization(
            settings,
            group.participants ?? [],
            addresses,
            handleAliases,
          );
          if (auth === null) continue;
          const participants = correlateGroupParticipants(
            group.participants ?? [],
            settings.contacts,
            addresses,
            names,
            handleAliases,
          );
          const groupLabel = formatGroupChatLabel(group.displayName, participants);
          if (person !== "") {
            const personHandle = normalizeHandle(person);
            const matchesGroup =
              group.guid.toLowerCase() === person ||
              groupLabel.toLowerCase().includes(person) ||
              participants.some(
                (participant) =>
                  contactHandleKeys(participant.handle, handleAliases, addresses).has(
                    personHandle,
                  ) ||
                  (participant.name?.toLowerCase().includes(person) ?? false),
              );
            if (!matchesGroup) continue;
          }
          allowed.set(group.guid, { label: `Group: ${groupLabel}`, self: false, group: true });
        }
        if (allowed.size === 0) {
          const hasAuthorizedScope =
            person === ""
              ? settings.contacts.length > 0 || (settings.noteToSelf && wantsSelf)
              : (settings.noteToSelf && wantsSelf) ||
                settings.contacts.some((contact) => {
                  const keys = contactHandleKeys(contact.handle, handleAliases, addresses);
                  const label =
                    contact.name ?? names.get(normalizeHandle(contact.handle)) ?? contact.handle;
                  return keys.has(normalizeHandle(person)) || label.toLowerCase().includes(person);
                });
          if (hasAuthorizedScope) {
            return { excerpts: [], scanned: 0, truncated: false };
          }
          return yield* fail(
            person === ""
              ? "This agent has no chats it may read. The user adds people in Settings › Messages (Mac)."
              : `${input.person} isn't someone this agent may read texts from. Call list_chats to see currently authorized 1:1 and group chats.`,
          );
        }
        const rows = yield* readHost(() =>
          host.rowsInChats([...allowed.keys()], { sinceMs, untilMs, limit: SEARCH_SCAN_LIMIT }),
        ).pipe(
          Effect.mapError((error) => fail(error instanceof Error ? error.message : String(error))),
        );
        const signed = agentSignature(input.agentName);
        const byChat = new Map<string, Array<TextLine>>();
        const seenSelf = new Set<string>();
        for (const row of rows.toReversed()) {
          if (row.chatGuid === null || row.itemType !== 0 || row.associatedMessageType !== 0) {
            continue;
          }
          const chat = allowed.get(row.chatGuid);
          if (chat === undefined) continue;
          const words = rowText(row);
          if (words.length === 0 && row.attachments.length === 0) continue;
          const text = words.length > 0 ? words : `(attachment: ${row.attachments.join(", ")})`;
          let from: string;
          let body = text;
          if (chat.self) {
            // A note-to-self text is a sent row, sometimes with received
            // copies of the same second. Each is listed once.
            const key = `${Math.floor(row.sentAtMs / 1000)}\u0000${words}\u0000${attachmentNamesKey(row.attachments)}`;
            if (seenSelf.has(key)) continue;
            seenSelf.add(key);
            if (text.startsWith(signed)) {
              from = "you (this agent)";
              body = text.slice(signed.length);
            } else {
              from = "the user";
            }
          } else if (chat.group) {
            from = row.isFromMe
              ? "the user"
              : row.sender
                ? formatSpeakerLabel(correlateHandle(row.sender, settings.contacts, names))
                : "unknown participant";
          } else {
            from = row.isFromMe ? "the user" : chat.label;
          }
          const list = byChat.get(chat.label) ?? [];
          list.push({ rowId: row.rowId, atMs: row.sentAtMs, from, text: body });
          byChat.set(chat.label, list);
        }
        const excerpts = searchTextExcerpts(byChat, parseTextSearch(input.query), {
          limit: Math.max(1, Math.min(MAX_SEARCH_EXCERPTS, Math.floor(input.limit))),
          context: Math.max(0, Math.min(MAX_SEARCH_CONTEXT, Math.floor(input.context))),
        });
        return {
          excerpts: excerpts.map((excerpt) => ({
            chat: excerpt.chat,
            lines: excerpt.lines.map((line) => ({
              from: line.from,
              sentAt: DateTime.formatIso(DateTime.makeUnsafe(line.atMs)),
              text: line.text,
              match: line.match,
            })),
          })),
          scanned: rows.length,
          truncated: rows.length >= SEARCH_SCAN_LIMIT,
        };
      });

    const listChats: AgentMessagesShape["listChats"] = (vmAgentId) =>
      Effect.gen(function* () {
        if (!host.supported || !bridge.connected || !settingsById.get(vmAgentId)?.enabled) {
          const contacts = yield* remoteOutbox
            .getContacts(vmAgentId, yield* Clock.currentTimeMillis)
            .pipe(Effect.mapError(() => fail("Couldn't read the remote Messages settings.")));
          if (contacts !== null) {
            return [
              {
                chatId: "self",
                label: "Note to self (the user, send-only for remote agents)",
                isGroup: false,
                mode: "reply",
                service: "iMessage",
                lastAt: null,
                participants: [],
              },
              ...contacts.map(({ id, label, mode }) => ({
                chatId: REMOTE_MESSAGES_CONTACT_PREFIX + id,
                label,
                isGroup: false,
                mode,
                service: null,
                lastAt: null,
                participants: [],
              })),
            ] satisfies ReadonlyArray<AgentChatSummary>;
          }
        }
        const settings = yield* enabledSettings(vmAgentId);
        if (!host.supported) return yield* fail("Messages is only available on a Mac.");
        const oneToOne = yield* readHost(() => host.oneToOneChats()).pipe(
          Effect.mapError((error) => fail(error instanceof Error ? error.message : String(error))),
        );
        const groups = yield* readHost(() => host.groupChats?.() ?? []).pipe(
          Effect.mapError((error) => fail(error instanceof Error ? error.message : String(error))),
        );
        const addresses = yield* ownAddresses;
        const { names, handleAliases } = yield* contactDirectory();
        const summaries: Array<AgentChatSummary> = [];
        if (settings.noteToSelf && !(yield* sparkHoldsNoteToSelf)) {
          summaries.push({
            chatId: "self",
            label: "Note to self (the user)",
            isGroup: false,
            mode: "reply",
            service: "iMessage",
            lastAt: null,
            participants: [],
          });
        }
        for (const contact of settings.contacts) {
          const keys = contactHandleKeys(contact.handle, handleAliases, addresses);
          const chat = newestChat(
            oneToOne.filter(
              (candidate) =>
                candidate.identifier !== null && keys.has(normalizeHandle(candidate.identifier)),
            ),
          );
          const correlated = correlateHandle(
            contact.handle,
            settings.contacts,
            names,
            handleAliases,
            addresses,
          );
          summaries.push({
            chatId: chat?.guid ?? contact.handle,
            label: correlated.name ?? contact.handle,
            isGroup: false,
            mode: contact.mode,
            service: chat?.service ?? null,
            lastAt:
              chat && chat.lastDate > 0
                ? DateTime.formatIso(DateTime.makeUnsafe(chat.lastDate))
                : null,
            participants: [correlated],
          });
        }
        for (const group of groups.toSorted((left, right) => right.lastDate - left.lastDate)) {
          const auth = resolveGroupChatAuthorization(
            settings,
            group.participants ?? [],
            addresses,
            handleAliases,
          );
          if (auth === null) continue;
          const participants = correlateGroupParticipants(
            group.participants ?? [],
            settings.contacts,
            addresses,
            names,
            handleAliases,
          );
          summaries.push({
            chatId: group.guid,
            label: formatGroupChatLabel(group.displayName, participants),
            isGroup: true,
            mode: auth.mode,
            service: group.service,
            lastAt:
              group.lastDate > 0 ? DateTime.formatIso(DateTime.makeUnsafe(group.lastDate)) : null,
            participants,
          });
        }
        return summaries;
      });

    const conversations: AgentMessagesShape["conversations"] = Effect.fn(
      "AgentMessages.conversations",
    )(function* (query, refreshContacts) {
      if (!host.supported) return { conversations: [] };
      const needle = query?.trim().toLocaleLowerCase() ?? "";
      const phoneNeedle = /^\+?[\d ().-]+$/.test(needle) ? needle.replace(/\D/g, "") : "";
      const matches = (handle: string, name: string | null) =>
        needle === "" ||
        handle.toLocaleLowerCase().includes(needle) ||
        (name ?? "").toLocaleLowerCase().includes(needle) ||
        (phoneNeedle !== "" && handle.replace(/\D/g, "").includes(phoneNeedle));
      const chats = yield* readHost(() => host.oneToOneChats()).pipe(
        Effect.catch((error) =>
          needle === ""
            ? Effect.fail(fail(error instanceof Error ? error.message : String(error)))
            : Effect.succeed([] as ReadonlyArray<MessagesChat>),
        ),
      );
      const groups = yield* readHost(() => host.groupChats?.() ?? []).pipe(
        Effect.orElseSucceed(() => []),
      );
      const addresses = yield* ownAddresses;
      const { names, directory, handleAliases, rawHandlesByKey } =
        yield* contactDirectory(refreshContacts);
      const groupGuidsByKey = new Map<string, Set<string>>();
      for (const group of groups) {
        const keys = new Set(
          (group.participants ?? [])
            .map((handle) => normalizeHandle(handle))
            .filter((key) => key.length > 0 && !addresses.has(key)),
        );
        for (const key of keys) {
          const set = groupGuidsByKey.get(key) ?? new Set<string>();
          set.add(group.guid);
          groupGuidsByKey.set(key, set);
        }
      }
      const contactHandlesFor = (primaryHandle: string): ReadonlyArray<string> => {
        const primaryKey = normalizeHandle(primaryHandle);
        const rawGroup = rawHandlesByKey.get(primaryKey);
        if (rawGroup === undefined || rawGroup.length <= 1) return [primaryHandle];
        const filtered = rawGroup.filter((entry) => !addresses.has(normalizeHandle(entry)));
        const others = filtered.filter((entry) => normalizeHandle(entry) !== primaryKey);
        return others.length > 0 ? [primaryHandle, ...others] : [primaryHandle];
      };
      const groupCountFor = (handle: string): number => {
        const keys = contactHandleKeys(handle, handleAliases, addresses);
        const guids = new Set<string>();
        for (const key of keys) {
          for (const guid of groupGuidsByKey.get(key) ?? []) guids.add(guid);
        }
        return guids.size;
      };
      const seen = new Set(addresses);
      const markSeen = (handle: string) => {
        for (const key of contactHandleKeys(handle, handleAliases, addresses)) seen.add(key);
      };
      const list: Array<MessagesConversationsResult["conversations"][number]> = [];
      for (const chat of chats.toSorted((left, right) => right.lastDate - left.lastDate)) {
        if (chat.identifier === null || chat.identifier.length === 0) continue;
        if (isNoteToSelfChat({ style: chat.style, identifier: chat.identifier }, addresses))
          continue;
        const key = normalizeHandle(chat.identifier);
        if (seen.has(key)) continue;
        const name = names.get(key) ?? null;
        const handles = contactHandlesFor(chat.identifier);
        if (!handles.some((candidate) => matches(candidate, name))) continue;
        markSeen(chat.identifier);
        const groupChatCount = groupCountFor(chat.identifier);
        list.push({
          handle: chat.identifier,
          ...(handles.length > 1 ? { handles: [...handles] } : {}),
          name,
          service: chat.service,
          lastAt: chat.lastDate > 0 ? DateTime.formatIso(DateTime.makeUnsafe(chat.lastDate)) : null,
          ...(groupChatCount > 0 ? { groupChatCount } : {}),
        });
        if (list.length >= MAX_CONVERSATIONS) break;
      }
      if (needle !== "") {
        for (const { handle, name } of directory) {
          if (list.length >= MAX_CONVERSATIONS) break;
          const key = normalizeHandle(handle);
          if (seen.has(key)) continue;
          const handles = contactHandlesFor(handle);
          if (!handles.some((candidate) => matches(candidate, name))) continue;
          markSeen(handle);
          const groupChatCount = groupCountFor(handle);
          list.push({
            handle,
            ...(handles.length > 1 ? { handles: [...handles] } : {}),
            name,
            service: null,
            lastAt: null,
            ...(groupChatCount > 0 ? { groupChatCount } : {}),
          });
        }
      }
      return { conversations: list };
    });

    const sendTest: AgentMessagesShape["sendTest"] = (vmAgentId) =>
      Effect.gen(function* () {
        const agent = yield* requireAgent(vmAgentId);
        yield* sendText({ vmAgentId, agentName: agent.name, target: "self", text: TEST_TEXT });
        return yield* overview;
      });

    const remoteReadRoute = Effect.fn("AgentMessages.remoteReadRoute")(function* (
      vmAgentId: VmAgentId,
      selector: string | null,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const routeId = yield* remoteOutbox
        .sender(vmAgentId, now)
        .pipe(Effect.mapError(() => fail("Couldn't read the remote Messages settings.")));
      if (routeId === null)
        return yield* fail("The Mac's Messages connection is no longer active.");
      const contacts = yield* remoteOutbox
        .getContacts(vmAgentId, now)
        .pipe(Effect.mapError(() => fail("Couldn't read the remote Messages settings.")));
      if (selector === null) return { routeId, contactId: null };
      const needle = selector.trim();
      if (
        SELF_TARGETS.has(needle.toLowerCase()) ||
        needle.toLowerCase().startsWith("note to self")
      ) {
        return yield* fail(
          'The note-to-self chat ("self") is send-only for remote agents; full note-to-self history stays on the Mac. Use send_text with textChatId "self" to text the user, or use a remote-contact ID from list_chats to read or search a shared contact.',
        );
      }
      const matches = (contacts ?? []).filter(({ id, label }) =>
        needle.startsWith(REMOTE_MESSAGES_CONTACT_PREFIX)
          ? REMOTE_MESSAGES_CONTACT_PREFIX + id === needle
          : needle.toLowerCase() === label.toLowerCase(),
      );
      const contact = matches.length === 1 ? matches[0] : undefined;
      if (contact === undefined)
        return yield* fail("Use the ID from list_chats for a contact shared with this agent.");
      return { routeId, contactId: contact.id };
    });

    const readsOnMac = (vmAgentId: VmAgentId, selector: string | null) =>
      selector?.trim().startsWith(REMOTE_MESSAGES_CONTACT_PREFIX) === true ||
      !host.supported ||
      !bridge.connected ||
      !settingsById.get(vmAgentId)?.enabled;

    const readTexts: AgentMessagesShape["readTexts"] = Effect.fn("AgentMessages.readTexts")(
      function* (input) {
        const limit = Math.max(1, Math.min(MAX_READ_LIMIT, Math.floor(input.limit)));
        if (!readsOnMac(input.vmAgentId, input.target)) {
          const settings = yield* enabledSettings(input.vmAgentId);
          const target = yield* resolveTarget(settings, input.target);
          return yield* readAuthorizedTexts(settings, target, input.agentName, limit);
        }
        const { routeId, contactId } = yield* remoteReadRoute(input.vmAgentId, input.target);
        if (contactId === null) return yield* fail("Choose a contact from list_chats.");
        const answer = yield* remoteHistory.request(routeId, input.vmAgentId, {
          kind: "read",
          contactId,
          limit,
        });
        if (answer.kind !== "read")
          return yield* fail(
            answer.kind === "error" ? answer.detail : "Unexpected history response.",
          );
        return answer.texts;
      },
    );

    const searchTexts: AgentMessagesShape["searchTexts"] = Effect.fn("AgentMessages.searchTexts")(
      function* (input) {
        if (!readsOnMac(input.vmAgentId, input.person)) {
          const settings = yield* enabledSettings(input.vmAgentId);
          return yield* searchAuthorizedTexts(settings, input);
        }
        const { routeId, contactId } = yield* remoteReadRoute(input.vmAgentId, input.person);
        if (
          input.query.length > 2_000 ||
          (input.since?.length ?? 0) > 64 ||
          (input.until?.length ?? 0) > 64
        )
          return yield* fail(
            "Shorten the search text or dates before searching Messages on the Mac.",
          );
        const answer = yield* remoteHistory.request(routeId, input.vmAgentId, {
          kind: "search",
          contactId,
          query: input.query,
          since: input.since,
          until: input.until,
          limit: Math.max(1, Math.min(MAX_SEARCH_EXCERPTS, Math.floor(input.limit))),
          context: Math.max(0, Math.min(MAX_SEARCH_CONTEXT, Math.floor(input.context))),
        });
        if (answer.kind !== "search")
          return yield* fail(
            answer.kind === "error" ? answer.detail : "Unexpected history response.",
          );
        return answer;
      },
    );

    const setRemoteAgent: AgentMessagesShape["setRemoteAgent"] = (input) =>
      settingsWrites.withPermits(1)(
        Effect.gen(function* () {
          if (remote === null)
            return yield* fail("Set up connected agents on the Mac that runs Messages.");
          const addresses = yield* ownAddresses;
          const aliases = yield* contactHandleAliases;
          const contacts =
            input.contacts === undefined
              ? remote.contactsFor(input)
              : cleanContacts(input.contacts, aliases, addresses).map(
                  ({ allowGroupChats: _groups, ...contact }) => contact,
                );
          if (input.enabled && contacts.length > 0) {
            const localAgents = yield* liveAgentSettings;
            for (const { handle } of contacts) {
              const key = normalizeHandle(handle);
              const contactKeys = contactHandleKeys(handle, aliases, addresses);
              if (SELF_TARGETS.has(handle.toLowerCase()) || addresses.has(key))
                return yield* fail("Use the note-to-self conversation to text yourself.");
              if (
                localAgents.some(
                  (settings) =>
                    settings.enabled &&
                    settings.contacts.some((contact) =>
                      [...contactHandleKeys(contact.handle, aliases, addresses)].some((candidate) =>
                        contactKeys.has(candidate),
                      ),
                    ),
                )
              )
                return yield* fail(
                  "A local agent already hears this person. Remove that assignment before adding them here.",
                );
              const existing = remote.owner(handle, input, aliases, addresses);
              if (existing !== undefined)
                return yield* fail(
                  `This person already texts ${existing}. One person can text one agent.`,
                );
            }
          }
          yield* remote.setAgent(input.contacts === undefined ? input : { ...input, contacts });
          return yield* overview;
        }),
      );

    if (remote !== null) {
      const readRemoteHistory = Effect.fn("AgentMessages.readRemoteHistory")(function* (
        settings: VmAgentMessagesSettings,
        query: RemoteMessagesHistoryQuery,
        contact: VmAgentMessagesContact | undefined,
      ): Effect.fn.Return<RemoteMessagesHistoryAnswer, VmAgentMessagesError> {
        // The response shares the existing 64 KiB bridge request limit.
        let remainingBytes = 48 * 1_024;
        let truncated = false;
        const limitLine = <T extends AgentTextLine>(line: T): T => {
          if (line.text.length > 2_000) truncated = true;
          return {
            ...line,
            from: line.from.slice(0, 120),
            text: line.text.length > 2_000 ? line.text.slice(0, 1_999) + "…" : line.text,
          };
        };
        const withinBudget = (value: AgentTextLine | string) => {
          const bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
          if (bytes > remainingBytes) {
            truncated = true;
            return false;
          }
          remainingBytes -= bytes;
          return true;
        };
        const { names, handleAliases } = yield* contactDirectory();
        const label = (person: VmAgentMessagesContact) =>
          (person.name ?? names.get(normalizeHandle(person.handle)) ?? "Authorized contact").slice(
            0,
            120,
          );
        if (query.kind === "read") {
          if (contact === undefined)
            return yield* fail("This contact is no longer shared with the agent.");
          const handle = normalizeHandle(contact.handle);
          const addresses = yield* ownAddresses;
          if (addresses.has(handle)) return yield* fail("Choose a shared one-to-one conversation.");
          const chats = yield* readHost(() => host.oneToOneChats()).pipe(
            Effect.mapError(() => fail("Couldn't read the Mac's Messages conversations.")),
          );
          const allowedKeys = contactHandleKeys(contact.handle, handleAliases, addresses);
          const matchingChats = chats.filter(
            (entry) =>
              entry.identifier !== null && allowedKeys.has(normalizeHandle(entry.identifier)),
          );
          const chat = newestChat(matchingChats);
          const texts = yield* readAuthorizedTexts(
            settings,
            {
              kind: "contact",
              chatGuid: chat?.guid ?? null,
              chatGuids: matchingChats.map((entry) => entry.guid),
              handle: chat?.identifier ?? contact.handle,
              label: label(contact),
              mode: contact.mode,
            },
            "",
            query.limit,
          );
          return {
            kind: "read",
            texts: texts.toReversed().map(limitLine).filter(withinBudget).toReversed(),
          };
        }

        const shared = contact === undefined ? settings.contacts : [contact];
        if (shared.length === 0)
          return { kind: "search", excerpts: [], scanned: 0, truncated: false };
        const result = yield* searchAuthorizedTexts(
          { ...settings, contacts: shared.map((person) => ({ ...person, name: label(person) })) },
          { ...query, agentName: "", person: null },
          true,
        );
        const excerpts = result.excerpts.flatMap((excerpt) => {
          if (!withinBudget(excerpt.chat)) return [];
          if (excerpt.lines.length > 31) truncated = true;
          const lines = excerpt.lines
            .slice(-31)
            .toReversed()
            .map(limitLine)
            .filter(withinBudget)
            .toReversed();
          return lines.some((line) => line.match) ? [{ chat: excerpt.chat, lines }] : [];
        });
        return { kind: "search", ...result, excerpts, truncated: result.truncated || truncated };
      });

      const sendRemote = Effect.fn("AgentMessages.sendRemote")(function* (
        name: string,
        text: string,
        contact?: VmAgentMessagesContact,
        images?: ReadonlyArray<RemoteMessagesImage>,
      ) {
        const words = text.trim();
        const now = yield* Clock.currentTimeMillis;
        const staged =
          images !== undefined && images.length > 0
            ? yield* Effect.tryPromise({
                try: () =>
                  stageReceivedBridgeImages({
                    images,
                    stagingDir: host.attachmentStagingDir,
                    nowMs: now,
                  }),
                catch: () => fail("Couldn't stage the remote agent's images."),
              })
            : [];
        if (words.length === 0 && staged.length === 0) return;
        const chats = yield* readHost(() => host.oneToOneChats()).pipe(
          Effect.mapError(() => fail("Couldn't read the Mac's Messages conversations.")),
        );
        const addresses = yield* ownAddresses;
        const handleAliases = yield* contactHandleAliases;
        const key = contact === undefined ? null : normalizeHandle(contact.handle);
        if (key !== null && (key === "" || addresses.has(key)))
          return yield* fail("This contact is not a separate Messages conversation.");
        const allowedKeys =
          contact === undefined
            ? null
            : contactHandleKeys(contact.handle, handleAliases, addresses);
        const chat =
          allowedKeys === null
            ? undefined
            : newestChat(
                chats.filter(
                  (entry) =>
                    entry.identifier !== null && allowedKeys.has(normalizeHandle(entry.identifier)),
                ),
              );
        const destination =
          contact === undefined
            ? selfDestination(chats, addresses)
            : {
                chatGuid: chat?.guid ?? null,
                handle: chat?.identifier ?? contact.handle,
              };
        if (destination === null)
          return yield* fail("Start your note-to-self chat in Messages first.");
        const bubbles = (words.length > 0 ? 1 : 0) + staged.length;
        const limitKey = destination.chatGuid ?? normalizeHandle(destination.handle ?? "");
        if (!bridge.connected || !outbound.take(limitKey, now, bubbles))
          return yield* fail("Messages is paused.");
        if (words.length > 0) {
          const signed = contact === undefined ? noteToSelfReply(`Solla · ${name}`, words) : words;
          if (destination.chatGuid !== null) recent.markSent(destination.chatGuid, signed, now);
          yield* Effect.tryPromise({
            try: () => host.send({ ...destination, text: signed }),
            catch: (error) => {
              if (error instanceof MessagesSendError) {
                status.send = error.access === "unknown" ? status.send : error.access;
                status.detail = error.message;
              }
              return fail("Couldn't send the remote agent's text.");
            },
          });
        }
        for (const file of staged) {
          recent.markSentFile(file.name, yield* Clock.currentTimeMillis);
          yield* Effect.tryPromise({
            try: () =>
              host.sendFile({
                ...destination,
                path: file.path,
                name: file.name,
              }),
            catch: (error) => {
              if (error instanceof MessagesSendError) {
                status.send = error.access === "unknown" ? status.send : error.access;
                status.detail = error.message;
              }
              return fail("Couldn't send the remote agent's image.");
            },
          });
        }
        status.send = "granted";
      });
      yield* remote
        .poll(
          () => bridge.connected,
          () => bridge.rules,
          contactNames,
          sendRemote,
          readRemoteHistory,
        )
        .pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced("10 seconds")),
          Effect.forkScoped({ startImmediately: true }),
        );
    }

    return {
      searchTexts,
      conversations,
      sendTest,
      overview,
      connect,
      setRules,
      setInbox,
      setContactsApprovalMode,
      contactsApprovalMode,
      invalidateContactNamesCache,
      setAgent,
      setRemoteAgent,
      openPrivacySettings,
      sendText,
      readTexts,
      listChats,
    } satisfies AgentMessagesShape;
  });

export const layer = Layer.effect(
  AgentMessages,
  Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const config = yield* ServerConfig.ServerConfig;
    const relays = yield* RelayedEnvironments;
    const http = yield* HttpClient.HttpClient;
    return yield* makeAgentMessages(
      makeMacMessagesHost(platform),
      {
        roots: (agentThreadId) =>
          agentAttachmentRoots({ agentsWorkspaceDir: config.agentsWorkspaceDir, agentThreadId }),
      },
      { relays, request: makeRemoteMessagesClient(relays, http) },
    );
  }),
);
