import { describe, expect, it } from "vite-plus/test";

import { INLINE_TERMINAL_CONTEXT_PLACEHOLDER } from "~/lib/terminalContext";
import {
  mergeNativeComposerText,
  nativeComposerOffsetToPromptOffset,
  projectNativeComposerPrompt,
  promptOffsetToNativeComposerOffset,
  shouldUseNativeIOSComposer,
} from "./composerNativeInput";

describe("shouldUseNativeIOSComposer", () => {
  it("uses the native editor for iPhone Safari", () => {
    expect(
      shouldUseNativeIOSComposer({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Version/18.6 Safari/604.1",
        platform: "iPhone",
        maxTouchPoints: 5,
      }),
    ).toBe(true);
  });

  it("recognises iPadOS desktop-site user agents", () => {
    expect(
      shouldUseNativeIOSComposer({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 5,
      }),
    ).toBe(true);
  });

  it("keeps desktop Safari and Android on the rich editor", () => {
    expect(
      shouldUseNativeIOSComposer({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toBe(false);
    expect(
      shouldUseNativeIOSComposer({
        userAgent: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140 Mobile",
        platform: "Linux armv8l",
        maxTouchPoints: 5,
      }),
    ).toBe(false);
  });
});

describe("native composer prompt projection", () => {
  const chip = INLINE_TERMINAL_CONTEXT_PLACEHOLDER;

  it("hides terminal placeholders while preserving offset conversions", () => {
    const prompt = `${chip}hello ${chip}world`;
    expect(projectNativeComposerPrompt(prompt).text).toBe("hello world");
    expect(nativeComposerOffsetToPromptOffset(prompt, 0)).toBe(1);
    expect(nativeComposerOffsetToPromptOffset(prompt, 6)).toBe(8);
    expect(promptOffsetToNativeComposerOffset(prompt, 8)).toBe(6);
  });

  it("projects a dictation final-pass replacement atomically", () => {
    expect(
      mergeNativeComposerText("schedule the meting tomorrow", "schedule the meeting tomorrow")
        .prompt,
    ).toBe("schedule the meeting tomorrow");
  });

  it("preserves hidden terminal contexts through insertions and deletions", () => {
    const inserted = mergeNativeComposerText(
      `${chip}hello ${chip}world`,
      "hello brave world",
    ).prompt;
    expect(projectNativeComposerPrompt(inserted).text).toBe("hello brave world");
    expect(inserted.split(chip)).toHaveLength(3);

    const deleted = mergeNativeComposerText(`hello ${chip}brave world`, "hello world").prompt;
    expect(projectNativeComposerPrompt(deleted).text).toBe("hello world");
    expect(deleted.split(chip)).toHaveLength(2);
  });

  it("preserves every context when all visible text is replaced or cleared", () => {
    const replaced = mergeNativeComposerText(`${chip}old ${chip}text`, "new text").prompt;
    expect(projectNativeComposerPrompt(replaced).text).toBe("new text");
    expect(replaced.split(chip)).toHaveLength(3);

    const cleared = mergeNativeComposerText(`${chip}old ${chip}text`, "").prompt;
    expect(projectNativeComposerPrompt(cleared).text).toBe("");
    expect(cleared).toBe(`${chip}${chip}`);
  });
});

describe("chat and project mentions in the iOS textarea", () => {
  const link = "[Orbit API](solla://chat/thread-1)";
  const project = "[Flight Control](solla://project/project-1)";
  const prompt = `ask ${link} about it`;

  it("projects chat, project, and environment chips at their typed positions", () => {
    const env = "[Studio Mac](solla://environment/env-studio)";
    expect(projectNativeComposerPrompt(`ask ${link}, check ${project} on ${env}`)).toMatchObject({
      text: "ask @Orbit API, check @Flight Control on @Studio Mac",
      spans: [
        { kind: "text" },
        { kind: "chat", nativeStart: 4, nativeEnd: 14 },
        { kind: "text" },
        { kind: "project", nativeStart: 22, nativeEnd: 37 },
        { kind: "text" },
        { kind: "environment", nativeStart: 41, nativeEnd: 52 },
      ],
    });
  });

  it("maps the caret inside a chip to a canonical edge", () => {
    expect(nativeComposerOffsetToPromptOffset(prompt, 4)).toBe(4);
    expect(nativeComposerOffsetToPromptOffset(prompt, 5)).toBe(4);
    expect(nativeComposerOffsetToPromptOffset(prompt, 13)).toBe(4 + link.length);
    expect(nativeComposerOffsetToPromptOffset(prompt, 14)).toBe(4 + link.length);
    expect(promptOffsetToNativeComposerOffset(prompt, 4 + link.length)).toBe(14);
    expect(promptOffsetToNativeComposerOffset(prompt, prompt.length)).toBe(23);
  });

  it("preserves the chat identity when editing around the chip", () => {
    expect(mergeNativeComposerText(prompt, "ask @Orbit API about it now").prompt).toBe(
      `${prompt} now`,
    );
    expect(mergeNativeComposerText(prompt, "please ask @Orbit API about it").prompt).toBe(
      `please ${prompt}`,
    );
    expect(mergeNativeComposerText(prompt, "ask @Orbit APIx about it").prompt).toBe(
      `ask ${link}x about it`,
    );
    expect(mergeNativeComposerText(`ask ${link} `, "ask @Orbit API").prompt).toBe(`ask ${link}`);
    expect(projectNativeComposerPrompt(link).text).toBe("@Orbit API");
  });

  it("removes the whole chip when backspacing into it and restores the caret", () => {
    expect(mergeNativeComposerText(prompt, "ask @Orbit AP about it", 13)).toEqual({
      prompt: "ask  about it",
      correction: { text: "ask  about it", cursor: 4 },
    });
  });

  it("honors the caret when repeated letters make the deletion ambiguous", () => {
    expect(mergeNativeComposerText(`${link}I`, "@Orbit API", 9)).toEqual({
      prompt: "I",
      correction: { text: "I", cursor: 0 },
    });
    expect(mergeNativeComposerText(`${link}I`, "@Orbit API", 10).prompt).toBe(link);
  });

  it("replaces a partial selection across chips without leaving label fragments", () => {
    expect(mergeNativeComposerText(`${link} and ${project} now`, "@OrbTeamControl now", 8)).toEqual(
      {
        prompt: "Team now",
        correction: { text: "Team now", cursor: 4 },
      },
    );
  });

  it("clears visible mentions with select all while retaining terminal contexts", () => {
    const context = INLINE_TERMINAL_CONTEXT_PLACEHOLDER;
    expect(mergeNativeComposerText(`${context}${link} ${project}${context}`, "").prompt).toBe(
      context + context,
    );
  });

  it("leaves file links and ordinary @ text visible", () => {
    const withFile = "see [main.ts](/repo/main.ts) now @somebody";
    expect(projectNativeComposerPrompt(withFile).text).toBe(withFile);
  });
});
