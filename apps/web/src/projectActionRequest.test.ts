import { describe, expect, it } from "vite-plus/test";

import { parseActionSlashCommand, projectActionRequestMessage } from "./projectActionRequest";

describe("parseActionSlashCommand", () => {
  it("reads the request after /action, across lines", () => {
    expect(parseActionSlashCommand("/action Make it so I can launch the docs site")).toBe(
      "Make it so I can launch the docs site",
    );
    expect(parseActionSlashCommand("  /Action run the tests\nwith coverage ")).toBe(
      "run the tests\nwith coverage",
    );
  });

  it("returns an empty request for a bare /action and null for other text", () => {
    expect(parseActionSlashCommand("/action")).toBe("");
    expect(parseActionSlashCommand("/actions list")).toBeNull();
    expect(parseActionSlashCommand("please /action this")).toBeNull();
  });
});

describe("projectActionRequestMessage", () => {
  it("leads with the request and names the tool", () => {
    const message = projectActionRequestMessage("  launch Storybook ");
    expect(message.startsWith("Create a project action: launch Storybook\n")).toBe(true);
    expect(message).toContain("project_actions");
  });
});
