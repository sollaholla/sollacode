import { CommandId, MessageId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import {
  agentSignature,
  CHATLESS_ROW_GRACE_MS,
  formatGroupChatLabel,
  INBOUND_LIMIT,
  inboundBatchPrompt,
  normalizeHandle,
  routeInboundRow,
  rowText,
  type TextBatch,
} from "../messagesLogic.ts";
import type { AgentMessagesRuntime } from "./runtime.ts";
import { READ_BATCH, WAKE_DEBOUNCE } from "./types.ts";

export const startInboundPump = Effect.fn("AgentMessages.startInboundPump")(function* (
  rt: AgentMessagesRuntime,
) {
  const {
    host,
    agents,
    projection,
    engine,
    settingsById,
    remote,
    recent,
    inbound,
    batcher,
    heldReportedAt,
    watcherState,
    bridgeState,
    updateLocalHandles,
    sparkHoldsNoteToSelf,
    recordActivity,
    contactDirectory,
    contactNames,
    readHost,
    ownAddresses,
    saveCursor,
    startCursor,
  } = rt;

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
        text: inboundBatchPrompt(
          { texts: named, overflow: batch.overflow },
          bridgeState.current.rules,
        ),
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
    if (watcherState.stopWatching === null || watcherState.cursor === null) return;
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
      const from: number = watcherState.cursor;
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
          inboxAddress: bridgeState.current.inboxAddress ?? null,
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
      watcherState.cursor = next;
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
      bridgeState.current.connected &&
      ((remote?.size() ?? 0) > 0 ||
        [...settingsById.values()].some((settings) => settings.enabled));
    if (!wanted) {
      if (watcherState.stopWatching !== null) {
        watcherState.stopWatching();
        watcherState.stopWatching = null;
        yield* Effect.logInfo("agent-messages.stopped-listening");
      }
      return;
    }
    if (watcherState.stopWatching !== null) return;
    const start = yield* startCursor.pipe(Effect.option);
    if (Option.isNone(start)) return;
    watcherState.cursor = start.value;
    watcherState.stopWatching = host.watch(() => {
      Queue.offerUnsafe(wake, undefined);
    });
    yield* Effect.logInfo("agent-messages.listening");
    Queue.offerUnsafe(wake, undefined);
  });

  yield* refreshListening;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      watcherState.stopWatching?.();
      watcherState.stopWatching = null;
    }),
  );

  return { refreshListening };
});
