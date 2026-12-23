import { actionApprovalFingerprint } from "@t3tools/shared/actionApproval";
import type { ApprovalRequestId, OrchestrationThreadShell, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ActionApprovalBroker from "./ActionApprovalBroker.ts";
import * as ActionApprovalPrompt from "./prompt.ts";
import { ActionApprovalOperationFailedError, type ActionApprovalInput } from "./types.ts";

export type AskPersonOutcome =
  | { readonly status: "approved" }
  | {
      readonly status: "pending";
      readonly requestId: ApprovalRequestId;
      /** The same proposal was already on screen, so no second card was added. */
      readonly alreadyOpen: boolean;
    }
  | { readonly status: "unsupported" };

/**
 * Puts a proposal in front of the person as an approval card in the chat, and
 * reports `approved` when they already approved this exact one for the work in
 * progress. An approval covers one repeat of an identical proposal. Showing a
 * card ends the turn; the person's answer starts the next one.
 */
export const askPersonForApproval = Effect.fn("ActionApproval.askPerson")(function* (
  proposal: ActionApprovalInput,
  threadId: ThreadId,
  thread: Pick<OrchestrationThreadShell, "session" | "latestTurn">,
  options?: {
    /**
     * For a tool that only acts on a remembered approval: show no card when
     * the answer could not be matched to this work, since it would ask forever.
     */
    readonly requireRememberedAnswer?: boolean;
  },
): Effect.fn.Return<
  AskPersonOutcome,
  ActionApprovalOperationFailedError,
  | ProjectionSnapshotQuery
  | ActionApprovalBroker.ActionApprovalBroker
  | ActionApprovalPrompt.ActionApprovalPrompt
> {
  const projection = yield* ProjectionSnapshotQuery;
  const getTurnTrigger = projection.getTurnTrigger;
  if (getTurnTrigger === undefined) {
    return yield* new ActionApprovalOperationFailedError({ threadId });
  }
  const trigger = yield* getTurnTrigger(threadId).pipe(
    Effect.mapError(() => new ActionApprovalOperationFailedError({ threadId })),
  );

  const fingerprint = actionApprovalFingerprint(proposal);
  const broker = yield* ActionApprovalBroker.ActionApprovalBroker;
  // The person already approved this exact proposal for the work still going
  // on (the answer turn continues it): asking again would ask them twice.
  const workStartedAt = Option.match(trigger, {
    onNone: () => undefined,
    onSome: (value) => value.workStartedAt,
  });
  if (
    workStartedAt !== undefined &&
    (yield* broker.wasApproved({ threadId, fingerprint, workStartedAt }))
  ) {
    return { status: "approved" };
  }
  if (workStartedAt === undefined && options?.requireRememberedAnswer) {
    return { status: "unsupported" };
  }
  const existing = yield* broker.findOpen({ threadId, fingerprint });
  if (existing !== null) return { status: "pending", requestId: existing, alreadyOpen: true };

  const prompt = yield* ActionApprovalPrompt.ActionApprovalPrompt;
  let remembered: ApprovalRequestId | undefined;
  const outcome = yield* prompt
    .request(proposal, {
      threadId,
      turnId: thread.session?.activeTurnId ?? thread.latestTurn?.turnId ?? null,
      // An answer only counts for a card the broker knows, and Agent mode can
      // answer before this call returns.
      beforeShown: (requestId) => {
        remembered = requestId;
        return broker.rememberOpen({
          threadId,
          requestId,
          fingerprint,
          ...(workStartedAt === undefined ? {} : { workStartedAt }),
        });
      },
    })
    .pipe(
      // A card that never showed must not count as open, or it would be waited for forever.
      Effect.tapDefect(() =>
        remembered === undefined ? Effect.void : broker.retire({ threadId, requestId: remembered }),
      ),
    );
  return outcome.status === "unsupported" ? outcome : { ...outcome, alreadyOpen: false };
});
