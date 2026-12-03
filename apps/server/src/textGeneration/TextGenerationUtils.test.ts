import { VmAgentTaskPromptGenerationResult } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  sanitizeCorrectedVoiceTranscript,
  sanitizeFollowUpSuggestion,
  sanitizeMessageSummary,
  toCodexJsonSchemaObject,
} from "./TextGenerationUtils.ts";

function containsKey(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((entry) => containsKey(entry, key));
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return key in record || Object.values(record).some((entry) => containsKey(entry, key));
}

describe("toCodexJsonSchemaObject", () => {
  it("flattens Effect refinement allOf nodes into Codex-supported constraints", () => {
    const schema = toCodexJsonSchemaObject(VmAgentTaskPromptGenerationResult) as {
      properties: {
        schedule: {
          anyOf: Array<{
            anyOf?: Array<{
              properties?: { everyMinutes?: Record<string, unknown> };
            }>;
          }>;
        };
        completionCriteria: Record<string, unknown>;
      };
    };

    expect(containsKey(schema, "allOf")).toBe(false);
    const interval = schema.properties.schedule.anyOf[0]?.anyOf?.[1];
    expect(interval?.properties?.everyMinutes).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 525_600,
    });
    expect(schema.properties.completionCriteria).toMatchObject({
      type: "array",
      maxItems: 50,
    });
  });
});

describe("sanitizeCorrectedVoiceTranscript", () => {
  it("trims a valid correction", () => {
    expect(sanitizeCorrectedVoiceTranscript("  Acme Medical  ", "Akme medical")).toBe(
      "Acme Medical",
    );
  });

  it("preserves the raw transcript exactly when generated output is unsafe", () => {
    expect(sanitizeCorrectedVoiceTranscript("   ", "  raw wording  ")).toBe("  raw wording  ");
    expect(sanitizeCorrectedVoiceTranscript("x".repeat(8_001), "raw wording")).toBe("raw wording");
  });

  it("unwraps one accidental structured-output layer without corrupting dictated JSON", () => {
    expect(
      sanitizeCorrectedVoiceTranscript(
        '{"transcript":"The settings render behind the chat."}',
        "The settings renders behind chat.",
      ),
    ).toBe("The settings render behind the chat.");
    expect(
      sanitizeCorrectedVoiceTranscript(
        '{"transcript":"literal user data"}',
        '{"transcript":"literal user data"}',
      ),
    ).toBe('{"transcript":"literal user data"}');
  });

  it("repairs lip as ellipsis only in an unambiguous text truncation context", () => {
    const raw =
      "Show the transcription in a short form with lip but then when hover over it expands fully";
    expect(sanitizeCorrectedVoiceTranscript(raw, raw)).toBe(
      "Show the transcription in a short form with an ellipsis, but then when you hover over it, it expands fully",
    );
    expect(sanitizeCorrectedVoiceTranscript("", raw)).toBe(
      "Show the transcription in a short form with an ellipsis, but then when you hover over it, it expands fully",
    );
  });

  it("repairs a contextual point-two list marker even when generation leaves it unchanged", () => {
    expect(
      sanitizeCorrectedVoiceTranscript(
        "And .2 if it is a Codex thread keep its preview mounted.",
        "And .2 if it is a Codex thread keep its preview mounted.",
      ),
    ).toBe("And point two, if it is a Codex thread keep its preview mounted.");
    expect(sanitizeCorrectedVoiceTranscript(".2", ".2")).toBe("point two");
    expect(
      sanitizeCorrectedVoiceTranscript(
        ".2 I also want it expandable.",
        ".2 I also want it expandable.",
      ),
    ).toBe("point two, I also want it expandable.");
    expect(sanitizeCorrectedVoiceTranscript("Set opacity to .2.", "Set opacity to .2.")).toBe(
      "Set opacity to .2.",
    );
  });

  it("preserves literal lip references and ambiguous short phrases", () => {
    expect(
      sanitizeCorrectedVoiceTranscript(
        "Use a cup with a lip so it does not spill.",
        "Use a cup with a lip so it does not spill.",
      ),
    ).toBe("Use a cup with a lip so it does not spill.");
    expect(sanitizeCorrectedVoiceTranscript("Keep the short form with lip.", "same")).toBe(
      "Keep the short form with lip.",
    );
    const separateLiteralReference =
      "The notification text is short and expands on hover. Use a cup with a lip.";
    expect(
      sanitizeCorrectedVoiceTranscript(separateLiteralReference, separateLiteralReference),
    ).toBe(separateLiteralReference);
  });
});

describe("sanitizeFollowUpSuggestion", () => {
  it("keeps one plain line in the person's words", () => {
    expect(sanitizeFollowUpSuggestion('  "Looks good,\n please ship it"  ')).toBe(
      "Looks good, please ship it",
    );
    expect(sanitizeFollowUpSuggestion("Me: run the tests again")).toBe("run the tests again");
    expect(sanitizeFollowUpSuggestion("\u201cThanks!\u201d")).toBe("Thanks!");
  });

  it("drops a draft too long to be a quick reply instead of cutting it", () => {
    expect(sanitizeFollowUpSuggestion("word ".repeat(80))).toBe("");
    expect(sanitizeFollowUpSuggestion("   ")).toBe("");
  });
});

describe("sanitizeMessageSummary", () => {
  it("keeps a short text and its line breaks", () => {
    expect(sanitizeMessageSummary('  "Tests pass.\n  Want me to ship it?"  ')).toBe(
      "Tests pass.\nWant me to ship it?",
    );
    expect(sanitizeMessageSummary("Summary: Done, **v2** is out")).toBe("Done, **v2** is out");
  });

  it("unwraps a summary the model put inside its own JSON, quotes and all", () => {
    expect(
      sanitizeMessageSummary(
        '{"summary": "The task \\"Read the reply\\" is outdated, so decline it."}',
      ),
    ).toBe('The task "Read the reply" is outdated, so decline it.');
    expect(sanitizeMessageSummary('{"summary": "The task "Read the reply" is outdated."}')).toBe(
      'The task "Read the reply" is outdated.',
    );
    expect(sanitizeFollowUpSuggestion('{"suggestion": "Ship it"}')).toBe("Ship it");
    expect(sanitizeMessageSummary("{curly} braces in prose stay")).toBe(
      "{curly} braces in prose stay",
    );
  });

  it("drops a summary too long for a text", () => {
    expect(sanitizeMessageSummary("word ".repeat(120))).toBe("");
  });
});
