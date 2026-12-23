import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/unstable/encoding/Ndjson";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import { lowerSpawnedJob } from "../../../process/processPriority.ts";
import type { ProviderAdapterRequestError } from "../../Errors.ts";
import {
  encodeMuseFrame,
  museModelsFromCatalog,
  type MuseModelCatalogEntry,
  museServeArgs,
  parseMuseMessage,
  MUSE_CLIENT_NAME,
  MUSE_VERIFIED_SCHEMA_FINGERPRINT,
} from "../../museProtocol.ts";
import {
  asRecord,
  MAX_SPEND_BACKFILL_PAGES,
  stringField,
  type MuseHostRuntime,
  type SessionContext,
} from "./hostRuntime.ts";
import type { MuseViewSync } from "./viewSync.ts";

export function makeMuseHostConnection(runtime: MuseHostRuntime, viewSync: MuseViewSync) {
  const {
    config,
    spawner,
    scope,
    sessions,
    pending,
    connectionMutex,
    outbox,
    costByModel,
    getConnection,
    setConnection,
    setSessionMcpAvailable,
    now,
    base,
    emit,
    error,
    write,
    notify,
    request,
    failAllPendingSteers,
    emitSpend,
    addCompletionSpend,
    closeOwnedHandle,
  } = runtime;
  const { onNotification } = viewSync;

  // ── Connection ──────────────────────────────────────────────────────────

  let connectionScope: Scope.Closeable | null = null;

  const disconnectUnlocked = Effect.fn("MuseAdapter.disconnect")(function* () {
    const detail = "The Muse session host was recycled.";
    for (const [id, deferred] of pending) {
      pending.delete(id);
      Deferred.doneUnsafe(deferred, Effect.fail(error("read", detail)));
    }
    const handle = getConnection();
    const activeScope = connectionScope;
    connectionScope = null;
    setConnection(null);
    if (handle) {
      yield* handle.kill().pipe(
        Effect.andThen(handle.exitCode),
        Effect.timeout("2 seconds"),
        Effect.catch(() => handle.kill({ killSignal: "SIGKILL" })),
        Effect.ignore,
      );
    }
    if (activeScope) {
      yield* Scope.close(activeScope, Exit.void).pipe(Effect.ignore);
    }
    // Drain any stale frames left in the outbox so a subsequent connect() never
    // delivers them to the new Muse process.
    yield* Queue.clear(outbox).pipe(Effect.ignore);
  });

  const disconnect = () => disconnectUnlocked().pipe(connectionMutex.withPermit);

  const connect = Effect.fn("MuseAdapter.connect")(function* () {
    if (getConnection()) return;
    yield* Queue.clear(outbox).pipe(Effect.ignore);
    const args = museServeArgs({ trustWorkspace: config.trustWorkspace ?? false });
    if (config.disableSandbox) args.push("--disable-sandbox");
    const command = yield* resolveSpawnCommand(config.binaryPath, args, {
      env: config.environment,
    }).pipe(
      Effect.mapError((cause) =>
        error("connect", `Could not resolve the Muse binary: ${String(cause)}`),
      ),
    );
    const connScope = yield* Scope.fork(scope);
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(command.command, command.args, {
          shell: command.shell,
          cwd: config.cwd,
          env: config.environment,
          extendEnv: false,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: "2 seconds",
        }),
      )
      .pipe(
        Effect.tap(lowerSpawnedJob(command)),
        // Own the subprocess and its I/O fibers in a per-connection child scope
        // so recycling tears them down cleanly without leaking onto adapter scope.
        Effect.provideService(Scope.Scope, connScope),
        Effect.onError(() => Scope.close(connScope, Exit.void).pipe(Effect.ignore)),
        Effect.mapError((cause) =>
          error("connect", `Could not start the Muse session host: ${String(cause)}`),
        ),
      );
    connectionScope = connScope;
    setConnection(handle);

    yield* Effect.gen(function* () {
      yield* Stream.fromQueue(outbox).pipe(
        Stream.encodeText,
        Stream.run(handle.stdin),
        Effect.ignore,
        Effect.forkIn(connScope),
      );

      // Nothing answers once the read loop is gone -- the host exited, or this
      // scope is closing and interrupted the loop ahead of the finalizers that
      // still want to talk to the host. Every request and steer waiting on an
      // answer would otherwise sit out the full request timeout.
      const abandonWaiters = Effect.gen(function* () {
        // A protocol reader can fail while its process is still alive. Stop
        // that exact owned process before publishing the recoverable failure.
        if (getConnection() !== handle) return;
        setConnection(null);
        const stopped = yield* closeOwnedHandle(handle);
        const detail = stopped
          ? "The Muse session host is no longer answering."
          : "[muse-progress-timeout] The Muse protocol stream failed and its host exit could not be confirmed. Check the host before resuming.";
        for (const [id, deferred] of pending) {
          pending.delete(id);
          Deferred.doneUnsafe(deferred, Effect.fail(error("read", detail)));
        }
        for (const context of sessions.values()) {
          const turnId = context.activeTurnId;
          context.activeTurnId = null;
          failAllPendingSteers(context, detail);
          context.session = {
            ...context.session,
            status: "closed",
            activeTurnId: undefined,
            updatedAt: now(),
            lastError: detail,
          };
          emit({
            ...base(context.session.threadId, turnId ?? undefined),
            type: "runtime.error",
            payload: { message: detail },
          });
          if (turnId)
            emit({
              ...base(context.session.threadId, turnId),
              type: "turn.completed",
              payload: { state: "failed", errorMessage: detail },
            });
          emit({
            ...base(context.session.threadId),
            type: "session.exited",
            payload: { reason: detail, recoverable: true, exitKind: "error" },
          });
        }
      });
      yield* handle.stdout.pipe(
        Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
        Stream.runForEach((value) =>
          Effect.suspend(() => {
            const message = parseMuseMessage(value);
            if (!message) return Effect.void;
            if (message.kind === "notification") {
              return onNotification(message.method, message.params);
            }
            if (message.kind === "request") {
              const notificationMethod =
                message.method === "approval/request"
                  ? "approval/requested"
                  : message.method === "userInput/request"
                    ? "userInput/requested"
                    : undefined;
              if (!notificationMethod) {
                return write(
                  encodeMuseFrame({
                    jsonrpc: "2.0",
                    id: message.id,
                    error: {
                      code: -32601,
                      message: `method not found: ${message.method}`,
                      data: { kind: "methodNotFound" },
                    },
                  }),
                );
              }
              return onNotification(notificationMethod, message.params).pipe(
                Effect.andThen(
                  write(encodeMuseFrame({ jsonrpc: "2.0", id: message.id, result: {} })),
                ),
              );
            }
            if (message.kind === "result") {
              const deferred = pending.get(message.id);
              if (deferred) Deferred.doneUnsafe(deferred, Effect.succeed(message.result));
              return Effect.void;
            }
            if (message.kind === "error") {
              const deferred = pending.get(message.id);
              if (deferred) {
                Deferred.doneUnsafe(
                  deferred,
                  Effect.fail(error(`muse:${message.errorKind ?? "error"}`, message.message)),
                );
              }
            }
            return Effect.void;
          }),
        ),
        Effect.ignore,
        Effect.ensuring(abandonWaiters),
        Effect.forkIn(connScope),
      );
      yield* handle.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(connScope));

      const initialize = yield* request("initialize", {
        // MSP requires a machine identifier here; the hyphenated product name is
        // rejected outright.
        clientInfo: { name: MUSE_CLIENT_NAME, version: "1" },
        capabilities: { userInputDialogs: false, requestedCapabilities: ["sessionMcp"] },
      });
      setSessionMcpAvailable(
        Array.isArray(asRecord(initialize)["grantedCapabilities"]) &&
          (asRecord(initialize)["grantedCapabilities"] as unknown[]).includes("sessionMcp"),
      );
      const fingerprint = stringField(asRecord(asRecord(initialize)["schema"])["fingerprint"]);
      if (fingerprint && fingerprint !== MUSE_VERIFIED_SCHEMA_FINGERPRINT) {
        yield* Effect.logWarning(
          `Muse reports MSP schema fingerprint ${fingerprint}, not the ${MUSE_VERIFIED_SCHEMA_FINGERPRINT} this build was written against. Re-run \`muse schema generate-ts\` and diff if events look wrong.`,
        );
      }
      // The handshake is two-step: without this notification every later call
      // fails `notInitialized`.
      yield* notify("initialized", {});
    }).pipe(
      // If handshake/initialization fails or is interrupted, tear down the
      // child scope, subprocess, I/O fibers, and connection state immediately
      // so subsequent connect() calls spawn a fresh host.
      Effect.onExit((exit) =>
        Exit.isFailure(exit) ? disconnectUnlocked().pipe(Effect.ignore) : Effect.void,
      ),
    );
  }, connectionMutex.withPermit);

  /**
   * The models the signed-in account actually serves.
   *
   * Asked of the running host rather than hardcoded: Muse's catalog is served
   * per account, and it comes back empty when signed out. An empty list is
   * reported as empty - inventing slugs to fill it is how a model id that no
   * account serves reaches the picker.
   */
  const listModels: () => Effect.Effect<
    ReadonlyArray<MuseModelCatalogEntry>,
    ProviderAdapterRequestError
  > = Effect.fn("MuseAdapter.listModels")(function* () {
    yield* connect();
    const result = yield* request("model/list", {});
    return museModelsFromCatalog(result);
  });

  let catalogLoaded = false;
  const ensureCatalog = Effect.gen(function* () {
    if (catalogLoaded) return;
    catalogLoaded = true;
    const catalog = yield* listModels().pipe(Effect.orElseSucceed(() => []));
    for (const entry of catalog) {
      if (entry.cost) costByModel.set(entry.modelId, entry.cost);
    }
  });

  /**
   * Re-price a resumed session from its durable records.
   *
   * The resume snapshot carries only session totals and the latest model, so
   * it cannot be priced honestly across model switches. The view can: every
   * `session/tokenUsage` the session ever folded is still there, so they are
   * paged and priced one by one. The walk stops at the resume head -- events
   * after it arrive live and are priced as they come -- and is bounded, so a
   * very long session under-reports rather than blocks.
   */
  const backfillSpend = (context: SessionContext, resumeHead: string | undefined) =>
    Effect.gen(function* () {
      yield* ensureCatalog;
      let cursor: string | undefined;
      let reachedHead = false;
      for (let page = 0; page < MAX_SPEND_BACKFILL_PAGES && !reachedHead; page += 1) {
        const result = asRecord(
          yield* request("view/page", {
            sessionId: context.sessionId,
            ...(cursor !== undefined ? { cursor } : {}),
            direction: "forward",
            limit: 1000,
          }),
        );
        const events = Array.isArray(result["events"]) ? result["events"] : [];
        for (const raw of events) {
          const entry = asRecord(raw);
          const params = asRecord(entry["params"]);
          if (stringField(entry["method"]) === "session/tokenUsage") {
            addCompletionSpend(context, params);
          }
          if (resumeHead !== undefined && stringField(params["viewCursor"]) === resumeHead) {
            reachedHead = true;
            break;
          }
        }
        const nextCursor = stringField(result["nextCursor"]);
        if (!nextCursor) break;
        cursor = nextCursor;
      }
      emitSpend(context);
    }).pipe(Effect.timeout("60 seconds"), Effect.ignore);

  const readStoredPage = Effect.fn("MuseAdapter.readStoredPage")(function* (
    params: Record<string, unknown>,
  ) {
    yield* connect();
    return yield* request("view/page", params);
  });

  return {
    connect,
    disconnect,
    listModels,
    ensureCatalog,
    backfillSpend,
    readStoredPage,
  };
}

export type MuseHostConnection = ReturnType<typeof makeMuseHostConnection>;
