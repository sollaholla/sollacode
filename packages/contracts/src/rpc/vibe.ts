import * as Schema from "effect/Schema";
import * as Rpc from "effect/unstable/rpc/Rpc";

import { EnvironmentAuthorizationError } from "../auth.ts";
import {
  VibeAutoIntakeInput,
  VibeAutoIntakeResult,
  VibeBoardRef,
  VibeBoardSnapshot,
  VibeBoardStreamItem,
  VibeBoardUpdateInput,
  VibeError,
  VibeItem,
  VibeItemCreateInput,
  VibeItemImagesInput,
  VibeItemImagesResult,
  VibeItemMoveInput,
  VibeItemRef,
  VibeItemUpdateInput,
  VibeOverviewStreamItem,
} from "../vibe.ts";
import { WS_METHODS } from "./methods.ts";

const VibeRpcError = Schema.Union([VibeError, EnvironmentAuthorizationError]);

/** Every project's board summary: a full snapshot first, then one per change. */
export const WsVibeOverviewSubscribeRpc = Rpc.make(WS_METHODS.vibeOverviewSubscribe, {
  payload: Schema.Struct({}),
  success: VibeOverviewStreamItem,
  error: VibeRpcError,
  stream: true,
});

/** One project's board: a full snapshot first, then one per change. */
export const WsVibeBoardSubscribeRpc = Rpc.make(WS_METHODS.vibeBoardSubscribe, {
  payload: VibeBoardRef,
  success: VibeBoardStreamItem,
  error: VibeRpcError,
  stream: true,
});

export const WsVibeBoardUpdateRpc = Rpc.make(WS_METHODS.vibeBoardUpdate, {
  payload: VibeBoardUpdateInput,
  success: VibeBoardSnapshot,
  error: VibeRpcError,
});

export const WsVibeItemCreateRpc = Rpc.make(WS_METHODS.vibeItemCreate, {
  payload: VibeItemCreateInput,
  success: VibeItem,
  error: VibeRpcError,
});

export const WsVibeItemUpdateRpc = Rpc.make(WS_METHODS.vibeItemUpdate, {
  payload: VibeItemUpdateInput,
  success: VibeItem,
  error: VibeRpcError,
});

export const WsVibeItemMoveRpc = Rpc.make(WS_METHODS.vibeItemMove, {
  payload: VibeItemMoveInput,
  success: VibeItem,
  error: VibeRpcError,
});

export const WsVibeItemDeleteRpc = Rpc.make(WS_METHODS.vibeItemDelete, {
  payload: VibeItemRef,
  error: VibeRpcError,
});

/**
 * Puts a needs-you item at the front of the queue, to pick up where it stopped
 * in its own chat and worktree. A passed item whose merge was blocked retries
 * the merge instead.
 */
export const WsVibeItemRetryRpc = Rpc.make(WS_METHODS.vibeItemRetry, {
  payload: VibeItemRef,
  success: VibeItem,
  error: VibeRpcError,
});

/** Puts a needs-you item at the end of the queue; it picks up in its own chat and worktree. */
export const WsVibeItemRequeueRpc = Rpc.make(WS_METHODS.vibeItemRequeue, {
  payload: VibeItemRef,
  success: VibeItem,
  error: VibeRpcError,
});

/** The newest images the item's worker and reviewer chats produced, newest first. */
export const WsVibeItemImagesRpc = Rpc.make(WS_METHODS.vibeItemImages, {
  payload: VibeItemImagesInput,
  success: VibeItemImagesResult,
  error: VibeRpcError,
});

/** Launches an autonomous intake chat to triage a freeform request + media into the Vibe board. */
export const WsVibeAutoIntakeRpc = Rpc.make(WS_METHODS.vibeAutoIntake, {
  payload: VibeAutoIntakeInput,
  success: VibeAutoIntakeResult,
  error: VibeRpcError,
});
