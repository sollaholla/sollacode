import { ProjectId, ThreadId, VibeItemId, type VibeBoardSnapshot } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { it, expect } from "vite-plus/test";
import { resolveVibeActiveComposerLockFromBoardResult as resolve } from "./useVibeActiveComposerLock";

it("recomputes assignment from the latest board after reconnect and chat switches", () => {
  const itemId = VibeItemId.make("test");
  const projectId = ProjectId.make("p");
  const workerThreadId = ThreadId.make("vibe-item:test:2");
  const reviewerThreadId = ThreadId.make("vibe-review:test:2");
  const snapshot = (status: string) =>
    AsyncResult.success({
      board: { projectId },
      items: [{ itemId, status, workerThreadId, advisorThreadId: null }],
      reviews: [{ itemId, status: "running", reviewerThreadId }],
    } as unknown as VibeBoardSnapshot);
  const state = { threadId: reviewerThreadId, projectId, boardResult: snapshot("reviewing") };
  expect(resolve(state)?.role).toBe("reviewer");
  expect(resolve({ ...state, threadId: workerThreadId })).toBeNull();
  expect(resolve({ ...state, threadId: ThreadId.make("vibe-review:test:1") })).toBeNull();
  expect(resolve({ ...state, projectId: ProjectId.make("other") })).toBeNull();
  expect(resolve({ ...state, boardResult: AsyncResult.initial() })).toBeNull();
  expect(resolve({ ...state, boardResult: snapshot("waiting-resource") })?.message).toContain(
    "host resource",
  );
  for (const status of ["done", "needs-you", "queued", "working"])
    expect(resolve({ ...state, boardResult: snapshot(status) })).toBeNull();
  expect(
    resolve({ ...state, threadId: workerThreadId, boardResult: snapshot("working") })?.role,
  ).toBe("builder");
});
