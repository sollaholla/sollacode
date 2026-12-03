import { describe, expect, it } from "vite-plus/test";

import { isClaudeNoResponseLine } from "./resumePrompt.ts";

describe("isClaudeNoResponseLine", () => {
  it("matches only a finished assistant message that is the whole line", () => {
    expect(isClaudeNoResponseLine({ role: "assistant", text: "No response requested.\n" })).toBe(
      true,
    );
    expect(
      isClaudeNoResponseLine({
        role: "assistant",
        text: "No response requested.",
        streaming: true,
      }),
    ).toBe(false);
    expect(isClaudeNoResponseLine({ role: "user", text: "No response requested." })).toBe(false);
    expect(
      isClaudeNoResponseLine({
        role: "assistant",
        text: "No response requested. Then I fixed it.",
      }),
    ).toBe(false);
  });
});
