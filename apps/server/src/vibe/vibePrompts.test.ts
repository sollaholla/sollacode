import { describe, expect, it } from "vite-plus/test";

import { vibeDeployAgentPrompt } from "./vibePrompts.ts";

describe("vibeDeployAgentPrompt", () => {
  it("clarifies that releaseVersion is a Vibe release-history label rather than an expected package.json version", () => {
    const prompt = vibeDeployAgentPrompt({
      projectTitle: "Acme",
      workspaceRoot: "/Users/me/acme",
      releaseId: "rel-123",
      releaseVersion: "v0.1.1013",
      targetBranch: "main",
      itemTitles: ["Polish header layout"],
      landedCommits: ["abcdef1234567890"],
      workflowFiles: [".agents/workflows/local-install.md"],
      customPrompt: null,
    });

    expect(prompt).toContain("- Release version: v0.1.1013");
    expect(prompt).toContain("Release version label: `v0.1.1013`");
    expect(prompt).toContain("do not treat this label as an expected `package.json` version");
  });

  it("omits the release-version-label note when releaseVersion is null", () => {
    const prompt = vibeDeployAgentPrompt({
      projectTitle: "Acme",
      workspaceRoot: "/Users/me/acme",
      releaseId: "rel-124",
      releaseVersion: null,
      targetBranch: "main",
      itemTitles: [],
      landedCommits: [],
      workflowFiles: [],
      customPrompt: null,
    });

    expect(prompt).not.toContain("- Release version:");
    expect(prompt).not.toContain("Release version label:");
  });
});
