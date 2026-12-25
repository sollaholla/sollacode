import { describe, expect, it } from "vite-plus/test";

import { browserProfileOwnersKey } from "./browserProfileOwners.ts";

const inventory = {
  projects: [
    { projectId: "project-a", threadIds: ["t1"] },
    { projectId: "project-b", threadIds: [] },
  ],
  agentRootThreadIds: ["agent-a", "agent-b"],
  hostedEnvironmentIds: ["env-1", "env-2"],
};

describe("browserProfileOwnersKey", () => {
  it("ignores order and threads, which do not change who owns a profile", () => {
    expect(
      browserProfileOwnersKey({
        projects: [{ projectId: "project-b" }, { projectId: "project-a" }],
        agentRootThreadIds: ["agent-b", "agent-a"],
        hostedEnvironmentIds: ["env-2", "env-1"],
      }),
    ).toBe(browserProfileOwnersKey(inventory));
  });

  it.each([
    ["a project is added", { projects: [...inventory.projects, { projectId: "project-c" }] }],
    ["a project is removed", { projects: inventory.projects.slice(1) }],
    ["an agent is added", { agentRootThreadIds: ["agent-a", "agent-b", "agent-c"] }],
    ["a hosted environment is added", { hostedEnvironmentIds: ["env-1", "env-2", "env-3"] }],
  ])("changes when %s", (_name, change) => {
    expect(browserProfileOwnersKey({ ...inventory, ...change })).not.toBe(
      browserProfileOwnersKey(inventory),
    );
  });
});
