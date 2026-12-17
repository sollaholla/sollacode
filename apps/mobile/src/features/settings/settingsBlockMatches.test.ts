import { describe, expect, it } from "vite-plus/test";

import { CHAT_MODE_SETTINGS_SEARCH_TERMS, settingsBlockMatches } from "./settingsBlockMatches";

describe("settingsBlockMatches", () => {
  const block = { terms: ["automatic storage cleanup", "disk", "cache"] };

  it("shows everything for an empty search", () => {
    expect(settingsBlockMatches(block, "  ")).toBe(true);
  });

  it("needs every word to hit, in any case and order", () => {
    expect(settingsBlockMatches(block, "CACHE disk")).toBe(true);
    expect(settingsBlockMatches(block, "disk theme")).toBe(false);
  });

  it("matches Shared Backend Chat Mode search queries cleanly", () => {
    const chatModeBlock = { terms: CHAT_MODE_SETTINGS_SEARCH_TERMS };
    expect(settingsBlockMatches(chatModeBlock, "chat mode")).toBe(true);
    expect(settingsBlockMatches(chatModeBlock, "shared backend")).toBe(true);
    expect(settingsBlockMatches(chatModeBlock, "shared account model effort")).toBe(true);
    expect(settingsBlockMatches(chatModeBlock, "concurrency pool")).toBe(true);
    expect(settingsBlockMatches(chatModeBlock, "rotate pool")).toBe(false);
    expect(settingsBlockMatches(chatModeBlock, "prompt cache")).toBe(false);
    expect(settingsBlockMatches(chatModeBlock, "worktree")).toBe(false);
    expect(settingsBlockMatches(chatModeBlock, "appearance theme")).toBe(false);
  });
});
