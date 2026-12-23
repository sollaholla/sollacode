import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createSpokenLines, SAME_SENTENCE_MS } from "./spokenLines";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function recorded() {
  const lines: string[] = [];
  const at: number[] = [];
  const spoken = createSpokenLines((entry, when) => {
    lines.push(`${entry.role}: ${entry.text}`);
    at.push(when.getTime());
  });
  return { ...spoken, lines, at };
}

it("records a sentence the person paused in as one message", () => {
  const { add, lines, at } = recorded();
  for (const [text, pauseMs] of [
    ["Also, did you create it in a separate", 1_500],
    ["project or did you", 2_800],
    ["make it in an existing", 900],
    ["project", 0],
    ["?", 0],
  ] as const) {
    add({ role: "user", text });
    vi.advanceTimersByTime(pauseMs);
  }
  const lastWords = Date.now();
  expect(lines).toEqual([]);
  vi.advanceTimersByTime(SAME_SENTENCE_MS);
  expect(lines).toEqual([
    "user: Also, did you create it in a separate project or did you make it in an existing project?",
  ]);
  // Dated when it was said, not when the wait for more of it ended.
  expect(at).toEqual([lastWords]);
});

it("keeps the order the two spoke in, and records what is held when asked", () => {
  const { add, flush, lines } = recorded();
  add({ role: "user", text: "Is it done" });
  add({ role: "assistant", text: "Not yet." });
  expect(lines).toEqual(["user: Is it done", "assistant: Not yet."]);
  add({ role: "user", text: "Tell me when." });
  flush();
  flush();
  vi.advanceTimersByTime(SAME_SENTENCE_MS);
  expect(lines).toEqual(["user: Is it done", "assistant: Not yet.", "user: Tell me when."]);
});
