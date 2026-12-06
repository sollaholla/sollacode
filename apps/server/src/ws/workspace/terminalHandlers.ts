import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { RpcClientId, type TerminalAttachStreamItem, WS_METHODS } from "@t3tools/contracts";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ByteBoundedResyncBuffer from "../../stream/ByteBoundedResyncBuffer.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import {
  TERMINAL_STREAM_MAX_BYTES,
  TERMINAL_STREAM_MAX_ITEMS,
  terminalResyncRequired,
  terminalStreamEventByteSize,
} from "../helpers.ts";
import { type WorkspaceWsHandlers, type WsRpcSessionContext } from "../shared.ts";

type TerminalWorkspaceHandlers = Pick<
  WorkspaceWsHandlers,
  | typeof WS_METHODS.terminalOpen
  | typeof WS_METHODS.terminalAttach
  | typeof WS_METHODS.terminalList
  | typeof WS_METHODS.terminalRead
  | typeof WS_METHODS.terminalWrite
  | typeof WS_METHODS.terminalResize
  | typeof WS_METHODS.terminalClear
  | typeof WS_METHODS.terminalRestart
  | typeof WS_METHODS.terminalClose
  | typeof WS_METHODS.terminalGetLayout
  | typeof WS_METHODS.terminalSetLayout
>;

export const makeTerminalWorkspaceHandlers = (ctx: WsRpcSessionContext) =>
  Effect.gen(function* () {
    const { currentSessionId, observeRpcEffect, observeRpcStream } = ctx;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;

    const handlers: TerminalWorkspaceHandlers = {
      [WS_METHODS.terminalOpen]: (input) =>
        observeRpcEffect(WS_METHODS.terminalOpen, terminalManager.open(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalAttach]: (input) =>
        observeRpcStream(
          WS_METHODS.terminalAttach,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<TerminalAttachStreamItem>({
                maxBytes: TERMINAL_STREAM_MAX_BYTES,
                maxItems: TERMINAL_STREAM_MAX_ITEMS,
                resyncItem: terminalResyncRequired,
                sizeOf: terminalStreamEventByteSize,
              });
              yield* Effect.acquireRelease(
                terminalManager.attachStream(input, (event) =>
                  buffer.offer(event).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.terminalList]: (input) =>
        observeRpcEffect(
          WS_METHODS.terminalList,
          terminalManager.list(input).pipe(Effect.map((terminals) => ({ terminals }))),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.terminalRead]: (input) =>
        observeRpcEffect(WS_METHODS.terminalRead, terminalManager.read(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalWrite]: (input) =>
        observeRpcEffect(WS_METHODS.terminalWrite, terminalManager.write(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalResize]: (input) =>
        observeRpcEffect(WS_METHODS.terminalResize, terminalManager.resize(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalClear]: (input) =>
        observeRpcEffect(WS_METHODS.terminalClear, terminalManager.clear(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalRestart]: (input) =>
        observeRpcEffect(WS_METHODS.terminalRestart, terminalManager.restart(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalClose]: (input) =>
        observeRpcEffect(WS_METHODS.terminalClose, terminalManager.close(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalGetLayout]: (input) =>
        observeRpcEffect(WS_METHODS.terminalGetLayout, terminalManager.getLayout(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalSetLayout]: (input, metadata) =>
        observeRpcEffect(
          WS_METHODS.terminalSetLayout,
          Effect.gen(function* () {
            const mayPublish = yield* BackgroundPolicy.mayPublishTerminalLayout(
              backgroundPolicy,
              currentSessionId,
              RpcClientId.make(metadata.client.id),
            );
            if (mayPublish) {
              return yield* terminalManager.setLayout(input);
            }
            const current = yield* terminalManager.getLayout({ threadId: input.threadId });
            // With no existing document there is nothing to fight over, so
            // let an older/unreported client establish the initial layout.
            return current.layout ?? (yield* terminalManager.setLayout(input));
          }),
          { "rpc.aggregate": "terminal" },
        ),
    };
    return handlers;
  });
