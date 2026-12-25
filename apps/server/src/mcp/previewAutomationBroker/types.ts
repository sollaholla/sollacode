import type {
  AuthSessionId,
  PreviewAutomationError,
  PreviewAutomationHost,
  PreviewAutomationHostFocus,
  PreviewAutomationOperation,
  PreviewAutomationResponse,
  PreviewAutomationStreamEvent,
  PreviewCredentialVaultCommand,
  PreviewCredentialVaultError,
  PreviewMediaDemand,
  PreviewTabId,
} from "@t3tools/contracts";
import type * as Crypto from "effect/Crypto";
import type * as Deferred from "effect/Deferred";
import type * as Effect from "effect/Effect";
import type * as Queue from "effect/Queue";
import type * as Stream from "effect/Stream";
import type * as SubscriptionRef from "effect/SubscriptionRef";
import type * as SynchronizedRef from "effect/SynchronizedRef";

import type * as ProjectionSnapshotQuery from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { PreviewManager } from "../../preview/Manager.ts";
import type { DesktopTelemetryReceiver } from "../../resourceTelemetry/DesktopTelemetryReceiver.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";

export interface PreviewAutomationInvokeInput {
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly operation: PreviewAutomationOperation;
  readonly input: unknown;
  readonly tabId?: PreviewTabId;
  readonly timeoutMs?: number;
}

export interface PreviewCredentialVaultInvokeInput {
  readonly environmentId: PreviewAutomationHost["environmentId"];
  readonly command: PreviewCredentialVaultCommand;
  readonly timeoutMs?: number;
}

export interface PreviewMediaHost {
  readonly clientId: string;
  readonly connectionId: string;
  readonly sessionId: AuthSessionId;
}

export interface PreviewMediaRoute extends PreviewMediaDemand {
  readonly environmentId: PreviewAutomationHost["environmentId"];
}

export interface PreviewAutomationBrokerService {
  readonly connect: (
    host: PreviewAutomationHost,
    sessionId?: AuthSessionId,
  ) => Effect.Effect<Stream.Stream<PreviewAutomationStreamEvent>>;
  /** Read-only routing for human viewers; it never creates an agent assignment. */
  readonly mediaHostFor: (target: PreviewMediaRoute) => PreviewMediaHost | undefined;
  readonly mediaRoutingChanges: Stream.Stream<number>;
  readonly focusHost: (
    host: PreviewAutomationHostFocus,
    sessionId?: AuthSessionId,
  ) => Effect.Effect<void>;
  readonly respond: (
    response: PreviewAutomationResponse,
    sessionId?: AuthSessionId,
  ) => Effect.Effect<void, PreviewAutomationError>;
  readonly invoke: <A = unknown>(
    request: PreviewAutomationInvokeInput,
  ) => Effect.Effect<A, PreviewAutomationError>;
  /**
   * Relays a settings screen's change to the saved passwords kept by the
   * desktop app on the environment's own machine. The result is whatever
   * that desktop answered; callers decode it.
   */
  readonly manageCredentials: (
    request: PreviewCredentialVaultInvokeInput,
  ) => Effect.Effect<unknown, PreviewCredentialVaultError>;
}

export interface ClientConnection {
  readonly clientId: string;
  readonly connectionId: string;
  readonly environmentId: PreviewAutomationHost["environmentId"];
  readonly supportedOperations: ReadonlySet<PreviewAutomationOperation>;
  readonly environmentLocal: boolean;
  readonly sessionId: AuthSessionId | undefined;
  readonly streamsPreviewMedia: boolean;
  readonly manageCredentials: boolean;
  readonly focused: boolean;
  readonly focusOrder: number;
  readonly queue: Queue.Queue<PreviewAutomationStreamEvent>;
}

export interface PendingRequest {
  readonly queue: ClientConnection["queue"];
  readonly sessionId: AuthSessionId | undefined;
  readonly deferred: Deferred.Deferred<unknown, PreviewAutomationError>;
  readonly context: PreviewAutomationRequestErrorContext;
}

/** A credential vault request waiting on its desktop. It carries no command, so no secret. */
export interface PendingCredentialVaultRequest {
  readonly queue: ClientConnection["queue"];
  readonly clientId: ClientConnection["clientId"];
  readonly connectionId: ClientConnection["connectionId"];
  readonly sessionId: AuthSessionId | undefined;
  readonly deferred: Deferred.Deferred<unknown, PreviewCredentialVaultError>;
}

/**
 * A lease pinning one provider session to one desktop runtime. It lives exactly
 * as long as the connection it names: `connectionId`/`queue` identity is what
 * makes a lease valid, so a disconnected or replaced host is dropped on the next
 * lookup. The lease deliberately has no clock of its own — it used to inherit
 * the MCP credential's expiry, which coupled host stickiness to an unrelated
 * auth deadline and could migrate a live session to another runtime mid-flow.
 */
export interface HostAssignment {
  readonly clientId: ClientConnection["clientId"];
  readonly connectionId: ClientConnection["connectionId"];
  readonly queue: ClientConnection["queue"];
  readonly tabId?: PreviewTabId;
  readonly tabSequence?: number;
  /**
   * Last tab each caller in this group drove, keyed by its own thread id
   * before the side-chat remap.
   *
   * The group shares one browser on purpose, but it also shared this ONE
   * `tabId` — the implicit target for every call that omits one. A parent and
   * its side chat therefore silently repointed each other's "current tab"
   * after every request, which is what "they fight each other a lot on using
   * the same tabs" looks like from the inside. Each caller now remembers its
   * own, and the group-wide `tabId` above is no longer a targeting fallback.
   *
   * Keyed by thread id rather than `providerSessionId` on purpose: a provider
   * session is a fresh UUID from every `prepareMcpSession`, so a model switch,
   * a resume would rotate it and lose the pointer
   * mid-work. It also matches the invariant this file's own tests assert —
   * host ownership belongs to the thread, not to whichever provider session
   * issued the first request.
   *
   * KNOWN GAP: a CLI spawned in one of the thread's terminal panes gets its
   * own preview-capable MCP credential carrying the SAME thread id (see
   * `issueTerminalAgentMcpCredential`), so it shares a key with the thread's
   * chat agent and the two still share one pointer. `heldBy` on the status
   * result still tells each of them the tab is taken; only the implicit
   * target is unseparated. Splitting that needs a caller identity that is
   * both stable and distinct, which does not exist today.
   */
  readonly tabByCaller?: ReadonlyMap<string, PreviewTabId>;
}

export interface PreviewAutomationRequestErrorContext {
  readonly operation: PreviewAutomationOperation;
  readonly environmentId: McpInvocationContext.McpInvocationScope["environmentId"];
  readonly threadId: McpInvocationContext.McpInvocationScope["threadId"];
  readonly providerSessionId: string;
  readonly providerInstanceId: McpInvocationContext.McpInvocationScope["providerInstanceId"];
  readonly clientId: string;
  readonly connectionId: ClientConnection["connectionId"];
  readonly requestId: string;
  readonly tabId?: PreviewTabId;
  readonly timeoutMs: number;
  readonly selectorKind?: "locator" | "selector";
  readonly selectorLength?: number;
}

export interface BrokerState {
  readonly clients: ReadonlyMap<string, ClientConnection>;
  readonly assignments: ReadonlyMap<string, HostAssignment>;
  readonly pending: ReadonlyMap<string, PendingRequest>;
  readonly vaultPending: ReadonlyMap<string, PendingCredentialVaultRequest>;
  readonly requestSequence: number;
  readonly focusSequence: number;
  /** When a browser host last disconnected, or null while none has since the server started. */
  readonly hostLostAtMs: number | null;
}

export interface RemovedConnection {
  readonly state: BrokerState;
  readonly disconnected: ReadonlyArray<PendingRequest>;
  readonly disconnectedVault: ReadonlyArray<PendingCredentialVaultRequest>;
}

export interface BrokerRuntime {
  readonly projections: ProjectionSnapshotQuery.ProjectionSnapshotQuery["Service"];
  readonly previewManager: PreviewManager["Service"];
  readonly crypto: Crypto.Crypto;
  readonly desktopTelemetry: DesktopTelemetryReceiver["Service"];
  readonly startedAtMs: number;
  readonly state: SynchronizedRef.SynchronizedRef<BrokerState>;
  readonly mediaRouting: SubscriptionRef.SubscriptionRef<number>;
  readonly routingChanged: Effect.Effect<void>;
}

export const PREVIEW_AUTOMATION_HOST_QUEUE_CAPACITY = 64;
export const CREDENTIAL_VAULT_TIMEOUT_MS = 15_000;
export const CREDENTIAL_VAULT_MESSAGE_MAX_LENGTH = 300;

/**
 * Operations that take the keyboard or pointer, and so wait for the user.
 *
 * The desktop holds these while a person is typing or clicking (its
 * `deferToUserInput`), and that wait used to be charged against the request's
 * own deadline: a user composing a message for longer than the 15s default
 * made every one of them "time out", and the model was told so in the same
 * words as a page that failed to respond. Live 2026-09-03 (Suno):
 * two clicks expired inside the wait, nothing was dispatched, and the model
 * concluded the site's menus rejected automation. The grace below is time
 * for the person, on top of the time for the page.
 */
export const USER_INPUT_OPERATIONS: ReadonlySet<PreviewAutomationOperation> = new Set([
  "click",
  "drag",
  "type",
  "press",
]);

/**
 * Enough that the deferral wait can use the whole request budget below: the
 * person's typing pause should never be what ends the call. `min(timeoutMs +
 * grace, ...)` with a 30s grace capped an ordinary 15s click at 45s and spent
 * the last 5s of the budget on nothing.
 */
export const USER_INPUT_DEFERRAL_GRACE_MS = 60_000;

/**
 * The MCP client waits 60s for a tool call (the SDK default, and the bridge
 * client's), then reports "Request timed out" and discards whatever the
 * desktop later returns. Every request therefore has to settle inside that,
 * with room for the hop back.
 */
export const PREVIEW_REQUEST_BUDGET_MS = 50_000;

/**
 * The desktop enforces the same deadline it was sent, and its failure names
 * the exact step that gave out; the broker's own timeout only says "timed
 * out". Let the desktop's answer win the race.
 */
export const BROKER_DEADLINE_MARGIN_MS = 1_500;

/** Remote viewers' input arrives through the broker under this provider id; it is the person. */
export const PERSON_PROVIDER_INSTANCE_ID = "mobileBrowser";

/** How long the broker waits for one request, given the caller's timeout. */
export function previewRequestDeadlineMs(
  operation: PreviewAutomationOperation,
  timeoutMs: number,
): number {
  const grace = USER_INPUT_OPERATIONS.has(operation) ? USER_INPUT_DEFERRAL_GRACE_MS : 0;
  return Math.min(timeoutMs + grace, Math.max(timeoutMs, PREVIEW_REQUEST_BUDGET_MS));
}

export const hostAssignmentKey = (
  scope: Pick<McpInvocationContext.McpInvocationScope, "environmentId" | "threadId">,
): string => `${scope.environmentId}\u0000${scope.threadId}`;

export const supportsOperation = (
  connection: ClientConnection,
  operation: PreviewAutomationOperation,
): boolean => connection.supportedOperations.has(operation);

export const removeConnectionFromState = (
  current: BrokerState,
  clientId: string,
  queue: ClientConnection["queue"],
): RemovedConnection => {
  const clients = new Map(current.clients);
  const assignments = new Map(current.assignments);
  const pending = new Map(current.pending);
  const vaultPending = new Map(current.vaultPending);
  const disconnected: PendingRequest[] = [];
  const disconnectedVault: PendingCredentialVaultRequest[] = [];
  if (current.clients.get(clientId)?.queue === queue) clients.delete(clientId);
  for (const [assignmentKey, assignment] of assignments) {
    if (assignment.queue === queue) assignments.delete(assignmentKey);
  }
  for (const [requestId, entry] of pending) {
    if (entry.queue !== queue) continue;
    pending.delete(requestId);
    disconnected.push(entry);
  }
  for (const [requestId, entry] of vaultPending) {
    if (entry.queue !== queue) continue;
    vaultPending.delete(requestId);
    disconnectedVault.push(entry);
  }
  return {
    state: { ...current, clients, assignments, pending, vaultPending },
    disconnected,
    disconnectedVault,
  };
};
