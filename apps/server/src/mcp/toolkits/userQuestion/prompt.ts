import * as Semaphore from "effect/Semaphore";
import { matchingDecision, type QuestionHistory } from "../../../vibe/decisionHistory.ts";
import {
  ApprovalRequestId,
  CommandId,
  EventId,
  type ThreadId,
  type TurnId,
  type UserInputQuestion,
} from "@t3tools/contracts";
import {
  isPersonOnlyQuestionRequestId,
  PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX,
  USER_QUESTION_REQUEST_ID_PREFIX,
} from "@t3tools/shared/userQuestionPrompt";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import type { UserQuestionInput, UserQuestionOperationFailedError } from "./types.ts";

export type UserQuestionPromptOutcome =
  | { readonly status: "answered"; readonly requestId: ApprovalRequestId; readonly message: string }
  | {
      readonly status: "pending";
      readonly requestId: ApprovalRequestId;
    };

export interface UserQuestionPromptScope {
  readonly threadId: ThreadId;
  readonly turnId: TurnId | null;
  readonly history?: Effect.Effect<QuestionHistory, UserQuestionOperationFailedError>;
}

export class UserQuestionPrompt extends Context.Service<
  UserQuestionPrompt,
  {
    readonly request: (
      input: UserQuestionInput,
      scope: UserQuestionPromptScope,
    ) => Effect.Effect<UserQuestionPromptOutcome, UserQuestionOperationFailedError>;
  }
>()("t3/mcp/toolkits/userQuestion/prompt/UserQuestionPrompt") {}

export function toUserInputQuestionsFromTool(
  input: UserQuestionInput,
): ReadonlyArray<UserInputQuestion> {
  const seenIds = new Set<string>();
  return input.questions.map((item, index) => {
    let candidateId = item.id?.trim() || `q${index + 1}`;
    if (seenIds.has(candidateId)) {
      candidateId = `${candidateId}_${index + 1}`;
    }
    seenIds.add(candidateId);
    const options = (item.options ?? []).map((option) => {
      const label = option.label.trim();
      return {
        label,
        description: option.description?.trim() || label,
      };
    });
    return {
      id: candidateId,
      header: item.header?.trim() || "Question",
      question: item.question.trim(),
      options,
      multiSelect: item.multiSelect === true && options.length > 0,
    };
  });
}

export const makeLayer = () =>
  Layer.effect(
    UserQuestionPrompt,
    Effect.gen(function* () {
      const crypto = yield* Crypto.Crypto;
      const orchestrationEngine = yield* OrchestrationEngineService;

      const nextId = Effect.fn("UserQuestionPrompt.nextId")(function* (prefix: string) {
        const uuid = yield* crypto.randomUUIDv4.pipe(Effect.orDie);
        return `${prefix}:${uuid}`;
      });

      const cardLock = yield* Semaphore.make(1);
      const request: UserQuestionPrompt["Service"]["request"] = Effect.fn(
        "UserQuestionPrompt.request",
      )(function* (input, scope) {
        const requestId = ApprovalRequestId.make(
          yield* nextId(
            (input.personOnly
              ? PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX
              : USER_QUESTION_REQUEST_ID_PREFIX
            ).slice(0, -1),
          ),
        );
        const decisionScope = scope.history ? input.decisionScope : undefined;
        const questions = toUserInputQuestionsFromTool(input).map((q) =>
          decisionScope
            ? {
                ...q,
                question:
                  q.question +
                  "\nTarget: " +
                  decisionScope.target +
                  " · Revision: " +
                  decisionScope.revision,
              }
            : q,
        );
        if (scope.history) {
          const prior = matchingDecision(yield* scope.history, questions, decisionScope);
          // Something other than the person may have settled, or may yet settle,
          // an ordinary card, so it never stands in for a person-only one.
          if (prior && (!input.personOnly || isPersonOnlyQuestionRequestId(prior.requestId))) {
            return prior;
          }
        }
        const createdAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));

        yield* orchestrationEngine
          .dispatch({
            type: "thread.activity.append",
            commandId: CommandId.make(yield* nextId("server:user-question:requested")),
            threadId: scope.threadId,
            activity: {
              id: EventId.make(yield* nextId("user-question:requested")),
              tone: "info",
              kind: "user-input.requested",
              summary: "User input requested",
              payload: {
                requestId,
                questions,
                ...(decisionScope ? { decisionScope } : {}),
              },
              // The user answers after this MCP call and turn end, so the
              // durable request is not owned by the current turn.
              turnId: null,
              createdAt,
            },
            createdAt,
          })
          .pipe(Effect.orDie);

        // Interrupt the active turn right after posting the card so the agent
        // does not retry or repeat the question in prose while waiting for the
        // user; answering the card starts a fresh turn carrying the answers.
        if (scope.turnId !== null) {
          const interruptAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
          yield* orchestrationEngine
            .dispatch({
              type: "thread.turn.interrupt",
              commandId: CommandId.make(yield* nextId("server:user-question:interrupt")),
              threadId: scope.threadId,
              turnId: scope.turnId,
              createdAt: interruptAt,
            })
            .pipe(Effect.orDie);
        }

        return { status: "pending" as const, requestId };
      });

      return UserQuestionPrompt.of({
        request: (input, scope) =>
          scope.history ? cardLock.withPermits(1)(request(input, scope)) : request(input, scope),
      });
    }),
  );

export const layer = makeLayer();
