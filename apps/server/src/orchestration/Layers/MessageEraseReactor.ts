/**
 * Erasing a message for good, after the projection has dropped it: the
 * provider session is stopped so the live CLI lets go of the text, the CLI
 * transcripts on this computer are scrubbed, and then every database copy is
 * blanked. The database goes last because the scrub needs the text to find
 * it; an erasure a restart cut short is finished on the next start.
 *
 * The text is never logged: only counts are.
 */
import { ThreadId } from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { MESSAGE_ERASED_ACTIVITY_KIND, erasedMessageId } from "@t3tools/shared/messageErase";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  blankErasedMessage,
  listUnfinishedMessageErasures,
  readErasedMessageContent,
  type MessageErasureTarget,
} from "../../persistence/MessageErasure.ts";
import { followUpSuggestionCopies } from "../../composer/FollowUpSuggestions.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { scrubTranscripts, transcriptRoots } from "../../provider/transcriptScrub.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  MessageEraseReactor,
  type MessageEraseReactorShape,
} from "../Services/MessageEraseReactor.ts";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* OrchestrationEngineService;
  const providerService = yield* ProviderService;

  const erase = Effect.fn("MessageEraseReactor.erase")(function* (target: MessageErasureTarget) {
    const content = yield* readErasedMessageContent(target).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    // A live CLI holds the text in memory and would send it again; its next
    // turn resumes from the scrubbed transcript instead. Side chats forked
    // after the message were handed a copy of it with their history.
    const forkedSideChats =
      content.createdAt === null
        ? []
        : yield* sql<{ readonly threadId: string }>`
            SELECT thread_id AS "threadId" FROM projection_threads
            WHERE side_chat_parent_thread_id = ${target.threadId}
              AND deleted_at IS NULL
              AND created_at >= ${content.createdAt}
          `.pipe(Effect.orElseSucceed(() => []));
    for (const threadId of [target.threadId, ...forkedSideChats.map((row) => row.threadId)]) {
      const targetThreadId = ThreadId.make(threadId);
      yield* providerService
        .interruptTurn({ threadId: targetThreadId })
        .pipe(Effect.timeout("2 seconds"), Effect.ignoreCause({ log: false }));
      yield* providerService
        .stopSession({ threadId: targetThreadId })
        .pipe(Effect.timeout("10 seconds"), Effect.ignoreCause({ log: false }));
    }
    const texts = [...content.texts, ...content.answers];
    // Solla's own helper sessions may hold reshaped copies (follow-up suggestions).
    const transcriptTexts = [...texts, ...content.texts.flatMap(followUpSuggestionCopies)];
    if (texts.length > 0) {
      const sinceMs = content.createdAt === null ? 0 : Date.parse(content.createdAt) || 0;
      const result = yield* Effect.tryPromise(() =>
        scrubTranscripts({ roots: transcriptRoots(), texts: transcriptTexts, sinceMs }),
      );
      // Counts only: the text itself never reaches a log.
      yield* (result.matches === 0 ? Effect.logWarning : Effect.logInfo)(
        result.matches === 0
          ? "message-erase.no-transcript-match"
          : "message-erase.transcripts-scrubbed",
        { threadId: target.threadId, filesChanged: result.filesChanged, matches: result.matches },
      );
    }
    yield* blankErasedMessage(target, content).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  });

  const eraseSafely = (target: MessageErasureTarget) =>
    erase(target).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        // The row stays unfinished, so the next start tries again.
        return Effect.logWarning("message-erase.failed", {
          threadId: target.threadId,
          cause: Cause.pretty(cause),
        });
      }),
    );

  const worker = yield* makeDrainableWorker(eraseSafely);

  const start: MessageEraseReactorShape["start"] = Effect.fn("start")(function* () {
    yield* Effect.forkScoped(
      Stream.runForEach(engine.streamDomainEvents, (event) => {
        if (event.type !== "thread.activity-appended") return Effect.void;
        if (event.payload.activity.kind !== MESSAGE_ERASED_ACTIVITY_KIND) return Effect.void;
        const messageId = erasedMessageId(event.payload.activity.payload);
        if (messageId === null) return Effect.void;
        return worker.enqueue({ threadId: event.payload.threadId, messageId });
      }),
    );
    const unfinished = yield* listUnfinishedMessageErasures().pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.catch((cause) =>
        Effect.logWarning("message-erase.list-unfinished-failed", { cause }).pipe(
          Effect.as<ReadonlyArray<MessageErasureTarget>>([]),
        ),
      ),
    );
    yield* Effect.forEach(unfinished, (target) => worker.enqueue(target), { discard: true });
  });

  return { start, drain: worker.drain } satisfies MessageEraseReactorShape;
});

export const MessageEraseReactorLive = Layer.effect(MessageEraseReactor, make);
