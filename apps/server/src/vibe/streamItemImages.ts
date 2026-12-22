import type { OrchestrationEvent, VibeItemId, VibeItemImagesResult } from "@t3tools/contracts";
import { toolResultImageAttachmentId } from "@t3tools/shared/filePreview";
import { vibeItemIdForThread } from "@t3tools/shared/vibe";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

function isItemImageEvent(itemId: VibeItemId, event: OrchestrationEvent): boolean {
  if (event.type === "thread.message-sent") {
    return (
      event.payload.role === "assistant" &&
      event.payload.messageId.startsWith("agent-image:") &&
      vibeItemIdForThread(event.payload.threadId) === itemId
    );
  }
  if (event.type === "thread.activity-appended") {
    return (
      event.payload.activity.kind === "tool.completed" &&
      vibeItemIdForThread(event.payload.threadId) === itemId &&
      toolResultImageAttachmentId(event.payload.activity.payload) !== null
    );
  }
  return false;
}

// Only the persisted item query decides which chats and attachments are visible.
// Subscribe before the initial read so a post during that read is not lost.
export function streamItemImages<E>(
  itemId: VibeItemId,
  events: Stream.Stream<OrchestrationEvent>,
  read: Effect.Effect<VibeItemImagesResult, E>,
) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const changes = yield* Queue.sliding<void>(1);
      yield* Effect.forkScoped(
        events.pipe(
          Stream.filter((event) => isItemImageEvent(itemId, event)),
          Stream.runForEach(() => Queue.offer(changes, undefined)),
        ),
        { startImmediately: true },
      );
      return Stream.concat(
        Stream.fromEffect(read),
        Stream.fromQueue(changes).pipe(Stream.mapEffect(() => read)),
      );
    }),
  );
}
