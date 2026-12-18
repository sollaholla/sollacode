import type { VmAgentId, VmAgentMessagesSettings } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  agentSignature,
  attachmentNamesKey,
  contactHandleKeys,
  correlateGroupParticipants,
  correlateHandle,
  formatGroupChatLabel,
  formatSpeakerLabel,
  isNoteToSelfChat,
  normalizeHandle,
  parseTextSearch,
  resolveGroupChatAuthorization,
  rowText,
  searchTextExcerpts,
  type TextLine,
} from "../messagesLogic.ts";
import { REMOTE_MESSAGES_CONTACT_PREFIX } from "../remoteMessagesProtocol.ts";
import type { AgentMessagesRuntime } from "./runtime.ts";
import type { ResolvedMessageTarget, TargetsAndChats } from "./targetsAndChats.ts";
import {
  fail,
  MAX_READ_LIMIT,
  MAX_SEARCH_CONTEXT,
  MAX_SEARCH_EXCERPTS,
  parseDate,
  SEARCH_SCAN_LIMIT,
  SELF_TARGETS,
  type AgentMessagesShape,
  type AgentTextLine,
} from "./types.ts";

export function makeReadAndSearch(
  rt: AgentMessagesRuntime,
  resolveTarget: TargetsAndChats["resolveTarget"],
) {
  const {
    host,
    remoteHistory,
    settingsById,
    remoteOutbox,
    recent,
    bridgeState,
    sparkHoldsNoteToSelf,
    contactDirectory,
    contactNames,
    readHost,
    ownAddresses,
    enabledSettings,
  } = rt;

  const readAuthorizedTexts = (
    settings: VmAgentMessagesSettings,
    target: ResolvedMessageTarget & {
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
                    isNoteToSelfChat({ style: chat.style, identifier: chat.identifier }, addresses),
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
        const inbox = bridgeState.current.inboxAddress?.trim() ?? "";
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
                contactHandleKeys(participant.handle, handleAliases, addresses).has(personHandle) ||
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

  const remoteReadRoute = Effect.fn("AgentMessages.remoteReadRoute")(function* (
    vmAgentId: VmAgentId,
    selector: string | null,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const routeId = yield* remoteOutbox
      .sender(vmAgentId, now)
      .pipe(Effect.mapError(() => fail("Couldn't read the remote Messages settings.")));
    if (routeId === null) return yield* fail("The Mac's Messages connection is no longer active.");
    const contacts = yield* remoteOutbox
      .getContacts(vmAgentId, now)
      .pipe(Effect.mapError(() => fail("Couldn't read the remote Messages settings.")));
    if (selector === null) return { routeId, contactId: null };
    const needle = selector.trim();
    if (SELF_TARGETS.has(needle.toLowerCase()) || needle.toLowerCase().startsWith("note to self")) {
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
    !bridgeState.current.connected ||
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

  return {
    readAuthorizedTexts,
    searchAuthorizedTexts,
    readTexts,
    searchTexts,
  };
}

export type ReadAndSearch = ReturnType<typeof makeReadAndSearch>;
