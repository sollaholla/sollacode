import { describe, expect, it } from "vite-plus/test";

import { NO_SLOP_CONTEXT_CLUES_TARGET, parseNoSlopRequestMessage } from "./noSlop.ts";

// Prompts exactly as the retired `/noslop` command sent them; old chats keep them.
const RECORDED_PROMPT = [
  "No-slop audit: UI/UX design, programming",
  "",
  "Create a sub-agent who is an expert in UI/UX design and programming with 10 years of industry experience at the highest level in each field. They hate AI-generated slop and vibe-coded projects.",
  "",
  "Review target: Composer slash command menu",
  "",
  "Have this reviewer sub-agent rate this review target in every aspect related to each of these fields. Iterate until you receive an A.",
].join("\n");

describe("parseNoSlopRequestMessage", () => {
  it("reads the fields and target of a recorded prompt", () => {
    expect(parseNoSlopRequestMessage(RECORDED_PROMPT)).toEqual({
      fields: "UI/UX design, programming",
      target: "Composer slash command menu",
    });
  });

  it("treats the context-clues target as no explicit target", () => {
    const prompt = RECORDED_PROMPT.replace(
      "Review target: Composer slash command menu",
      `Review target: ${NO_SLOP_CONTEXT_CLUES_TARGET}`,
    );
    expect(parseNoSlopRequestMessage(prompt)).toEqual({
      fields: "UI/UX design, programming",
      target: null,
    });
  });

  it("accepts an Ultrathink prefix, CRLF newlines, appended context and the oldest prompts", () => {
    const expected = { fields: "UI/UX design, programming", target: "Composer slash command menu" };
    expect(parseNoSlopRequestMessage(`Ultrathink:\n${RECORDED_PROMPT}`)).toEqual(expected);
    expect(parseNoSlopRequestMessage(RECORDED_PROMPT.replaceAll("\n", "\r\n"))).toEqual(expected);
    expect(
      parseNoSlopRequestMessage(`${RECORDED_PROMPT}\n\n---\nAttached terminal output`),
    ).toEqual(expected);
    const oldest =
      "No-slop audit: programming\n\nCreate a sub-agent who is an expert in programming with 10 years of industry experience at the highest level.";
    expect(parseNoSlopRequestMessage(oldest)).toEqual({ fields: "programming", target: null });
    expect(
      parseNoSlopRequestMessage(
        `${oldest}\n\nHave this reviewer sub-agent rate your work.\n\nReview target: unrelated trailing context`,
      ),
    ).toEqual({ fields: "programming", target: null });
  });

  it("ignores text a person typed", () => {
    expect(parseNoSlopRequestMessage("No-slop audit: check the navbar spacing")).toBeNull();
    expect(parseNoSlopRequestMessage("/noslop programming")).toBeNull();
  });
});
