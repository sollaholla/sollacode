import {
  PREVIEW_AGENT_CONTROL_OPERATIONS,
  PREVIEW_USER_CONTROL_WAIT_MS,
  PreviewAutomationNoAvailableHostError,
  PreviewAutomationRequestQueueClosedError,
  PreviewAutomationTimeoutError,
  PreviewAutomationUnavailableError,
  PreviewAutomationUserInControlError,
  type PreviewAutomationError,
  type PreviewTabId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { isHeldByUser } from "../../preview/previewControl.ts";
import { resolveOwningThreadIdWith } from "../owningThread.ts";
import { selectorDiagnosticsFromInput } from "./errorClassification.ts";
import { describeMissingBrowserHost } from "./missingHost.ts";
import { readResultTabId, stampTabControllers, stampTabHolders } from "./tabStamping.ts";
import {
  BROKER_DEADLINE_MARGIN_MS,
  PERSON_PROVIDER_INSTANCE_ID,
  PREVIEW_REQUEST_BUDGET_MS,
  USER_INPUT_OPERATIONS,
  hostAssignmentKey,
  previewRequestDeadlineMs,
  supportsOperation,
  type BrokerRuntime,
  type PreviewAutomationInvokeInput,
  type PreviewAutomationRequestErrorContext,
} from "./types.ts";

export function makeInvocationOperations(runtime: BrokerRuntime) {
  const { projections, previewManager, state, routingChanged, desktopTelemetry } = runtime;

  const invokeOnce = Effect.fn("PreviewAutomationBroker.invokeOnce")(function* <A = unknown>(
    rawInput: PreviewAutomationInvokeInput,
  ): Effect.fn.Return<A, PreviewAutomationError> {
    // A side chat browses in its PARENT's tab strip, not a private one. The
    // parent is the surface the user actually watches, so a tab an assistant
    // opens from a side chat is visible to them instead of hidden behind a
    // chat they may never open. Side chats already inherit the parent's
    // browserProfileThreadId, so this is the same browser session either way.
    // Routing here rather than in the toolkit covers every preview operation
    // and every caller, and keeps the host-assignment key consistent with the
    // thread the tabs actually belong to.
    const owningThreadId = yield* resolveOwningThreadIdWith(projections, rawInput.scope.threadId);
    // The remap below is what makes a side chat share its parent's browser. It
    // also erases who is calling, so keep the pre-remap id: it is the only
    // thing that tells one member of the group from another.
    const callerKey = String(rawInput.scope.threadId);
    const input =
      owningThreadId === rawInput.scope.threadId
        ? rawInput
        : { ...rawInput, scope: { ...rawInput.scope, threadId: owningThreadId } };
    const isPerson = input.scope.providerInstanceId === PERSON_PROVIDER_INSTANCE_ID;
    const fillsSavedLogin = input.operation === "fillSavedLogin";
    if (fillsSavedLogin && !isPerson) {
      return yield* new PreviewAutomationUnavailableError({
        capability: "preview",
        environmentId: input.scope.environmentId,
        threadId: input.scope.threadId,
        providerSessionId: input.scope.providerSessionId,
        providerInstanceId: input.scope.providerInstanceId,
      });
    }
    const timeoutMs = input.timeoutMs ?? 15_000;
    const remoteUserInput =
      isPerson && (USER_INPUT_OPERATIONS.has(input.operation) || input.operation === "contextMenu");
    const deadlineMs = remoteUserInput
      ? timeoutMs
      : previewRequestDeadlineMs(input.operation, timeoutMs);
    const deferred = yield* Deferred.make<unknown, PreviewAutomationError>();
    const route = yield* SynchronizedRef.modify(state, (current) => {
      const assignments = new Map(
        Array.from(current.assignments).filter(([, assignment]) => {
          const connection = current.clients.get(assignment.clientId);
          return (
            connection?.connectionId === assignment.connectionId &&
            connection.queue === assignment.queue
          );
        }),
      );
      const assignmentKey = hostAssignmentKey(input.scope);
      const assigned = assignments.get(assignmentKey);
      const assignedConnection = assigned ? current.clients.get(assigned.clientId) : undefined;
      const hasLiveAssignment = assignedConnection?.environmentId === input.scope.environmentId;
      // Keep one provider session on one physical desktop runtime so a
      // multi-step browser interaction cannot jump between independent
      // Electron cookie/DOM state. A live assignment that predates an
      // operation is not silently moved to a newer client: the caller gets a
      // capability failure and can deliberately start a fresh provider
      // session. A dead lease is pruned above and may fail over.
      const connection =
        hasLiveAssignment && supportsOperation(assignedConnection, input.operation)
          ? assignedConnection
          : hasLiveAssignment
            ? undefined
            : Array.from(current.clients.values())
                .filter(
                  (host) =>
                    host.environmentId === input.scope.environmentId &&
                    supportsOperation(host, input.operation),
                )
                .sort(
                  (left, right) =>
                    // Above capability count and focus deliberately. Candidates
                    // are already filtered to hosts supporting `input.operation`,
                    // so the local desktop that owns this environment's browser
                    // profile and logins must never be outranked by a remote
                    // client advertising extra operations.
                    Number(right.environmentLocal) - Number(left.environmentLocal) ||
                    right.supportedOperations.size - left.supportedOperations.size ||
                    Number(right.focused) - Number(left.focused) ||
                    right.focusOrder - left.focusOrder,
                )[0];
      if (!connection) {
        if (!hasLiveAssignment) assignments.delete(assignmentKey);
        return [undefined, { ...current, assignments }] as const;
      }
      const canReuseAssignedTab =
        assigned !== undefined &&
        assigned.connectionId === connection.connectionId &&
        assigned.queue === connection.queue;
      assignments.set(assignmentKey, {
        clientId: connection.clientId,
        connectionId: connection.connectionId,
        queue: connection.queue,
        ...(canReuseAssignedTab && assigned.tabId !== undefined ? { tabId: assigned.tabId } : {}),
        ...(canReuseAssignedTab && assigned.tabByCaller !== undefined
          ? { tabByCaller: assigned.tabByCaller }
          : {}),
        ...(canReuseAssignedTab && assigned.tabSequence !== undefined
          ? { tabSequence: assigned.tabSequence }
          : {}),
      });

      const requestSequence = current.requestSequence;
      const requestId = `preview-${requestSequence}`;
      const isPersonRequest = input.scope.providerInstanceId === PERSON_PROVIDER_INSTANCE_ID;
      // The implicit target is the tab THIS caller last drove, and nothing
      // else. It used to fall through to one tab shared by the whole group,
      // which is what handed a side chat its parent's tab and then handed it
      // back on the next call. A caller with no tab of its own sends none and
      // gets a fresh one, rather than silently adopting a peer's.
      const tabId =
        input.tabId ??
        (!isPersonRequest && canReuseAssignedTab
          ? assigned.tabByCaller?.get(callerKey)
          : undefined);
      const selectorDiagnostics = selectorDiagnosticsFromInput(input.input);
      const context: PreviewAutomationRequestErrorContext = {
        operation: input.operation,
        environmentId: input.scope.environmentId,
        threadId: input.scope.threadId,
        providerSessionId: input.scope.providerSessionId,
        providerInstanceId: input.scope.providerInstanceId,
        clientId: connection.clientId,
        connectionId: connection.connectionId,
        requestId,
        ...(tabId === undefined ? {} : { tabId }),
        timeoutMs,
        ...selectorDiagnostics,
      };
      const pending = new Map(current.pending);
      pending.set(requestId, {
        queue: connection.queue,
        sessionId: connection.sessionId,
        deferred,
        context,
      });
      return [
        { connection, requestId, requestContext: context, requestSequence },
        { ...current, assignments, pending, requestSequence: current.requestSequence + 1 },
      ] as const;
    });
    yield* routingChanged;
    if (!route) {
      const { clients, hostLostAtMs } = yield* SynchronizedRef.get(state);
      const telemetry = yield* desktopTelemetry.latest;
      const reason = describeMissingBrowserHost({
        operation: input.operation,
        hostConnected: Array.from(clients.values()).some(
          (host) => host.environmentId === input.scope.environmentId,
        ),
        // A stale sample says what the window was doing, not what it is doing.
        mainWindow:
          Option.isSome(telemetry) && !telemetry.value.power.stale
            ? telemetry.value.mainWindow
            : undefined,
        hostLostAtMs,
        serverStartedAtMs: runtime.startedAtMs,
        nowMs: yield* Clock.currentTimeMillis,
      });
      return yield* new PreviewAutomationNoAvailableHostError({
        operation: input.operation,
        environmentId: input.scope.environmentId,
        threadId: input.scope.threadId,
        providerSessionId: input.scope.providerSessionId,
        providerInstanceId: input.scope.providerInstanceId,
        reason,
      });
    }
    const { connection, requestId, requestContext, requestSequence } = route;
    // Mobile frame capture polls snapshot/status without a person interacting.
    // Those probes must not keep an abandoned tab alive.
    const countsAsActivity =
      input.operation !== "status" &&
      input.operation !== "close" &&
      !(input.scope.providerInstanceId === "mobileBrowser" && input.operation === "snapshot");
    // Explicit tab control (previewControl.ts). A remote viewer's input is the
    // person's: on a tab an agent drives it is their takeover, and on one they
    // hold it extends the hold. An agent's page action takes the tab, or is
    // refused while the person holds it; its other calls only mark it active.
    const actsOnPage = fillsSavedLogin || PREVIEW_AGENT_CONTROL_OPERATIONS.has(input.operation);
    // Scrolling is looking, not driving: a person's scroll keeps a hold they
    // already have alive but never takes the tab from an agent.
    const takesTabForPerson = actsOnPage && input.operation !== "scroll";
    type Admission =
      | { readonly refused: false }
      | { readonly refused: true; readonly userControlUntil?: string };
    const admitted: Admission = { refused: false };
    const isSimulatorTab = (tabId: string): Effect.Effect<boolean> =>
      previewManager.list({ threadId: input.scope.threadId }).pipe(
        Effect.map((listed) =>
          listed.sessions.some(
            (session) => session.tabId === tabId && session.simulator !== undefined,
          ),
        ),
        Effect.orElseSucceed(() => false),
      );
    const noteActivity = (
      tabId: string | null | undefined,
      take: boolean,
    ): Effect.Effect<Admission> => {
      if (!tabId) return Effect.succeed(admitted);
      if (isPerson) {
        return countsAsActivity
          ? previewManager
              .reportActivity({
                threadId: input.scope.threadId,
                tabId,
                interacted: true,
                ...(actsOnPage ? { pageInput: true } : {}),
                ...(takesTabForPerson ? { requestControl: "user" as const } : {}),
              })
              .pipe(
                Effect.as(admitted),
                Effect.orElseSucceed(() => admitted),
              )
          : Effect.succeed(admitted);
      }
      // A tab the server does not know (yet) is the host's to resolve.
      // Never claim agent control on a Simulator stream session.
      return countsAsActivity || actsOnPage
        ? isSimulatorTab(tabId).pipe(
            Effect.flatMap((simulator) =>
              simulator
                ? Effect.succeed(admitted)
                : previewManager
                    .noteAgentActivity({
                      threadId: input.scope.threadId,
                      tabId,
                      take,
                      agentThreadId: callerKey,
                    })
                    .pipe(Effect.orElseSucceed(() => admitted)),
            ),
          )
        : Effect.succeed(admitted);
    };
    const userInControlError = (userControlUntil: string | undefined, interrupted = false) =>
      new PreviewAutomationUserInControlError({
        operation: input.operation,
        environmentId: input.scope.environmentId,
        threadId: input.scope.threadId,
        providerSessionId: input.scope.providerSessionId,
        providerInstanceId: input.scope.providerInstanceId,
        ...(requestContext.tabId === undefined ? {} : { tabId: requestContext.tabId }),
        ...(userControlUntil === undefined ? {} : { userControlUntil }),
        ...(interrupted ? { interrupted } : {}),
      });
    // `open` without a tabId names no page: the broker's fallback to the
    // caller's last tab is only a reuse hint, so it must not refuse opening a
    // new tab. The host skips a held tab for reuse, and the tab it lands on is
    // claimed after.
    const actsOnTargetPage =
      actsOnPage && !(input.operation === "open" && input.tabId === undefined);
    const admission = yield* noteActivity(requestContext.tabId, actsOnTargetPage);
    if (admission.refused) {
      // Refused before anything reached the desktop: drop the pending entry
      // the route reserved, so the request leaves no trace on the host.
      yield* SynchronizedRef.update(state, (next) => {
        if (!next.pending.has(requestId)) return next;
        const pending = new Map(next.pending);
        pending.delete(requestId);
        return { ...next, pending };
      });
      return yield* userInControlError(admission.userControlUntil);
    }
    const expiresAt = (yield* Effect.clockWith((clock) => clock.currentTimeMillis)) + deadlineMs;
    const removePending = SynchronizedRef.update(state, (next) => {
      if (!next.pending.has(requestId)) return next;
      const pending = new Map(next.pending);
      pending.delete(requestId);
      return { ...next, pending };
    });
    const awaitResponse = Effect.fn("PreviewAutomationBroker.awaitResponse")(function* () {
      const result = yield* Effect.gen(function* () {
        const offered = yield* Queue.offer(connection.queue, {
          type: "request",
          connectionId: connection.connectionId,
          request: {
            requestId,
            threadId: input.scope.threadId,
            tabId: requestContext.tabId,
            tabIdExplicit: input.tabId !== undefined,
            ...(remoteUserInput ? { remoteUserInput: true } : {}),
            operation: input.operation,
            input: input.input,
            timeoutMs,
            expiresAt,
          },
        });
        if (!offered) {
          const completion = yield* Deferred.poll(deferred);
          if (Option.isSome(completion)) {
            return (yield* completion.value) as A;
          }
          return yield* new PreviewAutomationRequestQueueClosedError(requestContext);
        }
        return (yield* Deferred.await(deferred)) as A;
      }).pipe(Effect.timeoutOption(deadlineMs + BROKER_DEADLINE_MARGIN_MS));
      return yield* Option.match(result, {
        onNone: () => Effect.fail(new PreviewAutomationTimeoutError(requestContext)),
        onSome: Effect.succeed,
      });
    });
    const withTabHolders = (value: A, key: string, caller: string) =>
      Effect.gen(function* () {
        const current = yield* SynchronizedRef.get(state);
        const held = stampTabHolders(value, current.assignments.get(key)?.tabByCaller, caller);
        if (input.operation !== "status") return held as A;
        const { sessions } = yield* previewManager.list({ threadId: input.scope.threadId });
        return stampTabControllers(held, sessions) as A;
      });
    // Only page actions can be stopped by a takeover; an observation that
    // failed while the person holds the tab failed for its own reasons.
    const explainTakeover = (error: PreviewAutomationError) =>
      Effect.gen(function* () {
        if (isPerson || !actsOnTargetPage || requestContext.tabId === undefined) {
          return yield* error;
        }
        const { sessions } = yield* previewManager.list({ threadId: input.scope.threadId });
        const session = sessions.find((entry) => entry.tabId === requestContext.tabId);
        return yield* session?.controller === "user"
          ? userInControlError(session.userControlUntil, true)
          : error;
      });
    const result = yield* awaitResponse().pipe(
      Effect.ensuring(removePending),
      // A takeover cancels agent actions already queued or running on the tab
      // (the desktop reports them as interrupted, which may arrive as an
      // execution failure). Say why, in the words the model can act on.
      Effect.catchTags({
        PreviewAutomationControlInterruptedError: (error) => explainTakeover(error),
        PreviewAutomationExecutionError: (error) => explainTakeover(error),
      }),
    );
    const responseTabId = readResultTabId(result);
    const resultTabId = responseTabId === undefined ? input.tabId : responseTabId;
    yield* noteActivity(
      responseTabId === undefined ? requestContext.tabId : responseTabId,
      actsOnPage,
    );
    const assignmentKey = hostAssignmentKey(input.scope);
    // Remote viewer requests (framing and taps) belong to the person,
    // not to the thread's coding agent, so they must never overwrite the agent's
    // pinned browser tab — especially when the person is interacting with a
    // Simulator stream. Likewise, never pin a Simulator session as an agent tab.
    if (resultTabId === undefined || isPerson) {
      return yield* withTabHolders(result, assignmentKey, callerKey);
    }
    if (resultTabId !== null && (yield* isSimulatorTab(resultTabId))) {
      return yield* withTabHolders(result, assignmentKey, callerKey);
    }
    yield* SynchronizedRef.update(state, (current) => {
      const assignment = current.assignments.get(assignmentKey);
      if (
        !assignment ||
        assignment.connectionId !== connection.connectionId ||
        assignment.queue !== connection.queue ||
        (assignment.tabSequence ?? -1) > requestSequence
      ) {
        return current;
      }
      const assignments = new Map(current.assignments);
      const closedDifferentExactTab =
        input.operation === "close" &&
        input.tabId !== undefined &&
        assignment.tabId !== undefined &&
        input.tabId !== assignment.tabId;
      // Every branch keeps the per-caller map in step with the group tab, so
      // closing or clearing a tab never leaves a caller pointing at one that
      // is gone -- which would resurrect the collision through the fallback.
      const withoutCaller = () => {
        if (assignment.tabByCaller === undefined) return {};
        const next = new Map(assignment.tabByCaller);
        next.delete(callerKey);
        return next.size === 0 ? {} : { tabByCaller: next };
      };
      const withCaller = (tab: PreviewTabId) => ({
        tabByCaller: new Map(assignment.tabByCaller ?? []).set(callerKey, tab),
      });
      if (closedDifferentExactTab) {
        // Closing some OTHER tab must not disturb what this caller is working
        // in, so its entry is carried through untouched.
        assignments.set(assignmentKey, { ...assignment, tabSequence: requestSequence });
      } else if (resultTabId === null) {
        const { tabId: _tabId, tabByCaller: _dropped, ...withoutTabId } = assignment;
        assignments.set(assignmentKey, {
          ...withoutTabId,
          ...withoutCaller(),
          tabSequence: requestSequence,
        });
      } else {
        assignments.set(assignmentKey, {
          ...assignment,
          tabId: resultTabId,
          ...withCaller(resultTabId),
          tabSequence: requestSequence,
        });
      }
      return { ...current, assignments };
    });
    return yield* withTabHolders(result, assignmentKey, callerKey);
  });

  /**
   * Waits up to `budgetMs` for the person to hand a tab back, and says whether
   * they did. A closed tab counts as handed back: it is not theirs any more.
   */
  const awaitTabHandedBack = Effect.fn("PreviewAutomationBroker.awaitTabHandedBack")(function* (
    threadId: ThreadId,
    tabId: string,
    budgetMs: number,
  ) {
    if (budgetMs <= 0) return false;
    const handedBack = Effect.gen(function* () {
      const { sessions } = yield* previewManager.list({ threadId });
      const session = sessions.find((entry) => entry.tabId === tabId);
      return session === undefined || !isHeldByUser(session, yield* Clock.currentTimeMillis);
    });
    const returned = yield* Effect.scoped(
      Effect.gen(function* () {
        // Subscribed before the first look, so a hand-back in between is seen.
        const events = yield* previewManager.subscribeEvents;
        while (!(yield* handedBack)) {
          // Every control change is published as an event on the tab (a lapsed
          // hold within a second, by the expiry loop); more input is not one.
          let event = yield* PubSub.take(events);
          while (event.threadId !== threadId || event.tabId !== tabId) {
            event = yield* PubSub.take(events);
          }
        }
      }),
    ).pipe(Effect.timeoutOption(budgetMs));
    return Option.isSome(returned);
  });

  /**
   * An agent's page action on a tab the person holds does not answer at once:
   * it waits for them to hand the tab back (up to PREVIEW_USER_CONTROL_WAIT_MS,
   * and inside the request budget), then answers with what it found. An instant
   * refusal read as a dead end, and agents opened a new tab for the same work
   * or stopped. Nothing is retried for them: the page may have changed.
   */
  const invoke = <A = unknown>(
    input: PreviewAutomationInvokeInput,
  ): Effect.Effect<A, PreviewAutomationError> =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      return yield* invokeOnce<A>(input).pipe(
        Effect.catchTag("PreviewAutomationUserInControlError", (error) =>
          Effect.gen(function* () {
            const { tabId } = error;
            if (
              tabId === undefined ||
              error.controlReturned !== undefined ||
              input.scope.providerInstanceId === PERSON_PROVIDER_INSTANCE_ID
            ) {
              return yield* error;
            }
            const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
            const controlReturned = yield* awaitTabHandedBack(
              error.threadId,
              tabId,
              Math.min(PREVIEW_USER_CONTROL_WAIT_MS, PREVIEW_REQUEST_BUDGET_MS - elapsedMs),
            );
            return yield* new PreviewAutomationUserInControlError({
              operation: error.operation,
              environmentId: error.environmentId,
              threadId: error.threadId,
              providerSessionId: error.providerSessionId,
              providerInstanceId: error.providerInstanceId,
              tabId,
              ...(error.userControlUntil === undefined
                ? {}
                : { userControlUntil: error.userControlUntil }),
              ...(error.interrupted === undefined ? {} : { interrupted: error.interrupted }),
              controlReturned,
            });
          }),
        ),
      );
    });

  return { invoke };
}
