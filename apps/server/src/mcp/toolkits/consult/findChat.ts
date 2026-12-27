import type { EnvironmentId, RelayedEnvironmentSource, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ServerEnvironment } from "../../../environment/ServerEnvironment.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { RelayedEnvironments } from "../../../relay/RelayedEnvironments.ts";
import { ANOTHER_CHAT_LABEL, COMPUTER_LIST_TIMEOUT_MS, failed } from "./context.ts";
import { callConnectedComputer } from "./remoteClient.ts";
import { WorkspaceConsultFailedError, WorkspaceConsultNotFoundError } from "./types.ts";

export interface FoundChat {
  readonly threadId: ThreadId;
  readonly title: string;
  /** `null` for a chat on this computer. */
  readonly environmentId: EnvironmentId | null;
  readonly computer: string | null;
}

/**
 * Looks up one open chat by its id, here or on a connected computer, without writing to it. An
 * archived or deleted chat is not found. Without `environmentId`, a chat that is not here is looked
 * for on every connected computer.
 */
export const findChat = Effect.fn("WorkspaceConsult.findChat")(function* (input: {
  readonly callerThreadId: ThreadId;
  readonly threadId: ThreadId;
  readonly environmentId?: EnvironmentId | null | undefined;
}) {
  const { callerThreadId, threadId } = input;
  const environment = yield* ServerEnvironment;
  const relays = yield* RelayedEnvironments;
  const here = yield* environment.getEnvironmentId;
  const wanted = input.environmentId ?? null;
  const notFound = new WorkspaceConsultNotFoundError({ kind: "open chat", id: threadId });

  if (wanted === null || wanted === here) {
    const projection = yield* ProjectionSnapshotQuery;
    const shell = yield* projection
      .getThreadShellById(threadId)
      .pipe(Effect.mapError(failed("looking for the chat")));
    if (Option.isSome(shell) && shell.value.archivedAt === null) {
      const found: FoundChat = {
        threadId,
        title: shell.value.title,
        environmentId: null,
        computer: null,
      };
      return found;
    }
    if (wanted !== null || Option.isSome(shell)) return yield* notFound;
  }

  const lookIn = (source: RelayedEnvironmentSource) =>
    environment.getDescriptor.pipe(
      Effect.flatMap(({ label }) =>
        callConnectedComputer(
          source,
          {
            input: { action: "list_threads" },
            caller: {
              environmentId: here,
              computer: label,
              threadId: callerThreadId,
              label: ANOTHER_CHAT_LABEL,
              upstreamDepth: 0,
              waitingThreadIds: [],
              delegated: false,
            },
          },
          COMPUTER_LIST_TIMEOUT_MS,
        ),
      ),
      Effect.map((result): FoundChat | null => {
        const row = result.threads?.find((thread) => thread.threadId === threadId);
        return row === undefined
          ? null
          : {
              threadId,
              title: row.title,
              environmentId: source.environmentId,
              computer: source.label,
            };
      }),
    );

  if (wanted !== null) {
    const source = yield* relays.get(wanted);
    if (Option.isNone(source)) {
      return yield* new WorkspaceConsultNotFoundError({ kind: "connected computer", id: wanted });
    }
    return (yield* lookIn(source.value)) ?? (yield* notFound);
  }
  const answers = yield* Effect.forEach(
    yield* relays.sources,
    (source) =>
      lookIn(source).pipe(
        Effect.map((chat) => ({ chat, unreachable: null })),
        Effect.catch(() => Effect.succeed({ chat: null, unreachable: source.label })),
      ),
    { concurrency: "unbounded" },
  );
  const chat = answers.find((answer) => answer.chat !== null)?.chat;
  if (chat) return chat;
  const unreachable = answers.flatMap((answer) => answer.unreachable ?? []);
  if (unreachable.length > 0) {
    return yield* new WorkspaceConsultFailedError({
      operation: `looking for the chat ${threadId}`,
      detail: `it is not on this computer, and ${unreachable.join(", ")} could not be reached`,
    });
  }
  return yield* notFound;
});
