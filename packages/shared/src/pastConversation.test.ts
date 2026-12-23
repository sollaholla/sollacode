import { expect, it } from "vite-plus/test";

import { CONVERSATION_GAP_MS, pastConversationNote } from "./pastConversation.ts";

const LAST = "2026-03-04T15:10:00.000Z";
const at = (afterMs: number) => pastConversationNote(LAST, Date.parse(LAST) + afterMs);

it("dates what was said and calls it over once people would", () => {
  expect(at(60_000)).toMatch(/^The last words in it are from \w+, March \d+.*\d\d [AP]M\.$/u);
  expect(at(CONVERSATION_GAP_MS - 1)).not.toContain("It is over");
  expect(at(CONVERSATION_GAP_MS)).toContain("nothing asked in it is a request now");
});

it("says nothing about a time it does not have", () => {
  expect(pastConversationNote(undefined, 0)).toBe("");
  expect(pastConversationNote("not a date", 0)).toBe("");
});
