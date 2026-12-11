import { RuntimeItemId, RuntimeRequestId, TurnId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  classifyMuseToolItemType,
  museItemFailed,
  museReasoningText,
  museToolDetail,
  museToolTitle,
} from "../../museProtocol.ts";
import { providerOverloadRetryReason } from "../../providerOverloadRetry.ts";
import {
  asRecord,
  BORROWED_CURSOR_METHODS,
  countField,
  isIncompleteViewTail,
  itemFrom,
  museApprovalRequestType,
  museUserInputQuestions,
  stringField,
  type MuseHostRuntime,
} from "./hostRuntime.ts";

export function makeMuseNotifications(runtime: MuseHostRuntime) {
  const {
    clock,
    nextSequence,
    getViewDelivery,
    setViewDelivery,
    now,
    base,
    emit,
    contextForSession,
    settleAbsorbedSteer,
    failUnabsorbedSteers,
    emitSpend,
    addCompletionSpend,
  } = runtime;

  const onItem = (params: Record<string, unknown>, phase: "started" | "updated" | "completed") => {
    const sessionId = stringField(params["sessionId"]);
    if (!sessionId) return;
    const context = contextForSession(sessionId);
    if (!context) return;
    const item = itemFrom(params);
    if (!item) return;
    const threadId = context.session.threadId;
    const turnId =
      stringField(asRecord(params["item"])["turnId"]) ?? context.activeTurnId ?? undefined;

    // A steered submission shows up as the user's own message inside the
    // turn, naming the steer's command id. That, not the ack, is the receipt.
    if (item.kind === "userMessage") {
      const steerCommandId = stringField(asRecord(params["item"])["commandId"]);
      if (steerCommandId) settleAbsorbedSteer(context, steerCommandId);
      return;
    }
    const previousText = context.streamedItems.get(item.itemId)?.text ?? "";
    context.streamedItems.set(item.itemId, {
      kind: item.kind,
      turnId: turnId ?? "",
      text: item.kind === "reasoning" ? museReasoningText(item) : (item.text ?? ""),
    });
    const eventBase = {
      ...base(threadId, turnId ? TurnId.make(turnId) : undefined),
      itemId: RuntimeItemId.make(item.itemId),
    };

    if (item.kind === "reasoning") {
      const detail = museReasoningText(item);
      if (detail.length === 0) return;
      // Left untitled on purpose: a provider title marks reasoning as a bridge
      // narrating its own state, which the client keeps inline in the work
      // group. An untitled row is the model thinking, drawn as its own thought
      // between the tool calls it narrates.
      emit({
        ...eventBase,
        type: "item.updated",
        payload: { itemType: "reasoning", detail, folded: true },
      });
      return;
    }

    if (item.kind === "agentMessage") {
      const text = item.text ?? "";
      if (text.length === 0) return;
      const suffix = text.startsWith(previousText)
        ? text.slice(previousText.length)
        : previousText
          ? ""
          : text;
      const viewDelivery = getViewDelivery();
      if (viewDelivery?.replay && phase !== "completed")
        emit({
          ...eventBase,
          type: "item.updated",
          payload: { itemType: "assistant_message", detail: text },
        });
      if (suffix && !viewDelivery?.replay)
        emit({
          ...eventBase,
          type: "content.delta",
          payload: { streamKind: "assistant_text", delta: suffix },
        });
      if (phase === "completed")
        emit({
          ...eventBase,
          type: "item.completed",
          payload: { itemType: "assistant_message", detail: text },
        });
      return;
    }

    if (item.kind === "toolCall" || item.kind === "userShell") {
      const toolName = item.tool ?? (item.kind === "userShell" ? "shell" : "tool");
      const itemType = classifyMuseToolItemType(toolName);
      const title = museToolTitle(itemType);
      const detail = museToolDetail(item);
      if (phase !== "completed" && !context.openItems.has(item.itemId)) {
        context.openItems.add(item.itemId);
        emit({
          ...eventBase,
          type: "item.started",
          payload: { itemType, title, ...(detail ? { detail } : {}) },
        });
        return;
      }
      if (phase === "completed") {
        context.openItems.delete(item.itemId);
        const output = item.visibleOutput?.trim();
        const failure = item.failureReason?.trim();
        emit({
          ...eventBase,
          type: "item.completed",
          payload: {
            itemType,
            title,
            status: museItemFailed(item.status) ? ("failed" as const) : ("completed" as const),
            ...(failure
              ? { detail: failure }
              : output
                ? { detail: output }
                : detail
                  ? { detail }
                  : {}),
          },
        });
      }
      return;
    }
  };

  const handleNotificationInner = (method: string, params: Record<string, unknown>) => {
    if (isIncompleteViewTail(method, params) || BORROWED_CURSOR_METHODS.has(method)) return;
    const viewDelivery = getViewDelivery();
    const observedContext = contextForSession(stringField(params["sessionId"]) ?? "");
    if (observedContext) {
      const cursor = stringField(params["viewCursor"]);
      if (cursor) {
        if (observedContext.seenViewCursors.has(cursor)) return;
        observedContext.seenViewCursors.add(cursor);
        if (observedContext.seenViewCursors.size > 8192) {
          const oldest = observedContext.seenViewCursors.values().next().value;
          if (oldest) observedContext.seenViewCursors.delete(oldest);
        }
        observedContext.viewCursor = cursor;
      }
      // Startup recovery rehydrates transcript and spend, not historical
      // lifecycle transitions that could reopen or close a successor turn.
      if (
        viewDelivery?.historical &&
        !method.startsWith("item/") &&
        method !== "session/tokenUsage"
      )
        return;
      if (
        viewDelivery?.replay &&
        method.startsWith("turn/") &&
        stringField(params["turnId"]) !== observedContext.activeTurnId
      )
        return;
      // Only this foreground turn's model/tool events are progress. A background
      // reminder or an old replay must not extend a stalled turn's deadline.
      const rawItem = asRecord(params["item"]);
      const deltaItem = observedContext.streamedItems.get(stringField(params["itemId"]) ?? "");
      const eventTurnId =
        stringField(params["turnId"]) ?? stringField(rawItem["turnId"]) ?? deltaItem?.turnId;
      const kind = stringField(rawItem["kind"]) ?? deltaItem?.kind;
      const meaningfulItem =
        kind === "reasoning" ||
        kind === "agentMessage" ||
        kind === "toolCall" ||
        kind === "userShell";
      if (
        observedContext.activeTurnId === eventTurnId &&
        ((method.startsWith("item/") && meaningfulItem) || method === "session/tokenUsage")
      ) {
        observedContext.lastProgressAtMs = clock.currentTimeMillisUnsafe();
        observedContext.retrySinceMs = null;
      }
    }
    switch (method) {
      case "item/delta": {
        if (!observedContext) return;
        const itemId = stringField(params["itemId"]);
        const item = itemId ? observedContext.streamedItems.get(itemId) : undefined;
        const delta = typeof params["delta"] === "string" ? params["delta"] : "";
        if (!item || !delta || (item.kind !== "reasoning" && item.kind !== "agentMessage")) return;
        const field = stringField(params["field"]) ?? "text";
        if (field !== "text" && !field.startsWith("summary.")) return;
        item.text += delta;
        const eventBase = {
          ...base(
            observedContext.session.threadId,
            item.turnId ? TurnId.make(item.turnId) : undefined,
          ),
          itemId: RuntimeItemId.make(itemId!),
        };
        if (item.kind === "agentMessage")
          emit({
            ...eventBase,
            type: "content.delta",
            payload: { streamKind: "assistant_text", delta },
          });
        else
          emit({
            ...eventBase,
            type: "item.updated",
            payload: { itemType: "reasoning", detail: item.text, folded: true },
          });
        return;
      }
      case "item/started":
        onItem(params, "started");
        return;
      case "item/updated":
        onItem(params, "updated");
        return;
      case "item/completed": {
        onItem(params, "completed");
        // Completed payloads are durable in Muse; only open items need a
        // streaming buffer here. Cursor dedup handles later page overlaps.
        const itemId = stringField(asRecord(params["item"])["itemId"]);
        if (itemId) observedContext?.streamedItems.delete(itemId);
        return;
      }
      case "turn/completed": {
        const sessionId = stringField(params["sessionId"]);
        const turnIdRaw = stringField(params["turnId"]);
        if (!sessionId || !turnIdRaw) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const threadId = context.session.threadId;
        const turnId = TurnId.make(turnIdRaw);
        const terminal = stringField(params["terminal"]) ?? "completed";
        if (context.pendingPageTerminal?.turnId === turnIdRaw) context.pendingPageTerminal = null;
        const wasInterrupted = context.interrupted.delete(turnIdRaw);
        // Only the running turn's terminal idles the session. A queued turn
        // the host reclaimed, or a stale terminal replayed from a page, must
        // not clear the id of a turn that is still going.
        if (context.activeTurnId === null || context.activeTurnId === turnId) {
          context.activeTurnId = null;
          context.session = {
            ...context.session,
            status: "ready",
            activeTurnId: undefined,
            updatedAt: now(),
          };
          context.openItems.clear();
          context.streamedItems.clear();
          context.pendingApprovals.clear();
          context.pendingUserInputs.clear();
          context.retrySinceMs = null;
        }
        if (terminal === "cancelled" || wasInterrupted) {
          // An interrupt is an outcome the user asked for, not a failure: a
          // failed turn is re-dispatched by the reactor moments later. It has
          // to be reported as a COMPLETED turn, though. This used to emit
          // `turn.aborted`, which no orchestration code consumes: the
          // lifecycle switch closes a turn on `turn.completed`,
          // `session.exited` or a session state change and nothing else, so
          // the session stayed `running` with this turn active and the thread
          // read as hung -- the "Muse stopped mid turn" of 2026-09-12.
          emit({
            ...base(threadId, turnId),
            type: "turn.completed",
            payload: { state: "interrupted" },
          });
          failUnabsorbedSteers(
            context,
            turnIdRaw,
            "The turn was interrupted before it took the steered message.",
          );
          return;
        }
        if (terminal === "failed") {
          const failure = asRecord(params["error"]);
          const kind = stringField(failure["kind"]);
          const message =
            stringField(failure["message"]) ?? stringField(params["reason"]) ?? "The turn failed.";
          if (kind === "authRequired") {
            emit({
              ...base(threadId, turnId),
              type: "auth.status",
              payload: { error: "Muse Code needs you to sign in." },
            });
          }
          emit({
            ...base(threadId, turnId),
            type: "turn.completed",
            payload: { state: "failed", errorMessage: message },
          });
          failUnabsorbedSteers(
            context,
            turnIdRaw,
            `The turn failed before it took the steered message: ${message}`,
          );
          return;
        }
        emit({
          ...base(threadId, turnId),
          type: "turn.completed",
          payload: { state: "completed" },
        });
        failUnabsorbedSteers(
          context,
          turnIdRaw,
          "Muse closed the turn before taking the steered message, so it was not processed.",
        );
        return;
      }
      // A queued submit launching at its boundary. The dispatch already
      // announced the turn when the host queued it, but the running turn's
      // terminal has since idled the session; without re-announcing it here
      // the orchestrator sits at "ready" while Muse works, and every item that
      // follows belongs to a turn it believes never started.
      case "turn/started": {
        const sessionId = stringField(params["sessionId"]);
        const turnIdRaw = stringField(params["turnId"]);
        if (!sessionId || !turnIdRaw) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const turnId = TurnId.make(turnIdRaw);
        if (context.activeTurnId === turnId) return;
        context.activeTurnId = turnId;
        context.lastProgressAtMs = clock.currentTimeMillisUnsafe();
        context.retrySinceMs = null;
        context.session = {
          ...context.session,
          status: "running",
          activeTurnId: turnId,
          updatedAt: now(),
        };
        emit({
          ...base(context.session.threadId, turnId),
          type: "turn.started",
          payload: context.session.model ? { model: context.session.model } : {},
        });
        return;
      }
      // A queued submit the host reclaimed: its pre-minted turn never runs and
      // no `turn/started` or `turn/completed` will ever name it. The dispatch
      // already announced the turn and receipted the message, so with nothing
      // else said it would wait forever. Failing it is the honest terminal --
      // the input was not processed -- and it is what the reactor re-runs.
      case "turn/unqueued": {
        const sessionId = stringField(params["sessionId"]);
        const turnIdRaw = stringField(params["turnId"]);
        if (!sessionId || !turnIdRaw) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const turnId = TurnId.make(turnIdRaw);
        if (context.activeTurnId === turnId) {
          context.activeTurnId = null;
          context.session = { ...context.session, status: "ready", updatedAt: now() };
        }
        emit({
          ...base(context.session.threadId, turnId),
          type: "turn.completed",
          payload: {
            state: "failed",
            errorMessage:
              "Muse reclaimed this queued turn before it ran, so the message was not processed.",
          },
        });
        return;
      }
      // A failing model attempt with a scheduled retry. Non-terminal: the
      // turn is still running, but from the outside nothing moves for the
      // whole backoff. The orchestrator has a phase for exactly this, driven
      // by the same reason string the other providers use.
      case "turn/retryScheduled": {
        const sessionId = stringField(params["sessionId"]);
        const turnIdRaw = stringField(params["turnId"]);
        if (!sessionId || !turnIdRaw) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const reason = stringField(params["reason"]);
        context.retrySinceMs ??= clock.currentTimeMillisUnsafe();
        emit({
          ...base(context.session.threadId, TurnId.make(turnIdRaw)),
          type: "session.state.changed",
          payload: {
            state: "running",
            reason: providerOverloadRetryReason({
              attempt: countField(params["attempt"]),
              maxAttempts: countField(params["maxAttempts"]),
              delayMs: countField(params["retryDelayMs"]),
            }),
            ...(reason ? { detail: { reason } } : {}),
          },
        });
        return;
      }
      // A tool call the host will not run without a decision. Left unanswered
      // the turn sits at `proposed` forever -- which is exactly what wedged the
      // A thread on 2026-09-12: this adapter had no handler, so a
      // `bash` call that Muse's policy did not auto-approve was never seen.
      case "approval/requested": {
        const sessionId = stringField(params["sessionId"]);
        const approvalId = stringField(params["approvalId"]);
        if (!sessionId || !approvalId) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const toolName = stringField(params["toolName"]) ?? "tool";
        const rawArgs = stringField(params["rawArgs"]);
        const requestType = museApprovalRequestType(toolName);
        const choices = (
          Array.isArray(params["availableChoices"]) ? params["availableChoices"] : []
        )
          .map((raw) => asRecord(raw))
          .flatMap((choice) => {
            const choiceId = stringField(choice["choiceId"]);
            const decision = stringField(choice["decision"]);
            if (!choiceId || !decision) return [];
            return [{ choiceId, decision, scope: stringField(choice["scope"]) ?? "once" }];
          });
        const alreadyPending = context.pendingApprovals.has(approvalId);
        context.pendingApprovals.set(approvalId, {
          requirementId: params["currentRequirementId"],
          requestType,
          choices,
        });
        if (alreadyPending) return;
        const turnIdRaw = stringField(params["turnId"]) ?? context.activeTurnId ?? undefined;
        emit({
          ...base(context.session.threadId, turnIdRaw ? TurnId.make(turnIdRaw) : undefined),
          requestId: RuntimeRequestId.make(approvalId),
          type: "request.opened",
          payload: {
            requestType,
            detail: rawArgs ? `${toolName}: ${rawArgs.slice(0, 2000)}` : toolName,
            args: { toolName, ...(rawArgs ? { rawArgs } : {}), itemId: params["itemId"] },
          },
        });
        return;
      }
      case "approval/resolved": {
        const sessionId = stringField(params["sessionId"]);
        const approvalId = stringField(params["approvalId"]);
        if (!sessionId || !approvalId) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const pending = context.pendingApprovals.get(approvalId);
        context.pendingApprovals.delete(approvalId);
        const decision =
          stringField(asRecord(params["resolution"])["decision"]) ??
          stringField(params["decision"]);
        emit({
          ...base(context.session.threadId, context.activeTurnId ?? undefined),
          requestId: RuntimeRequestId.make(approvalId),
          type: "request.resolved",
          payload: {
            requestType: pending?.requestType ?? "unknown",
            ...(decision ? { decision } : {}),
            resolution: params,
          },
        });
        return;
      }
      case "userInput/requested": {
        const sessionId = stringField(params["sessionId"]);
        const userInputId = stringField(params["userInputId"]);
        if (!sessionId || !userInputId) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const questions = museUserInputQuestions(params);
        const alreadyPending = context.pendingUserInputs.has(userInputId);
        context.pendingUserInputs.set(userInputId, { questions });
        if (alreadyPending) return;
        const turnIdRaw = stringField(params["turnId"]) ?? context.activeTurnId ?? undefined;
        emit({
          ...base(context.session.threadId, turnIdRaw ? TurnId.make(turnIdRaw) : undefined),
          requestId: RuntimeRequestId.make(userInputId),
          type: "user-input.requested",
          payload: { questions },
        });
        return;
      }
      case "userInput/settled": {
        const sessionId = stringField(params["sessionId"]);
        const userInputId = stringField(params["userInputId"]);
        if (!sessionId || !userInputId) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        context.pendingUserInputs.delete(userInputId);
        const answers = Object.fromEntries(
          (Array.isArray(params["answers"]) ? params["answers"] : []).flatMap((rawAnswer) => {
            const answer = asRecord(rawAnswer);
            const questionId = stringField(answer["questionId"]);
            if (!questionId) return [];
            const selectedLabels = Array.isArray(answer["selectedLabels"])
              ? answer["selectedLabels"].flatMap((entry) =>
                  stringField(entry) ? [stringField(entry)!] : [],
                )
              : undefined;
            const value =
              selectedLabels ??
              stringField(answer["selectedLabel"]) ??
              stringField(answer["freeText"]) ??
              "";
            return [[questionId, value] as const];
          }),
        );
        emit({
          ...base(context.session.threadId, context.activeTurnId ?? undefined),
          requestId: RuntimeRequestId.make(userInputId),
          type: "user-input.resolved",
          payload: { answers },
        });
        return;
      }
      case "session/modelChanged": {
        const sessionId = stringField(params["sessionId"]);
        const modelId = stringField(params["modelId"]);
        if (!sessionId || !modelId) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        context.session = { ...context.session, model: modelId, updatedAt: now() };
        return;
      }
      // Entitlement, reported the only way Muse reports it: the signed-in
      // provider cannot route the session's standing model. The next turn will
      // fail; this says why before it does.
      case "session/modelRouteUnserved": {
        const sessionId = stringField(params["sessionId"]);
        if (!sessionId) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const modelId = stringField(params["modelId"]) ?? context.session.model ?? "this model";
        const installed = stringField(params["installedProviderId"]);
        emit({
          ...base(context.session.threadId, context.activeTurnId ?? undefined),
          itemId: RuntimeItemId.make(`muse-route-unserved:${sessionId}:${nextSequence()}`),
          type: "item.completed",
          payload: {
            itemType: "error",
            status: "failed",
            title: "Model unavailable",
            detail: `Muse cannot run ${modelId}${
              installed ? ` on the signed-in provider (${installed})` : ""
            }. Choose another model or sign in to a provider that serves it.`,
          },
        });
        return;
      }
      // The context meter's real source. MSP computes occupancy against the
      // host's pressure basis and hands over the window size with it, so this
      // is the one event that can give Muse the percentage every other provider
      // shows. Ignoring it left the meter with a numerator and no denominator.
      case "session/contextUsage": {
        const sessionId = stringField(params["sessionId"]);
        if (!sessionId) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const usedTokens = countField(params["usedTokens"]);
        if (usedTokens === undefined) return;
        // `windowTokens` is absent when the basis has no limit, and MSP never
        // invents one. Carry that absence rather than guessing from the model
        // catalog: a made-up denominator is a made-up percentage.
        const windowTokens = countField(params["windowTokens"]);
        context.contextUsedTokens = usedTokens;
        context.contextWindowTokens = windowTokens;
        emit({
          ...base(context.session.threadId),
          type: "thread.token-usage.updated",
          payload: {
            usage: {
              usedTokens,
              ...(windowTokens !== undefined && windowTokens > 0
                ? { maxTokens: windowTokens }
                : {}),
            },
          },
        });
        return;
      }
      case "session/tokenUsage": {
        const sessionId = stringField(params["sessionId"]);
        if (!sessionId) return;
        const context = contextForSession(sessionId);
        if (!context) return;
        const raw = asRecord(params["usage"]);
        const cumulative = asRecord(params["cumulative"]);
        // `promptTokens` and `totalTokens` are counted once by the host under
        // whichever cache convention the account's provider uses. The raw
        // counters beside them are explicitly not summable (MSP tdd SS4.6.5,
        // #8803) -- which is exactly what this did, adding `inputTokens` to
        // `outputTokens` and reporting a figure that was off by whatever the
        // prompt cache held.
        const totalTokens = countField(params["totalTokens"]);
        const promptTokens = countField(params["promptTokens"]);
        const outputTokens = countField(raw["outputTokens"]);
        const completionTotal =
          totalTokens ??
          (promptTokens !== undefined || outputTokens !== undefined
            ? (promptTokens ?? 0) + (outputTokens ?? 0)
            : undefined);
        // Occupancy belongs to `session/contextUsage`; this event only knows
        // what one completion cost. Falling back to the completion total keeps
        // a meter on screen before the first context event arrives.
        const usedTokens = context.contextUsedTokens ?? completionTotal;
        if (usedTokens === undefined) return;
        const cumulativeTotal = countField(cumulative["totalTokens"]);
        const cumulativePrompt = countField(cumulative["promptTokens"]);
        const cumulativeOutput = countField(cumulative["outputTokens"]);
        const cachedTokens = countField(raw["cacheReadTokens"]) ?? countField(raw["cachedTokens"]);
        const reasoningTokens = countField(raw["reasoningTokens"]);
        const durationMs = countField(params["durationMs"]);
        if (addCompletionSpend(context, params)) emitSpend(context);
        emit({
          ...base(context.session.threadId),
          type: "thread.token-usage.updated",
          payload: {
            usage: {
              usedTokens,
              ...(context.contextWindowTokens !== undefined && context.contextWindowTokens > 0
                ? { maxTokens: context.contextWindowTokens }
                : {}),
              ...(cumulativeTotal !== undefined ? { totalProcessedTokens: cumulativeTotal } : {}),
              ...(cumulativePrompt !== undefined ? { inputTokens: cumulativePrompt } : {}),
              ...(cumulativeOutput !== undefined ? { outputTokens: cumulativeOutput } : {}),
              ...(completionTotal !== undefined ? { lastUsedTokens: completionTotal } : {}),
              ...(promptTokens !== undefined ? { lastInputTokens: promptTokens } : {}),
              ...(outputTokens !== undefined ? { lastOutputTokens: outputTokens } : {}),
              ...(cachedTokens !== undefined ? { lastCachedInputTokens: cachedTokens } : {}),
              ...(reasoningTokens !== undefined
                ? { lastReasoningOutputTokens: reasoningTokens }
                : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
            },
          },
        });
        return;
      }
      default:
        return;
    }
  };

  const handleNotification = (
    method: string,
    params: Record<string, unknown>,
    replay = false,
    historical = false,
  ) => {
    const previous = getViewDelivery();
    const recordedAt =
      stringField(asRecord(params["item"])["recordedAt"]) ?? stringField(params["recordedAt"]);
    const recordedAtMs = recordedAt ? Date.parse(recordedAt) : Number.NaN;
    setViewDelivery({
      cursor: stringField(params["viewCursor"]),
      replay,
      historical,
      ...(Number.isFinite(recordedAtMs)
        ? { recordedAt: DateTime.formatIso(DateTime.makeUnsafe(recordedAtMs)) }
        : {}),
    });
    try {
      handleNotificationInner(method, params);
    } finally {
      setViewDelivery(previous);
    }
  };

  return {
    handleNotification,
  };
}

export type MuseNotifications = ReturnType<typeof makeMuseNotifications>;
