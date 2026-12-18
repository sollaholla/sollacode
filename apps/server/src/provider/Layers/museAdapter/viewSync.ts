import type { TurnId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { museTurnHealthAction } from "../../museTurnHealth.ts";
import {
  asRecord,
  GAP_FILL_PAGE_LIMIT,
  isIncompleteViewTail,
  MAX_GAP_FILL_PAGES,
  stringField,
  type MuseHostRuntime,
  type SessionContext,
} from "./hostRuntime.ts";
import type { MuseNotifications } from "./notifications.ts";

export function makeMuseViewSync(runtime: MuseHostRuntime, notifications: MuseNotifications) {
  const {
    config,
    clock,
    scope,
    sessions,
    getConnection,
    setConnection,
    now,
    commandId,
    base,
    emit,
    contextForSession,
    request,
    failAllPendingSteers,
    closeOwnedHandle,
  } = runtime;
  const { handleNotification } = notifications;

  /**
   * Fill a `view/gap` from the paged view.
   *
   * Push delivery dropped events between `after` and `next`. If the dropped
   * run held the turn's terminal, nothing else will ever end the turn: the
   * adapter would wait for a `turn/completed` that was already spent. The
   * sanctioned recovery is to page `(after, next)` forward and splice it in,
   * holding live notifications until the hole is filled so nothing is
   * processed out of order. Cursors are opaque, so the page is walked until
   * the event whose cursor IS `next` -- that one was delivered live and is
   * excluded here -- or the view runs out.
   */
  const fillViewGap = (context: SessionContext, after: string, next: string) =>
    Effect.gen(function* () {
      const recovered: Array<{ method: string; params: Record<string, unknown> }> = [];
      let cursor = after;
      for (let page = 0; page < MAX_GAP_FILL_PAGES; page += 1) {
        const result = asRecord(
          yield* request("view/page", {
            sessionId: context.sessionId,
            cursor,
            direction: "forward",
            limit: GAP_FILL_PAGE_LIMIT,
          }),
        );
        const events = Array.isArray(result["events"]) ? result["events"] : [];
        let reachedNext = false;
        for (const raw of events) {
          const entry = asRecord(raw);
          const method = stringField(entry["method"]);
          const params = asRecord(entry["params"]);
          if (!method) continue;
          if (isIncompleteViewTail(method, params) || stringField(params["viewCursor"]) === next) {
            reachedNext = true;
            break;
          }
          recovered.push({ method, params });
        }
        const nextCursor = stringField(result["nextCursor"]);
        if (reachedNext || !nextCursor) break;
        cursor = nextCursor;
      }
      return recovered;
    }).pipe(
      Effect.timeout("30 seconds"),
      // A fill that fails leaves the hole unfilled, which is where things
      // stood before it was attempted; the held notifications still replay.
      Effect.orElseSucceed((): Array<{ method: string; params: Record<string, unknown> }> => []),
      Effect.flatMap((recovered) =>
        Effect.sync(() => {
          const held = context.gapFill?.buffered ?? [];
          context.gapFill = null;
          for (const event of recovered) handleNotification(event.method, event.params, true);
          for (const event of held) handleNotification(event.method, event.params);
        }),
      ),
    );

  /** Legacy sessions without a materialized sidecar support page reads only. */
  const subscribeView = Effect.fn("MuseAdapter.subscribeView")(function* (context: SessionContext) {
    if (context.pageOnlyView) return;
    yield* request("view/subscribe", {
      sessionId: context.sessionId,
      ...(context.viewCursor ? { after: context.viewCursor } : {}),
    }).pipe(
      Effect.catch((cause) => {
        const unsupportedView = cause.detail.includes(
          `view/subscribe: session ${context.sessionId} is loaded without a live view attachment (no materialized sidecar), so it cannot be live-tailed; use view/page for point-in-time reads`,
        );
        // A durable page cursor can outlive the live sidecar anchor. Keep
        // reading authoritative pages instead of retrying that rejected anchor.
        const staleAnchor = !!context.viewCursor && cause.detail.includes("unknown cursor anchor");
        if (!unsupportedView && !staleAnchor) return Effect.fail(cause);
        return Effect.sync(() => {
          context.pageOnlyView = true;
          context.pageCursor = context.viewCursor;
        });
      }),
    );
  });

  /** Repair silent push delivery through the same host that owns the turn. */
  const reconcileView = Effect.fn("MuseAdapter.reconcileView")(function* (
    context: SessionContext,
    historical = false,
  ) {
    if (context.gapFill || !getConnection()) return;
    context.lastReconcileAtMs = clock.currentTimeMillisUnsafe();
    context.viewBacklog = false;
    context.gapFill = { buffered: [] };
    const after =
      context.pendingPageCursor ?? (context.pageOnlyView ? context.pageCursor : context.viewCursor);
    const recovered: Array<{ method: string; params: Record<string, unknown> }> = [];
    yield* Effect.gen(function* () {
      let cursor = after;
      for (let page = 0; page < MAX_GAP_FILL_PAGES; page += 1) {
        const result = asRecord(
          yield* (
            context.pageOnlyView && config.readStoredPage
              ? config.readStoredPage
              : (params: Record<string, unknown>) => request("view/page", params)
          )({
            sessionId: context.sessionId,
            ...(cursor ? { cursor } : {}),
            direction: "forward",
            limit: GAP_FILL_PAGE_LIMIT,
          }),
        );
        const pageEvents = Array.isArray(result["events"]) ? result["events"] : [];
        yield* Effect.annotateCurrentSpan({
          "muse.page.reader": context.pageOnlyView && config.readStoredPage ? "stored" : "owner",
          "muse.page.session": context.sessionId,
          "muse.page.after": cursor?.slice(0, 200) ?? "",
          "muse.page.count": pageEvents.length,
          "muse.page.tail":
            stringField(asRecord(asRecord(pageEvents.at(-1))["params"])["viewCursor"])?.slice(
              0,
              200,
            ) ?? "",
          "muse.page.next": stringField(result["nextCursor"])?.slice(0, 200) ?? "",
          "muse.page.number": page + 1,
        });
        let incompleteTail = false;
        for (const raw of pageEvents) {
          const entry = asRecord(raw);
          const method = stringField(entry["method"]);
          const params = asRecord(entry["params"]);
          if (!method) continue;
          // Every cursor from the first provisional close onward can be
          // reassigned when the next real record arrives. Retain the preceding
          // durable anchor instead of following this page's nextCursor.
          if (isIncompleteViewTail(method, params)) {
            incompleteTail = true;
            break;
          }
          recovered.push({ method, params });
        }
        if (incompleteTail) {
          context.pendingPageCursor = undefined;
          yield* Effect.annotateCurrentSpan("muse.page.incompleteTail", true);
          break;
        }
        const next = stringField(result["nextCursor"]);
        if (!next || next === cursor) {
          context.pendingPageCursor = undefined;
          break;
        }
        cursor = next;
        if (page === MAX_GAP_FILL_PAGES - 1) {
          context.viewBacklog = true;
          context.pendingPageCursor = next;
        }
      }
    }).pipe(
      Effect.timeout("20 seconds"),
      // Logged, never surfaced: a failed refresh retries in the background and
      // the held events still replay below, so there is nothing for the user
      // to do with this.
      Effect.catch((cause) =>
        Effect.logWarning("Muse progress delivery could not be refreshed.", {
          threadId: context.session.threadId,
          turnId: context.activeTurnId,
          cause: String(cause),
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          const held = context.gapFill?.buffered ?? [];
          context.gapFill = null;
          for (const event of recovered)
            handleNotification(event.method, event.params, true, historical);
          // Duplicates do not emit twice, but a completed forward page still
          // establishes its last observed cursor before newer held push frames.
          const pageCursor = stringField(recovered.at(-1)?.params["viewCursor"]);
          if (pageCursor) {
            context.viewCursor = pageCursor;
            if (context.pageOnlyView) context.pageCursor = pageCursor;
          }
          for (const event of held) handleNotification(event.method, event.params);
        }),
      ),
    );
    if (context.viewBacklog) return;
    // Re-attach after the repaired cursor. Replayed overlaps are deduplicated.
    // Logged, never surfaced: same rationale as the refresh above.
    yield* subscribeView(context).pipe(
      Effect.timeout("10 seconds"),
      Effect.catch((cause) =>
        Effect.logWarning("Muse live streaming could not be reattached.", {
          threadId: context.session.threadId,
          turnId: context.activeTurnId,
          cause: String(cause),
        }),
      ),
    );
  });

  const onNotification = (method: string, params: Record<string, unknown>): Effect.Effect<void> => {
    const sessionId = stringField(params["sessionId"]);
    const context = sessionId ? contextForSession(sessionId) : undefined;
    // A legacy host can push lifecycle independently of its unavailable item
    // stream. Only the paged terminal proves preceding final items were read.
    if (
      context?.pageOnlyView &&
      method === "turn/completed" &&
      params["terminal"] === "completed" &&
      stringField(params["turnId"]) === context.activeTurnId
    ) {
      context.pendingPageTerminal ??= {
        turnId: context.activeTurnId,
        receivedAtMs: clock.currentTimeMillisUnsafe(),
      };
      return context.gapFill
        ? Effect.void
        : reconcileView(context).pipe(Effect.forkIn(scope), Effect.asVoid);
    }
    if (context?.gapFill) {
      context.gapFill.buffered.push({ method, params });
      return Effect.void;
    }
    if (method === "view/gap" && context) {
      const after = stringField(params["after"]);
      const next = stringField(params["next"]);
      if (!after || !next) return Effect.void;
      context.gapFill = { buffered: [] };
      // Forked: the page answer arrives on this very read loop, so awaiting
      // it here would wait on itself.
      return fillViewGap(context, after, next).pipe(Effect.forkIn(scope), Effect.asVoid);
    }
    return Effect.sync(() => handleNotification(method, params));
  };

  /**
   * Close a turn whose `turn/completed` never reached this adapter, from the
   * host's own record of it. Called when the host rejects a steer as
   * `already_terminal`: the reactor's stale-turn check trusts this adapter's
   * session, so a turn left running here holds the follow-up queued behind a
   * turn that is over. `session/read` restates the last terminal the host
   * applied, so the turn ends the way it actually ended.
   */
  const settleLostTerminal = Effect.fn("MuseAdapter.settleLostTerminal")(function* (
    context: SessionContext,
    turnId: TurnId,
  ) {
    const read = asRecord(
      yield* request("session/read", { sessionId: context.sessionId }).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ({})),
      ),
    );
    const lastTurn = asRecord(read["lastTurn"]);
    if (stringField(lastTurn["turnId"]) !== turnId || context.activeTurnId !== turnId) return;
    handleNotification("turn/completed", {
      sessionId: context.sessionId,
      turnId,
      terminal: stringField(lastTurn["terminal"]) ?? "completed",
      ...(lastTurn["error"] === undefined ? {} : { error: lastTurn["error"] }),
      ...(lastTurn["reason"] === undefined ? {} : { reason: lastTurn["reason"] }),
    });
  });

  const turnHealth = (context: SessionContext) =>
    context.pendingPageTerminal &&
    clock.currentTimeMillisUnsafe() - context.pendingPageTerminal.receivedAtMs >=
      (config.turnHealth?.finalDeliveryTimeoutMs ?? 60_000)
      ? { action: "stop" as const, reason: "model-silence" as const }
      : museTurnHealthAction({
          nowMs: clock.currentTimeMillisUnsafe(),
          lastProgressAtMs: context.lastProgressAtMs,
          lastReconcileAtMs: context.lastReconcileAtMs,
          pendingApproval: context.pendingApprovals.size > 0 || context.pendingUserInputs.size > 0,
          openToolCount: [...context.openItems].filter(
            (itemId) => context.streamedItems.get(itemId)?.turnId === context.activeTurnId,
          ).length,
          retrySinceMs: context.retrySinceMs,
          ...(config.turnHealth?.thresholds ? { limits: config.turnHealth.thresholds } : {}),
        });

  const monitorTurn = Effect.fn("MuseAdapter.monitorTurn")(function* (context: SessionContext) {
    while (sessions.get(context.session.threadId) === context && getConnection()) {
      yield* Effect.sleep(
        config.turnHealth?.checkIntervalMs ?? (context.pageOnlyView ? 5_000 : 15_000),
      );
      if (context.historicalReplayPending) {
        yield* reconcileView(context, true);
        context.historicalReplayPending = context.viewBacklog;
        continue;
      }
      const turnId = context.activeTurnId;
      if (
        !turnId ||
        context.gapFill ||
        (!context.pageOnlyView && !context.viewBacklog && turnHealth(context).action === "wait")
      )
        continue;
      yield* reconcileView(context);
      if (
        context.viewBacklog ||
        context.activeTurnId !== turnId ||
        turnHealth(context).action !== "stop"
      )
        continue;
      let detail = context.pendingPageTerminal
        ? "[muse-progress-timeout] Muse finished, but delivery of its final reply could not be verified. Resume to recover the saved response."
        : "[muse-progress-timeout] Muse stopped reporting progress after its recovery window. The turn was stopped; resume it when ready.";
      // An interrupt acknowledgement is admission, not a terminal receipt.
      // Close this owned host too, so a failed interrupt cannot leave hidden work.
      if (!context.pendingPageTerminal)
        yield* request("turn/interrupt", {
          commandId: commandId(),
          sessionId: context.sessionId,
          turnId,
        }).pipe(Effect.timeout("5 seconds"), Effect.ignore);
      if (context.activeTurnId !== turnId) continue;
      const handle = getConnection();
      setConnection(null);
      if (handle && !(yield* closeOwnedHandle(handle)))
        detail = context.pendingPageTerminal
          ? "[muse-progress-timeout] Muse finished, but delivery of its final reply could not be verified and its host exit could not be confirmed. Check the host before resuming."
          : "[muse-progress-timeout] Muse stopped reporting progress, but its host exit could not be confirmed. Check the host before resuming.";
      context.activeTurnId = null;
      context.session = {
        ...context.session,
        status: "closed",
        activeTurnId: undefined,
        lastError: detail,
        updatedAt: now(),
      };
      failAllPendingSteers(context, detail);
      emit({
        ...base(context.session.threadId, turnId),
        type: "runtime.error",
        payload: { message: detail, detail: { code: "muse-progress-timeout" } },
      });
      emit({
        ...base(context.session.threadId, turnId),
        type: "turn.completed",
        payload: { state: "failed", errorMessage: detail, stopReason: "muse-progress-timeout" },
      });
      emit({
        ...base(context.session.threadId),
        type: "session.exited",
        payload: { reason: detail, recoverable: true, exitKind: "error" },
      });
    }
  });

  return {
    onNotification,
    subscribeView,
    reconcileView,
    settleLostTerminal,
    monitorTurn,
  };
}

export type MuseViewSync = ReturnType<typeof makeMuseViewSync>;
