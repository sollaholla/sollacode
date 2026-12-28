import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";

const DesktopBackendChildLogRecord = Schema.Struct({
  message: Schema.String,
  level: Schema.Literals(["INFO", "ERROR"]),
  timestamp: Schema.String,
  annotations: Schema.Record(Schema.String, Schema.Unknown),
  spans: Schema.Record(Schema.String, Schema.Unknown),
  fiberId: Schema.String,
});

const decodeDesktopBackendChildLogRecord = Schema.decodeEffect(
  Schema.fromJsonString(DesktopBackendChildLogRecord),
);

const TraceRecordLine = Schema.Struct({
  name: Schema.String,
  attributes: Schema.Record(Schema.String, Schema.Unknown),
  events: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      attributes: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
});

const decodeTraceRecordLine = Schema.decodeUnknownSync(Schema.fromJsonString(TraceRecordLine));

class PromptCheckError extends Schema.TaggedErrorClass<PromptCheckError>()("PromptCheckError", {
  detail: Schema.String,
}) {}

const environmentInput = (baseDir: string) =>
  ({
    dirname: "/repo/apps/desktop/dist-electron",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: false,
    resourcesPath: "/repo/resources",
    runningUnderArm64Translation: false,
  }) satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const makeEnvironmentLayer = (baseDir: string, isDevelopment = true) =>
  DesktopEnvironment.layer(environmentInput(baseDir)).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_HOME: baseDir,
          VITE_DEV_SERVER_URL: isDevelopment ? "http://127.0.0.1:5733" : undefined,
        }),
      ),
    ),
  );

describe("shouldPersistDesktopEffectSpan", () => {
  type SpanRecord = Parameters<typeof DesktopObservability.shouldPersistDesktopEffectSpan>[0];
  const poll: SpanRecord = {
    name: "desktop.ipc.invoke",
    attributes: { channel: IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_ASYNC_CHANNEL },
    durationMs: 2,
    events: [],
    exit: { _tag: "Success" },
  };
  const persists = (overrides: Partial<SpanRecord>) =>
    DesktopObservability.shouldPersistDesktopEffectSpan({ ...poll, ...overrides });

  it("drops every span of a fast successful routine poll", () => {
    for (const channel of [
      IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_ASYNC_CHANNEL,
      IpcChannels.HOST_ELEVATION_POLL_PROMPT_CHANNEL,
      IpcChannels.GET_LAN_DISCOVERY_STATE_CHANNEL,
      IpcChannels.REMOTE_CONTROL_POINTER_LOCK_CHANNEL,
      IpcChannels.REMOTE_CONTROL_CAPTURE_FRAME_CHANNEL,
      IpcChannels.REMOTE_CONTROL_SEND_INPUT_CHANNEL,
    ]) {
      assert.isFalse(persists({ name: "desktop.ipc.invoke", attributes: { channel } }));
      assert.isFalse(persists({ name: "desktop.ipc.method", attributes: { channel } }));
      assert.isFalse(
        persists({ name: "desktop.ipc.invoke", attributes: { channel }, durationMs: 999 }),
      );
    }
    for (const name of [
      "desktop.ipc.window.collectLocalEnvironmentBootstraps",
      "desktop.backendConfiguration.resolvePrimaryLabel",
      "desktop.ipc.hostElevation.pollPrompt",
      "desktop.ipc.lanPairing.getState",
      "desktop.ipc.remoteControl.pointerLock",
      "desktop.ipc.remoteControl.captureFrame",
      "desktop.ipc.remoteControl.sendInput",
    ]) {
      assert.isFalse(persists({ name, attributes: {} }));
      assert.isFalse(persists({ name, attributes: {}, durationMs: 999 }));
    }
  });

  it("keeps a routine poll that failed, was interrupted, was slow, or logged something", () => {
    const sampleRecords: ReadonlyArray<Partial<SpanRecord>> = [
      {},
      {
        name: "desktop.ipc.invoke",
        attributes: { channel: IpcChannels.REMOTE_CONTROL_POINTER_LOCK_CHANNEL },
      },
      {
        name: "desktop.ipc.method",
        attributes: { channel: IpcChannels.REMOTE_CONTROL_CAPTURE_FRAME_CHANNEL },
      },
      {
        name: "desktop.ipc.invoke",
        attributes: { channel: IpcChannels.REMOTE_CONTROL_SEND_INPUT_CHANNEL },
      },
      {
        name: "desktop.ipc.method",
        attributes: { channel: IpcChannels.GET_LAN_DISCOVERY_STATE_CHANNEL },
      },
      { name: "desktop.ipc.remoteControl.pointerLock", attributes: {} },
      { name: "desktop.ipc.remoteControl.captureFrame", attributes: {} },
      { name: "desktop.ipc.remoteControl.sendInput", attributes: {} },
      { name: "desktop.ipc.lanPairing.getState", attributes: {} },
    ];
    for (const sample of sampleRecords) {
      assert.isTrue(persists({ ...sample, exit: { _tag: "Failure", cause: "boom" } }));
      assert.isTrue(persists({ ...sample, exit: { _tag: "Interrupted", cause: "stopped" } }));
      assert.isTrue(persists({ ...sample, durationMs: 1_000 }));
      assert.isTrue(
        persists({
          ...sample,
          events: [{ name: "a warning", timeUnixNano: "1", attributes: {} }],
        }),
      );
    }
  });

  it("keeps blocking reads and every other channel", () => {
    const channel = IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_CHANNEL;
    assert.isTrue(persists({ name: "desktop.ipc.invokeSync", attributes: { channel } }));
    assert.isTrue(persists({ name: "desktop.ipc.method", attributes: { channel } }));
    assert.isTrue(
      persists({ attributes: { channel: IpcChannels.HOST_ELEVATION_GET_STATUS_CHANNEL } }),
    );
    assert.isTrue(
      persists({
        name: "desktop.ipc.registerInvoke",
        attributes: { channel: IpcChannels.REMOTE_CONTROL_POINTER_LOCK_CHANNEL },
      }),
    );
    for (const discreteChannel of [
      IpcChannels.REMOTE_CONTROL_CAPTURE_SOURCES_CHANNEL,
      IpcChannels.REMOTE_CONTROL_ACTIVATE_HOST_CHANNEL,
      IpcChannels.REMOTE_CONTROL_COPY_SELECTION_CHANNEL,
      IpcChannels.REMOTE_CONTROL_RESET_INPUT_CHANNEL,
      IpcChannels.REQUEST_LAN_PAIRING_CHANNEL,
      IpcChannels.COMPLETE_LAN_PAIRING_CHANNEL,
      IpcChannels.LIST_LAN_PEERS_CHANNEL,
      IpcChannels.MENU_BAR_PUBLISH_STATS_CHANNEL,
    ]) {
      assert.isTrue(
        persists({ name: "desktop.ipc.invoke", attributes: { channel: discreteChannel } }),
      );
      assert.isTrue(
        persists({ name: "desktop.ipc.method", attributes: { channel: discreteChannel } }),
      );
    }
    for (const discreteSpan of [
      "desktop.ipc.remoteControl.listCaptureSources",
      "desktop.ipc.remoteControl.activateHost",
      "desktop.ipc.remoteControl.copySelection",
      "desktop.ipc.remoteControl.resetInput",
      "desktop.ipc.lanPairing.request",
      "desktop.ipc.lanPairing.complete",
      "desktop.ipc.lanPairing.listPeers",
      "desktop.ipc.menuBar.publishStats",
    ]) {
      assert.isTrue(persists({ name: discreteSpan, attributes: {} }));
    }
    assert.isTrue(persists({ attributes: {} }));
  });
});

describe("DesktopObservability", () => {
  it("advances a retained output offset instead of repeatedly copying a full head chunk", () => {
    const maxBufferedBytes = 1024 * 1024;
    const initial = DesktopObservability.appendBoundedOutputChunk(
      {
        runId: "test-run",
        startDetails: "pid=123",
        chunks: [],
        byteLength: 0,
      },
      "stderr",
      new Uint8Array(maxBufferedBytes),
    );
    const initialBackingBuffer = initial.chunks[0]?.chunk.buffer;

    const next = DesktopObservability.appendBoundedOutputChunk(initial, "stderr", Uint8Array.of(1));

    assert.equal(next.chunks[0]?.chunk.buffer, initialBackingBuffer);
    assert.equal(next.chunks[0]?.offset, 1);
    assert.equal(next.byteLength, maxBufferedBytes);
  });

  it.effect("persists desktop Effect logs as span events in desktop.trace.ndjson", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-observability-test-",
      });
      const environmentLayer = makeEnvironmentLayer(baseDir);
      const tracePath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "desktop.trace.ndjson");
      }).pipe(Effect.provide(environmentLayer));
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "desktop-main.log");
      }).pipe(Effect.provide(environmentLayer));

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({ "desktop.test": true });
          yield* Effect.logInfo("desktop trace event");
        }).pipe(
          Effect.withSpan("desktop-observability-test"),
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(environmentLayer))),
        ),
      );

      const records = (yield* fileSystem.readFileString(tracePath))
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => decodeTraceRecordLine(line));
      const record = records.find((entry) => entry.name === "desktop-observability-test");

      assert.notEqual(record, undefined);
      if (!record) {
        return;
      }
      assert.equal(record.attributes["desktop.test"], true);
      assert.equal(
        record.events.some((event) => event.name === "desktop trace event"),
        true,
      );
      assert.isFalse(yield* fileSystem.exists(logPath));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
    ),
  );

  it.effect(
    "leaves successful routine polls out of desktop.trace.ndjson but keeps failed ones",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-desktop-poll-trace-test-",
        });
        const environmentLayer = makeEnvironmentLayer(baseDir);
        const tracePath = yield* Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          return environment.path.join(environment.logDir, "desktop.trace.ndjson");
        }).pipe(Effect.provide(environmentLayer));

        const listeners = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
        const ipc = DesktopIpc.make({
          removeHandler: () => {},
          handle: (channel, listener) => {
            listeners.set(channel, listener);
          },
          removeAllListeners: () => {},
          on: () => {},
        });
        const method = (
          channel: string,
          spanName: string,
          handler: Effect.Effect<string, PromptCheckError>,
        ) =>
          DesktopIpc.makeIpcMethod({
            channel,
            payload: Schema.Undefined,
            result: Schema.String,
            handler: Effect.fn(spanName)(function* () {
              return yield* handler;
            }),
          });
        const invoke = (channel: string) =>
          Effect.tryPromise(async () => listeners.get(channel)?.({}, undefined));

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* ipc.handle(
              method(
                IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_ASYNC_CHANNEL,
                "desktop.ipc.window.collectLocalEnvironmentBootstraps",
                Effect.succeed("ok"),
              ),
            );
            yield* ipc.handle(
              method(
                IpcChannels.HOST_ELEVATION_POLL_PROMPT_CHANNEL,
                "desktop.ipc.hostElevation.pollPrompt",
                Effect.fail(new PromptCheckError({ detail: "helper unavailable" })),
              ),
            );
            yield* ipc.handle(
              method(
                IpcChannels.HOST_ELEVATION_GET_STATUS_CHANNEL,
                "desktop.ipc.hostElevation.getStatus",
                Effect.succeed("ok"),
              ),
            );
            yield* ipc.handle(
              method(
                IpcChannels.REMOTE_CONTROL_POINTER_LOCK_CHANNEL,
                "desktop.ipc.remoteControl.pointerLock",
                Effect.succeed("ok"),
              ),
            );
            yield* ipc.handle(
              method(
                IpcChannels.REMOTE_CONTROL_CAPTURE_FRAME_CHANNEL,
                "desktop.ipc.remoteControl.captureFrame",
                Effect.succeed("ok"),
              ),
            );
            yield* ipc.handle(
              method(
                IpcChannels.GET_LAN_DISCOVERY_STATE_CHANNEL,
                "desktop.ipc.lanPairing.getState",
                Effect.succeed("ok"),
              ),
            );
            let failNextSendInput = false;
            yield* ipc.handle(
              DesktopIpc.makeIpcMethod({
                channel: IpcChannels.REMOTE_CONTROL_SEND_INPUT_CHANNEL,
                payload: Schema.Undefined,
                result: Schema.String,
                handler: Effect.fn("desktop.ipc.remoteControl.sendInput")(function* () {
                  if (failNextSendInput) {
                    return yield* new PromptCheckError({
                      detail: "accessibility permission denied",
                    });
                  }
                  return "ok";
                }),
              }),
            );
            yield* ipc.handle(
              method(
                IpcChannels.REMOTE_CONTROL_ACTIVATE_HOST_CHANNEL,
                "desktop.ipc.remoteControl.activateHost",
                Effect.succeed("ok"),
              ),
            );

            assert.equal(
              yield* invoke(IpcChannels.GET_LOCAL_ENVIRONMENT_BOOTSTRAPS_ASYNC_CHANNEL),
              "ok",
            );
            assert.equal(yield* invoke(IpcChannels.REMOTE_CONTROL_POINTER_LOCK_CHANNEL), "ok");
            assert.equal(yield* invoke(IpcChannels.REMOTE_CONTROL_CAPTURE_FRAME_CHANNEL), "ok");
            assert.equal(yield* invoke(IpcChannels.GET_LAN_DISCOVERY_STATE_CHANNEL), "ok");
            assert.equal(yield* invoke(IpcChannels.REMOTE_CONTROL_SEND_INPUT_CHANNEL), "ok");
            const failedPoll = yield* Effect.exit(
              invoke(IpcChannels.HOST_ELEVATION_POLL_PROMPT_CHANNEL),
            );
            assert.equal(failedPoll._tag, "Failure");
            failNextSendInput = true;
            const failedInput = yield* Effect.exit(
              invoke(IpcChannels.REMOTE_CONTROL_SEND_INPUT_CHANNEL),
            );
            assert.equal(failedInput._tag, "Failure");
            assert.equal(yield* invoke(IpcChannels.HOST_ELEVATION_GET_STATUS_CHANNEL), "ok");
            assert.equal(yield* invoke(IpcChannels.REMOTE_CONTROL_ACTIVATE_HOST_CHANNEL), "ok");
          }).pipe(
            Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(environmentLayer))),
          ),
        );

        const written = (yield* fileSystem.readFileString(tracePath))
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => decodeTraceRecordLine(line))
          .filter(
            (record) =>
              record.name !== "desktop.ipc.registerInvoke" && record.name !== "makeLocalFileTracer",
          )
          .map((record) =>
            typeof record.attributes.channel === "string"
              ? `${record.name} ${record.attributes.channel}`
              : record.name,
          );
        assert.sameMembers(written, [
          `desktop.ipc.invoke ${IpcChannels.HOST_ELEVATION_POLL_PROMPT_CHANNEL}`,
          `desktop.ipc.method ${IpcChannels.HOST_ELEVATION_POLL_PROMPT_CHANNEL}`,
          "desktop.ipc.hostElevation.pollPrompt",
          `desktop.ipc.invoke ${IpcChannels.HOST_ELEVATION_GET_STATUS_CHANNEL}`,
          `desktop.ipc.method ${IpcChannels.HOST_ELEVATION_GET_STATUS_CHANNEL}`,
          "desktop.ipc.hostElevation.getStatus",
          `desktop.ipc.invoke ${IpcChannels.REMOTE_CONTROL_SEND_INPUT_CHANNEL}`,
          `desktop.ipc.method ${IpcChannels.REMOTE_CONTROL_SEND_INPUT_CHANNEL}`,
          "desktop.ipc.remoteControl.sendInput",
          `desktop.ipc.invoke ${IpcChannels.REMOTE_CONTROL_ACTIVATE_HOST_CHANNEL}`,
          `desktop.ipc.method ${IpcChannels.REMOTE_CONTROL_ACTIVATE_HOST_CHANNEL}`,
          "desktop.ipc.remoteControl.activateHost",
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
      ),
  );

  it.effect("buffers backend child output and persists it only when a failure is reported", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-output-log-test-",
      });
      const environmentLayer = makeEnvironmentLayer(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(environmentLayer));
      const tracePath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "desktop.trace.ndjson");
      }).pipe(Effect.provide(environmentLayer));

      yield* Effect.gen(function* () {
        const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
        const outputLog = yield* factory.forInstance("primary");
        yield* outputLog.beginSession({
          details: "pid=123 port=3773 cwd=/repo",
        });
        yield* outputLog.writeOutputChunk("stdout", new TextEncoder().encode("hello server\n"));
        assert.isFalse(yield* fileSystem.exists(logPath));
        yield* outputLog.persistFailure({ details: "code=1" });
        yield* outputLog.beginSession({ details: "pid=456" });
        yield* outputLog.writeOutputChunk("stderr", new TextEncoder().encode("normal shutdown\n"));
        yield* outputLog.discardSession;
      }).pipe(
        Effect.annotateLogs({ runId: "test-run" }),
        Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(environmentLayer))),
      );

      const log = yield* fileSystem.readFileString(logPath);
      const lines = log.trimEnd().split("\n");
      const start = yield* decodeDesktopBackendChildLogRecord(lines[0] ?? "");
      const output = yield* decodeDesktopBackendChildLogRecord(lines[1] ?? "");
      const end = yield* decodeDesktopBackendChildLogRecord(lines[2] ?? "");

      assert.equal(lines.length, 3);
      assert.equal(start.message, "backend child process failure output start");
      assert.equal(start.level, "ERROR");
      assert.equal(start.annotations.component, "desktop-backend-child");
      assert.equal(start.annotations.runId, "test-run");
      assert.equal(start.annotations.instanceId, "primary");
      assert.equal(start.annotations.phase, "START");
      assert.equal(start.annotations.details, "pid=123 port=3773 cwd=/repo");

      assert.equal(output.message, "backend child process output");
      assert.equal(output.level, "INFO");
      assert.equal(output.annotations.component, "desktop-backend-child");
      assert.equal(output.annotations.runId, "test-run");
      assert.equal(output.annotations.instanceId, "primary");
      assert.equal(output.annotations.stream, "stdout");
      assert.equal(output.annotations.text, "hello server\n");

      assert.equal(end.message, "backend child process failure output end");
      assert.equal(end.level, "ERROR");
      assert.equal(end.annotations.instanceId, "primary");
      assert.equal(end.annotations.phase, "END");
      assert.equal(end.annotations.details, "code=1");

      const traceRecords = (yield* fileSystem.readFileString(tracePath))
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => decodeTraceRecordLine(line));
      assert.isFalse(
        traceRecords.some(
          (record) => record.name === "desktop.observability.backendOutput.writeOutputChunk",
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
    ),
  );

  it.effect("keeps buffering output after a non-terminal failure snapshot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-output-snapshot-test-",
      });
      const environmentLayer = makeEnvironmentLayer(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(environmentLayer));

      yield* Effect.gen(function* () {
        const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
        const outputLog = yield* factory.forInstance("primary");
        yield* outputLog.beginSession({ details: "pid=123" });
        yield* outputLog.writeOutputChunk("stdout", new TextEncoder().encode("before timeout\n"));
        yield* outputLog.persistFailureSnapshot({ details: "readiness timeout" });
        yield* outputLog.writeOutputChunk("stderr", new TextEncoder().encode("after timeout\n"));
        yield* outputLog.persistFailure({ details: "code=1" });
      }).pipe(
        Effect.annotateLogs({ runId: "test-run" }),
        Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(environmentLayer))),
      );

      const records = yield* Effect.forEach(
        (yield* fileSystem.readFileString(logPath)).trimEnd().split("\n"),
        (line) => decodeDesktopBackendChildLogRecord(line),
      );
      assert.equal(
        records.some((record) => record.annotations.text === "after timeout\n"),
        true,
      );
      assert.equal(records.at(-1)?.annotations.details, "code=1");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
    ),
  );

  it.effect("retains only the last mebibyte of backend child output", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-output-bound-test-",
      });
      const environmentLayer = makeEnvironmentLayer(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(environmentLayer));
      const maxBufferedBytes = 1024 * 1024;
      const discardedPrefixBytes = 128;
      const output = new Uint8Array(maxBufferedBytes + discardedPrefixBytes);
      output.fill("x".charCodeAt(0));
      output.fill("y".charCodeAt(0), 0, discardedPrefixBytes);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
          const outputLog = yield* factory.forInstance("primary");
          yield* outputLog.beginSession({ details: "pid=123" });
          yield* outputLog.writeOutputChunk("stderr", output);
          yield* outputLog.persistFailure({ details: "code=1" });
        }).pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(environmentLayer))),
        ),
      );

      const lines = (yield* fileSystem.readFileString(logPath)).trimEnd().split("\n");
      const record = yield* decodeDesktopBackendChildLogRecord(lines[1] ?? "");
      const text = record.annotations.text;
      assert.equal(typeof text, "string");
      if (typeof text !== "string") {
        return;
      }
      assert.equal(new TextEncoder().encode(text).byteLength, maxBufferedBytes);
      assert.isFalse(text.includes("y"));
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
    ),
  );

  it.effect("bounds the number of retained backend child output chunks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-output-chunks-test-",
      });
      const environmentLayer = makeEnvironmentLayer(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(environmentLayer));

      yield* Effect.scoped(
        Effect.gen(function* () {
          const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
          const outputLog = yield* factory.forInstance("primary");
          yield* outputLog.beginSession({ details: "pid=123" });
          for (let index = 0; index < 300; index += 1) {
            yield* outputLog.writeOutputChunk("stderr", Uint8Array.of(index % 128));
          }
          yield* outputLog.persistFailure({ details: "code=1" });
        }).pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(environmentLayer))),
        ),
      );

      const lines = (yield* fileSystem.readFileString(logPath)).trimEnd().split("\n");
      assert.equal(lines.length, 258);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerUndici)),
    ),
  );
});
