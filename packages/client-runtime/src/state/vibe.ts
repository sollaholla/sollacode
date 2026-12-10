import { WS_METHODS } from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import { Atom } from "effect/unstable/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { resubscribeVmStreamOnApplicationActive } from "./vmAgents.ts";

const VIBE_STREAM_IDLE_TTL_MS = 60_000;
const VIBE_IMAGES_STALE_TIME_MS = 5_000;

export function createVibeEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const mutationScheduler = createAtomCommandScheduler();
  return {
    overview: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:vibe:overview",
      tag: WS_METHODS.vibeOverviewSubscribe,
      idleTtlMs: VIBE_STREAM_IDLE_TTL_MS,
      transform: (stream) =>
        resubscribeVmStreamOnApplicationActive(stream).pipe(Stream.map((item) => item.overview)),
    }),
    board: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:vibe:board",
      tag: WS_METHODS.vibeBoardSubscribe,
      idleTtlMs: VIBE_STREAM_IDLE_TTL_MS,
      transform: (stream) =>
        resubscribeVmStreamOnApplicationActive(stream).pipe(Stream.map((item) => item.snapshot)),
    }),
    itemImages: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:vibe:item-images",
      tag: WS_METHODS.vibeItemImages,
      staleTimeMs: VIBE_IMAGES_STALE_TIME_MS,
      idleTtlMs: VIBE_STREAM_IDLE_TTL_MS,
    }),
    updateBoard: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:board-update",
      tag: WS_METHODS.vibeBoardUpdate,
      scheduler: mutationScheduler,
    }),
    createItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-create",
      tag: WS_METHODS.vibeItemCreate,
      scheduler: mutationScheduler,
    }),
    updateItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-update",
      tag: WS_METHODS.vibeItemUpdate,
      scheduler: mutationScheduler,
    }),
    moveItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-move",
      tag: WS_METHODS.vibeItemMove,
      scheduler: mutationScheduler,
    }),
    deleteItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-delete",
      tag: WS_METHODS.vibeItemDelete,
      scheduler: mutationScheduler,
    }),
    retryItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-retry",
      tag: WS_METHODS.vibeItemRetry,
      scheduler: mutationScheduler,
    }),
    requeueItem: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:item-requeue",
      tag: WS_METHODS.vibeItemRequeue,
      scheduler: mutationScheduler,
    }),
    autoIntake: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vibe:auto-intake",
      tag: WS_METHODS.vibeAutoIntake,
      scheduler: mutationScheduler,
    }),
  };
}
