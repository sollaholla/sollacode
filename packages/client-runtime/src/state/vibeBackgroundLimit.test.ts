import { ProjectId, type VibeBoardStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { vibeBackgroundLimitPressure } from "./vibeBackgroundLimit.ts";

const board = (id: string, maxConcurrentAgents: number, status: VibeBoardStatus = "running") => ({
  projectId: ProjectId.make(id),
  status,
  maxConcurrentAgents,
});
const projectTitles = new Map([
  [ProjectId.make("web"), "Acme Web"],
  [ProjectId.make("api"), "Acme API"],
]);
const pressure = (boards: ReadonlyArray<ReturnType<typeof board>>, limit = 6) =>
  vibeBackgroundLimitPressure({ boards, projectTitles, limit });

describe("vibeBackgroundLimitPressure", () => {
  it("names the boards, largest first, once they reach the limit together", () => {
    expect(pressure([board("api", 2), board("web", 4)])).toEqual({
      agents: 6,
      limit: 6,
      boards: [
        { title: "Acme Web", agents: 4 },
        { title: "Acme API", agents: 2 },
      ],
    });
    expect(pressure([board("web", 8)])).toMatchObject({ agents: 8 });
  });

  it("says nothing below the limit, whichever side moved", () => {
    expect(pressure([board("api", 1), board("web", 4)])).toBeNull();
    expect(pressure([board("api", 2), board("web", 4)], 7)).toBeNull();
    expect(pressure([])).toBeNull();
  });

  it("leaves out paused boards and boards whose project is gone", () => {
    expect(pressure([board("api", 2, "paused"), board("web", 4)])).toBeNull();
    expect(pressure([board("removed", 2), board("web", 4)])).toBeNull();
  });
});
