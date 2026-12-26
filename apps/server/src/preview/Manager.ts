/**
 * In-memory PreviewManager implementation.
 *
 * Sessions are keyed by `(threadId, tabId)`; a single thread can host
 * multiple tabs (browser-style). `open` always creates a new tab. Every
 * thread may close all its tabs and return to the surface picker.
 *
 * Events are published via Effect's `PubSub`, so subscriber failures are
 * isolated from the publishing call (a closed WS subscriber queue cannot
 * fail an in-progress `navigate()`).
 */
import {
  type PreviewCloseInput,
  type PreviewCloseResult,
  type PreviewEvent,
  type PreviewError,
  PreviewInvalidUrlError,
  type PreviewListInput,
  type PreviewListResult,
  type PreviewNavigateInput,
  type PreviewOpenInput,
  type PreviewRefreshInput,
  type PreviewReportStatusInput,
  type PreviewReportActivityInput,
  type PreviewResizeInput,
  FILL_PREVIEW_VIEWPORT,
  PreviewSessionLookupError,
  type PreviewPendingDownloads,
  type PreviewSessionSnapshot,
  type PreviewSimulatorMeta,
} from "@t3tools/contracts";
import {
  isPreviewUrlNormalizationError,
  normalizePreviewUrl,
  restartSafePreviewUrl,
} from "@t3tools/shared/preview";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { PreviewSessionStore } from "../persistence/Services/PreviewSessions.ts";
import { findDeadLocalTabs } from "./deadLocalTabs.ts";
import * as PreviewControl from "./previewControl.ts";

export class PreviewManager extends Context.Service<
  PreviewManager,
  {
    readonly open: (input: PreviewOpenInput) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
    readonly navigate: (
      input: PreviewNavigateInput,
    ) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
    readonly reportActivity: (
      input: PreviewReportActivityInput,
    ) => Effect.Effect<void, PreviewError>;
    /** Rechecks activity under the mutation lock before closing any candidate. */
    readonly expireIdle: (
      protectedTabIds: ReadonlySet<string>,
    ) => Effect.Effect<ReadonlyArray<string>>;
    /**
     * Records an agent call on a tab (see previewControl.ts). With `take`, the
     * call acts on the page: the agent becomes the tab's controller, or the
     * call is refused because the person holds the tab.
     */
    readonly noteAgentActivity: (input: {
      readonly threadId: string;
      readonly tabId: string;
      readonly take: boolean;
      /** The chat that called: a side chat browses in its main chat's tabs. */
      readonly agentThreadId?: string;
    }) => Effect.Effect<
      { readonly refused: false } | { readonly refused: true; readonly userControlUntil?: string },
      PreviewError
    >;
    /** Expires idle agent control and lapsed user holds; returns the tabs that changed. */
    readonly lapseIdleControl: () => Effect.Effect<ReadonlyArray<string>>;
    /**
     * Lets go of controlled tabs of a thread whose agents stopped working (see
     * previewControl.releaseAgentControl): only `tabIds` when given, else
     * every one. Returns the tabs that changed.
     */
    readonly releaseAgentControl: (
      threadId: string,
      tabIds?: ReadonlySet<string>,
    ) => Effect.Effect<ReadonlyArray<string>>;
    readonly reportStatus: (input: PreviewReportStatusInput) => Effect.Effect<void, PreviewError>;
    readonly resize: (
      input: PreviewResizeInput,
    ) => Effect.Effect<PreviewSessionSnapshot, PreviewError>;
    readonly refresh: (input: PreviewRefreshInput) => Effect.Effect<void, PreviewError>;
    readonly close: (
      input: PreviewCloseInput,
    ) => Effect.Effect<PreviewCloseResult | undefined, PreviewError>;
    readonly list: (input: PreviewListInput) => Effect.Effect<PreviewListResult>;
    /** Synchronous lifetime check for media grants; never opens or restores a tab. */
    readonly hasSession: (target: { readonly threadId: string; readonly tabId: string }) => boolean;
    readonly events: Stream.Stream<PreviewEvent>;
    readonly subscribeEvents: Effect.Effect<PubSub.Subscription<PreviewEvent>, never, Scope.Scope>;
  }
>()("t3/preview/Manager/PreviewManager") {}

interface PreviewSessionState {
  readonly threadId: string;
  readonly tabId: string;
  readonly snapshot: PreviewSessionSnapshot;
  readonly lastActivityPersistedAt: string;
}

interface ManagerState {
  /** All sessions across every thread, keyed by `${threadId}\u0000${tabId}`. */
  readonly sessions: ReadonlyMap<string, PreviewSessionState>;
  /** Global monotonic revision establishing list/event ordering. */
  readonly revision: number;
}

type PreviewEventDraft = PreviewEvent extends infer Event
  ? Event extends { readonly revision: number }
    ? Omit<Event, "revision" | "serverEpoch">
    : never
  : never;

export const PREVIEW_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

const compositeKey = (threadId: string, tabId: string): string => `${threadId}\u0000${tabId}`;

const sessionsForThread = (
  state: ManagerState,
  threadId: string,
): ReadonlyArray<PreviewSessionState> => {
  const out: PreviewSessionState[] = [];
  for (const session of state.sessions.values()) {
    if (session.threadId === threadId) out.push(session);
  }
  return out;
};

// A tab identity is also a cleanup capability. Never derive it from the live
// set: otherwise closing tab_2 and opening again can reuse tab_2, allowing a
// delayed close for the old page to destroy the unrelated replacement.
const createPreviewTabId = (): string => `tab_${NodeCrypto.randomUUID()}`;

const normalizeUrl = (rawUrl: string): Effect.Effect<string, PreviewInvalidUrlError> =>
  Effect.try({
    try: () => normalizePreviewUrl(rawUrl),
    catch: (cause) => {
      if (isPreviewUrlNormalizationError(cause)) {
        return new PreviewInvalidUrlError({
          inputLength: cause.inputLength,
          reason: cause.reason,
          protocol: cause.protocol,
          cause,
        });
      }

      return new PreviewInvalidUrlError({
        inputLength: rawUrl.length,
        reason: "unexpected",
        cause,
      });
    },
  });

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const buildLoadingSnapshot = (input: {
  readonly threadId: string;
  readonly tabId: string;
  readonly url: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly simulator?: PreviewSimulatorMeta | undefined;
}): PreviewSessionSnapshot => ({
  threadId: input.threadId,
  tabId: input.tabId,
  navStatus: { _tag: "Loading", url: input.url, title: input.title },
  canGoBack: false,
  canGoForward: false,
  viewport: FILL_PREVIEW_VIEWPORT,
  ...(input.simulator !== undefined ? { simulator: input.simulator } : {}),
  updatedAt: input.updatedAt,
  lastActivityAt: input.updatedAt,
});

const buildIdleSnapshot = (input: {
  readonly threadId: string;
  readonly tabId: string;
  readonly updatedAt: string;
  readonly simulator?: PreviewSimulatorMeta | undefined;
}): PreviewSessionSnapshot => ({
  threadId: input.threadId,
  tabId: input.tabId,
  navStatus: { _tag: "Idle" },
  canGoBack: false,
  canGoForward: false,
  viewport: FILL_PREVIEW_VIEWPORT,
  ...(input.simulator !== undefined ? { simulator: input.simulator } : {}),
  updatedAt: input.updatedAt,
  lastActivityAt: input.updatedAt,
});

/** Same count and same oldest download: nothing a person or a ring needs to hear about. */
const samePendingDownloads = (
  next: PreviewPendingDownloads | null,
  previous: PreviewPendingDownloads | null,
) =>
  next === null || previous === null
    ? next === previous
    : next.count === previous.count && next.first.id === previous.first.id;

const durablePreviewSnapshot = (current: PreviewSessionSnapshot): PreviewSessionSnapshot => {
  // Who drives a tab is live state: after a restart nobody does, and a stale
  // agent controller would cover the page for an agent that is gone.
  const {
    agentControl: _live,
    controller: _controller,
    controllerThreadId: _controllerThreadId,
    agentControlStartedAt: _agentControlStartedAt,
    userControlUntil: _userControlUntil,
    // Held downloads are denied when the desktop restarts, so none survive it.
    pendingDownloads: _pendingDownloads,
    ...snapshot
  } = current;
  if (snapshot.navStatus._tag === "Idle") return snapshot;
  const url = restartSafePreviewUrl(snapshot.navStatus.url);
  if (url === snapshot.navStatus.url) return snapshot;
  return {
    ...snapshot,
    navStatus: { ...snapshot.navStatus, url, title: "" },
    canGoBack: false,
    canGoForward: false,
  };
};

export const make = Effect.gen(function* PreviewManagerMake() {
  const serverEpoch = NodeCrypto.randomUUID();
  const sessionStore = yield* PreviewSessionStore;
  // Rehydrate tabs persisted by the previous process so a restart does not
  // silently drop every open tab (clients keep their browser surfaces across
  // restarts and would otherwise render dead webviews). Restored snapshots,
  // including blank Idle tabs, keep their stored state; the renderer
  // re-attaches and reloads pages that have a URL.
  const restoredSessions = yield* sessionStore
    .listAll()
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("preview.session-restore-failed", { cause }).pipe(Effect.as([])),
      ),
    );
  const restartSafeSessions = restoredSessions.map((session) => {
    const snapshot = durablePreviewSnapshot(session.snapshot);
    return {
      changed: snapshot !== session.snapshot,
      session: { ...session, snapshot },
    };
  });
  // Rows created by older versions can still contain an expired transaction.
  // Repair them before exposing restored state so the first upgraded restart
  // cannot replay the same dead authorization page again.
  yield* Effect.forEach(
    restartSafeSessions,
    ({ changed, session }) =>
      changed
        ? sessionStore
            .upsert(session)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("preview.session-repair-failed", { cause }),
              ),
            )
        : Effect.void,
    { discard: true },
  );
  // A restart stopped the local servers chats started: drop their tabs before
  // any browser loads them, rather than restoring "connection refused" pages.
  const deadLocalTabs = new Set(
    (yield* findDeadLocalTabs(restartSafeSessions.map(({ session }) => session.snapshot))).map(
      (snapshot) => compositeKey(snapshot.threadId, snapshot.tabId),
    ),
  );
  yield* Effect.forEach(
    restartSafeSessions,
    ({ session }) =>
      deadLocalTabs.has(compositeKey(session.threadId, session.tabId))
        ? sessionStore
            .deleteSession({ threadId: session.threadId, tabId: session.tabId })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("preview.dead-local-tab-delete-failed", { cause }),
              ),
            )
        : Effect.void,
    { discard: true },
  );
  if (deadLocalTabs.size > 0) {
    yield* Effect.logInfo("preview.dead-local-tabs-dropped", { count: deadLocalTabs.size });
  }
  const restoredState: ManagerState = {
    sessions: new Map(
      restartSafeSessions
        .filter(({ session }) => !deadLocalTabs.has(compositeKey(session.threadId, session.tabId)))
        .map(({ session }) => [
          compositeKey(session.threadId, session.tabId),
          {
            threadId: session.threadId,
            tabId: session.tabId,
            snapshot: session.snapshot,
            lastActivityPersistedAt: session.snapshot.lastActivityAt ?? session.snapshot.updatedAt,
          } satisfies PreviewSessionState,
        ]),
    ),
    revision: 0,
  };
  const stateRef = yield* SynchronizedRef.make<ManagerState>(restoredState);

  const listResultForState = (state: ManagerState, threadId?: string) => ({
    sessions: (threadId === undefined
      ? [...state.sessions.values()]
      : sessionsForThread(state, threadId)
    )
      .map((session) => session.snapshot)
      .toSorted((left, right) => left.updatedAt.localeCompare(right.updatedAt)),
    serverEpoch,
    revision: state.revision,
  });
  const closeResultForState = (
    state: ManagerState,
    threadId: string,
    closedTabIds: ReadonlyArray<string>,
  ): PreviewCloseResult => ({
    ...listResultForState(state, threadId),
    closedTabIds,
  });

  // Durability is best-effort decoration: a persistence hiccup may never fail
  // the live operation that triggered it.
  const persistSnapshot = (snapshot: PreviewSessionSnapshot) =>
    sessionStore
      .upsert({
        threadId: snapshot.threadId,
        tabId: snapshot.tabId,
        snapshot: durablePreviewSnapshot(snapshot),
        updatedAt: snapshot.updatedAt,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("preview.session-persist-failed", { cause }),
        ),
      );
  const unpersistSession = (threadId: string, tabId: string) =>
    sessionStore
      .deleteSession({ threadId, tabId })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("preview.session-unpersist-failed", { cause }),
        ),
      );
  // Unbounded PubSub is fine here — events are tiny and we don't want to
  // block publishers if a subscriber is slow. WS clients backpressure on
  // their own queues downstream.
  const eventsPubSub = yield* PubSub.unbounded<PreviewEvent>();
  const events: Stream.Stream<PreviewEvent> = Stream.fromPubSub(eventsPubSub);

  /**
   * Atomic read-modify-write over the session for `(threadId, tabId)`. The
   * mutator runs under the SynchronizedRef so concurrent writers cannot
   * interleave. Lookup failures travel through the modify result so both
   * branches yield the same `[A, S]` shape `modifyEffect` requires.
   *
   * The event is published INSIDE the lock so observers see events in the
   * same order as the underlying state transitions. Publishing an unbounded
   * PubSub is non-blocking, so this is cheap.
   */
  const mutateExistingSession = <R, E>(
    threadId: string,
    tabId: string,
    mutator: (session: PreviewSessionState) => Effect.Effect<
      {
        next: PreviewSessionState;
        emit: PreviewEventDraft | null;
        persist: boolean;
        result: R;
      },
      E
    >,
  ): Effect.Effect<R, E | PreviewSessionLookupError> => {
    type ModifyResult =
      | { kind: "fail"; error: PreviewSessionLookupError }
      | { kind: "ok"; result: R };

    return SynchronizedRef.modifyEffect(stateRef, (state) => {
      const session = state.sessions.get(compositeKey(threadId, tabId));
      if (!session) {
        return Effect.succeed([
          { kind: "fail", error: new PreviewSessionLookupError({ threadId, tabId }) },
          state,
        ] as readonly [ModifyResult, ManagerState]);
      }
      return mutator(session).pipe(
        Effect.flatMap(
          Effect.fn("PreviewManager.commitMutation")(function* ({ next, emit, persist, result }) {
            const revision = emit ? state.revision + 1 : state.revision;
            // Persistence shares the state mutation's ordering boundary. If a
            // delayed status write escapes this lock, it can land after close
            // deletes the row and resurrect that tab on the next restart.
            if (persist) {
              yield* persistSnapshot(next.snapshot);
            }
            if (emit) {
              yield* PubSub.publish(eventsPubSub, {
                ...emit,
                revision,
                serverEpoch,
              } as PreviewEvent);
            }
            const sessions = new Map(state.sessions);
            sessions.set(
              compositeKey(threadId, tabId),
              persist
                ? {
                    ...next,
                    lastActivityPersistedAt:
                      next.snapshot.lastActivityAt ?? next.snapshot.updatedAt,
                  }
                : next,
            );
            return [{ kind: "ok", result } as ModifyResult, { sessions, revision }] as readonly [
              ModifyResult,
              ManagerState,
            ];
          }),
        ),
      );
    }).pipe(
      Effect.flatMap((modify) =>
        modify.kind === "fail" ? Effect.fail(modify.error) : Effect.succeed(modify.result),
      ),
    );
  };

  const open: PreviewManager["Service"]["open"] = Effect.fn("PreviewManager.open")(
    function* (input) {
      const updatedAt = yield* currentIsoTimestamp;
      const url = input.url ? yield* normalizeUrl(input.url) : null;
      // Allocate a non-reused identity inside the ordered mutation. A
      // process-global counter here once reset on every server restart and
      // handed out "tab_1" again, silently replacing sessions rehydrated from
      // SQLite.
      const snapshot = yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
        Effect.gen(function* () {
          const tabId = createPreviewTabId();
          const snapshot = url
            ? buildLoadingSnapshot({
                threadId: input.threadId,
                tabId,
                url,
                title: "",
                updatedAt,
                simulator: input.simulator,
              })
            : buildIdleSnapshot({
                threadId: input.threadId,
                tabId,
                updatedAt,
                simulator: input.simulator,
              });
          const revision = state.revision + 1;
          const sessions = new Map(state.sessions);
          sessions.set(compositeKey(input.threadId, tabId), {
            threadId: input.threadId,
            tabId,
            snapshot,
            lastActivityPersistedAt: snapshot.lastActivityAt ?? snapshot.updatedAt,
          });
          yield* persistSnapshot(snapshot);
          yield* PubSub.publish(eventsPubSub, {
            type: "opened",
            threadId: input.threadId,
            tabId,
            createdAt: snapshot.updatedAt,
            serverEpoch,
            revision,
            snapshot,
            ...(input.opener !== undefined &&
            state.sessions.has(compositeKey(input.threadId, input.opener.tabId))
              ? { opener: input.opener }
              : {}),
          });
          return [snapshot, { sessions, revision }] as const;
        }),
      );
      return snapshot;
    },
  );

  const navigate: PreviewManager["Service"]["navigate"] = Effect.fn("PreviewManager.navigate")(
    function* (input) {
      const url = yield* normalizeUrl(input.url);
      return yield* mutateExistingSession(
        input.threadId,
        input.tabId,
        Effect.fn("PreviewManager.navigateSession")(function* (session) {
          const updatedAt = yield* currentIsoTimestamp;
          const previousTitle =
            session.snapshot.navStatus._tag === "Idle" ? "" : session.snapshot.navStatus.title;
          const resolvedTitle = input.resolvedTitle ?? previousTitle;
          const snapshot: PreviewSessionSnapshot = {
            ...session.snapshot,
            lastActivityAt: updatedAt,
            navStatus: { _tag: "Success", url, title: resolvedTitle },
            canGoBack: session.snapshot.canGoBack,
            canGoForward: session.snapshot.canGoForward,
            viewport: session.snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
            updatedAt,
          };
          return {
            next: { ...session, snapshot },
            emit: {
              type: "navigated",
              threadId: session.threadId,
              tabId: session.tabId,
              createdAt: snapshot.updatedAt,
              snapshot,
            },
            persist: true,
            result: snapshot,
          };
        }),
      );
    },
  );

  const reportStatus: PreviewManager["Service"]["reportStatus"] = Effect.fn(
    "PreviewManager.reportStatus",
  )(function* (input) {
    yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn("PreviewManager.reportSessionStatus")(function* (session) {
        const updatedAt = yield* currentIsoTimestamp;
        const snapshot: PreviewSessionSnapshot = {
          ...session.snapshot,
          lastActivityAt: session.snapshot.lastActivityAt ?? session.snapshot.updatedAt,
          navStatus: input.navStatus,
          canGoBack: input.canGoBack,
          canGoForward: input.canGoForward,
          viewport: session.snapshot.viewport ?? FILL_PREVIEW_VIEWPORT,
          updatedAt,
        };
        const emit: PreviewEventDraft =
          input.navStatus._tag === "LoadFailed"
            ? {
                type: "failed",
                threadId: session.threadId,
                tabId: session.tabId,
                createdAt: snapshot.updatedAt,
                url: input.navStatus.url,
                title: input.navStatus.title,
                code: input.navStatus.code,
                description: input.navStatus.description,
              }
            : {
                type: "navigated",
                threadId: session.threadId,
                tabId: session.tabId,
                createdAt: snapshot.updatedAt,
                snapshot,
              };
        return {
          next: { ...session, snapshot },
          emit,
          persist: snapshot.navStatus._tag === "Success",
          result: snapshot,
        };
      }),
    ).pipe(Effect.asVoid);
  });

  const reportActivity: PreviewManager["Service"]["reportActivity"] = Effect.fn(
    "PreviewManager.reportActivity",
  )(function* (input) {
    yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn(function* (session) {
        const now = yield* currentIsoTimestamp;
        const attentionChanged =
          input.attentionRequired !== undefined &&
          input.attentionRequired !== (session.snapshot.attentionRequired ?? false);
        const agentControlChanged =
          input.agentControl !== undefined &&
          input.agentControl !== (session.snapshot.agentControl ?? "none");
        const pendingDownloadsChanged =
          input.pendingDownloads !== undefined &&
          !samePendingDownloads(input.pendingDownloads, session.snapshot.pendingDownloads ?? null);
        const {
          agentControl: _previous,
          pendingDownloads: previousDownloads,
          ...uncontrolled
        } = session.snapshot;
        const pendingDownloads =
          input.pendingDownloads === undefined ? previousDownloads : input.pendingDownloads;
        const agentControl = input.agentControl ?? session.snapshot.agentControl ?? "none";
        const nowMs = Date.parse(now);
        const touched = input.interacted || input.requestControl !== undefined;
        const reported = {
          ...uncontrolled,
          ...(agentControl === "none" ? {} : { agentControl }),
          ...(pendingDownloads == null ? {} : { pendingDownloads }),
          ...(touched || attentionChanged ? { lastActivityAt: now } : {}),
          ...(input.attentionRequired === undefined
            ? {}
            : { attentionRequired: input.attentionRequired }),
        };
        const requested =
          input.requestControl === undefined
            ? reported
            : PreviewControl.requestControl(reported, nowMs, input.requestControl);
        const snapshot = input.pageInput
          ? PreviewControl.notePageInput(requested, nowMs)
          : requested;
        const controlChanged =
          agentControlChanged || PreviewControl.controlDisplayChanged(session.snapshot, snapshot);
        return {
          next: { ...session, snapshot },
          // Clients other than the rendering desktop learn who drives the
          // tab, and what downloads it holds, only from this event, so the
          // change has to be broadcast.
          emit:
            controlChanged || pendingDownloadsChanged
              ? {
                  type: "navigated",
                  threadId: session.threadId,
                  tabId: session.tabId,
                  createdAt: now,
                  snapshot,
                }
              : null,
          persist:
            attentionChanged ||
            (touched && Date.parse(now) - Date.parse(session.lastActivityPersistedAt) >= 15_000),
          result: undefined,
        };
      }),
    );
  });

  const noteAgentActivity: PreviewManager["Service"]["noteAgentActivity"] = Effect.fn(
    "PreviewManager.noteAgentActivity",
  )(function* (input) {
    return yield* mutateExistingSession(
      input.threadId,
      input.tabId,
      Effect.fn(function* (session) {
        const now = yield* currentIsoTimestamp;
        const claim = PreviewControl.claimForAgent(
          // Agent work keeps a tab alive exactly as it did before control existed.
          { ...session.snapshot, lastActivityAt: now },
          Date.parse(now),
          input.take,
          input.agentThreadId,
        );
        const snapshot = claim.snapshot;
        return {
          next: { ...session, snapshot },
          emit: PreviewControl.controlDisplayChanged(session.snapshot, snapshot)
            ? {
                type: "navigated",
                threadId: session.threadId,
                tabId: session.tabId,
                createdAt: now,
                snapshot,
              }
            : null,
          persist: Date.parse(now) - Date.parse(session.lastActivityPersistedAt) >= 15_000,
          result: claim.refused
            ? {
                refused: true as const,
                ...(claim.userControlUntil === undefined
                  ? {}
                  : { userControlUntil: claim.userControlUntil }),
              }
            : { refused: false as const },
        };
      }),
    );
  });

  const lapseIdleControl: PreviewManager["Service"]["lapseIdleControl"] = Effect.fn(
    "PreviewManager.lapseIdleControl",
  )(function* () {
    const nowMs = Date.parse(yield* currentIsoTimestamp);
    const due = (session: PreviewSessionState) =>
      PreviewControl.lapseIdleControl(session.snapshot, nowMs, PREVIEW_IDLE_TIMEOUT_MS) !==
      session.snapshot;
    // Runs every second: look without the lock, and take it only when control is due to change.
    let anyDue = false;
    for (const session of SynchronizedRef.getUnsafe(stateRef).sessions.values()) {
      if (due(session)) {
        anyDue = true;
        break;
      }
    }
    if (!anyDue) return [];
    // Its own span: the trace log leaves out the tick around it.
    return yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
      Effect.gen(function* () {
        const now = yield* currentIsoTimestamp;
        const lockedNowMs = Date.parse(now);
        const sessions = new Map(state.sessions);
        const changed: string[] = [];
        let revision = state.revision;
        for (const [key, session] of state.sessions) {
          const snapshot = PreviewControl.lapseIdleControl(
            session.snapshot,
            lockedNowMs,
            PREVIEW_IDLE_TIMEOUT_MS,
          );
          if (snapshot === session.snapshot) continue;
          sessions.set(key, { ...session, snapshot });
          changed.push(session.tabId);
          // Control is live state and never persisted, so nothing to write.
          yield* PubSub.publish(eventsPubSub, {
            type: "navigated",
            threadId: session.threadId,
            tabId: session.tabId,
            createdAt: now,
            snapshot,
            serverEpoch,
            revision: ++revision,
          });
        }
        return [changed, { sessions, revision }] as const;
      }),
    ).pipe(Effect.withSpan("PreviewManager.lapseDueControl"));
  });

  const releaseAgentControl: PreviewManager["Service"]["releaseAgentControl"] = Effect.fn(
    "PreviewManager.releaseAgentControl",
  )(function* (threadId, tabIds) {
    return yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
      Effect.gen(function* () {
        const now = yield* currentIsoTimestamp;
        const sessions = new Map(state.sessions);
        const changed: string[] = [];
        let revision = state.revision;
        for (const session of sessionsForThread(state, threadId)) {
          if (tabIds !== undefined && !tabIds.has(session.tabId)) continue;
          const snapshot = PreviewControl.releaseAgentControl(session.snapshot);
          if (snapshot === session.snapshot) continue;
          sessions.set(compositeKey(session.threadId, session.tabId), { ...session, snapshot });
          changed.push(session.tabId);
          // Control is live state and never persisted, so nothing to write.
          yield* PubSub.publish(eventsPubSub, {
            type: "navigated",
            threadId: session.threadId,
            tabId: session.tabId,
            createdAt: now,
            snapshot,
            serverEpoch,
            revision: ++revision,
          });
        }
        return [changed, changed.length === 0 ? state : { sessions, revision }] as const;
      }),
    );
  });

  const expireIdle: PreviewManager["Service"]["expireIdle"] = Effect.fn(
    "PreviewManager.expireIdle",
  )(function* (protectedTabIds) {
    return yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
      Effect.gen(function* () {
        const now = yield* currentIsoTimestamp;
        const cutoff = Date.parse(now) - PREVIEW_IDLE_TIMEOUT_MS;
        const sessions = new Map(state.sessions);
        const closedTabIds: string[] = [];
        let revision = state.revision;
        for (const [key, session] of sessions) {
          const lastActivity = Date.parse(
            session.snapshot.lastActivityAt ?? session.snapshot.updatedAt,
          );
          if (session.snapshot.attentionRequired || protectedTabIds.has(session.tabId)) {
            // Start a fresh inactivity window when the card is resolved.
            const snapshot = { ...session.snapshot, lastActivityAt: now };
            sessions.set(key, { ...session, snapshot });
            yield* persistSnapshot(snapshot);
          } else if (!Number.isFinite(lastActivity)) {
            // Legacy or malformed timestamps get one full window, never immortality.
            const snapshot = { ...session.snapshot, lastActivityAt: now };
            sessions.set(key, { ...session, snapshot });
            yield* persistSnapshot(snapshot);
          } else if (lastActivity <= cutoff) {
            const removed = yield* sessionStore
              .deleteSession({ threadId: session.threadId, tabId: session.tabId })
              .pipe(Effect.result);
            if (removed._tag === "Failure") {
              yield* Effect.logWarning("preview.expiry-delete-failed", { error: removed.failure });
              continue;
            }
            sessions.delete(key);
            closedTabIds.push(session.tabId);
            yield* PubSub.publish(eventsPubSub, {
              type: "closed",
              threadId: session.threadId,
              tabId: session.tabId,
              createdAt: now,
              serverEpoch,
              revision: ++revision,
            });
          }
        }
        return [closedTabIds, { sessions, revision }] as const;
      }),
    );
  });

  const resize: PreviewManager["Service"]["resize"] = Effect.fn("PreviewManager.resize")(
    function* (input) {
      return yield* mutateExistingSession(
        input.threadId,
        input.tabId,
        Effect.fn("PreviewManager.resizeSession")(function* (session) {
          const updatedAt = yield* currentIsoTimestamp;
          const snapshot: PreviewSessionSnapshot = {
            ...session.snapshot,
            viewport: input.viewport,
            updatedAt,
          };
          return {
            next: { ...session, snapshot },
            emit: {
              type: "resized",
              threadId: session.threadId,
              tabId: session.tabId,
              createdAt: snapshot.updatedAt,
              snapshot,
            },
            persist: true,
            result: snapshot,
          };
        }),
      );
    },
  );

  const refresh: PreviewManager["Service"]["refresh"] = Effect.fn("PreviewManager.refresh")(
    function* (input) {
      yield* reportActivity({ ...input, interacted: true });
      // Verify the session exists; the desktop bridge handles the actual reload
      // and will report progress back via `reportStatus`. No event emitted.
      yield* mutateExistingSession(input.threadId, input.tabId, (session) =>
        Effect.succeed({ next: session, emit: null, persist: false, result: undefined as void }),
      );
    },
  );

  const close: PreviewManager["Service"]["close"] = Effect.fn("PreviewManager.close")(
    function* (input) {
      const createdAt = yield* currentIsoTimestamp;
      return yield* SynchronizedRef.modifyEffect(stateRef, (state) => {
        const eventsToEmit: PreviewEvent[] = [];
        const sessions = new Map(state.sessions);
        const targets = input.tabId
          ? [state.sessions.get(compositeKey(input.threadId, input.tabId))].filter(
              (entry): entry is PreviewSessionState => entry !== undefined,
            )
          : sessionsForThread(state, input.threadId);
        if (targets.length === 0) {
          if (input.tabId) {
            return Effect.fail(
              new PreviewSessionLookupError({ threadId: input.threadId, tabId: input.tabId }),
            );
          }
          return Effect.succeed([closeResultForState(state, input.threadId, []), state] as const);
        }

        let revision = state.revision;
        for (const target of targets) {
          revision += 1;
          sessions.delete(compositeKey(target.threadId, target.tabId));
          eventsToEmit.push({
            type: "closed",
            threadId: target.threadId,
            tabId: target.tabId,
            createdAt,
            serverEpoch,
            revision,
          });
        }

        return Effect.gen(function* () {
          // Persist close in the same serialized order as the live state.
          // This prevents a concurrent older status write or close from
          // re-inserting a row we have already removed.
          yield* Effect.forEach(
            targets,
            (target) => unpersistSession(target.threadId, target.tabId),
            { discard: true },
          );
          yield* Effect.forEach(eventsToEmit, (event) => PubSub.publish(eventsPubSub, event), {
            discard: true,
          });
          const nextState = { sessions, revision };
          return [
            closeResultForState(
              nextState,
              input.threadId,
              targets.map((target) => target.tabId),
            ),
            nextState,
          ] as const;
        });
      });
    },
  );

  const list: PreviewManager["Service"]["list"] = Effect.fn("PreviewManager.list")(
    function* (input) {
      return yield* SynchronizedRef.get(stateRef).pipe(
        Effect.map((state): PreviewListResult => listResultForState(state, input.threadId)),
      );
    },
  );

  return PreviewManager.of({
    hasSession: (target) =>
      SynchronizedRef.getUnsafe(stateRef).sessions.has(compositeKey(target.threadId, target.tabId)),
    open,
    navigate,
    reportStatus,
    reportActivity,
    noteAgentActivity,
    lapseIdleControl,
    releaseAgentControl,
    expireIdle,
    resize,
    refresh,
    close,
    list,
    events,
    subscribeEvents: PubSub.subscribe(eventsPubSub),
  });
}).pipe(Effect.withSpan("PreviewManager.make"));

export const layer = Layer.effect(PreviewManager, make);
