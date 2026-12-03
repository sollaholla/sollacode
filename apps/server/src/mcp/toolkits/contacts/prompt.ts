import {
  ApprovalRequestId,
  CommandId,
  EventId,
  type ThreadId,
  type TurnId,
  type UserInputQuestion,
} from "@t3tools/contracts";
import {
  CONTACT_CHANGE_APPROVE_CHOICE,
  CONTACT_CHANGE_DENY_CHOICE,
  CONTACT_CHANGE_QUESTION_ID,
  CONTACT_CHANGE_REQUEST_ID_PREFIX,
  type ContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";

export interface ContactChangePromptScope {
  readonly threadId: ThreadId;
  readonly turnId: TurnId | null;
}

export class ContactChangePrompt extends Context.Service<
  ContactChangePrompt,
  {
    readonly request: (
      proposal: ContactChangeRequest,
      scope: ContactChangePromptScope,
    ) => Effect.Effect<{ readonly status: "pending"; readonly requestId: ApprovalRequestId }>;
  }
>()("t3/mcp/toolkits/contacts/prompt/ContactChangePrompt") {}

/**
 * Intentionally keeps the plain question text free of personal details besides
 * the contact's name so notifications, inbox previews, and fallback renderers
 * never expose phone numbers, birthdays, addresses, or notes unblurred.
 */
export function contactChangeQuestion(proposal: ContactChangeRequest): UserInputQuestion {
  const verb = proposal.action === "add" ? "Add new contact" : "Update contact";
  return {
    id: CONTACT_CHANGE_QUESTION_ID,
    header: proposal.action === "add" ? "New Contact" : "Update Contact",
    question: `${verb}: ${proposal.displayName}`,
    options: [
      {
        label: CONTACT_CHANGE_APPROVE_CHOICE,
        description:
          proposal.action === "add"
            ? "Save this new contact to macOS Contacts."
            : "Apply these updates to macOS Contacts.",
      },
      {
        label: CONTACT_CHANGE_DENY_CHOICE,
        description: "Dismiss without changing Contacts.",
      },
    ],
    multiSelect: false,
  };
}

export const makeLayer = () =>
  Layer.effect(
    ContactChangePrompt,
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto;
      const orchestrationEngine = yield* OrchestrationEngineService;

      const nextId = Effect.fn("ContactChangePrompt.nextId")(function* (prefix: string) {
        const uuid = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
        return `${prefix}:${uuid}`;
      });

      const request: ContactChangePrompt["Service"]["request"] = Effect.fn(
        "ContactChangePrompt.request",
      )(function* (proposal, scope) {
        const requestId = ApprovalRequestId.make(
          yield* nextId(CONTACT_CHANGE_REQUEST_ID_PREFIX.slice(0, -1)),
        );
        const createdAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
        const commandId = CommandId.make(yield* nextId("server:contact-change:requested"));
        const eventId = EventId.make(yield* nextId("contact-change:requested"));
        yield* orchestrationEngine
          .dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: scope.threadId,
            activity: {
              id: eventId,
              tone: "approval",
              kind: "user-input.requested",
              summary:
                proposal.action === "add"
                  ? `Contact suggestion: add ${proposal.displayName}`
                  : `Contact suggestion: update ${proposal.displayName}`,
              payload: {
                requestId,
                questions: [contactChangeQuestion(proposal)],
                contactChangeRequest: proposal,
              },
              turnId: null,
              createdAt,
            },
            createdAt,
          })
          .pipe(Effect.orDie);

        // Stop the active turn once the card exists so the agent waits cleanly
        // until the user approves or declines from desktop, web, mobile, or Spark.
        if (scope.turnId !== null) {
          yield* orchestrationEngine
            .dispatch({
              type: "thread.turn.interrupt",
              commandId: CommandId.make(yield* nextId("server:contact-change:interrupt")),
              threadId: scope.threadId,
              turnId: scope.turnId,
              createdAt,
            })
            .pipe(Effect.orDie);
        }
        return { status: "pending" as const, requestId };
      });

      return ContactChangePrompt.of({ request });
    }),
  );

export const layer = makeLayer();
