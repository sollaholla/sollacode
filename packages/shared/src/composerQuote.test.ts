import { describe, expect, it } from "vite-plus/test";
import {
  buildQuotedPrompt,
  formatQuoteBlock,
  REPLY_QUOTE_MAX_CHARS,
  truncateReplyQuote,
} from "./composerQuote.ts";

describe("truncateReplyQuote", () => {
  it("keeps short text intact and normalizes excessive blank lines", () => {
    expect(truncateReplyQuote("  Hello\r\n\r\n\r\nworld  ")).toBe("Hello\n\nworld");
    expect(truncateReplyQuote("   ")).toBe("");
  });

  it("truncates long text at a word boundary with trailing ...", () => {
    const long = `First sentence explains the architecture clearly. ${"details ".repeat(40)}tail`;
    const result = truncateReplyQuote(long, 80);
    expect(result.length).toBeLessThanOrEqual(80);
    expect(result.endsWith("...")).toBe(true);
    expect(result).not.toMatch(/\s\.\.\.$/);
  });

  it("defaults to REPLY_QUOTE_MAX_CHARS", () => {
    const long = "word ".repeat(100);
    const result = truncateReplyQuote(long);
    expect(result.length).toBeLessThanOrEqual(REPLY_QUOTE_MAX_CHARS);
    expect(result.endsWith("...")).toBe(true);
  });
});

describe("buildQuotedPrompt with truncated reply quote", () => {
  it("wraps truncated reply text in a markdown blockquote with a trailing blank line", () => {
    const selection = truncateReplyQuote("Line one\nLine two", 50);
    expect(formatQuoteBlock(selection)).toBe("> Line one\n> Line two");
    expect(buildQuotedPrompt({ prompt: "", selection })).toEqual({
      prompt: "> Line one\n> Line two\n\n",
      cursor: "> Line one\n> Line two\n\n".length,
    });
  });
});
