import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { isSharedHost } from "../../../provider/Layers/sharedConversationProtocol.ts";
import { sharedHostOwnsChat } from "../../../provider/sharedConversationRegistry.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  SharedEvidenceReadError,
  getActiveSharedToolResultStore,
  type SharedToolResultStore,
} from "../../SharedToolResultStore.ts";
import { SharedEvidenceToolkit } from "./tools.ts";
import {
  ReadSharedEvidenceError,
  type ReadSharedEvidenceInput,
  type ReadSharedEvidenceResult,
} from "./types.ts";

export const resolveEvidenceCallerThread = (input: {
  readonly invocationThreadId: ThreadId;
  readonly requestedChatId?: string | undefined;
  readonly ownsChat?: (hostThreadId: ThreadId, targetThreadId: ThreadId) => boolean;
}): Effect.Effect<ThreadId, ReadSharedEvidenceError> =>
  Effect.suspend(() => {
    const owns = input.ownsChat ?? sharedHostOwnsChat;
    const rawRequested = input.requestedChatId?.trim();
    if (isSharedHost(input.invocationThreadId)) {
      if (!rawRequested) {
        return Effect.fail(
          new ReadSharedEvidenceError({
            code: "invalid_request",
            detail:
              "When calling read_shared_evidence natively from a shared host session, pass the owning chatId.",
          }),
        );
      }
      if (isSharedHost(rawRequested)) {
        return Effect.fail(
          new ReadSharedEvidenceError({
            code: "cross_chat_forbidden",
            detail: "Cannot target a shared host session directly; specify a logical chatId.",
          }),
        );
      }
      const targetThreadId = ThreadId.make(rawRequested);
      if (!owns(input.invocationThreadId, targetThreadId)) {
        return Effect.fail(
          new ReadSharedEvidenceError({
            code: "cross_chat_forbidden",
            detail: "Refused cross-chat evidence retrieval for a chat not owned by this host.",
          }),
        );
      }
      return Effect.succeed(targetThreadId);
    }

    if (rawRequested && rawRequested !== input.invocationThreadId) {
      return Effect.fail(
        new ReadSharedEvidenceError({
          code: "cross_chat_forbidden",
          detail: "Cross-chat evidence retrieval is forbidden: chatId must match the current chat.",
        }),
      );
    }
    return Effect.succeed(input.invocationThreadId);
  });

export const handleReadSharedEvidenceWithStore = (
  store: SharedToolResultStore,
  input: ReadSharedEvidenceInput,
): Effect.Effect<
  ReadSharedEvidenceResult,
  ReadSharedEvidenceError,
  McpInvocationContext.McpInvocationContext
> =>
  Effect.gen(function* () {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const callerThreadId = yield* resolveEvidenceCallerThread({
      invocationThreadId: invocation.threadId,
      requestedChatId: input.chatId,
    });
    return yield* Effect.try({
      try: (): ReadSharedEvidenceResult => {
        const page = store.readEvidence({
          evidenceId: input.evidenceId,
          callerThreadId,
          callerSessionId: invocation.providerSessionId,
          mode: input.mode,
          page: input.page,
          byteOffset: input.byteOffset,
          maxBytes: input.maxBytes,
          startLine: input.startLine,
          endLine: input.endLine,
          query: input.query,
        });
        return {
          evidenceId: page.evidenceId,
          kind: page.kind,
          mimeType: page.mimeType,
          sha256: page.sha256,
          totalBytes: page.totalBytes,
          totalLines: page.totalLines,
          byteOffset: page.byteOffset,
          nextByteOffset: page.nextByteOffset,
          page: page.page,
          totalPages: page.totalPages,
          hasMore: page.hasMore,
          content: page.content,
          ...(page.imageBase64 !== undefined ? { imageBase64: page.imageBase64 } : {}),
          ...(page.width !== undefined ? { width: page.width } : {}),
          ...(page.height !== undefined ? { height: page.height } : {}),
          ...(page.matches !== undefined ? { matches: page.matches } : {}),
        };
      },
      catch: (cause) =>
        cause instanceof SharedEvidenceReadError
          ? new ReadSharedEvidenceError({ code: cause.code, detail: cause.detail })
          : new ReadSharedEvidenceError({
              code: "invalid_request",
              detail: cause instanceof Error ? cause.message : String(cause),
            }),
    });
  });

export const handleReadSharedEvidence = Effect.fn("SharedEvidenceToolkit.readSharedEvidence")(
  function* (input: ReadSharedEvidenceInput) {
    return yield* handleReadSharedEvidenceWithStore(getActiveSharedToolResultStore(), input);
  },
);

export const SharedEvidenceToolkitHandlersLive = SharedEvidenceToolkit.toLayer({
  read_shared_evidence: handleReadSharedEvidence,
});
