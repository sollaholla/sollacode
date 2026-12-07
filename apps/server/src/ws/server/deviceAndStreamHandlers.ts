import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import {
  DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL,
  GitCommandError,
  type DiscoveredLocalServerList,
  type TerminalEventStreamItem,
  type TerminalLayoutStreamItem,
  type TerminalMetadataStreamItem,
  WS_METHODS,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";

import * as DeviceManager from "../../devices/DeviceManager.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ByteBoundedResyncBuffer from "../../stream/ByteBoundedResyncBuffer.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import {
  TERMINAL_METADATA_STREAM_MAX_BYTES,
  TERMINAL_STREAM_MAX_BYTES,
  TERMINAL_STREAM_MAX_ITEMS,
  terminalLayoutEventByteSize,
  terminalMetadataEventByteSize,
  terminalResyncRequired,
  terminalStreamEventByteSize,
} from "../helpers.ts";
import { type ServerWsHandlers, type WsRpcSessionContext } from "../shared.ts";
import { makeWorkspaceAuthorizer } from "../workspaceAuthorization.ts";

type DeviceAndStreamServerHandlers = Pick<
  ServerWsHandlers,
  | typeof WS_METHODS.subscribePreviewEvents
  | typeof WS_METHODS.subscribeDiscoveredLocalServers
  | typeof WS_METHODS.devicesList
  | typeof WS_METHODS.devicesCatalog
  | typeof WS_METHODS.devicesCreate
  | typeof WS_METHODS.devicesDelete
  | typeof WS_METHODS.devicesSetPower
  | typeof WS_METHODS.devicesView
  | typeof WS_METHODS.subscribeVcsStatus
  | typeof WS_METHODS.subscribeTerminalEvents
  | typeof WS_METHODS.subscribeTerminalMetadata
  | typeof WS_METHODS.subscribeTerminalLayouts
>;

export const makeDeviceAndStreamServerHandlers = (ctx: WsRpcSessionContext) =>
  Effect.gen(function* () {
    const { observeRpcEffect, observeRpcStream } = ctx;
    const previewManager = yield* PreviewManager.PreviewManager;
    const portDiscovery = yield* PortScanner.PortDiscovery;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const workspaceAuth = yield* makeWorkspaceAuthorizer;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const devices = yield* DeviceManager.DeviceManager;

    const automaticGitFetchInterval = serverSettings.getSettings.pipe(
      Effect.map(
        (settings) => resolveServerBackgroundActivitySettings(settings).automaticGitFetchInterval,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read automatic Git fetch interval setting", {
          detail: cause.message,
        }).pipe(Effect.as(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
      ),
    );

    const handlers: DeviceAndStreamServerHandlers = {
      [WS_METHODS.subscribePreviewEvents]: (_input) =>
        observeRpcStream(WS_METHODS.subscribePreviewEvents, previewManager.events, {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.subscribeDiscoveredLocalServers]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeDiscoveredLocalServers,
          Stream.callback<DiscoveredLocalServerList>((queue) =>
            Effect.gen(function* () {
              // Subscribe before retaining and scanning so updates triggered
              // while the initial scan is in flight are buffered and delivered
              // right after the initial snapshot instead of dropped.
              let initialReady = false;
              let pendingLatest: DiscoveredLocalServerList | null = null;
              yield* portDiscovery.subscribe((servers) =>
                Effect.gen(function* () {
                  const item: DiscoveredLocalServerList = {
                    servers,
                    scannedAt: DateTime.formatIso(yield* DateTime.now),
                  };
                  if (!initialReady) {
                    pendingLatest = item;
                    return;
                  }
                  yield* Queue.offer(queue, item);
                }),
              );
              yield* portDiscovery.retain;
              // If `retain` triggered a cold pollTick that already broadcast a
              // fresh snapshot to our subscriber, emit it directly instead of
              // running a redundant second scan or overwriting fresher data.
              const receivedDuringRetain = pendingLatest;
              pendingLatest = null;
              if (receivedDuringRetain !== null) {
                yield* Queue.offer(queue, receivedDuringRetain);
              } else {
                const initial = yield* portDiscovery.getLatestOrScan;
                const initialScannedAt = DateTime.formatIso(yield* DateTime.now);
                yield* Queue.offer(queue, {
                  servers: initial,
                  scannedAt: initialScannedAt,
                });
              }
              for (;;) {
                const next = pendingLatest;
                if (next === null) break;
                pendingLatest = null;
                yield* Queue.offer(queue, next);
              }
              initialReady = true;
            }),
          ),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.devicesList]: (_input) =>
        observeRpcEffect(WS_METHODS.devicesList, devices.list, { "rpc.aggregate": "devices" }),
      [WS_METHODS.devicesCatalog]: (_input) =>
        observeRpcEffect(WS_METHODS.devicesCatalog, devices.catalog, {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.devicesCreate]: (input) =>
        observeRpcEffect(WS_METHODS.devicesCreate, devices.create(input), {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.devicesDelete]: (input) =>
        observeRpcEffect(WS_METHODS.devicesDelete, devices.remove(input), {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.devicesSetPower]: (input) =>
        observeRpcEffect(WS_METHODS.devicesSetPower, devices.setPower(input), {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.devicesView]: (input) =>
        observeRpcEffect(WS_METHODS.devicesView, devices.view(input), {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.subscribeVcsStatus]: (input) =>
        observeRpcStream(
          WS_METHODS.subscribeVcsStatus,
          Stream.unwrap(
            Effect.gen(function* () {
              const check = yield* workspaceAuth.verifyAuthorizedWorkspaceCwd(input.cwd);
              if (!check.authorized) {
                return yield* new GitCommandError({
                  operation: "subscribeVcsStatus",
                  command: "subscribeVcsStatus",
                  cwd: input.cwd,
                  detail: "Workspace directory is not authorized.",
                });
              }
              return vcsStatusBroadcaster.streamStatus(input, {
                automaticRemoteRefreshInterval: automaticGitFetchInterval,
              });
            }),
          ),
          {
            "rpc.aggregate": "vcs",
          },
        ),
      [WS_METHODS.subscribeTerminalEvents]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeTerminalEvents,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<TerminalEventStreamItem>({
                maxBytes: TERMINAL_STREAM_MAX_BYTES,
                maxItems: TERMINAL_STREAM_MAX_ITEMS,
                resyncItem: terminalResyncRequired,
                sizeOf: terminalStreamEventByteSize,
              });
              yield* Effect.acquireRelease(
                terminalManager.subscribe((event) => buffer.offer(event).pipe(Effect.asVoid)),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.subscribeTerminalMetadata]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeTerminalMetadata,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<TerminalMetadataStreamItem>({
                maxBytes: TERMINAL_METADATA_STREAM_MAX_BYTES,
                maxItems: TERMINAL_STREAM_MAX_ITEMS,
                resyncItem: terminalResyncRequired,
                sizeOf: terminalMetadataEventByteSize,
              });
              yield* Effect.acquireRelease(
                terminalManager.subscribeMetadata((event) =>
                  buffer.offer(event).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.subscribeTerminalLayouts]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeTerminalLayouts,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<TerminalLayoutStreamItem>({
                maxBytes: TERMINAL_METADATA_STREAM_MAX_BYTES,
                maxItems: TERMINAL_STREAM_MAX_ITEMS,
                resyncItem: terminalResyncRequired,
                sizeOf: terminalLayoutEventByteSize,
              });
              yield* Effect.acquireRelease(
                terminalManager.subscribeLayouts((event) =>
                  buffer.offer(event).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "terminal" },
        ),
    };
    return handlers;
  });
