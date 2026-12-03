import { CommandId, EventId, SHIP_IT_CTA_ACTIVITY_KIND } from "@t3tools/contracts";
import {
  DEFAULT_SHIP_IT_LABEL,
  DEFAULT_SHIP_IT_PROMPT,
  findLatestEligibleUserMessageId,
} from "@t3tools/shared/shipIt";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { agentModeAutoShipEnabled } from "../../../agentMode/agentModeSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ShipItToolkit } from "./tools.ts";
import {
  ShipItOperationFailedError,
  ShipItThreadNotFoundError,
  type ShipItInput,
} from "./types.ts";

export const handlePresentShipIt = Effect.fn("ShipIt.handlePresent")(function* (
  input: ShipItInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const projection = yield* ProjectionSnapshotQuery;
  const failOp = (operation: string) =>
    Effect.mapError(() => new ShipItOperationFailedError({ operation }));

  const BASELINE_MESSAGE_WINDOW = 25;
  const thread = yield* projection
    .getThreadDetailById(invocation.threadId, {
      messageLimit: BASELINE_MESSAGE_WINDOW,
      activityLimit: 25,
    })
    .pipe(failOp("reading this chat"));
  if (Option.isNone(thread)) {
    return yield* new ShipItThreadNotFoundError({ threadId: invocation.threadId });
  }

  const crypto = yield* Crypto.Crypto;
  const engine = yield* OrchestrationEngineService;
  const ctaId = yield* crypto.randomUUIDv4.pipe(failOp("generating a CTA id"));
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  const label = input.label ?? DEFAULT_SHIP_IT_LABEL;
  const prompt = input.prompt ?? DEFAULT_SHIP_IT_PROMPT;
  const summary = input.summary;
  const autoShip = thread.value.interactionMode === "agent" && (yield* agentModeAutoShipEnabled);
  const latestEligibleUserMessageId = findLatestEligibleUserMessageId(
    thread.value.messages,
    thread.value.activities,
  );
  // If the bounded tail window is full and contains no eligible user message,
  // omit baselineUserMessageId rather than stamping `null` (which means "0 user
  // messages in the thread"), so clients safely fall back to timestamp ordering.
  const baselineTruncated =
    latestEligibleUserMessageId === null && thread.value.messages.length >= BASELINE_MESSAGE_WINDOW;

  yield* engine
    .dispatch({
      type: "thread.activity.append",
      commandId: CommandId.make(`server:ship-it-cta:${ctaId}`),
      threadId: thread.value.id,
      activity: {
        id: EventId.make(`ship-it-cta:${ctaId}`),
        tone: "info",
        kind: SHIP_IT_CTA_ACTIVITY_KIND,
        summary: summary ?? (autoShip ? "Auto-shipped" : "Ready to ship"),
        payload: {
          ctaId,
          label,
          prompt,
          ...(autoShip ? { autoShipped: true } : {}),
          ...(!baselineTruncated ? { baselineUserMessageId: latestEligibleUserMessageId } : {}),
          ...(summary !== undefined ? { summary } : {}),
        },
        turnId: thread.value.session?.activeTurnId ?? thread.value.latestTurn?.turnId ?? null,
        createdAt,
      },
      createdAt,
    })
    .pipe(failOp(autoShip ? "auto-shipping" : "presenting the Ship it button"));

  if (autoShip) {
    return {
      status: "auto_shipped" as const,
      ctaId,
      label,
      prompt,
      ...(summary !== undefined ? { summary } : {}),
      message:
        "Agent mode auto-ship is enabled. Proceed directly with deploying or shipping now without waiting for user confirmation.",
    };
  }

  return {
    status: "presented" as const,
    ctaId,
    label,
    prompt,
    ...(summary !== undefined ? { summary } : {}),
    message:
      "The glowing 'Ship it' button is now displayed above the chat. End your turn (in Agent mode emit AGENT_STOP) and wait for the user to confirm or dismiss it.",
  };
});

const handlers = {
  present_ship_it: handlePresentShipIt,
} satisfies Parameters<typeof ShipItToolkit.toLayer>[0];

export const ShipItToolkitHandlersLive = ShipItToolkit.toLayer(handlers);
