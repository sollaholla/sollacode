import { ProjectId, ThreadId, VibeItemId, type VibeBoardSnapshot } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { it, expect } from "vite-plus/test";
import { resolveVibeActiveComposerLockFromBoardResult as resolve } from "./useVibeActiveComposerLock";

it("recomputes assignment from the latest board after reconnect and chat switches", () => {
  const itemId = VibeItemId.make("test");
  const projectId = ProjectId.make("p");
  const workerThreadId = ThreadId.make("vibe-item:test:2");
  const reviewerThreadId = ThreadId.make("vibe-review:test:2");
  const snapshot = (status: string, assigned = true) =>
    AsyncResult.success({
      board: { projectId },
      items: [
        { itemId, status, workerThreadId: assigned ? workerThreadId : null, advisorThreadId: null },
      ],
      reviews: assigned ? [{ itemId, status: "running", reviewerThreadId }] : [],
    } as unknown as VibeBoardSnapshot);
  const state = { threadId: reviewerThreadId, projectId, boardResult: snapshot("reviewing") };
  expect(resolve(state)).toBeNull();
  expect(resolve({ ...state, threadId: workerThreadId })?.role).toBe("reviewer");
  expect(resolve({ ...state, threadId: ThreadId.make("vibe-review:test:1") })?.role).toBe(
    "reviewer",
  );
  expect(resolve({ ...state, threadId: ThreadId.make("vibe-item:other:2") })).toBeNull();
  const worker = { ...state, threadId: workerThreadId };
  expect(resolve({ ...worker, projectId: ProjectId.make("other") })).toBeNull();
  expect(resolve({ ...worker, boardResult: AsyncResult.initial() })).toBeNull();
  expect(resolve({ ...worker, boardResult: snapshot("waiting-resource") })?.message).toContain(
    "host resource",
  );
  expect(resolve({ ...state, boardResult: snapshot("waiting-resource") })).toBeNull();
  for (const status of ["done", "needs-you", "queued"])
    expect(resolve({ ...worker, boardResult: snapshot(status) })).toBeNull();
  for (const status of ["working", "reviewing", "waiting-resource"])
    expect(resolve({ ...state, boardResult: snapshot(status, false) })).toBeNull();
  expect(resolve({ ...state, boardResult: snapshot("working") })?.role).toBe("builder");
  const working = { ...worker, boardResult: snapshot("working") };
  expect(resolve(working)).toBeNull();
  for (const id of [
    "vibe-item:test:1",
    "vibe-advisor:test",
    "vibe-review:test:1",
    "vibe-release:test:deadbeef",
    "vibe-release:test:e1234567",
  ]) {
    expect(resolve({ ...working, threadId: ThreadId.make(id) })?.role).toBe("builder");
  }
  for (const id of [
    "vibe-release:p",
    "vibe-release:p:e1",
    "vibe-release:other:deadbeef",
    "vibe-deploy:test:1",
    "ordinary",
  ]) {
    expect(resolve({ ...working, threadId: ThreadId.make(id) })).toBeNull();
  }
});
