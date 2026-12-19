// @effect-diagnostics nodeBuiltinImport:off - node:sqlite runs in a worker thread so slow startup migrations leave the main event loop free to answer HTTP 503 startup probes.
import * as NodeWorkerThreads from "node:worker_threads";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { identity } from "effect/Function";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as Reactivity from "effect/unstable/reactivity/Reactivity";
import * as Client from "effect/unstable/sql/SqlClient";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { SqlError, classifySqliteError } from "effect/unstable/sql/SqlError";
import * as Statement from "effect/unstable/sql/Statement";

import {
  type SqliteClientConfig,
  UnsupportedNodeSqliteOperationError,
  UnsupportedNodeSqliteVersionError,
} from "./NodeSqliteClient.ts";

const ATTR_DB_SYSTEM_NAME = "db.system.name";
const RELEASE_TIMEOUT = Duration.seconds(2);

const WORKER_SOURCE = String.raw`
const { parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");

let db = null;
const preparedCache = new Map();
const hasRowsCache = new WeakMap();

const serializeError = (cause) => {
  if (cause && typeof cause === "object") {
    return {
      message: typeof cause.message === "string" ? cause.message : String(cause),
      code: typeof cause.code === "string" ? cause.code : undefined,
      errcode: typeof cause.errcode === "number" ? cause.errcode : undefined,
      errstr: typeof cause.errstr === "string" ? cause.errstr : undefined,
    };
  }
  return { message: String(cause) };
};

const getHasRows = (statement) => {
  const cached = hasRowsCache.get(statement);
  if (cached !== undefined) return cached;
  const value = statement.columns().length > 0;
  hasRowsCache.set(statement, value);
  return value;
};

const prepareStatement = (sql, useCache) => {
  if (useCache) {
    const cached = preparedCache.get(sql);
    if (cached !== undefined) return cached;
  }
  const statement = db.prepare(sql);
  if (useCache) {
    if (preparedCache.size >= 200) {
      preparedCache.clear();
    }
    preparedCache.set(sql, statement);
  }
  return statement;
};

parentPort.on("message", (request) => {
  try {
    let value = null;
    if (request.op === "open") {
      db = new DatabaseSync(request.filename, {
        readOnly: Boolean(request.readonly),
        allowExtension: Boolean(request.allowExtension),
      });
    } else if (request.op === "close") {
      preparedCache.clear();
      if (db !== null) {
        db.close();
        db = null;
      }
    } else if (request.op === "rollback") {
      if (db !== null && db.isTransaction !== false) {
        for (const sql of request.statements) {
          db.exec(sql);
        }
      }
    } else if (request.op === "execute") {
      if (db === null) throw new Error("The SQLite migration worker connection is closed.");
      const statement = prepareStatement(request.sql, Boolean(request.useCache));
      statement.setReadBigInts(Boolean(request.safeIntegers));
      const params = Array.isArray(request.params) ? request.params : [];
      const hasRows = getHasRows(statement);
      if (request.values) {
        if (hasRows) {
          statement.setReturnArrays(true);
          try {
            value = statement.all(...params);
          } finally {
            statement.setReturnArrays(false);
          }
        } else {
          statement.run(...params);
          value = [];
        }
      } else if (hasRows) {
        value = statement.all(...params).map((row) => ({ ...row }));
      } else {
        const result = statement.run(...params);
        value = request.raw ? result : [];
      }
    } else {
      throw new Error("Unsupported migration worker op: " + String(request.op));
    }
    parentPort.postMessage({ id: request.id, ok: true, value });
  } catch (cause) {
    parentPort.postMessage({
      id: request.id,
      ok: false,
      error: serializeError(cause),
    });
  }
});
`;

interface SerializedSqliteError {
  readonly message: string;
  readonly code?: string | undefined;
  readonly errcode?: number | undefined;
  readonly errstr?: string | undefined;
}

type WorkerRequest =
  | {
      readonly op: "open";
      readonly filename: string;
      readonly readonly?: boolean | undefined;
      readonly allowExtension?: boolean | undefined;
    }
  | { readonly op: "close" }
  | { readonly op: "rollback"; readonly statements: ReadonlyArray<string> }
  | {
      readonly op: "execute";
      readonly sql: string;
      readonly params: ReadonlyArray<unknown>;
      readonly useCache: boolean;
      readonly raw: boolean;
      readonly values: boolean;
      readonly safeIntegers: boolean;
    };

type WorkerResponse =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly id: number; readonly ok: false; readonly error: SerializedSqliteError };

const reconstructSqliteError = (serialized: SerializedSqliteError): Error => {
  const err = new Error(serialized.message) as Error & {
    code?: string;
    errcode?: number;
    errstr?: string;
  };
  if (serialized.code !== undefined) err.code = serialized.code;
  if (serialized.errcode !== undefined) err.errcode = serialized.errcode;
  if (serialized.errstr !== undefined) err.errstr = serialized.errstr;
  return err;
};

const checkNodeSqliteCompat = () => {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const supported = (major === 22 && minor >= 16) || (major === 23 && minor >= 11) || major >= 24;

  if (!supported) {
    return Effect.die(
      new UnsupportedNodeSqliteVersionError({
        nodeVersion: process.versions.node,
        requirement: "Node.js >=22.16, >=23.11, or >=24",
      }),
    );
  }
  return Effect.void;
};

/**
 * Opens a `SqlClient` backed by `node:sqlite` running inside a dedicated
 * worker thread. Used during server startup migrations so multi-minute DDL
 * (such as building full-table expression indexes on a multi-gigabyte
 * `state.sqlite`) never freezes the main Node event loop or prevents HTTP
 * startup readiness probes from receiving `503` + `x-solla-startup-stage`.
 */
export const makeWorkerSqliteClient = Effect.fn("makeWorkerSqliteClient")(function* (
  options: SqliteClientConfig,
): Effect.fn.Return<Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> {
  yield* checkNodeSqliteCompat();

  const compiler = Statement.makeCompilerSqlite(options.transformQueryNames);
  const transformRows = options.transformResultNames
    ? Statement.defaultTransforms(options.transformResultNames).array
    : undefined;

  const worker = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeWorkerThreads.Worker(WORKER_SOURCE, { eval: true })),
    (started) =>
      Effect.promise(() => started.terminate()).pipe(
        Effect.timeout(RELEASE_TIMEOUT),
        Effect.ignore,
      ),
  );

  const pending = new Map<number, (response: WorkerResponse) => void>();
  let stopped: string | null = null;
  let nextId = 1;

  const stop = (reason: string) => {
    if (stopped !== null) return;
    stopped = reason;
    for (const [id, settle] of pending) {
      pending.delete(id);
      settle({ id, ok: false, error: { message: reason } });
    }
  };

  worker.on("message", (response: WorkerResponse) => {
    const settle = pending.get(response.id);
    pending.delete(response.id);
    settle?.(response);
  });
  worker.on("error", (cause) => stop(`The migration worker failed: ${String(cause)}`));
  worker.on("exit", (code) => stop(`The migration worker stopped (${code}).`));

  const send = (operation: string, message: WorkerRequest) =>
    Effect.callback<unknown, SqlError>((resume) => {
      if (stopped !== null) {
        resume(
          Effect.fail(
            new SqlError({
              reason: classifySqliteError(new Error(stopped), {
                message: `Failed to ${operation}`,
                operation,
              }),
            }),
          ),
        );
        return;
      }
      const id = nextId++;
      pending.set(id, (response) => {
        if (response.ok) {
          resume(Effect.succeed(response.value));
          return;
        }
        resume(
          Effect.fail(
            new SqlError({
              reason: classifySqliteError(reconstructSqliteError(response.error), {
                message: `Failed to ${operation}`,
                operation,
              }),
            }),
          ),
        );
      });
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- a Node worker thread, not a window.
      worker.postMessage({ ...message, id });
      return Effect.sync(() => {
        pending.delete(id);
      });
    });

  yield* Effect.acquireRelease(
    send("open", {
      op: "open",
      filename: options.filename,
      readonly: options.readonly ?? false,
      allowExtension: options.allowExtension ?? false,
    }),
    () => send("close", { op: "close" }).pipe(Effect.timeout(RELEASE_TIMEOUT), Effect.ignore),
  );

  const exec = <T>(
    sql: string,
    params: ReadonlyArray<unknown>,
    opts: { readonly useCache: boolean; readonly raw: boolean; readonly values: boolean },
  ) =>
    Effect.withFiber<T, SqlError>((fiber) => {
      const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
      return send("execute", {
        op: "execute",
        sql,
        params,
        useCache: opts.useCache,
        raw: opts.raw,
        values: opts.values,
        safeIntegers,
      }) as Effect.Effect<T, SqlError>;
    });

  const connection = identity<Connection>({
    execute(sql, params, rowTransform) {
      const effect = exec<ReadonlyArray<Record<string, unknown>>>(sql, params, {
        useCache: true,
        raw: false,
        values: false,
      });
      return rowTransform ? Effect.map(effect, rowTransform) : effect;
    },
    executeRaw(sql, params) {
      return exec(sql, params, {
        useCache: true,
        raw: true,
        values: false,
      });
    },
    executeValues(sql, params) {
      return exec(sql, params, {
        useCache: true,
        raw: false,
        values: true,
      });
    },
    executeValuesUnprepared(sql, params) {
      return exec(sql, params ?? [], {
        useCache: false,
        raw: false,
        values: true,
      });
    },
    executeUnprepared(sql, params, rowTransform) {
      const effect = exec<ReadonlyArray<Record<string, unknown>>>(sql, params ?? [], {
        useCache: false,
        raw: false,
        values: false,
      });
      return rowTransform ? Effect.map(effect, rowTransform) : effect;
    },
    executeStream(_sql, _params) {
      return Stream.die(new UnsupportedNodeSqliteOperationError());
    },
  });

  const semaphore = yield* Semaphore.make(1);
  const acquirer = semaphore.withPermits(1)(Effect.succeed(connection));
  const transactionAcquirer = Effect.uninterruptibleMask((restore) => {
    const fiber = Fiber.getCurrent()!;
    const scope = Context.getUnsafe(fiber.context, Scope.Scope);
    return Effect.as(
      Effect.tap(restore(semaphore.take(1)), () => Scope.addFinalizer(scope, semaphore.release(1))),
      connection,
    );
  });

  const spanAttributes = {
    ...options.spanAttributes,
    [ATTR_DB_SYSTEM_NAME]: "sqlite",
  };
  const client = yield* Client.make({
    acquirer,
    compiler,
    transactionAcquirer,
    spanAttributes: Object.entries(spanAttributes),
    transformRows,
  });

  const control = (sql: string) =>
    connection.executeUnprepared(sql, [], undefined).pipe(Effect.asVoid);

  const withTransaction: Client.SqlClient["withTransaction"] = (body) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.useSpan("sql.transaction", { kind: "client", attributes: spanAttributes }, (span) =>
        Effect.gen(function* () {
          const parent = yield* Effect.serviceOption(client.transactionService);
          const depth = Option.isSome(parent) ? parent.value[1] + 1 : 0;
          const savepoint = `effect_sql_${depth}`;
          const mark = (event: string) =>
            Effect.map(Clock.currentTimeNanos, (now) => span.event(event, now));
          const rollback = send("rollback", {
            op: "rollback",
            statements:
              depth === 0
                ? ["ROLLBACK"]
                : [`ROLLBACK TO SAVEPOINT ${savepoint}`, `RELEASE SAVEPOINT ${savepoint}`],
          }).pipe(Effect.asVoid);
          const run = Effect.gen(function* () {
            yield* control(
              depth === 0
                ? options.readonly
                  ? "BEGIN"
                  : "BEGIN IMMEDIATE"
                : `SAVEPOINT ${savepoint}`,
            );
            return yield* restore(body).pipe(
              Effect.provideService(client.transactionService, [connection, depth]),
              Effect.withParentSpan(span),
              Effect.tap(() =>
                mark(depth === 0 ? "db.transaction.commit" : "db.transaction.savepoint").pipe(
                  Effect.andThen(
                    control(depth === 0 ? "COMMIT" : `RELEASE SAVEPOINT ${savepoint}`),
                  ),
                ),
              ),
              Effect.onExit((exit) =>
                Exit.isFailure(exit)
                  ? mark("db.transaction.rollback").pipe(Effect.andThen(rollback))
                  : Effect.void,
              ),
            );
          });
          if (depth > 0) return yield* run;

          const scope = yield* Scope.make();
          return yield* Scope.provide(transactionAcquirer, scope).pipe(
            Effect.andThen(run),
            Effect.onExit((exit) => Scope.close(scope, exit)),
          );
        }),
      ),
    );

  return Object.assign(client, { withTransaction });
});
