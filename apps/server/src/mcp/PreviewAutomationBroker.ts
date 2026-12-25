import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { PreviewManager } from "../preview/Manager.ts";
import { DesktopTelemetryReceiver } from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { makeConnectionManager } from "./previewAutomationBroker/connectionManager.ts";
import { makeCredentialVaultOperations } from "./previewAutomationBroker/credentialVault.ts";
import { makeInvocationOperations } from "./previewAutomationBroker/invocation.ts";
import {
  PREVIEW_REQUEST_BUDGET_MS,
  USER_INPUT_DEFERRAL_GRACE_MS,
  previewRequestDeadlineMs,
  type BrokerRuntime,
  type BrokerState,
  type PreviewAutomationBrokerService,
  type PreviewAutomationInvokeInput,
  type PreviewCredentialVaultInvokeInput,
  type PreviewMediaHost,
  type PreviewMediaRoute,
} from "./previewAutomationBroker/types.ts";

export {
  PREVIEW_REQUEST_BUDGET_MS,
  USER_INPUT_DEFERRAL_GRACE_MS,
  previewRequestDeadlineMs,
  type PreviewAutomationInvokeInput,
  type PreviewCredentialVaultInvokeInput,
  type PreviewMediaHost,
  type PreviewMediaRoute,
};

export class PreviewAutomationBroker extends Context.Service<
  PreviewAutomationBroker,
  PreviewAutomationBrokerService
>()("t3/mcp/PreviewAutomationBroker") {}

export const make = Effect.gen(function* PreviewAutomationBrokerMake() {
  const projections = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const previewManager = yield* PreviewManager;
  const crypto = yield* Crypto.Crypto;
  const desktopTelemetry = yield* DesktopTelemetryReceiver;
  const startedAtMs = yield* Clock.currentTimeMillis;
  const state = yield* SynchronizedRef.make<BrokerState>({
    clients: new Map(),
    assignments: new Map(),
    pending: new Map(),
    vaultPending: new Map(),
    requestSequence: 0,
    focusSequence: 0,
    hostLostAtMs: null,
  });

  const mediaRouting = yield* SubscriptionRef.make(0);
  const routingChanged = SubscriptionRef.update(mediaRouting, (revision) => revision + 1);

  const runtime: BrokerRuntime = {
    projections,
    previewManager,
    crypto,
    desktopTelemetry,
    startedAtMs,
    state,
    mediaRouting,
    routingChanged,
  };

  const connectionManager = makeConnectionManager(runtime);
  const invocation = makeInvocationOperations(runtime);
  const credentialVault = makeCredentialVaultOperations(runtime);

  return PreviewAutomationBroker.of({
    connect: connectionManager.connect,
    focusHost: connectionManager.focusHost,
    respond: connectionManager.respond,
    invoke: invocation.invoke,
    manageCredentials: credentialVault.manageCredentials,
    mediaHostFor: connectionManager.mediaHostFor,
    mediaRoutingChanges: SubscriptionRef.changes(mediaRouting),
  });
}).pipe(Effect.withSpan("PreviewAutomationBroker.make"));

export const layer = Layer.effect(PreviewAutomationBroker, make);
