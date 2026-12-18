import {
  THREAD_CACHE_SCHEMA_VERSION,
  THREAD_CACHE_MAX_CHARS,
  isCurrentThreadCachePayload,
} from "@t3tools/client-runtime/platform/thread-cache-format";
import {
  ConnectionCatalogDocument,
  type ConnectionCatalogDocument as ConnectionCatalogDocumentType,
  ConnectionPersistenceError,
  ConnectionRegistrationStore,
  ConnectionTargetStore,
  DeferredThreadCommandStore,
  type DeferredThreadCommandEntry,
  EMPTY_CONNECTION_CATALOG_DOCUMENT,
  EnvironmentCacheStore,
  registerConnectionInCatalog,
  removeCatalogValue,
  removeConnectionFromCatalog,
  replaceCatalogValue,
} from "@t3tools/client-runtime/platform";
import {
  DeferredThreadCommandEntriesDocument,
  compactDeferredThreadCommands,
  isDeferredThreadCommand,
} from "@t3tools/client-runtime/operations";
import {
  ConnectionTransientError,
  CredentialStore,
  ProfileStore,
} from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  OrchestrationShellSnapshot,
  OrchestrationThreadDetailSnapshot,
  ServerConfig,
  ThreadId,
  VcsListRefsResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const DATABASE_NAME = "t3code:connection-runtime";
const DATABASE_VERSION = 5;
const CATALOG_STORE_NAME = "catalog";
const SHELL_STORE_NAME = "shell";
const THREAD_STORE_NAME = "thread";
const SERVER_CONFIG_STORE_NAME = "server-config";
const VCS_REFS_STORE_NAME = "vcs-refs";
const DEFERRED_THREAD_COMMAND_STORE_NAME = "deferred-thread-command";
const CATALOG_KEY = "document";
const SHELL_SNAPSHOT_CACHE_SCHEMA_VERSION = 1;

const StoredShellSnapshot = Schema.Struct({
  schemaVersion: Schema.Literal(SHELL_SNAPSHOT_CACHE_SCHEMA_VERSION),
  environmentId: EnvironmentId,
  snapshot: OrchestrationShellSnapshot,
});
const StoredShellSnapshotJson = Schema.fromJsonString(StoredShellSnapshot);
const StoredThreadSnapshot = Schema.Struct({
  schemaVersion: Schema.Literal(THREAD_CACHE_SCHEMA_VERSION),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  snapshot: OrchestrationThreadDetailSnapshot,
});
const StoredThreadSnapshotJson = Schema.fromJsonString(StoredThreadSnapshot);
const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  config: ServerConfig,
});
const StoredServerConfigJson = Schema.fromJsonString(StoredServerConfig);
const StoredVcsRefs = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  cwd: Schema.String,
  refs: VcsListRefsResult,
});
const StoredVcsRefsJson = Schema.fromJsonString(StoredVcsRefs);
const StoredDeferredThreadCommands = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  entries: DeferredThreadCommandEntriesDocument,
});
const StoredDeferredThreadCommandsJson = Schema.fromJsonString(StoredDeferredThreadCommands);
const decodeDeferredDocument = Schema.decodeUnknownSync(StoredDeferredThreadCommandsJson);
const encodeDeferredDocument = Schema.encodeSync(StoredDeferredThreadCommandsJson);
const ConnectionCatalogDocumentJson = Schema.fromJsonString(ConnectionCatalogDocument);
const decodeConnectionCatalogDocument = Schema.decodeUnknownEffect(ConnectionCatalogDocumentJson);
const encodeConnectionCatalogDocument = Schema.encodeEffect(ConnectionCatalogDocumentJson);
const decodeStoredShellSnapshot = Schema.decodeUnknownEffect(StoredShellSnapshotJson);
const encodeStoredShellSnapshot = Schema.encodeEffect(StoredShellSnapshotJson);
const decodeStoredThreadSnapshot = Schema.decodeUnknownEffect(StoredThreadSnapshotJson);
const encodeStoredThreadSnapshot = Schema.encodeEffect(StoredThreadSnapshotJson);
const decodeStoredServerConfig = Schema.decodeUnknownEffect(StoredServerConfigJson);
const encodeStoredServerConfig = Schema.encodeEffect(StoredServerConfigJson);
const decodeStoredVcsRefs = Schema.decodeUnknownEffect(StoredVcsRefsJson);
const encodeStoredVcsRefs = Schema.encodeEffect(StoredVcsRefsJson);
const decodeStoredDeferredThreadCommands = Schema.decodeUnknownEffect(
  StoredDeferredThreadCommandsJson,
);

function catalogError(operation: string, cause: unknown) {
  return new ConnectionTransientError({
    reason: "remote-unavailable",
    detail: `Could not ${operation} the local connection catalog: ${String(cause)}`,
  });
}

function persistenceError(
  operation:
    | "list-targets"
    | "register-connection"
    | "remove-connection"
    | "load-shell"
    | "save-shell"
    | "load-thread"
    | "save-thread"
    | "remove-thread"
    | "load-server-config"
    | "save-server-config"
    | "load-vcs-refs"
    | "save-vcs-refs"
    | "remove-vcs-refs"
    | "clear-vcs-refs"
    | "load-deferred-thread-commands"
    | "save-deferred-thread-command"
    | "remove-deferred-thread-command"
    | "clear-deferred-thread-commands"
    | "clear-environment",
  cause: unknown,
) {
  return new ConnectionPersistenceError({
    operation,
    message: `Could not ${operation.replaceAll("-", " ")}: ${String(cause)}`,
  });
}

const openDatabase = Effect.fn("web.connectionStorage.openDatabase")(function* () {
  return yield* Effect.callback<IDBDatabase, ConnectionTransientError>((resume, signal) => {
    if (typeof indexedDB === "undefined") {
      resume(
        Effect.fail(catalogError("open", "IndexedDB is unavailable in this browser context.")),
      );
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(CATALOG_STORE_NAME)) {
        request.result.createObjectStore(CATALOG_STORE_NAME);
      }
      if (!request.result.objectStoreNames.contains(SHELL_STORE_NAME)) {
        request.result.createObjectStore(SHELL_STORE_NAME);
      }
      if (!request.result.objectStoreNames.contains(THREAD_STORE_NAME)) {
        request.result.createObjectStore(THREAD_STORE_NAME);
      }
      if (!request.result.objectStoreNames.contains(SERVER_CONFIG_STORE_NAME)) {
        request.result.createObjectStore(SERVER_CONFIG_STORE_NAME);
      }
      if (!request.result.objectStoreNames.contains(VCS_REFS_STORE_NAME)) {
        request.result.createObjectStore(VCS_REFS_STORE_NAME);
      }
      if (!request.result.objectStoreNames.contains(DEFERRED_THREAD_COMMAND_STORE_NAME)) {
        request.result.createObjectStore(DEFERRED_THREAD_COMMAND_STORE_NAME);
      }
    });
    request.addEventListener("error", () => {
      resume(Effect.fail(catalogError("open", request.error ?? "Unknown IndexedDB error")));
    });
    request.addEventListener("success", () => {
      if (signal.aborted) {
        request.result.close();
        return;
      }
      resume(Effect.succeed(request.result));
    });
  }).pipe(Effect.catchDefect((cause) => Effect.fail(catalogError("open", cause))));
});

function readDatabaseValue(database: IDBDatabase | null, storeName: string, key: IDBValidKey) {
  if (!database) return Effect.undefined;
  return Effect.callback<unknown, ConnectionTransientError>((resume) => {
    const request = database.transaction(storeName, "readonly").objectStore(storeName).get(key);
    request.addEventListener("error", () => {
      resume(Effect.fail(catalogError("read", request.error ?? "Unknown IndexedDB read error")));
    });
    request.addEventListener("success", () => {
      resume(Effect.succeed(request.result));
    });
  }).pipe(
    Effect.catchDefect((cause) => Effect.fail(catalogError("read", cause))),
    Effect.withSpan("web.connectionStorage.readDatabaseValue"),
  );
}

function writeDatabaseValue(
  database: IDBDatabase | null,
  storeName: string,
  key: IDBValidKey,
  value: unknown,
) {
  if (!database) return Effect.void;
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    const transaction = database.transaction(storeName, "readwrite");
    transaction.addEventListener("abort", () => {
      resume(
        Effect.fail(catalogError("write", transaction.error ?? "Unknown IndexedDB write error")),
      );
    });
    transaction.addEventListener("complete", () => {
      resume(Effect.void);
    });
    transaction.objectStore(storeName).put(value, key);
  }).pipe(
    Effect.catchDefect((cause) => Effect.fail(catalogError("write", cause))),
    Effect.withSpan("web.connectionStorage.writeDatabaseValue"),
  );
}

function removeDatabaseValue(database: IDBDatabase | null, storeName: string, key: IDBValidKey) {
  if (!database) return Effect.void;
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    const transaction = database.transaction(storeName, "readwrite");
    transaction.addEventListener("abort", () => {
      resume(
        Effect.fail(catalogError("remove", transaction.error ?? "Unknown IndexedDB remove error")),
      );
    });
    transaction.addEventListener("complete", () => {
      resume(Effect.void);
    });
    transaction.objectStore(storeName).delete(key);
  }).pipe(
    Effect.catchDefect((cause) => Effect.fail(catalogError("remove", cause))),
    Effect.withSpan("web.connectionStorage.removeDatabaseValue"),
  );
}

function removeDatabaseValuesInRange(
  database: IDBDatabase | null,
  storeName: string,
  lower: string,
  upper: string,
) {
  if (!database) return Effect.void;
  return Effect.callback<void, ConnectionTransientError>((resume) => {
    const transaction = database.transaction(storeName, "readwrite");
    transaction.addEventListener("abort", () => {
      resume(
        Effect.fail(catalogError("remove", transaction.error ?? "Unknown IndexedDB cursor error")),
      );
    });
    transaction.addEventListener("complete", () => {
      resume(Effect.void);
    });
    const request = transaction.objectStore(storeName).openCursor(IDBKeyRange.bound(lower, upper));
    request.addEventListener("error", () => {
      resume(
        Effect.fail(catalogError("remove", request.error ?? "Unknown IndexedDB cursor error")),
      );
    });
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (cursor === null) {
        return;
      }
      cursor.delete();
      cursor.continue();
    });
  }).pipe(
    Effect.catchDefect((cause) => Effect.fail(catalogError("remove", cause))),
    Effect.withSpan("web.connectionStorage.removeDatabaseValuesInRange"),
  );
}

function threadCacheKey(environmentId: EnvironmentId, threadId: ThreadId) {
  return `${environmentId}:${threadId}`;
}

function vcsRefsCacheKey(environmentId: EnvironmentId, cwd: string) {
  return `${environmentId}:${cwd}`;
}

const decodeCatalog = Effect.fn("web.connectionStorage.decodeCatalog")(function* (raw: string) {
  return yield* decodeConnectionCatalogDocument(raw).pipe(
    Effect.mapError((cause) => catalogError("decode", cause)),
  );
});

const encodeCatalog = Effect.fn("web.connectionStorage.encodeCatalog")(function* (
  catalog: ConnectionCatalogDocumentType,
) {
  return yield* encodeConnectionCatalogDocument(catalog).pipe(
    Effect.mapError((cause) => catalogError("encode", cause)),
  );
});

export interface CatalogBackend {
  readonly read: Effect.Effect<string | null, ConnectionTransientError>;
  readonly write: (raw: string) => Effect.Effect<void, ConnectionTransientError>;
  readonly quarantine?: (raw: string) => Effect.Effect<void, ConnectionTransientError>;
}

function desktopCatalogBackend(): CatalogBackend | undefined {
  const bridge = window.desktopBridge;
  if (bridge?.getConnectionCatalog !== undefined && bridge.setConnectionCatalog !== undefined) {
    return {
      read: Effect.tryPromise({
        try: () => bridge.getConnectionCatalog!(),
        catch: (cause) => catalogError("load", cause),
      }),
      write: (raw) =>
        Effect.tryPromise({
          try: () => bridge.setConnectionCatalog!(raw),
          catch: (cause) => catalogError("save", cause),
        }).pipe(
          Effect.flatMap((stored) =>
            stored
              ? Effect.void
              : Effect.fail(
                  catalogError(
                    "save",
                    "Desktop secure storage is unavailable in this system context.",
                  ),
                ),
          ),
        ),
    };
  }
}

function indexedDbCatalogBackend(database: IDBDatabase): CatalogBackend {
  return {
    read: readDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY).pipe(
      Effect.map((value) => (typeof value === "string" ? value : null)),
    ),
    write: (raw) => writeDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY, raw),
    quarantine: (raw) =>
      writeDatabaseValue(database, CATALOG_STORE_NAME, `${CATALOG_KEY}:corrupt:${Date.now()}`, raw),
  };
}

interface CatalogStore {
  readonly read: Effect.Effect<ConnectionCatalogDocumentType, ConnectionTransientError>;
  readonly update: (
    transform: (catalog: ConnectionCatalogDocumentType) => ConnectionCatalogDocumentType,
  ) => Effect.Effect<void, ConnectionTransientError>;
}

export const makeCatalogStore = Effect.fn("web.connectionStorage.makeCatalogStore")(function* (
  backend: CatalogBackend,
) {
  const state = yield* Ref.make<Option.Option<ConnectionCatalogDocumentType>>(Option.none());
  const lock = yield* Semaphore.make(1);

  const loadUnlocked = Effect.fn("web.connectionStorage.loadCatalog")(function* () {
    const cached = yield* Ref.get(state);
    if (Option.isSome(cached)) {
      return cached.value;
    }
    const raw = yield* backend.read;
    let catalog = EMPTY_CONNECTION_CATALOG_DOCUMENT;
    if (raw !== null && raw.trim() !== "") {
      catalog = yield* decodeCatalog(raw).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("Discarding a corrupt web connection catalog.", {
              error: error.message,
            });
            if (backend.quarantine !== undefined) {
              yield* backend.quarantine(raw).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Could not quarantine the corrupt web connection catalog.", {
                    error: cause.message,
                  }),
                ),
              );
            }
            const encoded = yield* encodeCatalog(EMPTY_CONNECTION_CATALOG_DOCUMENT);
            yield* backend.write(encoded).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not persist the recovered web connection catalog.", {
                  error: cause.message,
                }),
              ),
            );
            return EMPTY_CONNECTION_CATALOG_DOCUMENT;
          }),
        ),
      );
    }
    yield* Ref.set(state, Option.some(catalog));
    return catalog;
  });

  const read = lock.withPermits(1)(loadUnlocked());
  const update: CatalogStore["update"] = Effect.fn("web.connectionStorage.updateCatalog")(
    function* (transform) {
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const next = transform(yield* loadUnlocked());
          yield* backend.write(yield* encodeCatalog(next));
          yield* Ref.set(state, Option.some(next));
        }),
      );
    },
  );

  return { read, update } satisfies CatalogStore;
});

export const connectionStorageLayer = Layer.effectContext(
  Effect.gen(function* () {
    const desktopBackend = desktopCatalogBackend();
    const open = desktopBackend ? openDatabase().pipe(Effect.timeout("3 seconds")) : openDatabase();
    const scopedDatabase = Effect.acquireRelease(
      open,
      (database) => Effect.sync(() => database.close()),
      { interruptible: true },
    );
    // Desktop keeps its connection catalog in secure storage. The renderer's
    // IndexedDB is only needed for snapshots and the durable command queue.
    const { database, backend } = desktopBackend
      ? yield* scopedDatabase.pipe(
          Effect.map((database) => ({ database, backend: desktopBackend })),
          Effect.catch((error) =>
            Effect.logWarning(
              "Desktop IndexedDB is unavailable. Loading chats from the server.",
            ).pipe(
              Effect.annotateLogs({ error: error.message }),
              Effect.as({ database: null, backend: desktopBackend }),
            ),
          ),
        )
      : yield* scopedDatabase.pipe(
          Effect.map((database) => ({ database, backend: indexedDbCatalogBackend(database) })),
        );
    const catalog = yield* makeCatalogStore(backend);
    const deferredThreadCommandLock = yield* Semaphore.make(1);

    const targetStore = ConnectionTargetStore.of({
      list: catalog.read.pipe(
        Effect.map((document) => document.targets),
        Effect.mapError((cause) => persistenceError("list-targets", cause)),
      ),
    });
    const registrationStore = ConnectionRegistrationStore.of({
      register: (registration) =>
        catalog
          .update((document) => registerConnectionInCatalog(document, registration))
          .pipe(Effect.mapError((cause) => persistenceError("register-connection", cause))),
      remove: (target) =>
        catalog
          .update((document) => removeConnectionFromCatalog(document, target))
          .pipe(Effect.mapError((cause) => persistenceError("remove-connection", cause))),
    });
    const profileStore = ProfileStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.profiles.find((profile) => profile.connectionId === connectionId),
            ),
          ),
        ),
      put: (profile) =>
        catalog.update((document) => ({
          ...document,
          profiles: replaceCatalogValue(document.profiles, (value) => value.connectionId, profile),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          profiles: removeCatalogValue(
            document.profiles,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const credentialStore = CredentialStore.make({
      get: (connectionId) =>
        catalog.read.pipe(
          Effect.map((document) =>
            Option.fromUndefinedOr(
              document.credentials.find((entry) => entry.connectionId === connectionId)?.credential,
            ),
          ),
        ),
      put: (connectionId, credential) =>
        catalog.update((document) => ({
          ...document,
          credentials: replaceCatalogValue(document.credentials, (value) => value.connectionId, {
            connectionId,
            credential,
          }),
        })),
      remove: (connectionId) =>
        catalog.update((document) => ({
          ...document,
          credentials: removeCatalogValue(
            document.credentials,
            (value) => value.connectionId,
            connectionId,
          ),
        })),
    });
    const cacheStore = EnvironmentCacheStore.of({
      loadShell: (environmentId) =>
        readDatabaseValue(database, SHELL_STORE_NAME, environmentId).pipe(
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeed(Option.none());
            }
            return decodeStoredShellSnapshot(raw).pipe(
              Effect.mapError((cause) => persistenceError("load-shell", cause)),
              Effect.map((stored) =>
                stored.environmentId === environmentId
                  ? Option.some(stored.snapshot)
                  : Option.none(),
              ),
            );
          }),
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("load-shell", cause),
          ),
        ),
      saveShell: (environmentId, snapshot) =>
        Effect.gen(function* () {
          if (!database) return;
          const encoded = yield* encodeStoredShellSnapshot({
            schemaVersion: SHELL_SNAPSHOT_CACHE_SCHEMA_VERSION,
            environmentId,
            snapshot,
          }).pipe(Effect.mapError((cause) => persistenceError("save-shell", cause)));
          yield* writeDatabaseValue(database, SHELL_STORE_NAME, environmentId, encoded);
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-shell", cause),
          ),
        ),
      loadServerConfig: (environmentId) =>
        readDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId).pipe(
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeed(Option.none());
            }
            return decodeStoredServerConfig(raw).pipe(
              Effect.mapError((cause) => persistenceError("load-server-config", cause)),
              Effect.map((stored) =>
                stored.environmentId === environmentId ? Option.some(stored.config) : Option.none(),
              ),
            );
          }),
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("load-server-config", cause),
          ),
        ),
      saveServerConfig: (environmentId, config) =>
        Effect.gen(function* () {
          if (!database) return;
          const encoded = yield* encodeStoredServerConfig({
            schemaVersion: 1,
            environmentId,
            config,
          }).pipe(Effect.mapError((cause) => persistenceError("save-server-config", cause)));
          yield* writeDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId, encoded);
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-server-config", cause),
          ),
        ),
      loadThread: (environmentId, threadId) =>
        Effect.gen(function* () {
          const key = threadCacheKey(environmentId, threadId);
          const raw = yield* readDatabaseValue(database, THREAD_STORE_NAME, key);
          if (raw === undefined) return Option.none();
          const discard = removeDatabaseValue(database, THREAD_STORE_NAME, key).pipe(
            Effect.catch(() => Effect.void),
            Effect.as(Option.none<OrchestrationThreadDetailSnapshot>()),
          );
          if (typeof raw !== "string" || !isCurrentThreadCachePayload(raw)) {
            return yield* discard;
          }
          return yield* decodeStoredThreadSnapshot(raw).pipe(
            Effect.flatMap((stored) =>
              stored.environmentId === environmentId &&
              stored.threadId === threadId &&
              stored.snapshot.thread.id === threadId
                ? Effect.succeed(Option.some(stored.snapshot))
                : discard,
            ),
            Effect.catch(() => discard),
          );
        }).pipe(Effect.mapError((cause) => persistenceError("load-thread", cause))),
      saveThread: (environmentId, snapshot) =>
        Effect.gen(function* () {
          if (!database) return;
          const encoded = yield* encodeStoredThreadSnapshot({
            schemaVersion: THREAD_CACHE_SCHEMA_VERSION,
            environmentId,
            threadId: snapshot.thread.id,
            snapshot,
          }).pipe(Effect.mapError((cause) => persistenceError("save-thread", cause)));
          if (encoded.length > THREAD_CACHE_MAX_CHARS) {
            yield* removeDatabaseValue(
              database,
              THREAD_STORE_NAME,
              threadCacheKey(environmentId, snapshot.thread.id),
            );
            return;
          }
          yield* writeDatabaseValue(
            database,
            THREAD_STORE_NAME,
            threadCacheKey(environmentId, snapshot.thread.id),
            encoded,
          );
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-thread", cause),
          ),
        ),
      loadVcsRefs: (environmentId, cwd) =>
        readDatabaseValue(database, VCS_REFS_STORE_NAME, vcsRefsCacheKey(environmentId, cwd)).pipe(
          Effect.flatMap((raw) => {
            if (typeof raw !== "string") {
              return Effect.succeed(Option.none());
            }
            return decodeStoredVcsRefs(raw).pipe(
              Effect.mapError((cause) => persistenceError("load-vcs-refs", cause)),
              Effect.map((stored) =>
                stored.environmentId === environmentId && stored.cwd === cwd
                  ? Option.some(stored.refs)
                  : Option.none(),
              ),
            );
          }),
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("load-vcs-refs", cause),
          ),
        ),
      saveVcsRefs: (environmentId, cwd, refs) =>
        Effect.gen(function* () {
          if (!database) return;
          const encoded = yield* encodeStoredVcsRefs({
            schemaVersion: 1,
            environmentId,
            cwd,
            refs,
          }).pipe(Effect.mapError((cause) => persistenceError("save-vcs-refs", cause)));
          yield* writeDatabaseValue(
            database,
            VCS_REFS_STORE_NAME,
            vcsRefsCacheKey(environmentId, cwd),
            encoded,
          );
        }).pipe(
          Effect.mapError((cause) =>
            cause._tag === "ConnectionPersistenceError"
              ? cause
              : persistenceError("save-vcs-refs", cause),
          ),
        ),
      removeVcsRefs: (environmentId, cwd) =>
        removeDatabaseValue(
          database,
          VCS_REFS_STORE_NAME,
          vcsRefsCacheKey(environmentId, cwd),
        ).pipe(Effect.mapError((cause) => persistenceError("remove-vcs-refs", cause))),
      clearVcsRefs: (environmentId) =>
        removeDatabaseValuesInRange(
          database,
          VCS_REFS_STORE_NAME,
          `${environmentId}:`,
          `${environmentId}:\uffff`,
        ).pipe(Effect.mapError((cause) => persistenceError("clear-vcs-refs", cause))),
      removeThread: (environmentId, threadId) =>
        removeDatabaseValue(
          database,
          THREAD_STORE_NAME,
          threadCacheKey(environmentId, threadId),
        ).pipe(Effect.mapError((cause) => persistenceError("remove-thread", cause))),
      clear: (environmentId) =>
        Effect.all(
          [
            removeDatabaseValue(database, SHELL_STORE_NAME, environmentId),
            removeDatabaseValuesInRange(
              database,
              THREAD_STORE_NAME,
              `${environmentId}:`,
              `${environmentId}:\uffff`,
            ),
            removeDatabaseValue(database, SERVER_CONFIG_STORE_NAME, environmentId),
            removeDatabaseValuesInRange(
              database,
              VCS_REFS_STORE_NAME,
              `${environmentId}:`,
              `${environmentId}:\uffff`,
            ),
          ],
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.mapError((cause) => persistenceError("clear-environment", cause))),
    });

    const loadDeferredThreadCommands = Effect.fn(
      "web.connectionStorage.loadDeferredThreadCommands",
    )(
      function* (environmentId: EnvironmentId) {
        const raw = yield* readDatabaseValue(
          database,
          DEFERRED_THREAD_COMMAND_STORE_NAME,
          environmentId,
        );
        if (typeof raw !== "string") {
          return [] as ReadonlyArray<DeferredThreadCommandEntry>;
        }
        const stored = yield* decodeStoredDeferredThreadCommands(raw);
        if (stored.environmentId !== environmentId) {
          return [];
        }
        return stored.entries.flatMap((entry) =>
          isDeferredThreadCommand(entry.command)
            ? [
                {
                  command: entry.command,
                  enqueuedAt: entry.enqueuedAt,
                  ...(entry.thread ? { thread: entry.thread } : {}),
                  ...(entry.before ? { before: entry.before } : {}),
                  ...(entry.error ? { error: entry.error } : {}),
                  ...(entry.accepted ? { accepted: true } : {}),
                  ...(entry.afterReply ? { afterReply: entry.afterReply } : {}),
                },
              ]
            : [],
        );
      },
      Effect.mapError((cause) => persistenceError("load-deferred-thread-commands", cause)),
    );
    const mutateDeferredThreadCommands = (
      environmentId: EnvironmentId,
      update: (
        entries: ReadonlyArray<DeferredThreadCommandEntry>,
      ) => ReadonlyArray<DeferredThreadCommandEntry>,
      operation: "save-deferred-thread-command" | "remove-deferred-thread-command",
    ) =>
      Effect.callback<void, ConnectionPersistenceError>((resume) => {
        if (!database) {
          resume(Effect.fail(persistenceError(operation, "Desktop IndexedDB is unavailable.")));
          return;
        }
        // One read/write transaction serializes different browser tabs too. A
        // process-local semaphore cannot protect an IndexedDB read/modify/write.
        const transaction = database.transaction(DEFERRED_THREAD_COMMAND_STORE_NAME, "readwrite");
        const objectStore = transaction.objectStore(DEFERRED_THREAD_COMMAND_STORE_NAME);
        let failure: unknown;
        transaction.addEventListener("abort", () =>
          resume(Effect.fail(persistenceError(operation, failure ?? transaction.error))),
        );
        transaction.addEventListener("complete", () => resume(Effect.void));
        const read = objectStore.get(environmentId);
        read.addEventListener("success", () => {
          try {
            const stored =
              typeof read.result === "string" ? decodeDeferredDocument(read.result) : null;
            const current =
              stored?.environmentId === environmentId
                ? stored.entries.filter((entry): entry is DeferredThreadCommandEntry =>
                    isDeferredThreadCommand(entry.command),
                  )
                : [];
            const encoded = encodeDeferredDocument({
              schemaVersion: 1,
              environmentId,
              entries: update(current),
            });
            objectStore.put(encoded, environmentId);
          } catch (cause) {
            failure = cause;
            transaction.abort();
          }
        });
      }).pipe(Effect.catchDefect((cause) => Effect.fail(persistenceError(operation, cause))));

    const deferredThreadCommandStore = DeferredThreadCommandStore.of({
      list: (environmentId) =>
        deferredThreadCommandLock.withPermits(1)(loadDeferredThreadCommands(environmentId)),
      enqueue: (environmentId, entry) =>
        mutateDeferredThreadCommands(
          environmentId,
          (current) => compactDeferredThreadCommands(current, entry),
          "save-deferred-thread-command",
        ),
      remove: (environmentId, commandId) =>
        mutateDeferredThreadCommands(
          environmentId,
          (current) => current.filter((entry) => entry.command.commandId !== commandId),
          "remove-deferred-thread-command",
        ),
      clear: (environmentId) =>
        database
          ? removeDatabaseValue(database, DEFERRED_THREAD_COMMAND_STORE_NAME, environmentId).pipe(
              Effect.mapError((cause) => persistenceError("clear-deferred-thread-commands", cause)),
            )
          : Effect.fail(
              persistenceError(
                "clear-deferred-thread-commands",
                "Desktop IndexedDB is unavailable.",
              ),
            ),
    });

    return Context.make(ConnectionTargetStore, targetStore).pipe(
      Context.add(ConnectionRegistrationStore, registrationStore),
      Context.add(ProfileStore.ConnectionProfileStore, profileStore),
      Context.add(CredentialStore.ConnectionCredentialStore, credentialStore),
      Context.add(EnvironmentCacheStore, cacheStore),
      Context.add(DeferredThreadCommandStore, deferredThreadCommandStore),
    );
  }),
);
