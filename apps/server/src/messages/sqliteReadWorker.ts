// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/**
 * Runs read-only `node:sqlite` queries against external macOS databases
 * (Messages `chat.db`, Contacts `AddressBook-v22.abcddb`, and `TCC.db`) on a
 * dedicated worker thread so large table scans and SQLite busy waits never
 * stall the server's main event loop.
 */
import type * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

export type SqliteReadRow = Record<string, NodeSqlite.SQLOutputValue>;

export interface SqliteReadQuery {
  readonly sql: string;
  readonly params?: ReadonlyArray<NodeSqlite.SQLInputValue>;
  /** Return an empty row list instead of failing the batch when a table/column is absent. */
  readonly ignoreError?: boolean;
}

interface WorkerRequest {
  readonly id: number;
  readonly dbPath: string;
  readonly queries: ReadonlyArray<SqliteReadQuery>;
}

type WorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly results: ReadonlyArray<ReadonlyArray<SqliteReadRow>>;
    }
  | { readonly id: number; readonly ok: false; readonly message: string };

const WORKER_IDLE_TTL_MS = 30_000;

const SQLITE_READ_WORKER_SOURCE = String.raw`
const { parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

parentPort.on("message", (request) => {
  let database;
  try {
    database = new DatabaseSync(request.dbPath, { readOnly: true });
    const results = [];
    for (const query of request.queries) {
      try {
        const statement = database.prepare(query.sql);
        const rows = Array.isArray(query.params) && query.params.length > 0
          ? statement.all(...query.params)
          : statement.all();
        results.push(rows.map((row) => ({ ...row })));
      } catch (queryError) {
        if (query.ignoreError) {
          results.push([]);
        } else {
          throw queryError;
        }
      }
    }
    parentPort.postMessage({ id: request.id, ok: true, results });
  } catch (error) {
    parentPort.postMessage({
      id: request.id,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try {
      database?.close();
    } catch {
      // Ignore close errors after failed open/query.
    }
  }
});
`;

interface PendingRequest {
  readonly resolve: (results: ReadonlyArray<ReadonlyArray<SqliteReadRow>>) => void;
  readonly reject: (error: Error) => void;
}

let activeWorker: NodeWorkerThreads.Worker | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 1;
const pending = new Map<number, PendingRequest>();

const clearIdleTimer = () => {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
};

const scheduleIdleReap = () => {
  clearIdleTimer();
  if (activeWorker === null || pending.size > 0) return;
  const workerRef = activeWorker;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeWorker === workerRef && pending.size === 0) {
      activeWorker = null;
      void workerRef.terminate();
    }
  }, WORKER_IDLE_TTL_MS);
  idleTimer.unref?.();
};

const failAllPending = (message: string) => {
  for (const [id, entry] of pending) {
    pending.delete(id);
    entry.reject(new Error(message));
  }
};

const ensureWorker = (): NodeWorkerThreads.Worker => {
  if (activeWorker !== null) return activeWorker;
  const worker = new NodeWorkerThreads.Worker(SQLITE_READ_WORKER_SOURCE, { eval: true });
  worker.unref();
  worker.on("message", (response: WorkerResponse) => {
    const entry = pending.get(response.id);
    if (entry === undefined) return;
    pending.delete(response.id);
    if (response.ok) {
      entry.resolve(response.results);
    } else {
      entry.reject(new Error(response.message));
    }
    scheduleIdleReap();
  });
  worker.on("error", (error) => {
    if (activeWorker === worker) activeWorker = null;
    clearIdleTimer();
    failAllPending(error instanceof Error ? error.message : String(error));
  });
  worker.on("exit", (code) => {
    if (activeWorker === worker) activeWorker = null;
    clearIdleTimer();
    if (pending.size > 0) {
      failAllPending(`SQLite read worker exited unexpectedly (code ${code}).`);
    }
  });
  activeWorker = worker;
  return worker;
};

/** Executes a batch of read-only SQLite queries against `dbPath` on a background worker thread. */
export const querySqliteReadOnly = (
  dbPath: string,
  queries: ReadonlyArray<SqliteReadQuery>,
): Promise<ReadonlyArray<ReadonlyArray<SqliteReadRow>>> => {
  if (queries.length === 0) return Promise.resolve([]);
  clearIdleTimer();
  const worker = ensureWorker();
  const id = nextRequestId++;
  return new Promise<ReadonlyArray<ReadonlyArray<SqliteReadRow>>>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const request: WorkerRequest = { id, dbPath, queries };
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node Worker.postMessage has no targetOrigin argument.
      worker.postMessage(request);
    } catch (error) {
      pending.delete(id);
      scheduleIdleReap();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
};

/** Terminates any idle or active read-only SQLite worker (primarily for tests). */
export const terminateSqliteReadWorker = async (): Promise<void> => {
  clearIdleTimer();
  const worker = activeWorker;
  activeWorker = null;
  if (worker === null) return;
  failAllPending("SQLite read worker terminated.");
  await worker.terminate();
};
