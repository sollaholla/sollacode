import { describe, expect, it } from "vite-plus/test";

import {
  NO_SLOP_CONTEXT_CLUES_TARGET,
  noSlopRequestMessage,
  normalizeNoSlopTarget,
  parseNoSlopFields,
  parseNoSlopRequestMessage,
  parseNoSlopSlashCommand,
  toggleNoSlopRoleField,
} from "./noSlop.ts";

describe("parseNoSlopFields", () => {
  it("splits comma-, semicolon-, and newline-separated fields and deduplicates case-insensitively", () => {
    expect(parseNoSlopFields("UI/UX design, programming")).toEqual(["UI/UX design", "programming"]);
    expect(
      parseNoSlopFields("  UI/UX  design ; programming,\nui/ux design\naccessibility "),
    ).toEqual(["UI/UX design", "programming", "accessibility"]);
    expect(parseNoSlopFields(" , ; \n ")).toEqual([]);
  });
});

describe("toggleNoSlopRoleField and normalizeNoSlopTarget", () => {
  it("toggles role suggestions in and out case-insensitively", () => {
    expect(toggleNoSlopRoleField("", "UI/UX design")).toBe("UI/UX design");
    expect(toggleNoSlopRoleField("UI/UX design", "programming")).toBe("UI/UX design, programming");
    expect(toggleNoSlopRoleField("ui/ux design, programming", "UI/UX design")).toBe("programming");
    expect(toggleNoSlopRoleField("programming", "programming")).toBe("");
  });

  it("normalizes whitespace and newlines in custom review targets", () => {
    expect(normalizeNoSlopTarget(undefined)).toBe("");
    expect(normalizeNoSlopTarget("   \n  ")).toBe("");
    expect(normalizeNoSlopTarget("  Settings modal\n\n  pairing flow  ")).toBe(
      "Settings modal pairing flow",
    );
  });
});

describe("parseNoSlopSlashCommand", () => {
  it("parses fields after /noslop case-insensitively and across lines", () => {
    expect(parseNoSlopSlashCommand("/noslop UI/UX design, programming")).toBe(
      "UI/UX design, programming",
    );
    expect(parseNoSlopSlashCommand("  /NoSlop security,\nperformance  ")).toBe(
      "security, performance",
    );
  });

  it("returns an empty string for bare or punctuation-only /noslop and null for other text", () => {
    expect(parseNoSlopSlashCommand("/noslop")).toBe("");
    expect(parseNoSlopSlashCommand("  /noslop   ")).toBe("");
    expect(parseNoSlopSlashCommand("/noslop , ,")).toBe("");
    expect(parseNoSlopSlashCommand("/nosloppy UI")).toBeNull();
    expect(parseNoSlopSlashCommand("please /noslop UI/UX design")).toBeNull();
  });
});

describe("noSlopRequestMessage and parseNoSlopRequestMessage", () => {
  it("builds a complete prompt with context-clues default target, unbiased A-grade iteration, visual verification, and unit-test burden of proof", () => {
    const prompt = noSlopRequestMessage("UI/UX design, programming");

    expect(prompt).toContain("No-slop audit: UI/UX design, programming");
    expect(prompt).toContain(
      "Create a sub-agent who is an expert in UI/UX design and programming with 10 years of industry experience at the highest level in each field.",
    );
    expect(prompt).toContain(`Review target: ${NO_SLOP_CONTEXT_CLUES_TARGET}`);
    expect(prompt).toContain("They hate AI-generated slop and vibe-coded projects.");
    expect(prompt).toContain("perfectionist");
    expect(prompt).toContain("They hate this project");
    expect(prompt).toContain("Iterate until you receive an A.");
    expect(prompt).toContain("no knowledge of previous grades or prior iterations");
    expect(prompt).toContain("visually verify everything that can be visually verified");
    expect(prompt).toContain("reviewer sub-agent should also visually verify");
    expect(prompt).toContain("unit tests");
    expect(prompt).toContain("reviewer does not need visual proof or a new test");
    expect(prompt).toContain("prove any finding is untrue or genuinely fixed");
    expect(prompt).toContain(
      "You must iterate completely autonomously without human intervention until complete.",
    );

    expect(parseNoSlopRequestMessage(prompt)).toEqual({
      fields: "UI/UX design, programming",
      target: null,
    });
  });

  it("embeds and round-trips an explicit review target when configured", () => {
    const prompt = noSlopRequestMessage({
      role: "UI/UX design, accessibility",
      target: "Settings -> Connections pairing dialog\n\nand mobile drawer",
    });

    expect(prompt).toContain("No-slop audit: UI/UX design, accessibility");
    expect(prompt).toContain(
      "Review target: Settings -> Connections pairing dialog and mobile drawer",
    );
    expect(prompt).toContain(
      "Have this reviewer sub-agent rate this review target in every aspect related to each of these fields.",
    );
    expect(parseNoSlopRequestMessage(prompt)).toEqual({
      fields: "UI/UX design, accessibility",
      target: "Settings -> Connections pairing dialog and mobile drawer",
    });
  });

  it("defaults blank object targets to context clues", () => {
    const prompt = noSlopRequestMessage({ role: "security", target: "   " });
    expect(prompt).toContain(`Review target: ${NO_SLOP_CONTEXT_CLUES_TARGET}`);
    expect(parseNoSlopRequestMessage(prompt)).toEqual({
      fields: "security",
      target: null,
    });
  });

  it("formats single-field and three-field prompts naturally", () => {
    const single = noSlopRequestMessage("API design");
    expect(single).toContain(
      "Create a sub-agent who is an expert in API design with 10 years of industry experience at the highest level.",
    );
    expect(single).toContain("related to their field.");
    expect(parseNoSlopRequestMessage(single)).toEqual({ fields: "API design", target: null });

    const three = noSlopRequestMessage("UI/UX design, programming, accessibility");
    expect(three).toContain(
      "Create a sub-agent who is an expert in UI/UX design, programming, and accessibility with 10 years of industry experience at the highest level in each field.",
    );
    expect(parseNoSlopRequestMessage(three)).toEqual({
      fields: "UI/UX design, programming, accessibility",
      target: null,
    });
  });

  it("parses prompts with Ultrathink prefix, CRLF newlines, legacy prompts without Review target, or appended context, while rejecting plain user text", () => {
    const prompt = noSlopRequestMessage({
      role: "UI/UX design, programming",
      target: "Composer slash command menu",
    });
    expect(parseNoSlopRequestMessage(`Ultrathink:\n${prompt}`)).toEqual({
      fields: "UI/UX design, programming",
      target: "Composer slash command menu",
    });
    expect(parseNoSlopRequestMessage(prompt.replaceAll("\n", "\r\n"))).toEqual({
      fields: "UI/UX design, programming",
      target: "Composer slash command menu",
    });
    expect(parseNoSlopRequestMessage(`${prompt}\n\n---\nAttached terminal output`)).toEqual({
      fields: "UI/UX design, programming",
      target: "Composer slash command menu",
    });
    const legacyPrompt =
      "No-slop audit: programming\n\nCreate a sub-agent who is an expert in programming with 10 years of industry experience at the highest level.";
    expect(parseNoSlopRequestMessage(legacyPrompt)).toEqual({
      fields: "programming",
      target: null,
    });
    expect(
      parseNoSlopRequestMessage(
        `${legacyPrompt}\n\nHave this reviewer sub-agent rate your work.\n\nReview target: unrelated trailing context`,
      ),
    ).toEqual({
      fields: "programming",
      target: null,
    });
    expect(parseNoSlopRequestMessage("No-slop audit: check the navbar spacing")).toBeNull();
  });
});
