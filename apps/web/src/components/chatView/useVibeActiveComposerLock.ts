import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ProjectId, ThreadId, VibeBoardSnapshot } from "@t3tools/contracts";
import {
  isVibeRoleComposerLockCandidateThreadId,
  resolveVibeActiveComposerLockForThread,
  vibeComposerItemId,
  type VibeActiveComposerLock,
} from "@t3tools/shared/vibe";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useEffect, useMemo, useRef } from "react";

import { vibeEnvironment } from "../../state/vibe";

const NOOP_VIBE_BOARD_ATOM = Atom.make<AsyncResult.AsyncResult<VibeBoardSnapshot, unknown>>(
  AsyncResult.initial(),
);

export function resolveVibeActiveComposerLockFromBoardResult(input: {
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly boardResult: AsyncResult.AsyncResult<VibeBoardSnapshot, unknown>;
}): VibeActiveComposerLock | null {
  const { projectId, threadId, boardResult } = input;
  if (projectId === null || threadId === null) {
    return null;
  }
  if (!isVibeRoleComposerLockCandidateThreadId(threadId)) {
    return null;
  }
  if (AsyncResult.isFailure(boardResult) && !boardResult.waiting) {
    return null;
  }
  const snapshot = Option.getOrNull(AsyncResult.value(boardResult));
  if (snapshot === null || snapshot.board.projectId !== projectId) {
    return null;
  }
  return resolveVibeActiveComposerLockForThread({
    threadId,
    items: snapshot.items,
    reviews: snapshot.reviews,
  });
}

export function useVibeActiveComposerLock(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly connectionPhase: EnvironmentConnectionPhase | null;
}): VibeActiveComposerLock | null {
  const { environmentId, projectId, threadId, connectionPhase } = input;
  // Only this chat's item is needed; the whole board can be megabytes.
  const itemId = threadId === null ? null : vibeComposerItemId(threadId);
  const shouldSubscribe =
    environmentId !== null && projectId !== null && threadId !== null && itemId !== null;

  const boardAtom = useMemo(
    () =>
      shouldSubscribe
        ? vibeEnvironment.board({ environmentId, input: { projectId, itemId } })
        : NOOP_VIBE_BOARD_ATOM,
    [environmentId, itemId, projectId, shouldSubscribe],
  );
  const boardResult = useAtomValue(boardAtom);
  const refreshBoard = useAtomRefresh(boardAtom);

  const previousPhaseRef = useRef<{
    readonly key: string | null;
    readonly phase: EnvironmentConnectionPhase | null;
  }>({ key: null, phase: null });

  useEffect(() => {
    const key = shouldSubscribe ? `${environmentId}:${projectId}` : null;
    const previous = previousPhaseRef.current;
    previousPhaseRef.current = { key, phase: connectionPhase };
    if (
      key !== null &&
      previous.key === key &&
      previous.phase !== null &&
      previous.phase !== "available" &&
      connectionPhase === "available"
    ) {
      refreshBoard();
    }
  }, [connectionPhase, environmentId, projectId, refreshBoard, shouldSubscribe]);

  return useMemo(
    () =>
      shouldSubscribe
        ? resolveVibeActiveComposerLockFromBoardResult({
            projectId,
            threadId,
            boardResult,
          })
        : null,
    [boardResult, projectId, shouldSubscribe, threadId],
  );
}
