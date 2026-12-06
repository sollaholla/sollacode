import type {
  VmAgentMessagesContact,
  VmAgentMessagesError,
  VmAgentMessagesSettings,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { MessagesSendError } from "../MessagesHost.ts";
import { contactHandleKeys, normalizeHandle, noteToSelfReply } from "../messagesLogic.ts";
import { stageReceivedBridgeImages } from "../remoteMessagesImages.ts";
import type {
  RemoteMessagesHistoryAnswer,
  RemoteMessagesHistoryQuery,
  RemoteMessagesImage,
} from "../remoteMessagesProtocol.ts";
import type { ReadAndSearch } from "./readAndSearch.ts";
import type { AgentMessagesRuntime } from "./runtime.ts";
import { fail, newestChat, selfDestination, type AgentTextLine } from "./types.ts";

export const startRemoteBridgePoller = Effect.fn("AgentMessages.startRemoteBridgePoller")(
  function* (rt: AgentMessagesRuntime, readAndSearch: ReadAndSearch) {
    const {
      host,
      remote,
      recent,
      outbound,
      status,
      bridgeState,
      contactDirectory,
      contactNames,
      contactHandleAliases,
      readHost,
      ownAddresses,
    } = rt;
    const { readAuthorizedTexts, searchAuthorizedTexts } = readAndSearch;

    if (remote === null) return;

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
        contact === undefined ? null : contactHandleKeys(contact.handle, handleAliases, addresses);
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
      if (!bridgeState.current.connected || !outbound.take(limitKey, now, bubbles))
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
        () => bridgeState.current.connected,
        () => bridgeState.current.rules,
        contactNames,
        sendRemote,
        readRemoteHistory,
      )
      .pipe(
        Effect.ignore,
        Effect.repeat(Schedule.spaced("10 seconds")),
        Effect.forkScoped({ startImmediately: true }),
      );
  },
);
