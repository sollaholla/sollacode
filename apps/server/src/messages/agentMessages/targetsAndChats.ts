import type { MessagesConversationsResult, VmAgentMessagesSettings } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { MessagesChat } from "../MessagesHost.ts";
import {
  contactHandleKeys,
  correlateGroupParticipants,
  correlateHandle,
  formatGroupChatLabel,
  isNoteToSelfChat,
  normalizeHandle,
  resolveGroupChatAuthorization,
} from "../messagesLogic.ts";
import { REMOTE_MESSAGES_CONTACT_PREFIX } from "../remoteMessagesProtocol.ts";
import type { AgentMessagesRuntime } from "./runtime.ts";
import {
  fail,
  MAX_CONVERSATIONS,
  newestChat,
  SELF_TARGETS,
  selfDestination,
  type AgentChatSummary,
  type AgentMessagesShape,
} from "./types.ts";

export function makeTargetsAndChats(rt: AgentMessagesRuntime) {
  const {
    host,
    settingsById,
    remoteOutbox,
    bridgeState,
    sparkHoldsNoteToSelf,
    contactDirectory,
    readHost,
    ownAddresses,
    enabledSettings,
  } = rt;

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

  const listChats: AgentMessagesShape["listChats"] = (vmAgentId) =>
    Effect.gen(function* () {
      if (
        !host.supported ||
        !bridgeState.current.connected ||
        !settingsById.get(vmAgentId)?.enabled
      ) {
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
      if (isNoteToSelfChat({ style: chat.style, identifier: chat.identifier }, addresses)) continue;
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

  return {
    resolveTarget,
    listChats,
    conversations,
  };
}

export type TargetsAndChats = ReturnType<typeof makeTargetsAndChats>;
export type ResolvedMessageTarget = Effect.Success<ReturnType<TargetsAndChats["resolveTarget"]>>;
