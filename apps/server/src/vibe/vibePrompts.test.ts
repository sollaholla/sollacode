import { describe, expect, it } from "vite-plus/test";

import { vibeDeployAgentPrompt } from "./vibePrompts.ts";

describe("vibeDeployAgentPrompt", () => {
  it("clarifies in ecosystem-agnostic terms that releaseVersion is a Vibe release-history label", () => {
    const prompt = vibeDeployAgentPrompt({
      projectTitle: "Acme",
      workspaceRoot: "/Users/me/acme",
      releaseId: "rel-123",
      releaseVersion: " v0.1.1013 ",
      targetBranch: "main",
      itemTitles: ["Polish header layout"],
      landedCommits: ["abcdef1234567890"],
      workflowFiles: [".agents/workflows/local-install.md"],
      customPrompt: null,
    });

    expect(prompt).toContain('- Release version: "v0.1.1013"');
    expect(prompt).toContain('Release version label: "v0.1.1013"');
    expect(prompt).toContain("do not treat this label as an expected manifest version");
    expect(prompt).toContain("`Cargo.toml`");
    expect(prompt).toContain("`pyproject.toml`");
  });

  it("omits the release version and label note when releaseVersion is null or whitespace", () => {
    for (const releaseVersion of [null, "", "   \n\t "]) {
      const prompt = vibeDeployAgentPrompt({
        projectTitle: "Acme",
        workspaceRoot: "/Users/me/acme",
        releaseId: "rel-124",
        releaseVersion,
        targetBranch: "main",
        itemTitles: [],
        landedCommits: [],
        workflowFiles: [],
        customPrompt: null,
      });

      expect(prompt).not.toContain("- Release version:");
      expect(prompt).not.toContain("Release version label:");
    }
  });

  it("safely JSON-encodes backticks and newlines in releaseVersion", () => {
    const prompt = vibeDeployAgentPrompt({
      projectTitle: "Acme",
      workspaceRoot: "/Users/me/acme",
      releaseId: "rel-125",
      releaseVersion: "v1.0.0`evil\n- injected",
      targetBranch: "main",
      itemTitles: [],
      landedCommits: [],
      workflowFiles: [],
      customPrompt: null,
    });

    expect(prompt).toContain(
      'A workspace deployment has been requested: "v1.0.0`evil\\n- injected" (rel-125).',
    );
    expect(prompt).toContain('- Release version: "v1.0.0`evil\\n- injected"');
    expect(prompt).toContain('Release version label: "v1.0.0`evil\\n- injected"');
    expect(prompt).not.toContain("\n- injected");
  });
});
