import {
  VmAgentNotFoundError,
  type MessagesActivity,
  type MessagesBridgeSettings,
  type VmAgentId,
  type VmAgentMessagesAccess,
  type VmAgentMessagesHostStatus,
  type VmAgentMessagesSettings,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VmAgentStore } from "../../persistence/Services/VmAgents.ts";
import { sparkTakesOverNoteToSelf } from "../../spark/SparkPush.ts";
import { AgentContacts } from "../ContactsHost.ts";
import { MessagesReadError, type MessagesHost } from "../MessagesHost.ts";
import { makeRemoteMessagesBridge, type RemoteMessagesTransport } from "../RemoteMessagesBridge.ts";
import { RemoteMessagesHistory } from "../RemoteMessagesHistory.ts";
import { makeRemoteMessagesStore } from "../RemoteMessagesStore.ts";
import {
  buildContactHandleAliases,
  INBOUND_LIMIT,
  normalizeHandle,
  OUTBOUND_LIMIT,
  RateLimiter,
  RecentTexts,
  TextBatcher,
  type ContactHandleAliases,
} from "../messagesLogic.ts";
import {
  ACTIVITY_LIMIT,
  ACTIVITY_PREVIEW,
  BRIDGE_UPDATED_KEY,
  CONNECTED_KEY,
  CONTACTS_APPROVAL_MODE_KEY,
  CURSOR_KEY,
  decodeContacts,
  fail,
  INBOX_KEY,
  MAX_CATCH_UP_ROWS,
  OWN_ADDRESSES_TTL_MS,
  parseContactsApprovalMode,
  RULES_KEY,
  type AgentMessagesFiles,
} from "./types.ts";

export interface ContactDirectorySnapshot {
  readonly at: number;
  readonly revision: number;
  readonly directory: Awaited<ReturnType<MessagesHost["contacts"]>>;
  readonly names: ReadonlyMap<string, string>;
  readonly handleAliases: ContactHandleAliases;
  readonly contactKeyByHandle: ReadonlyMap<string, string>;
  readonly rawHandlesByKey: ReadonlyMap<string, ReadonlyArray<string>>;
}

export const makeAgentMessagesRuntime = Effect.fn("AgentMessages.makeRuntime")(function* (
  host: MessagesHost,
  files: AgentMessagesFiles,
  remoteTransport?: RemoteMessagesTransport,
) {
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

  const watcherState: {
    cursor: number | null;
    stopWatching: (() => void) | null;
  } = { cursor: null, stopWatching: null };

  /** Newest first: what the settings' live view shows. */
  const activity: Array<MessagesActivity> = [];
  let nextActivityId = 0;
  const recordActivity = (
    entry: Omit<MessagesActivity, "id" | "at" | "preview"> & { text: string },
  ) =>
    DateTime.now.pipe(
      Effect.map((now) => {
        const words = entry.text.replace(/\s+/g, " ").trim();
        nextActivityId += 1;
        activity.unshift({
          id: String(nextActivityId),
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

  let namesCache: ContactDirectorySnapshot | null = null;
  // Settings polls for changes; inbound routing can use the same snapshot.
  const contactDirectory = Effect.fn("AgentMessages.contactDirectory")(function* (refresh = false) {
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
        rawDirectory instanceof Promise ? yield* Effect.promise(() => rawDirectory) : rawDirectory;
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
  const invalidateContactNamesCache = Effect.sync(() => {
    namesCache = null;
  });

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
  const bridgeState: { current: MessagesBridgeSettings } = {
    current: {
      connected: stateValue(CONNECTED_KEY) === "1",
      rules: stateValue(RULES_KEY) ?? "",
      inboxAddress: stateValue(INBOX_KEY) || null,
      contactsApprovalMode: parseContactsApprovalMode(stateValue(CONTACTS_APPROVAL_MODE_KEY)),
      updatedAt: stateValue(BRIDGE_UPDATED_KEY),
    },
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
          bridgeState.current = next;
        }),
      ),
    );

  const hostStatus = (contactsAccess: VmAgentMessagesAccess): VmAgentMessagesHostStatus => ({
    supported: host.supported,
    read: status.read,
    send: status.send,
    contacts: contactsAccess,
    detail: status.detail,
    listening: watcherState.stopWatching !== null,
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

  const readHost = <A>(read: () => A | Promise<A>) =>
    Effect.tryPromise({
      try: async () => await read(),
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

  const enabledSettings = (vmAgentId: VmAgentId) => {
    const settings = settingsById.get(vmAgentId);
    if (!bridgeState.current.connected) {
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

  return {
    host,
    files,
    sql,
    agents,
    projection,
    engine,
    agentContacts,
    remoteHistory,
    settingsById,
    settingsWrites,
    remoteOutbox,
    remote,
    recent,
    inbound,
    batcher,
    heldReportedAt,
    outbound,
    status,
    watcherState,
    activity,
    bridgeState,
    updateLocalHandles,
    sparkHoldsNoteToSelf,
    recordActivity,
    contactDirectory,
    contactNames,
    contactHandleAliases,
    invalidateContactNamesCache,
    saveBridge,
    hostStatus,
    readHost,
    ownAddresses,
    saveCursor,
    startCursor,
    requireAgent,
    liveAgentSettings,
    enabledSettings,
  };
});

export type AgentMessagesRuntime = Effect.Success<ReturnType<typeof makeAgentMessagesRuntime>>;
