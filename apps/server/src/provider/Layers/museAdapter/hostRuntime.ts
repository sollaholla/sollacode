import {
  EventId,
  type CanonicalRequestType,
  type MessageId,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeEventBase,
  type ProviderSession,
  type ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { ProviderAdapterRequestError } from "../../Errors.ts";
import {
  classifyMuseToolItemType,
  encodeMuseFrame,
  museCommandId,
  museCompletionCost,
  type MuseItem,
  type MuseModelCatalogEntry,
  type MuseModelCost,
  MUSE_DRIVER_KIND,
} from "../../museProtocol.ts";
import type { MuseTurnHealthLimits } from "../../museTurnHealth.ts";
import { makeProposedPlanCapture } from "../../proposedPlanBlocks.ts";
import type { ProviderAdapterShape } from "../../Services/ProviderAdapter.ts";

/** How long a single MSP request may wait for its response. */
export const REQUEST_TIMEOUT = "120 seconds";
/**
 * How long an admitted steer may wait to surface inside its turn. A tool call
 * can run for a long time before the run reaches its next model boundary,
 * so this is a ceiling for a wedged host, not an expectation.
 */
export const STEER_ABSORPTION_TIMEOUT = "30 minutes";

/** Pages a `view/gap` fill will read before giving up on it. */
export const MAX_GAP_FILL_PAGES = 20;
export const GAP_FILL_PAGE_LIMIT = 200;
export const DELIVERY_CURSOR_VERSION = 1;
/** Pages a spend backfill will read before giving up on it. */
export const MAX_SPEND_BACKFILL_PAGES = 50;

/**
 * Host broadcasts that carry another record's view cursor instead of their
 * own. Since Muse 1.4, `session/statusChanged` repeats the cursor of the
 * `turn/started` or `turn/completed` that caused it, one frame ahead of that
 * event, and `session/closed` names the final head. Neither is a view event,
 * so neither may mark a cursor seen or move the resume point: counting the
 * idle broadcast's cursor made the turn's own terminal read as a duplicate,
 * and every Muse turn stayed "Working" after it had answered (2026-10-12).
 */
export const BORROWED_CURSOR_METHODS = new Set(["session/statusChanged", "session/closed"]);

export interface SessionContext {
  session: ProviderSession;
  readonly sessionId: string;
  /** Folder the native session runs in. The next `turn/start` moves it when `session.cwd` differs. */
  workspaceRoot: string;
  effort: string | undefined;
  activeTurnId: TurnId | null;
  /** Turn ids this adapter interrupted, so their terminal is not a failure. */
  readonly interrupted: Set<string>;
  /** Items already opened, so `item/updated` does not re-open a row. */
  readonly openItems: Set<string>;
  /**
   * Steers the host has acknowledged but not yet shown inside the turn.
   *
   * Keyed by the steer's command id. An accepted `turn/steer` is only a
   * promise: the input is absorbed when the run next reaches a model boundary,
   * and it surfaces on the view as a `userMessage` item carrying this command
   * id. A turn that reaches its terminal first has dropped the input -- Muse
   * says nothing about it -- so the steer is settled as failed and the caller
   * sends the message again as a fresh turn.
   */
  readonly pendingSteers: Map<string, PendingSteer>;
  /** Tool approvals the host is waiting on, by Muse approval id. */
  readonly pendingApprovals: Map<string, PendingApproval>;
  /** Structured prompts the host is waiting on, by Muse user-input id. */
  readonly pendingUserInputs: Map<string, PendingUserInput>;
  /**
   * The last `session/contextUsage` triple, which is the only authority on
   * context occupancy: MSP emits it when the value changes, so a per-completion
   * `session/tokenUsage` that followed it must not move the meter back down to
   * its own single-call total.
   */
  contextUsedTokens: number | undefined;
  contextWindowTokens: number | undefined;
  /** What this session has cost so far, in the catalog's currency. */
  spend: number;
  /** Completions that could not be priced because their model had no catalog cost. */
  unpricedCompletions: number;
  /**
   * A `view/gap` splice-fill in flight. While set, live notifications for
   * this session are held here and replayed after the paged events, so the
   * hole is filled in order rather than around whatever arrived meanwhile.
   */
  gapFill: { readonly buffered: Array<{ method: string; params: Record<string, unknown> }> } | null;
  viewCursor: string | undefined;
  readonly seenViewCursors: Set<string>;
  readonly pricedViewCursors: Set<string>;
  readonly streamedItems: Map<string, { kind: string; turnId: string; text: string }>;
  lastProgressAtMs: number;
  lastReconcileAtMs: number;
  retrySinceMs: number | null;
  viewBacklog: boolean;
  pendingPageCursor: string | undefined;
  historicalReplayPending: boolean;
  pageOnlyView: boolean;
  pageCursor: string | undefined;
  pendingPageTerminal: { readonly turnId: string; readonly receivedAtMs: number } | null;
}

export interface PendingApproval {
  readonly requirementId: unknown;
  readonly requestType: CanonicalRequestType;
  readonly choices: ReadonlyArray<{
    readonly choiceId: string;
    readonly decision: string;
    readonly scope: string;
  }>;
}

export interface PendingUserInputQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  readonly multiSelect: boolean;
}

export interface PendingUserInput {
  readonly questions: ReadonlyArray<PendingUserInputQuestion>;
}

export interface PendingSteer {
  readonly turnId: string;
  readonly messageId: MessageId | undefined;
  readonly settled: Deferred.Deferred<void, ProviderAdapterRequestError>;
}

export type ViewDeliveryState = {
  cursor: string | undefined;
  replay: boolean;
  historical: boolean;
  recordedAt?: string;
} | null;

/**
 * The adapter surface plus the one method only this driver reads.
 *
 * Spelled out rather than inferred: the returned object closes over the same
 * helpers its own type would describe, and letting inference chase that cycle
 * collapses the whole adapter's requirements to `unknown` at every call site.
 */
export interface MuseAdapterShape extends ProviderAdapterShape<ProviderAdapterRequestError> {
  readonly listModels: () => Effect.Effect<
    ReadonlyArray<MuseModelCatalogEntry>,
    ProviderAdapterRequestError
  >;
}

export interface MuseHostAdapterConfig {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly trustWorkspace?: boolean;
  readonly disableSandbox?: boolean;
  /**
   * Routing for new sessions. Left unset in production so the host picks its own.
   * A provider id is not a guarantee that a turn avoids a model request.
   */
  readonly providerId?: string;
  readonly attachmentsDir?: string;
  /** Never-loaded host reads avoid a legacy owner's stale folded view. */
  readonly readStoredPage?: (
    params: Record<string, unknown>,
  ) => Effect.Effect<unknown, ProviderAdapterRequestError>;
  /** Override only in a host fixture; production uses the shared bounded policy. */
  readonly turnHealth?: {
    readonly checkIntervalMs?: number;
    readonly finalDeliveryTimeoutMs?: number;
    readonly thresholds?: MuseTurnHealthLimits;
  };
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** A token counter, or `undefined` when the field is absent or unusable. */
export function countField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : undefined;
}

export function answerValues(value: unknown): ReadonlyArray<string> {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => {
      const text = stringField(entry);
      return text ? [text] : [];
    });
  }
  const text = stringField(value);
  return text ? [text] : [];
}

export function museUserInputQuestions(
  params: Record<string, unknown>,
): ReadonlyArray<PendingUserInputQuestion> {
  const rawQuestions = Array.isArray(params["questions"]) ? params["questions"] : [];
  return rawQuestions.flatMap((rawQuestion) => {
    const question = asRecord(rawQuestion);
    const id = stringField(question["id"]);
    const prompt = stringField(question["question"]);
    if (!id || !prompt) return [];
    const header = stringField(question["header"]) ?? prompt;
    const options = (Array.isArray(question["options"]) ? question["options"] : []).flatMap(
      (rawOption) => {
        const option = asRecord(rawOption);
        const label = stringField(option["label"]);
        return label ? [{ label, description: stringField(option["description"]) ?? label }] : [];
      },
    );
    return [
      {
        id,
        header,
        question: prompt,
        options,
        multiSelect: stringField(asRecord(question["selection"])["mode"]) === "multiple",
      },
    ];
  });
}

/** Folded incomplete tails are provisional: later durable events reuse their cursors. */
export function isIncompleteViewTail(method: string, params: Record<string, unknown>): boolean {
  const item = asRecord(params["item"]);
  return (
    (method === "item/completed" &&
      item["status"] === "failed" &&
      item["reason"] === "incomplete") ||
    (method === "turn/completed" &&
      params["terminal"] === "failed" &&
      params["reason"] === "incomplete" &&
      params["error"] == null)
  );
}

export function itemFrom(params: Record<string, unknown>): MuseItem | null {
  const raw = asRecord(params["item"]);
  const itemId = raw["itemId"];
  const kind = raw["kind"];
  if (typeof itemId !== "string" || typeof kind !== "string") {
    return null;
  }
  const summary = Array.isArray(raw["summary"])
    ? raw["summary"].filter((entry): entry is string => typeof entry === "string")
    : undefined;
  return {
    itemId,
    kind,
    status: typeof raw["status"] === "string" ? raw["status"] : "inProgress",
    revision: typeof raw["revision"] === "number" ? raw["revision"] : 1,
    ...(stringField(raw["text"]) ? { text: raw["text"] as string } : {}),
    ...(summary && summary.length > 0 ? { summary } : {}),
    ...(stringField(raw["tool"]) ? { tool: raw["tool"] as string } : {}),
    ...(stringField(raw["args"]) ? { args: raw["args"] as string } : {}),
    ...(stringField(raw["commandText"]) ? { commandText: raw["commandText"] as string } : {}),
    ...(stringField(raw["visibleOutput"]) ? { visibleOutput: raw["visibleOutput"] as string } : {}),
    ...(stringField(raw["failureReason"]) ? { failureReason: raw["failureReason"] as string } : {}),
    ...(stringField(raw["objective"]) ? { objective: raw["objective"] as string } : {}),
  };
}

/**
 * A Muse tool approval, as one of Solla's request types.
 *
 * Muse asks per tool call and names the tool; Solla's approval card is keyed
 * by what the tool does, so the composer can offer the right wording.
 */
export function museApprovalRequestType(toolName: string): CanonicalRequestType {
  const itemType = classifyMuseToolItemType(toolName);
  if (itemType === "command_execution") return "command_execution_approval";
  if (itemType === "file_change") return "file_change_approval";
  return "dynamic_tool_call";
}

/**
 * The host's choice that matches Solla's decision.
 *
 * Muse serves the choices it will accept (`approved` once, `approvedForSession`,
 * `denied`, …); the client may only select, never construct. Fall back from
 * the exact match to the nearest one so an unusual choice set still settles.
 */
export function museApprovalChoice(
  approval: PendingApproval,
  decision: ProviderApprovalDecision,
): string | undefined {
  const wanted: ReadonlyArray<(choice: PendingApproval["choices"][number]) => boolean> =
    decision === "acceptForSession"
      ? [
          (choice) => choice.decision === "approvedForSession",
          (choice) => choice.decision === "approved" && choice.scope === "session",
          (choice) => choice.decision === "approved",
        ]
      : decision === "accept"
        ? [
            (choice) => choice.decision === "approved" && choice.scope === "once",
            (choice) => choice.decision === "approved",
            (choice) => choice.decision === "approvedForSession",
          ]
        : [
            (choice) => choice.decision === "denied",
            (choice) => choice.decision === "abort",
            (choice) => choice.decision.startsWith("denied"),
          ];
  for (const matches of wanted) {
    const choice = approval.choices.find(matches);
    if (choice) return choice.choiceId;
  }
  return undefined;
}

export const makeMuseHostRuntime = Effect.fnUntraced(function* (config: MuseHostAdapterConfig) {
  const clock = yield* Clock.Clock;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* Effect.scope;
  const events = yield* Effect.acquireRelease(
    PubSub.unbounded<ProviderRuntimeEvent>(),
    PubSub.shutdown,
  );
  const sessions = new Map<ThreadId, SessionContext>();
  const threadsBySessionId = new Map<string, ThreadId>();
  const pending = new Map<number, Deferred.Deferred<unknown, ProviderAdapterRequestError>>();
  const requestId = yield* Ref.make(0);
  const connectionMutex = yield* Semaphore.make(1);
  /**
   * Per-model prices from the account's catalog, keyed by model id.
   *
   * Loaded once per host connection: a catalog is a snapshot at call time and
   * the prices in it do not move within a session. Empty when the catalog
   * could not be read, in which case nothing gets priced and no spend is
   * reported -- an unpriced figure is worse than none.
   */
  const costByModel = new Map<string, MuseModelCost>();
  let sessionMcpAvailable = false;
  let sequence = 0;
  let connection: ChildProcessSpawner.ChildProcessHandle | null = null;
  let viewDelivery: ViewDeliveryState = null;

  const nextSequence = (): number => ++sequence;
  const getConnection = () => connection;
  const setConnection = (next: ChildProcessSpawner.ChildProcessHandle | null): void => {
    connection = next;
  };
  const isSessionMcpAvailable = (): boolean => sessionMcpAvailable;
  const setSessionMcpAvailable = (available: boolean): void => {
    sessionMcpAvailable = available;
  };
  const getViewDelivery = (): ViewDeliveryState => viewDelivery;
  const setViewDelivery = (next: ViewDeliveryState): void => {
    viewDelivery = next;
  };

  const now = () => DateTime.formatIso(DateTime.nowUnsafe());
  /** MSP requires a UUIDv7 idempotency handle on every command. */
  const commandId = () => museCommandId(DateTime.toEpochMillis(DateTime.nowUnsafe()));
  const base = (threadId: ThreadId, turnId?: TurnId): ProviderRuntimeEventBase => ({
    eventId: EventId.make(`muse:${config.instanceId}:${threadId}:${now()}:${nextSequence()}`),
    provider: MUSE_DRIVER_KIND,
    providerInstanceId: config.instanceId,
    threadId,
    createdAt: now(),
    ...(turnId ? { turnId } : {}),
  });
  // Plan mode asks Muse for a `<proposed_plan>` block (collaborationModePrompt);
  // this is what turns it into a plan the person can implement.
  const captureProposedPlans = makeProposedPlanCapture();
  const emit = (event: ProviderRuntimeEvent): void => {
    if (viewDelivery?.replay && event.type === "content.delta") return;
    PubSub.publishUnsafe(events, {
      ...event,
      ...(viewDelivery?.historical
        ? {
            historicalReplay: true as const,
            ...(viewDelivery.recordedAt ? { createdAt: viewDelivery.recordedAt } : {}),
          }
        : {}),
      ...(viewDelivery?.cursor
        ? {
            eventId: EventId.make(
              `muse:${config.instanceId}:${event.threadId}:${viewDelivery.cursor}:${event.type}:${event.itemId ?? event.turnId ?? "session"}`,
            ),
          }
        : {}),
    });
    for (const planEvent of captureProposedPlans(event)) emit(planEvent);
  };
  const error = (method: string, detail: string) =>
    new ProviderAdapterRequestError({ provider: MUSE_DRIVER_KIND, method, detail });
  const unsupported = (method: string) =>
    Effect.fail(error(method, `Muse Code does not support ${method}.`));

  const contextForSession = (sessionId: string): SessionContext | undefined => {
    const threadId = threadsBySessionId.get(sessionId);
    return threadId ? sessions.get(threadId) : undefined;
  };

  // ── Wire ────────────────────────────────────────────────────────────────

  /**
   * Frames queued for the host's stdin.
   *
   * The host's stdin is a sink that is consumed exactly once, so one
   * long-lived stream drains this queue for the connection's whole life.
   * Running a fresh `Stream.run` per frame looks equivalent and passes a
   * single-request smoke test, but the second write then blocks forever
   * against a sink that is already finished - which stalls the handshake at
   * the `initialized` notification and hangs every turn after it.
   */
  const outbox = yield* Queue.unbounded<string>();

  const write = (frame: string) =>
    Effect.suspend(() => {
      return connection === null
        ? Effect.fail(error("write", "The Muse session host is not running."))
        : Queue.offer(outbox, frame).pipe(
            Effect.mapError((cause) =>
              error("write", `Could not write to the Muse session host: ${String(cause)}`),
            ),
            Effect.asVoid,
          );
    });

  const notify = (method: string, params: unknown) =>
    write(encodeMuseFrame({ jsonrpc: "2.0", method, params }));

  const request = Effect.fn("MuseAdapter.request")(function* (method: string, params: unknown) {
    const id = yield* Ref.updateAndGet(requestId, (value) => value + 1);
    const deferred = yield* Deferred.make<unknown, ProviderAdapterRequestError>();
    pending.set(id, deferred);
    const cleanup = Effect.sync(() => {
      pending.delete(id);
    });
    return yield* write(encodeMuseFrame({ jsonrpc: "2.0", id, method, params })).pipe(
      Effect.andThen(
        Deferred.await(deferred).pipe(
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.catchTag("TimeoutError", () =>
            Effect.fail(error(method, `Muse did not answer ${method} in time.`)),
          ),
        ),
      ),
      Effect.ensuring(cleanup),
    );
  });

  // ── Steer & usage helpers ───────────────────────────────────────────────

  /** The steer's input is inside the turn: receipt the message and release the sender. */
  const settleAbsorbedSteer = (context: SessionContext, steerCommandId: string) => {
    const steer = context.pendingSteers.get(steerCommandId);
    if (!steer) return;
    context.pendingSteers.delete(steerCommandId);
    if (steer.messageId) {
      emit({
        ...base(context.session.threadId, TurnId.make(steer.turnId)),
        type: "message.delivered",
        payload: { messageId: steer.messageId },
      });
    }
    Deferred.doneUnsafe(steer.settled, Effect.void);
  };

  /**
   * The turn is over and these steers never surfaced inside it: the host
   * dropped their input. Observed 2026-09-12 -- a message sent while Muse was
   * still winding a finished answer down (its reminder tail) was admitted,
   * the turn closed 5 ms later, and Muse's own log then rejected the same
   * command as `already_terminal` without a word on the wire. Failing the
   * sender here is what gets the message re-sent as a fresh turn.
   */
  const failUnabsorbedSteers = (context: SessionContext, turnId: string, detail: string) => {
    for (const [steerCommandId, steer] of context.pendingSteers) {
      if (steer.turnId !== turnId) continue;
      context.pendingSteers.delete(steerCommandId);
      Deferred.doneUnsafe(steer.settled, Effect.fail(error("turn/steer", detail)));
    }
  };

  const failAllPendingSteers = (context: SessionContext, detail: string) => {
    for (const [steerCommandId, steer] of context.pendingSteers) {
      context.pendingSteers.delete(steerCommandId);
      Deferred.doneUnsafe(steer.settled, Effect.fail(error("turn/steer", detail)));
    }
  };

  /**
   * Muse's account usage, as far as Muse can report it.
   *
   * Muse has no balance, credit or quota call anywhere -- not in the CLI, not
   * in either MSP surface; its own `/upgrade` knows only whether the account
   * is subscribed or pay-as-you-go, and a quota hit arrives as a failed
   * request. What it does serve is per-1M-token prices in the catalog and
   * counted-once token totals per completion, and that is enough for the one
   * figure a pay-as-you-go account is actually charged by: spend. This is the
   * arithmetic the TUI's own `/cost` does. It is per session, and labelled as
   * such; the billed amount itself lives in Meta Account Center (no slash
   * command, MSP method, or API the CLI touches reports it — checked 1.1.1).
   */
  const emitSpend = (context: SessionContext) => {
    emit({
      ...base(context.session.threadId, context.activeTurnId ?? undefined),
      type: "account.rate-limits.updated",
      payload: {
        rateLimits: {
          source: "muse-spend",
          sessionId: context.sessionId,
          currency: "USD",
          sessionSpend: context.spend.toFixed(6),
          unpricedCompletions: context.unpricedCompletions,
        },
      },
    });
  };

  /** Price one `session/tokenUsage` record into the session's running spend. */
  const addCompletionSpend = (context: SessionContext, params: Record<string, unknown>) => {
    const cursor = stringField(params["viewCursor"]);
    if (cursor && context.pricedViewCursors.has(cursor)) return false;
    const raw = asRecord(params["usage"]);
    const promptTokens = countField(params["promptTokens"]);
    const outputTokens = countField(raw["outputTokens"]) ?? 0;
    if (promptTokens === undefined) return false;
    if (cursor) {
      context.pricedViewCursors.add(cursor);
      if (context.pricedViewCursors.size > 60_000) {
        const oldest = context.pricedViewCursors.values().next().value;
        if (oldest) context.pricedViewCursors.delete(oldest);
      }
    }
    const modelId = stringField(params["modelId"]) ?? context.session.model;
    const cost = modelId ? costByModel.get(modelId) : undefined;
    if (!cost) {
      context.unpricedCompletions += 1;
      return true;
    }
    context.spend += museCompletionCost({
      cost,
      promptTokens,
      cachedTokens: countField(raw["cacheReadTokens"]) ?? countField(raw["cachedTokens"]) ?? 0,
      outputTokens,
    });
    return true;
  };

  /**
   * Seed a reopened session's context meter from the resume snapshot.
   *
   * Muse only reports context occupancy from inside a turn, so a thread
   * reopened on a fresh launch showed an empty meter until something ran. The
   * snapshot folds the same context triple the live events carry, so it can
   * be read at resume.
   */
  const seedUsageFromSnapshot = (context: SessionContext | undefined, result: unknown) => {
    if (!context) return;
    const state = asRecord(asRecord(asRecord(asRecord(result)["history"])["snapshot"])["state"]);
    const cumulativeTotal = countField(asRecord(state["tokenUsage"])["totalTokens"]);
    const contextUsage = asRecord(state["contextUsage"]);
    const usedTokens = countField(contextUsage["usedTokens"]);
    const windowTokens = countField(contextUsage["windowTokens"]);
    if (usedTokens !== undefined) {
      context.contextUsedTokens = usedTokens;
      context.contextWindowTokens = windowTokens;
      emit({
        ...base(context.session.threadId),
        type: "thread.token-usage.updated",
        payload: {
          usage: {
            usedTokens,
            ...(windowTokens !== undefined && windowTokens > 0 ? { maxTokens: windowTokens } : {}),
            ...(cumulativeTotal !== undefined ? { totalProcessedTokens: cumulativeTotal } : {}),
          },
        },
      });
    }
  };

  const closeOwnedHandle = Effect.fn("MuseAdapter.closeOwnedHandle")(function* (
    handle: ChildProcessSpawner.ChildProcessHandle,
  ) {
    const exited = yield* handle.kill().pipe(
      Effect.ignore,
      Effect.andThen(handle.exitCode),
      Effect.timeout("2 seconds"),
      Effect.catch(() =>
        handle
          .kill({ killSignal: "SIGKILL" })
          .pipe(Effect.ignore, Effect.andThen(handle.exitCode), Effect.timeout("2 seconds")),
      ),
      Effect.exit,
    );
    return Exit.isSuccess(exited);
  });

  return {
    config,
    clock,
    spawner,
    fs,
    scope,
    events,
    sessions,
    threadsBySessionId,
    pending,
    connectionMutex,
    outbox,
    costByModel,
    nextSequence,
    getConnection,
    setConnection,
    isSessionMcpAvailable,
    setSessionMcpAvailable,
    getViewDelivery,
    setViewDelivery,
    now,
    commandId,
    base,
    emit,
    error,
    unsupported,
    contextForSession,
    write,
    notify,
    request,
    settleAbsorbedSteer,
    failUnabsorbedSteers,
    failAllPendingSteers,
    emitSpend,
    addCompletionSpend,
    seedUsageFromSnapshot,
    closeOwnedHandle,
  };
});

export type MuseHostRuntime = Effect.Success<ReturnType<typeof makeMuseHostRuntime>>;
