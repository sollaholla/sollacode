import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createBulkResumeStore } from "./bulkResumeState";

describe("createBulkResumeStore", () => {
  it("tracks queued bulk resume environments and stops all of them cleanly", async () => {
    const store = createBulkResumeStore();
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.start({
      count: 3,
      mode: "switch",
      environmentIds: [envA, envB, envA],
    });

    expect(store.getSnapshot()).toEqual({
      count: 3,
      mode: "switch",
      environmentIds: [envA, envB],
    });
    expect(listener).toHaveBeenCalledTimes(1);

    const stopEnv = vi.fn(async () => true);
    const result = await store.stop(stopEnv);

    expect(result).toEqual({ allSucceeded: true });
    expect(stopEnv).toHaveBeenCalledTimes(2);
    expect(stopEnv).toHaveBeenNthCalledWith(1, envA);
    expect(stopEnv).toHaveBeenNthCalledWith(2, envB);
    expect(store.getSnapshot()).toBeNull();

    unsubscribe();
  });

  it("retains only failed environments so the user can retry stopping them", async () => {
    const store = createBulkResumeStore();
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");

    store.start({
      count: 2,
      mode: "resume",
      environmentIds: [envA, envB],
    });

    const stopEnv = vi.fn(async (envId: EnvironmentId) => envId === envA);
    const first = await store.stop(stopEnv);
    expect(first).toEqual({ allSucceeded: false });
    expect(store.getSnapshot()).toEqual({
      count: 2,
      mode: "resume",
      environmentIds: [envB],
    });

    const retry = await store.stop(async () => true);
    expect(retry).toEqual({ allSucceeded: true });
    expect(store.getSnapshot()).toBeNull();
  });

  it("dismisses without cancelling queued server work", () => {
    const store = createBulkResumeStore();
    const envA = EnvironmentId.make("env-a");
    store.start({ count: 1, mode: "resume", environmentIds: [envA] });
    store.dismiss();
    expect(store.getSnapshot()).toBeNull();
  });
});
