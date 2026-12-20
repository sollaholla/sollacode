import { isVibeWorkerThreadId } from "@t3tools/contracts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as UserQuestionPrompt from "./prompt.ts";
import { UserQuestionToolkit } from "./tools.ts";
import {
  UserQuestionOperationFailedError,
  UserQuestionThreadNotFoundError,
  type UserQuestionInput,
} from "./types.ts";

export const handleUserQuestion = Effect.fn("UserQuestion.handle")(function* (
  input: UserQuestionInput,
) {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const projection = yield* ProjectionSnapshotQuery;
  const thread = yield* projection.getThreadShellById(invocation.threadId).pipe(
    Effect.mapError(
      () =>
        new UserQuestionOperationFailedError({
          threadId: invocation.threadId,
        }),
    ),
  );
  if (Option.isNone(thread)) {
    return yield* new UserQuestionThreadNotFoundError({
      threadId: invocation.threadId,
    });
  }

  const prompt = yield* UserQuestionPrompt.UserQuestionPrompt;
  const settings = yield* ServerSettingsService;
  const enabled =
    isVibeWorkerThreadId(invocation.threadId) &&
    (yield* settings.getSettings.pipe(
      Effect.map((s) => s.askFewerQuestionsEnabled === true),
      Effect.orElseSucceed(() => false),
    ));
  const outcome = yield* prompt.request(input, {
    threadId: invocation.threadId,
    ...(enabled && projection.getThreadQuestionHistory
      ? {
          history: projection
            .getThreadQuestionHistory(invocation.threadId)
            .pipe(
              Effect.mapError(
                () => new UserQuestionOperationFailedError({ threadId: invocation.threadId }),
              ),
            ),
        }
      : {}),
    turnId: thread.value.session?.activeTurnId ?? thread.value.latestTurn?.turnId ?? null,
  });

  if (outcome.status === "answered") return outcome;
  return {
    status: outcome.status,
    requestId: outcome.requestId,
    message:
      "The user has this question card. Do not retry it or repeat the questions in prose. End the turn now; in Agent mode emit AGENT_STOP.",
  };
});

export const UserQuestionToolkitHandlersLive = UserQuestionToolkit.toLayer({
  ask_user_question: handleUserQuestion,
});
