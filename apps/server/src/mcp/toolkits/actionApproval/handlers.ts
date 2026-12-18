import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { actionApprovalFingerprint } from "@t3tools/shared/actionApproval";

import {
  agentModeAnswersEnabled,
  isVibeOwnerQuestionThread,
} from "../../../agentMode/agentModeSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ActionApprovalBroker from "./ActionApprovalBroker.ts";
import * as ActionApprovalPrompt from "./prompt.ts";
import { ActionApprovalToolkit } from "./tools.ts";
import {
  ActionApprovalCapabilityUnavailableError,
  ActionApprovalOperationFailedError,
  ActionApprovalThreadNotFoundError,
} from "./types.ts";

export const handleActionApproval = Effect.fn("ActionApproval.handle")(function* (
  input: import("./types.ts").ActionApprovalInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  if (!invocation.capabilities.has("collaboration")) {
    return yield* new ActionApprovalCapabilityUnavailableError({
      threadId: invocation.threadId,
    });
  }

  const projection = yield* ProjectionSnapshotQuery;
  const thread = yield* projection.getThreadShellById(invocation.threadId).pipe(
    Effect.mapError(
      () =>
        new ActionApprovalOperationFailedError({
          threadId: invocation.threadId,
        }),
    ),
  );
  if (Option.isNone(thread)) {
    return yield* new ActionApprovalThreadNotFoundError({
      threadId: invocation.threadId,
    });
  }

  // Vibe runs Builder, Reviewer and Advisor chats in Full access and Agent
  // mode so routine work inside their checkout never prompts. A consequential
  // action they ask for is still the owner's call, so it always reaches the
  // person. Release and Deploy chats are not included: they carry out the
  // board's own workflow, which the owner configured.
  const ownerDecides = isVibeOwnerQuestionThread(invocation.threadId);

  // Full access means the person already said yes to everything this chat
  // does, whatever its interaction mode, so no card asks them again.
  if (thread.value.runtimeMode === "full-access" && !ownerDecides) {
    return {
      status: "approved" as const,
      approvalMode: "full-access" as const,
    };
  }

  // Agent mode stands in for the person on everything its chat does, including
  // work another chat started or messaged into. This is decided here, on the
  // server, so an approval never waits for a client to have the chat open.
  // Only while the person lets Agent mode answer for them (Settings).
  if (
    thread.value.interactionMode === "agent" &&
    !ownerDecides &&
    (yield* agentModeAnswersEnabled)
  ) {
    return {
      status: "approved" as const,
      approvalMode: "agent" as const,
    };
  }

  const getTurnTrigger = projection.getTurnTrigger;
  if (getTurnTrigger === undefined) {
    return yield* new ActionApprovalOperationFailedError({
      threadId: invocation.threadId,
    });
  }
  const trigger = yield* getTurnTrigger(invocation.threadId).pipe(
    Effect.mapError(
      () =>
        new ActionApprovalOperationFailedError({
          threadId: invocation.threadId,
        }),
    ),
  );

  const fingerprint = actionApprovalFingerprint(input);
  const broker = yield* ActionApprovalBroker.ActionApprovalBroker;
  // The person already approved this exact proposal for the work still going
  // on (the answer turn continues it): asking again would ask them twice.
  const workStartedAt = Option.match(trigger, {
    onNone: () => undefined,
    onSome: (value) => value.workStartedAt,
  });
  if (
    workStartedAt !== undefined &&
    (yield* broker.wasApproved({ threadId: invocation.threadId, fingerprint, workStartedAt }))
  ) {
    return {
      status: "approved" as const,
      approvalMode: "user" as const,
      message: "The user already approved this exact action. Proceed exactly as shown.",
    };
  }
  const existing = yield* broker.findOpen({ threadId: invocation.threadId, fingerprint });
  if (existing !== null) {
    return {
      status: "pending" as const,
      approvalMode: "user" as const,
      requestId: existing,
      message:
        "This exact approval is already waiting for the user. Do not retry it or create another. End the turn now; in Agent mode emit AGENT_STOP.",
    };
  }

  const prompt = yield* ActionApprovalPrompt.ActionApprovalPrompt;
  const outcome = yield* prompt.request(input, {
    threadId: invocation.threadId,
    turnId: thread.value.session?.activeTurnId ?? thread.value.latestTurn?.turnId ?? null,
  });
  switch (outcome.status) {
    case "pending":
      yield* broker.rememberOpen({
        threadId: invocation.threadId,
        requestId: outcome.requestId,
        fingerprint,
        ...(workStartedAt === undefined ? {} : { workStartedAt }),
      });
      return {
        status: "pending" as const,
        approvalMode: "user" as const,
        requestId: outcome.requestId,
        message:
          "The user has this approval. Do not retry it or continue the gated action. End the turn now; in Agent mode emit AGENT_STOP.",
      };
    case "unsupported":
      return { status: "approval_unavailable" as const, approvalMode: "none" as const };
  }
});

export const ActionApprovalToolkitHandlersLive = ActionApprovalToolkit.toLayer({
  request_action_approval: handleActionApproval,
});
