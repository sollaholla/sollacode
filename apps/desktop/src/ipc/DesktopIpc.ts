import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { isUntrustedDesktopContentPath } from "../electron/ElectronProtocol.ts";

import {
  GET_APP_BRANDING_CHANNEL,
  GET_WINDOW_FULLSCREEN_STATE_CHANNEL,
  ORCHESTRATOR_BUBBLE_DRAG_END_CHANNEL,
  ORCHESTRATOR_BUBBLE_DRAG_START_CHANNEL,
  ORCHESTRATOR_BUBBLE_MOVE_CHANNEL,
  ORCHESTRATOR_BUBBLE_OPEN_CHANNEL,
  ORCHESTRATOR_BUBBLE_SET_INTERACTIVE_CHANNEL,
  ORCHESTRATOR_BUBBLE_TOGGLE_VOICE_CHANNEL,
} from "./channels.ts";

export interface DesktopIpcSenderFrame {
  readonly url?: string;
  readonly top?: unknown;
}

export interface DesktopIpcSender {
  readonly id: number;
  readonly mainFrame?: unknown;
  readonly getType?: () => string;
  readonly getURL?: () => string;
}

export interface DesktopIpcInvokeEvent {
  readonly sender?: DesktopIpcSender;
  readonly senderFrame?: DesktopIpcSenderFrame | null;
}

export interface DesktopIpcSyncEvent {
  readonly sender?: DesktopIpcSender;
  readonly senderFrame?: DesktopIpcSenderFrame | null;
  returnValue: unknown;
}

export const ORCHESTRATOR_BUBBLE_ALLOWED_CHANNELS: ReadonlySet<string> = new Set([
  GET_APP_BRANDING_CHANNEL,
  GET_WINDOW_FULLSCREEN_STATE_CHANNEL,
  ORCHESTRATOR_BUBBLE_DRAG_START_CHANNEL,
  ORCHESTRATOR_BUBBLE_MOVE_CHANNEL,
  ORCHESTRATOR_BUBBLE_DRAG_END_CHANNEL,
  ORCHESTRATOR_BUBBLE_SET_INTERACTIVE_CHANNEL,
  ORCHESTRATOR_BUBBLE_OPEN_CHANNEL,
  ORCHESTRATOR_BUBBLE_TOGGLE_VOICE_CHANNEL,
]);

export interface DesktopIpcSenderAuthorizationInput {
  readonly channel: string;
  readonly event: DesktopIpcInvokeEvent | DesktopIpcSyncEvent;
}

export type DesktopIpcSenderAuthorizer = (input: DesktopIpcSenderAuthorizationInput) => boolean;

export interface DesktopIpcOptions {
  readonly authorizeSender?: DesktopIpcSenderAuthorizer;
}

function matchesAppOrigin(candidateUrl: string, allowedUrl: string): boolean {
  try {
    const candidate = new URL(candidateUrl);
    const allowed = new URL(allowedUrl);
    if (isUntrustedDesktopContentPath(candidate.pathname)) {
      return false;
    }
    return (
      candidate.protocol === allowed.protocol &&
      candidate.host.length > 0 &&
      candidate.host === allowed.host
    );
  } catch {
    return false;
  }
}

function isOrchestratorBubbleUrl(candidateUrl: string): boolean {
  try {
    const parsed = new URL(candidateUrl);
    return (
      parsed.hash === "#/orchestrator-bubble" || parsed.hash.startsWith("#/orchestrator-bubble?")
    );
  } catch {
    return false;
  }
}

function isMainFrameEvent(event: DesktopIpcInvokeEvent | DesktopIpcSyncEvent): boolean {
  const { sender, senderFrame } = event;
  if (senderFrame === null) return false;
  if (senderFrame !== undefined) {
    if (sender?.mainFrame !== undefined && senderFrame !== sender.mainFrame) {
      return false;
    }
    if (senderFrame.top !== undefined && senderFrame.top !== senderFrame) {
      return false;
    }
  }
  return true;
}

/**
 * Validates that an Electron IPC call came from a trusted top-level application
 * window frame on an allowed desktop origin (never a preview `<webview>`, iframe,
 * popup, or untrusted webpage). The auxiliary orchestrator bubble window is
 * further constrained to its minimal channel allowlist.
 */
export function isAuthorizedDesktopIpcSender(input: {
  readonly channel: string;
  readonly event: DesktopIpcInvokeEvent | DesktopIpcSyncEvent;
  readonly allowedAppUrls: ReadonlyArray<string>;
  readonly isKnownAppSender?: (sender: DesktopIpcSender) => boolean;
  readonly isAuxiliarySender?: (sender: DesktopIpcSender) => boolean;
}): boolean {
  const { channel, event, allowedAppUrls, isKnownAppSender, isAuxiliarySender } = input;
  const sender = event.sender;
  if (!sender) return false;

  const senderType = sender.getType?.();
  if (senderType !== undefined && senderType !== "window") {
    return false;
  }

  if (!isMainFrameEvent(event)) {
    return false;
  }

  if (isKnownAppSender && !isKnownAppSender(sender)) {
    return false;
  }

  const candidateUrl = event.senderFrame?.url || sender.getURL?.() || "";
  if (!candidateUrl || !allowedAppUrls.some((allowed) => matchesAppOrigin(candidateUrl, allowed))) {
    return false;
  }

  const isAuxiliary = isAuxiliarySender?.(sender) === true || isOrchestratorBubbleUrl(candidateUrl);
  if (isAuxiliary && !ORCHESTRATOR_BUBBLE_ALLOWED_CHANNELS.has(channel)) {
    return false;
  }

  return true;
}

const defaultAuthorizeSender: DesktopIpcSenderAuthorizer = ({ event }) => {
  const senderType = event.sender?.getType?.();
  if (senderType !== undefined && senderType !== "window") {
    return false;
  }
  return isMainFrameEvent(event);
};

export type DesktopIpcHandleListener = (
  event: DesktopIpcInvokeEvent,
  raw: unknown,
) => unknown | Promise<unknown>;

export type DesktopIpcSyncListener = (event: DesktopIpcSyncEvent) => void;

export interface DesktopIpcMain {
  removeHandler(channel: string): void;
  handle(channel: string, listener: DesktopIpcHandleListener): void;
  removeAllListeners(channel: string): void;
  on(channel: string, listener: DesktopIpcSyncListener): void;
}

export class DesktopIpcRegistrationError extends Schema.TaggedErrorClass<DesktopIpcRegistrationError>()(
  "DesktopIpcRegistrationError",
  {
    handlerKind: Schema.Literals(["invoke", "sync"]),
    channel: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to register the ${this.handlerKind} IPC handler for ${this.channel}.`;
  }
}

export class DesktopIpcUnregistrationError extends Schema.TaggedErrorClass<DesktopIpcUnregistrationError>()(
  "DesktopIpcUnregistrationError",
  {
    handlerKind: Schema.Literals(["invoke", "sync"]),
    channel: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to unregister the ${this.handlerKind} IPC handler for ${this.channel}.`;
  }
}

export class DesktopIpcUnauthorizedSenderError extends Schema.TaggedErrorClass<DesktopIpcUnauthorizedSenderError>()(
  "DesktopIpcUnauthorizedSenderError",
  {
    handlerKind: Schema.Literals(["invoke", "sync"]),
    channel: Schema.String,
  },
) {
  override get message(): string {
    return `Unauthorized ${this.handlerKind} IPC sender rejected for ${this.channel}.`;
  }
}

export const DesktopIpcError = Schema.Union([
  DesktopIpcRegistrationError,
  DesktopIpcUnregistrationError,
  DesktopIpcUnauthorizedSenderError,
]);
export type DesktopIpcError = typeof DesktopIpcError.Type;
export const isDesktopIpcError = Schema.is(DesktopIpcError);

export interface DesktopIpcMethod<E, R> {
  readonly channel: string;
  readonly handler: (raw: unknown, event?: DesktopIpcInvokeEvent) => Effect.Effect<unknown, E, R>;
}

export interface DesktopSyncIpcMethod<E, R> {
  readonly channel: string;
  readonly handler: () => Effect.Effect<unknown, E, R>;
}

export class DesktopIpc extends Context.Service<
  DesktopIpc,
  {
    readonly handle: <E, R>(
      input: DesktopIpcMethod<E, R>,
    ) => Effect.Effect<void, DesktopIpcRegistrationError, R | Scope.Scope>;
    readonly handleSync: <E, R>(
      input: DesktopSyncIpcMethod<E, R>,
    ) => Effect.Effect<void, DesktopIpcRegistrationError, R | Scope.Scope>;
  }
>()("@t3tools/desktop/ipc/DesktopIpc") {}

export const make = (
  ipcMain: DesktopIpcMain,
  options?: DesktopIpcOptions,
): DesktopIpc["Service"] => {
  const authorizeSender = options?.authorizeSender ?? defaultAuthorizeSender;
  return DesktopIpc.of({
    handle: Effect.fn("desktop.ipc.registerInvoke")(function* <E, R>({
      channel,
      handler,
    }: DesktopIpcMethod<E, R>) {
      yield* Effect.annotateCurrentSpan({ channel });
      const context = yield* Effect.context<R>();
      const runPromise = Effect.runPromiseWith(context);

      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            ipcMain.removeHandler(channel);
            ipcMain.handle(channel, (event, raw) => {
              if (!authorizeSender({ channel, event })) {
                return Promise.reject(
                  new DesktopIpcUnauthorizedSenderError({ handlerKind: "invoke", channel }),
                );
              }
              return runPromise(
                Effect.gen(function* () {
                  yield* Effect.annotateCurrentSpan({ channel });
                  return yield* handler(raw, event);
                }).pipe(Effect.annotateLogs({ channel }), Effect.withSpan("desktop.ipc.invoke")),
              );
            });
          },
          catch: (cause) =>
            new DesktopIpcRegistrationError({ handlerKind: "invoke", channel, cause }),
        }),
        () =>
          Effect.try({
            try: () => ipcMain.removeHandler(channel),
            catch: (cause) =>
              new DesktopIpcUnregistrationError({ handlerKind: "invoke", channel, cause }),
          }).pipe(Effect.orDie),
      );
    }),

    handleSync: Effect.fn("desktop.ipc.registerSync")(function* <E, R>({
      channel,
      handler,
    }: DesktopSyncIpcMethod<E, R>) {
      yield* Effect.annotateCurrentSpan({ channel });
      const context = yield* Effect.context<R>();
      const runSync = Effect.runSyncWith(context);

      yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            ipcMain.removeAllListeners(channel);
            ipcMain.on(channel, (event) => {
              if (!authorizeSender({ channel, event })) {
                event.returnValue = undefined;
                return;
              }
              event.returnValue = runSync(
                Effect.gen(function* () {
                  yield* Effect.annotateCurrentSpan({ channel });
                  return yield* handler();
                }).pipe(
                  Effect.annotateLogs({ channel }),
                  Effect.withSpan("desktop.ipc.invokeSync"),
                ),
              );
            });
          },
          catch: (cause) =>
            new DesktopIpcRegistrationError({ handlerKind: "sync", channel, cause }),
        }),
        () =>
          Effect.try({
            try: () => ipcMain.removeAllListeners(channel),
            catch: (cause) =>
              new DesktopIpcUnregistrationError({ handlerKind: "sync", channel, cause }),
          }).pipe(Effect.orDie),
      );
    }),
  });
};

export const layer = (ipcMain: DesktopIpcMain, options?: DesktopIpcOptions) =>
  Layer.succeed(DesktopIpc, make(ipcMain, options));

/**
 * Convenience helpers for creating IPC methods
 */

export interface DesktopIpcMethodRegistration<
  Payload,
  EncodedPayload,
  Result,
  EncodedResult,
  E,
  R,
  PayloadDecodingServices = never,
  PayloadEncodingServices = never,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
> {
  readonly channel: string;
  readonly payload: Schema.Codec<
    Payload,
    EncodedPayload,
    PayloadDecodingServices,
    PayloadEncodingServices
  >;
  readonly result: Schema.Codec<
    Result,
    EncodedResult,
    ResultDecodingServices,
    ResultEncodingServices
  >;
  readonly handler: (input: Payload, event: DesktopIpcInvokeEvent) => Effect.Effect<Result, E, R>;
}

export const makeIpcMethod = <
  Payload,
  EncodedPayload,
  Result,
  EncodedResult,
  E,
  R,
  PayloadDecodingServices = never,
  PayloadEncodingServices = never,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
>(
  method: DesktopIpcMethodRegistration<
    Payload,
    EncodedPayload,
    Result,
    EncodedResult,
    E,
    R,
    PayloadDecodingServices,
    PayloadEncodingServices,
    ResultDecodingServices,
    ResultEncodingServices
  >,
): DesktopIpcMethod<
  E | Schema.SchemaError,
  R | PayloadDecodingServices | ResultEncodingServices
> => {
  const decode = Schema.decodeUnknownEffect(method.payload);
  const encode = Schema.encodeUnknownEffect(method.result);

  return {
    channel: method.channel,
    handler: (raw, event = {}) =>
      decode(raw).pipe(
        Effect.flatMap((input) => method.handler(input, event)),
        Effect.flatMap(encode),
        Effect.withSpan("desktop.ipc.method", { attributes: { channel: method.channel } }),
      ),
  };
};

export interface DesktopSyncIpcMethodRegistration<
  Result,
  EncodedResult,
  E,
  R,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
> {
  readonly channel: string;
  readonly result: Schema.Codec<
    Result,
    EncodedResult,
    ResultDecodingServices,
    ResultEncodingServices
  >;
  readonly handler: () => Effect.Effect<Result, E, R>;
}

export const makeSyncIpcMethod = <
  Result,
  EncodedResult,
  E,
  R,
  ResultDecodingServices = never,
  ResultEncodingServices = never,
>(
  method: DesktopSyncIpcMethodRegistration<
    Result,
    EncodedResult,
    E,
    R,
    ResultDecodingServices,
    ResultEncodingServices
  >,
): DesktopSyncIpcMethod<E | Schema.SchemaError, R | ResultEncodingServices> => {
  const encode = Schema.encodeUnknownEffect(method.result);

  return {
    channel: method.channel,
    handler: () =>
      method
        .handler()
        .pipe(
          Effect.flatMap(encode),
          Effect.withSpan("desktop.ipc.method", { attributes: { channel: method.channel } }),
        ),
  };
};
