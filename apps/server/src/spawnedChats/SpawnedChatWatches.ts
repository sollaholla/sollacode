/**
 * The chats started with `project_chat`, and what each one's starter was last
 * told. Kept in a table so a restart neither loses a watch nor repeats a
 * notice, and mirrored in memory because the notice service asks "is this
 * thread watched?" for every event the engine publishes.
 *
 * The in-memory index is one per process, shared by the tool handler that
 * adds a watch and the service that follows it, the way the consult toolkit
 * shares its wait registry.
 *
 * @module spawnedChats/SpawnedChatWatches
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export interface SpawnedChatWatch {
  readonly childThreadId: string;
  readonly spawnerThreadId: string;
  readonly createdAt: string;
  /** The state the starter was last told about; null when none, or after a wait was answered. */
  readonly lastNoticeKey: string | null;
  /** How many times the chat has stopped to wait and gone on again. */
  readonly waitingEpisodes: number;
}

export interface SpawnedChatIndex {
  readonly byChild: Map<string, SpawnedChatWatch>;
  readonly bySpawner: Map<string, Set<string>>;
}

export const makeSpawnedChatIndex = (): SpawnedChatIndex => ({
  byChild: new Map(),
  bySpawner: new Map(),
});

/** This process's watches. */
export const processSpawnedChats: SpawnedChatIndex = makeSpawnedChatIndex();

const put = (index: SpawnedChatIndex, watch: SpawnedChatWatch) => {
  index.byChild.set(watch.childThreadId, watch);
  const children = index.bySpawner.get(watch.spawnerThreadId) ?? new Set<string>();
  children.add(watch.childThreadId);
  index.bySpawner.set(watch.spawnerThreadId, children);
};

const drop = (index: SpawnedChatIndex, childThreadId: string) => {
  const watch = index.byChild.get(childThreadId);
  if (watch === undefined) return;
  index.byChild.delete(childThreadId);
  const children = index.bySpawner.get(watch.spawnerThreadId);
  children?.delete(childThreadId);
  if (children?.size === 0) index.bySpawner.delete(watch.spawnerThreadId);
};

/** Read every watch into the index; called once when the server starts. */
export const loadSpawnedChatWatches = Effect.fn("SpawnedChatWatches.load")(function* (
  index: SpawnedChatIndex = processSpawnedChats,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<SpawnedChatWatch>`
    SELECT
      child_thread_id AS "childThreadId",
      spawner_thread_id AS "spawnerThreadId",
      created_at AS "createdAt",
      last_notice_key AS "lastNoticeKey",
      waiting_episodes AS "waitingEpisodes"
    FROM spawned_chat_watches
  `;
  index.byChild.clear();
  index.bySpawner.clear();
  for (const row of rows) put(index, row);
});

/** Start watching a chat for the chat that started it. */
export const recordSpawnedChat = Effect.fn("SpawnedChatWatches.record")(function* (
  input: {
    readonly childThreadId: string;
    readonly spawnerThreadId: string;
    readonly createdAt: string;
  },
  index: SpawnedChatIndex = processSpawnedChats,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO spawned_chat_watches (child_thread_id, spawner_thread_id, created_at)
    VALUES (${input.childThreadId}, ${input.spawnerThreadId}, ${input.createdAt})
    ON CONFLICT (child_thread_id) DO NOTHING
  `;
  if (!index.byChild.has(input.childThreadId)) {
    put(index, { ...input, lastNoticeKey: null, waitingEpisodes: 0 });
  }
});

/** Record what the starter was just told (or, with a null key, that a wait was answered). */
export const recordSpawnedChatNotice = Effect.fn("SpawnedChatWatches.recordNotice")(function* (
  input: {
    readonly childThreadId: string;
    readonly lastNoticeKey: string | null;
    readonly waitingEpisodes: number;
    readonly at: string;
  },
  index: SpawnedChatIndex = processSpawnedChats,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE spawned_chat_watches
    SET
      last_notice_key = ${input.lastNoticeKey},
      last_notice_at = ${input.at},
      waiting_episodes = ${input.waitingEpisodes}
    WHERE child_thread_id = ${input.childThreadId}
  `;
  const watch = index.byChild.get(input.childThreadId);
  if (watch !== undefined) {
    index.byChild.set(input.childThreadId, {
      ...watch,
      lastNoticeKey: input.lastNoticeKey,
      waitingEpisodes: input.waitingEpisodes,
    });
  }
});

/** Stop watching a chat that is gone or archived, or whose starter is. */
export const forgetSpawnedChat = Effect.fn("SpawnedChatWatches.forget")(function* (
  childThreadId: string,
  index: SpawnedChatIndex = processSpawnedChats,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM spawned_chat_watches WHERE child_thread_id = ${childThreadId}`;
  drop(index, childThreadId);
});
