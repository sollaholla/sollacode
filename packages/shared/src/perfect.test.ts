import { describe, expect, it } from "vite-plus/test";

import {
  PERFECT_CONTEXT_CLUES_REQUEST,
  parsePerfectRequestMessage,
  parsePerfectSlashCommand,
  perfectRequestMessage,
} from "./perfect.ts";

describe("parsePerfectSlashCommand", () => {
  it("returns the request, keeping its line breaks", () => {
    expect(parsePerfectSlashCommand("/perfect tidy the settings page")).toBe(
      "tidy the settings page",
    );
    expect(parsePerfectSlashCommand("  /Perfect  first line\nsecond line  ")).toBe(
      "first line\nsecond line",
    );
  });

  it("returns an empty request for a bare command and null for anything else", () => {
    expect(parsePerfectSlashCommand("/perfect")).toBe("");
    expect(parsePerfectSlashCommand("/perfect   ")).toBe("");
    expect(parsePerfectSlashCommand("/perfection")).toBeNull();
    expect(parsePerfectSlashCommand("make it /perfect")).toBeNull();
    expect(parsePerfectSlashCommand("/noslop programming")).toBeNull();
  });
});

describe("perfectRequestMessage", () => {
  it("leaves choosing the reviewer experts to the agent and keeps the review loop", () => {
    const prompt = perfectRequestMessage("Redesign the onboarding flow");
    expect(prompt.startsWith("Perfect:\n\nRedesign the onboarding flow\n\n")).toBe(true);
    expect(prompt).toContain("Choose the reviewers yourself.");
    expect(prompt).toContain("Pick every discipline this work genuinely touches");
    expect(prompt).toContain("10 years of industry experience at the highest level");
    expect(prompt).toContain("They hate AI-generated slop and vibe-coded projects.");
    expect(prompt).toContain("Iterate until every reviewer gives an A.");
    expect(prompt).toContain("no knowledge of previous grades or prior iterations");
    expect(prompt).toContain("visually verify everything that can be visually verified");
    expect(prompt).toContain("prove any finding is untrue or genuinely fixed");
    expect(prompt).toContain(
      "You must iterate completely autonomously without human intervention until complete.",
    );
  });

  it("works on the thread's recent work when the request is blank", () => {
    expect(perfectRequestMessage("   ")).toContain(
      `Perfect:\n\n${PERFECT_CONTEXT_CLUES_REQUEST}\n\n`,
    );
  });
});

describe("parsePerfectRequestMessage", () => {
  it("round-trips the request, including line breaks", () => {
    const request = "Fix the sidebar spacing\n\nand the empty state";
    expect(parsePerfectRequestMessage(perfectRequestMessage(request))).toEqual({ request });
  });

  it("reads a bare command as no explicit request", () => {
    expect(parsePerfectRequestMessage(perfectRequestMessage(""))).toEqual({ request: null });
  });

  it("accepts an Ultrathink prefix, CRLF newlines and appended context", () => {
    const prompt = perfectRequestMessage("Audit the API");
    expect(parsePerfectRequestMessage(`Ultrathink:\n${prompt}`)).toEqual({
      request: "Audit the API",
    });
    expect(parsePerfectRequestMessage(prompt.replaceAll("\n", "\r\n"))).toEqual({
      request: "Audit the API",
    });
    expect(parsePerfectRequestMessage(`${prompt}\n\n---\nAttached terminal output`)).toEqual({
      request: "Audit the API",
    });
  });

  it("ignores text a person typed", () => {
    expect(parsePerfectRequestMessage("Perfect: thanks, that works")).toBeNull();
    expect(parsePerfectRequestMessage("Perfect:\n\nlooks good to me")).toBeNull();
    expect(parsePerfectRequestMessage("/perfect fix it")).toBeNull();
  });
});
