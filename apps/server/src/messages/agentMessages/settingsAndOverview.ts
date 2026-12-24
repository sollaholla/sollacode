// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import type {
  MessagesOverview,
  VmAgentId,
  VmAgentMessagesAccess,
  VmAgentMessagesSettings,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { contactHandleKeys, isNoteToSelfChat, normalizeHandle } from "../messagesLogic.ts";
import {
  clearMessagesPermissionNotice,
  recordMessagesPermissionChange,
} from "../messagesPermissionNotices.ts";
import {
  dispatchTextingNudge,
  findTextingNudgeTarget,
  localTextingNudgeText,
} from "../textingNudge.ts";
import type { AgentMessagesRuntime } from "./runtime.ts";
import {
  cleanContacts,
  encodeContacts,
  fail,
  SELF_TARGETS,
  TEST_TEXT,
  type AgentMessagesShape,
} from "./types.ts";

export function makeSettingsAndOverview(
  rt: AgentMessagesRuntime,
  refreshListening: Effect.Effect<void>,
  sendText: AgentMessagesShape["sendText"],
) {
  const {
    host,
    sql,
    agents,
    projection,
    engine,
    agentContacts,
    settingsById,
    settingsWrites,
    remote,
    status,
    activity,
    bridgeState,
    contactDirectory,
    contactHandleAliases,
    saveBridge,
    hostStatus,
    readHost,
    ownAddresses,
    requireAgent,
    liveAgentSettings,
  } = rt;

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
      const known = yield* Effect.promise(() => Promise.resolve(host.sendAccess()));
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
      bridge: bridgeState.current,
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
    } satisfies MessagesOverview;
  });

  const connect: AgentMessagesShape["connect"] = (connected) =>
    Effect.gen(function* () {
      if (connected && !host.supported) {
        return yield* fail("Messages is only available when Solla runs on a Mac.");
      }
      yield* saveBridge({
        ...bridgeState.current,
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
          return yield* fail("That address is one of your agents' people. Remove it there first.");
        }
      }
      yield* saveBridge({
        ...bridgeState.current,
        inboxAddress: trimmed.length > 0 ? trimmed : null,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      return yield* overview;
    });

  const setRules: AgentMessagesShape["setRules"] = (rules) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        saveBridge({
          ...bridgeState.current,
          rules: rules.trim(),
          updatedAt: DateTime.formatIso(now),
        }),
      ),
      Effect.andThen(overview),
    );

  const setContactsApprovalMode: AgentMessagesShape["setContactsApprovalMode"] = (mode) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        saveBridge({
          ...bridgeState.current,
          contactsApprovalMode: mode,
          updatedAt: DateTime.formatIso(now),
        }),
      ),
      Effect.andThen(overview),
    );

  const contactsApprovalMode: AgentMessagesShape["contactsApprovalMode"] = Effect.sync(
    () => bridgeState.current.contactsApprovalMode ?? "full-access-auto",
  );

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
              const label =
                taken.name ?? (taken.handle.includes("@") ? "This person" : taken.handle);
              return yield* fail(
                `${label} already texts ${otherAgent.value.value.name}. One person can text one agent.`,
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
        const flipped = (previous?.enabled ?? false) !== next.enabled;
        const nudgeTarget = flipped ? yield* findTextingNudgeTarget(projection, agent) : null;
        // Cleared before the nudge goes out, or the turn it starts could carry
        // the same news a second time.
        if (nudgeTarget !== null) clearMessagesPermissionNotice(nudgeTarget.threadId);
        const nudged =
          nudgeTarget !== null &&
          (yield* dispatchTextingNudge(engine, nudgeTarget, {
            enabled: next.enabled,
            id: `${vmAgentId}:${NodeCrypto.randomUUID()}`,
            text: localTextingNudgeText(next, nudgeTarget.interactionMode),
          }));
        if (!nudged && agent.threadId !== null) {
          recordMessagesPermissionChange(agent.threadId, previous, next);
        }
        return yield* overview;
      }),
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

  const sendTest: AgentMessagesShape["sendTest"] = (vmAgentId) =>
    Effect.gen(function* () {
      const agent = yield* requireAgent(vmAgentId);
      yield* sendText({ vmAgentId, agentName: agent.name, target: "self", text: TEST_TEXT });
      return yield* overview;
    });

  return {
    overview,
    connect,
    openPrivacySettings,
    setInbox,
    setRules,
    setContactsApprovalMode,
    contactsApprovalMode,
    setAgent,
    setRemoteAgent,
    sendTest,
  };
}
