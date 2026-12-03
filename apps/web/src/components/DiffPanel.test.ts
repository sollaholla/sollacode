import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./DiffWorkerPoolProvider", () => ({
  DiffWorkerPoolProvider: () => null,
}));

import { resolveDiffPanelThreadRef } from "./DiffPanel";

describe("resolveDiffPanelThreadRef", () => {
  const agentThreadRef = {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("agent-thread-1"),
  };
  const routeThreadRef = {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("route-thread-1"),
  };

  it("uses the explicit threadRef on routes without threadId params such as agent views", () => {
    expect(resolveDiffPanelThreadRef(agentThreadRef, null)).toEqual(agentThreadRef);
    expect(resolveDiffPanelThreadRef(agentThreadRef, routeThreadRef)).toEqual(agentThreadRef);
  });

  it("falls back to the route threadRef when no explicit threadRef is provided", () => {
    expect(resolveDiffPanelThreadRef(undefined, routeThreadRef)).toEqual(routeThreadRef);
    expect(resolveDiffPanelThreadRef(null, routeThreadRef)).toEqual(routeThreadRef);
    expect(resolveDiffPanelThreadRef(undefined, null)).toBeNull();
  });
});
