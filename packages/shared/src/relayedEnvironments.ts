import { EnvironmentId, ThreadId } from "@t3tools/contracts";

const REMOTE_THREAD_ID_PREFIX = "remote:";

/**
 * How a chat on another computer is named on this one, wherever a thread id is
 * recorded: a message's sender, or the chat that opened a thread. Being a
 * different id means it can never pass for a local chat, the orchestrator
 * included, so a message from another computer is always "another chat" to the
 * approval rules.
 *
 * `upstreamDepth` is how many chats the request had already passed through when
 * it left that computer, which keeps the relay limit counting across computers.
 */
export const makeRemoteThreadId = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  upstreamDepth = 0,
): ThreadId =>
  ThreadId.make(
    `${REMOTE_THREAD_ID_PREFIX}${encodeURIComponent(environmentId)}:${upstreamDepth}:${threadId}`,
  );

/** The computer and chat behind a {@link makeRemoteThreadId}, or null for a local or malformed id. */
export const parseRemoteThreadId = (
  id: string,
): {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly upstreamDepth: number;
} | null => {
  if (!id.startsWith(REMOTE_THREAD_ID_PREFIX)) return null;
  const match = /^([^:]+):(\d+):(.+)$/su.exec(id.slice(REMOTE_THREAD_ID_PREFIX.length));
  if (match === null) return null;
  const [, rawEnvironmentId, upstreamDepth, threadId] = match;
  if (rawEnvironmentId === undefined || upstreamDepth === undefined || threadId === undefined) {
    return null;
  }
  let decodedEnvironmentId: string;
  try {
    decodedEnvironmentId = decodeURIComponent(rawEnvironmentId);
  } catch {
    return null;
  }
  if (decodedEnvironmentId.trim().length === 0) return null;
  return {
    environmentId: EnvironmentId.make(decodedEnvironmentId),
    threadId: ThreadId.make(threadId),
    upstreamDepth: Number(upstreamDepth),
  };
};
