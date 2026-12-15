import * as Schema from "effect/Schema";
import * as Rpc from "effect/unstable/rpc/Rpc";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  SharedBackendError,
  SharedBackendGetStatusInput,
  SharedBackendRotatePoolInput,
  SharedBackendSetConcurrencyInput,
  SharedBackendStatusSnapshot,
  SharedBackendStopPoolInput,
  SharedBackendSubscribeInput,
} from "../sharedBackend.ts";
import { WS_METHODS } from "./methods.ts";

export const WsSharedBackendGetStatusRpc = Rpc.make(WS_METHODS.sharedBackendGetStatus, {
  payload: SharedBackendGetStatusInput,
  success: SharedBackendStatusSnapshot,
  error: Schema.Union([SharedBackendError, EnvironmentAuthorizationError]),
});

export const WsSharedBackendSubscribeRpc = Rpc.make(WS_METHODS.sharedBackendSubscribe, {
  payload: SharedBackendSubscribeInput,
  success: SharedBackendStatusSnapshot,
  error: Schema.Union([SharedBackendError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsSharedBackendSetConcurrencyRpc = Rpc.make(WS_METHODS.sharedBackendSetConcurrency, {
  payload: SharedBackendSetConcurrencyInput,
  success: SharedBackendStatusSnapshot,
  error: Schema.Union([SharedBackendError, EnvironmentAuthorizationError]),
});

export const WsSharedBackendRotatePoolRpc = Rpc.make(WS_METHODS.sharedBackendRotatePool, {
  payload: SharedBackendRotatePoolInput,
  success: SharedBackendStatusSnapshot,
  error: Schema.Union([SharedBackendError, EnvironmentAuthorizationError]),
});

export const WsSharedBackendStopPoolRpc = Rpc.make(WS_METHODS.sharedBackendStopPool, {
  payload: SharedBackendStopPoolInput,
  success: SharedBackendStatusSnapshot,
  error: Schema.Union([SharedBackendError, EnvironmentAuthorizationError]),
});
