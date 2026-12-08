// @vitest-environment happy-dom

import { searchChatRows } from "@t3tools/client-runtime/state/chat-local-search";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ChatLocalSearchBar } from "./ChatLocalSearchBar";
import {
  buildDomHighlightRangesForRow,
  scrollDomRangeIntoView,
} from "./chatSearchHighlightRegistry";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("ChatLocalSearchBar and DOM highlight mapping", () => {
  it("renders Chrome/VS Code controls, keyboard navigation, and Markdown source preview", () => {
    const onNext = vi.fn();
    const onPrevious = vi.fn();
    const onClose = vi.fn();
    const onToggleFuzzy = vi.fn();
    const onToggleMarkdownSource = vi.fn();

    const searchResult = searchChatRows(
      [{ rowIndex: 0, rowId: "row-1", kind: "message", rawText: "## Auth **flow**\nLine two" }],
      "## Auth",
      { mode: "exact", caseSensitive: false, markdownSource: true },
    );

    act(() =>
      root.render(
        <ChatLocalSearchBar
          query="## Auth"
          mode="fuzzy"
          caseSensitive={false}
          markdownSource
          activeIndex={0}
          matchCount={searchResult.matches.length}
          truncated={false}
          invalidRegexMessage={null}
          rawMarkdownFallbackCount={0}
          activeMatch={searchResult.matches[0] ?? null}
          focusRequestId={1}
          hasOlderHistory={false}
          olderHistoryLoading={false}
          onQueryChange={() => undefined}
          onToggleFuzzy={onToggleFuzzy}
          onToggleMarkdownSource={onToggleMarkdownSource}
          onToggleCaseSensitive={() => undefined}
          onToggleRegex={() => undefined}
          onNext={onNext}
          onPrevious={onPrevious}
          onClose={onClose}
        />,
      ),
    );

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Find in chat"]');
    expect(input).not.toBeNull();
    expect(input?.className).toContain("[&::-webkit-search-cancel-button]:appearance-none");
    expect(document.activeElement).toBe(input);
    expect(container.querySelector("[data-chat-find-count]")?.textContent).toBe("1 / 1");
    for (const button of container.querySelectorAll('div[role="search"] button')) {
      expect(button.className).toContain("size-9");
      expect(button.className).toContain("sm:size-7");
    }
    expect(container.querySelector("[data-chat-find-fuzzy]")?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(container.querySelector("[data-chat-find-markdown]")?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    const snippet = container.querySelector("[data-chat-find-markdown-snippet]");
    expect(snippet?.textContent).toContain("L1");
    expect(snippet?.querySelector("mark")?.textContent).toBe("## Auth");
    expect(snippet?.querySelector("mark")?.className).toContain("shrink-0");
    expect(snippet?.querySelector("mark")?.className).toContain("whitespace-pre");

    // Deferred query lag must not flash "No matches" on the first keystroke.
    act(() =>
      root.render(
        <ChatLocalSearchBar
          query="w"
          deferredQuery=""
          mode="fuzzy"
          caseSensitive={false}
          markdownSource={false}
          activeIndex={-1}
          matchCount={0}
          truncated={false}
          invalidRegexMessage={null}
          rawMarkdownFallbackCount={0}
          activeMatch={null}
          focusRequestId={1}
          hasOlderHistory={false}
          olderHistoryLoading={false}
          onQueryChange={() => undefined}
          onToggleFuzzy={onToggleFuzzy}
          onToggleMarkdownSource={onToggleMarkdownSource}
          onToggleCaseSensitive={() => undefined}
          onToggleRegex={() => undefined}
          onNext={onNext}
          onPrevious={onPrevious}
          onClose={onClose}
        />,
      ),
    );
    expect(container.querySelector("[data-chat-find-count]")).toBeNull();
    // Live status region stays mounted continuously so screen readers announce updates reliably.
    const liveStatus = container.querySelector('[role="status"][aria-live="polite"]');
    expect(liveStatus).not.toBeNull();
    expect(liveStatus?.textContent).toBe("");

    act(() => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onNext).toHaveBeenCalledTimes(1);

    act(() => {
      input?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
      );
    });
    expect(onPrevious).toHaveBeenCalledTimes(1);

    act(() => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("maps highlight DOM Ranges cleanly across inline Markdown strong/code/link elements", () => {
    const rowEl = document.createElement("div");
    rowEl.innerHTML =
      '<p>Check <strong>WebKit</strong> <code>Jetsam</code> memory.</p><button type="button">Copy</button>';
    document.body.append(rowEl);

    const result = searchChatRows(
      [
        {
          rowIndex: 0,
          rowId: "r-1",
          kind: "message",
          rawText: "Check **WebKit** `Jetsam` memory.",
        },
      ],
      "webkt jetsm",
      { mode: "fuzzy", caseSensitive: false, markdownSource: false },
    );
    expect(result.matches).toHaveLength(1);

    const { matchRanges, activeRanges } = buildDomHighlightRangesForRow(
      rowEl,
      result.matches,
      result.matches[0]!.id,
      false,
    );
    expect(matchRanges).toHaveLength(0);
    expect(activeRanges.map((range) => range.toString())).toEqual(["WebKit", "Jetsam"]);
  });

  it("scrolls horizontally scrollable table/code ancestors when an active match is off-screen horizontally", () => {
    const outer = document.createElement("div");
    const tableViewport = document.createElement("div");
    tableViewport.style.overflowX = "auto";
    const cell = document.createElement("span");
    cell.textContent = "parser";
    tableViewport.append(cell);
    outer.append(tableViewport);
    document.body.append(outer);

    Object.defineProperty(tableViewport, "scrollWidth", { value: 900, configurable: true });
    Object.defineProperty(tableViewport, "clientWidth", { value: 300, configurable: true });
    tableViewport.scrollLeft = 0;

    vi.spyOn(outer, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 375, 600));
    vi.spyOn(tableViewport, "getBoundingClientRect").mockReturnValue(
      new DOMRect(16, 120, 300, 120),
    );

    const range = document.createRange();
    range.selectNodeContents(cell);
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue(new DOMRect(480, 140, 48, 16));

    scrollDomRangeIntoView(outer, range, 68);
    expect(tableViewport.scrollLeft).toBeGreaterThan(200);
  });

  it("renders Expand folded action in the footer when collapsed turns exist", () => {
    const onExpandFoldedTurns = vi.fn();
    act(() =>
      root.render(
        <ChatLocalSearchBar
          query="needle"
          deferredQuery="needle"
          mode="fuzzy"
          caseSensitive={false}
          markdownSource={false}
          activeIndex={-1}
          matchCount={0}
          truncated={false}
          invalidRegexMessage={null}
          rawMarkdownFallbackCount={0}
          activeMatch={null}
          focusRequestId={1}
          hasOlderHistory={false}
          olderHistoryLoading={false}
          collapsedFoldCount={2}
          onQueryChange={() => undefined}
          onToggleFuzzy={() => undefined}
          onToggleMarkdownSource={() => undefined}
          onToggleCaseSensitive={() => undefined}
          onToggleRegex={() => undefined}
          onNext={() => undefined}
          onPrevious={() => undefined}
          onClose={() => undefined}
          onExpandFoldedTurns={onExpandFoldedTurns}
        />,
      ),
    );
    const expandBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Expand folded",
    );
    expect(expandBtn).toBeDefined();
    act(() => {
      expandBtn?.click();
    });
    expect(onExpandFoldedTurns).toHaveBeenCalledTimes(1);
  });

  it("shows Timed out instead of No matches when truncated with 0 hits, and skips leading fade mask on unclipped snippets", () => {
    act(() =>
      root.render(
        <ChatLocalSearchBar
          query="(?:a+b)?"
          deferredQuery="(?:a+b)?"
          mode="regex"
          caseSensitive={false}
          markdownSource={false}
          activeIndex={-1}
          matchCount={0}
          truncated
          invalidRegexMessage={null}
          rawMarkdownFallbackCount={0}
          activeMatch={null}
          focusRequestId={1}
          hasOlderHistory={false}
          olderHistoryLoading={false}
          onQueryChange={() => undefined}
          onToggleFuzzy={() => undefined}
          onToggleMarkdownSource={() => undefined}
          onToggleCaseSensitive={() => undefined}
          onToggleRegex={() => undefined}
          onNext={() => undefined}
          onPrevious={() => undefined}
          onClose={() => undefined}
        />,
      ),
    );
    expect(container.querySelector("[data-chat-find-count]")?.textContent).toBe("Timed out");
    expect(container.textContent).toContain("Search timed out");

    const mdResult = searchChatRows(
      [
        {
          rowIndex: 0,
          rowId: "r-code",
          kind: "message",
          rawText: "export function computeTotalCents() {}",
        },
      ],
      "computeTotalCents",
      { mode: "exact", caseSensitive: false, markdownSource: true },
    );
    act(() =>
      root.render(
        <ChatLocalSearchBar
          query="computeTotalCents"
          deferredQuery="computeTotalCents"
          mode="exact"
          caseSensitive={false}
          markdownSource
          activeIndex={0}
          matchCount={1}
          truncated={false}
          invalidRegexMessage={null}
          rawMarkdownFallbackCount={0}
          activeMatch={mdResult.matches[0] ?? null}
          focusRequestId={1}
          hasOlderHistory={false}
          olderHistoryLoading={false}
          onQueryChange={() => undefined}
          onToggleFuzzy={() => undefined}
          onToggleMarkdownSource={() => undefined}
          onToggleCaseSensitive={() => undefined}
          onToggleRegex={() => undefined}
          onNext={() => undefined}
          onPrevious={() => undefined}
          onClose={() => undefined}
        />,
      ),
    );
    const snippetEl = container.querySelector("[data-chat-find-markdown-snippet]");
    expect(snippetEl?.innerHTML).not.toContain("mask-image");
  });
});
