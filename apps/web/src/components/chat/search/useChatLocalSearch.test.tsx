// @vitest-environment happy-dom

import type { LegendListRef } from "@legendapp/list/react";
import { searchChatRows } from "@t3tools/client-runtime/state/chat-local-search";
import { MessageId, TurnId } from "@t3tools/contracts";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { TimelineEntry } from "../../../session-logic";
import type { ChatMessage } from "../../../types";
import {
  collectExpandedWorkGroupIdsForSearch,
  deriveMessagesTimelineRows,
  type MessagesTimelineRow,
} from "../MessagesTimeline.logic";
import { buildDomHighlightRangesForRow } from "./chatSearchHighlightRegistry";
import { type ChatLocalSearchController, useChatLocalSearch } from "./useChatLocalSearch";

function makeMessageRow(id: string, text: string, streaming = false): MessagesTimelineRow {
  const message: ChatMessage = {
    id: MessageId.make(id),
    role: "assistant",
    text,
    turnId: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    streaming,
  };
  return {
    kind: "message",
    id,
    createdAt: message.createdAt,
    durationStart: message.createdAt,
    message,
    showAssistantMeta: true,
    showAssistantCopyButton: true,
    assistantCopyStreaming: streaming,
    assistantTurnDiffSummary: undefined,
    revertTurnCount: undefined,
  };
}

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

describe("useChatLocalSearch post-load scroll lifecycle", () => {
  it("disarms pending history scroll after a 0-match load so later streaming never hijacks scroll", () => {
    const scrollToIndex = vi.fn();
    const claimManualNavigation = vi.fn();
    const onEnsureThoughtExpanded = vi.fn();
    const listRef = {
      current: { scrollToIndex } as unknown as LegendListRef,
    };
    const proposedPlanMarkdowns = new Set<string>();

    const controllerBox: { current: ChatLocalSearchController | null } = { current: null };
    function Harness(props: {
      readonly rows: ReadonlyArray<MessagesTimelineRow>;
      readonly olderHistoryLoading: boolean;
    }) {
      const paneRef = useRef<HTMLDivElement>(null);
      controllerBox.current = useChatLocalSearch({
        routeThreadKey: "env:thread-1",
        embeddedSideChat: false,
        available: true,
        rows: props.rows,
        proposedPlanMarkdowns,
        listRef,
        viewportElement: paneRef.current,
        paneElement: paneRef.current,
        rootRef: paneRef,
        olderHistoryLoading: props.olderHistoryLoading,
        claimManualNavigation,
        onEnsureThoughtExpanded,
      });
      return <div ref={paneRef} />;
    }

    const initialRows = [makeMessageRow("m-1", "unrelated message")];
    act(() => {
      root.render(<Harness rows={initialRows} olderHistoryLoading={false} />);
    });

    act(() => {
      controllerBox.current?.openFind("needle");
    });
    expect(controllerBox.current?.matchCount).toBe(0);
    expect(scrollToIndex).not.toHaveBeenCalled();

    // User clicks "Load earlier", loading starts, and returns older rows with 0 matches.
    act(() => {
      controllerBox.current?.requestScrollOnNextMatch("history");
      root.render(<Harness rows={initialRows} olderHistoryLoading />);
    });
    const loadedZeroMatchRows = [makeMessageRow("m-0", "older still unrelated"), ...initialRows];
    act(() => {
      root.render(<Harness rows={loadedZeroMatchRows} olderHistoryLoading={false} />);
    });
    expect(controllerBox.current?.matchCount).toBe(0);
    expect(scrollToIndex).not.toHaveBeenCalled();

    // Later, an assistant streams a token containing "needle": must NOT hijack scroll.
    const streamedRows = [
      ...loadedZeroMatchRows,
      makeMessageRow("m-2", "streamed needle arrives", true),
    ];
    act(() => {
      root.render(<Harness rows={streamedRows} olderHistoryLoading={false} />);
    });
    expect(controllerBox.current?.matchCount).toBe(1);
    expect(scrollToIndex).not.toHaveBeenCalled();

    // Conversely, an explicit "Load earlier" that DOES uncover an older match scrolls once to it.
    act(() => {
      controllerBox.current?.requestScrollOnNextMatch("history");
      root.render(<Harness rows={streamedRows} olderHistoryLoading />);
    });
    const loadedWithOlderMatch = [makeMessageRow("m-old", "earlier needle here"), ...streamedRows];
    act(() => {
      root.render(<Harness rows={loadedWithOlderMatch} olderHistoryLoading={false} />);
    });
    expect(controllerBox.current?.matchCount).toBe(2);
    expect(controllerBox.current?.activeIndex).toBe(0);
    expect(scrollToIndex).toHaveBeenCalledTimes(1);
    expect(scrollToIndex).toHaveBeenCalledWith(
      expect.objectContaining({ index: 0, animated: false }),
    );
    // Effect-driven search jumps must opt out of `flushSync` so React never logs a lifecycle error.
    expect(claimManualNavigation).toHaveBeenCalledWith(false, null, { flush: false });

    // Expanding a mid-thread fold jumps directly to the newly uncovered match (NOT hardcoded index 0).
    scrollToIndex.mockClear();
    act(() => {
      controllerBox.current?.requestScrollOnNextMatch("expand");
    });
    const expandedMidFoldRows = [
      loadedWithOlderMatch[0]!,
      loadedWithOlderMatch[1]!,
      makeMessageRow("m-mid-fold", "folded needle uncovered"),
      ...loadedWithOlderMatch.slice(2),
    ];
    act(() => {
      root.render(<Harness rows={expandedMidFoldRows} olderHistoryLoading={false} />);
    });
    expect(controllerBox.current?.matchCount).toBe(3);
    expect(controllerBox.current?.activeIndex).toBe(1);
    expect(scrollToIndex).toHaveBeenCalledTimes(1);
    expect(scrollToIndex).toHaveBeenCalledWith(
      expect.objectContaining({ index: 2, animated: false }),
    );

    // A failed/no-op history load that never flips `olderHistoryLoading` disarms after the settle timer.
    scrollToIndex.mockClear();
    vi.useFakeTimers();
    try {
      act(() => {
        controllerBox.current?.requestScrollOnNextMatch("history");
      });
      act(() => {
        vi.advanceTimersByTime(1_600);
      });
      const lateStreamRows = [
        ...expandedMidFoldRows,
        makeMessageRow("m-late", "late streamed needle", true),
      ];
      act(() => {
        root.render(<Harness rows={lateStreamRows} olderHistoryLoading={false} />);
      });
      expect(controllerBox.current?.matchCount).toBe(4);
      expect(scrollToIndex).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }

    // Manual Next/Prev step while "Load earlier" is in flight disarms pending scroll so
    // arriving history does not hijack focus away from the match the user stepped to.
    scrollToIndex.mockClear();
    const preManualRows = [
      ...expandedMidFoldRows,
      makeMessageRow("m-late", "late streamed needle", true),
    ];
    act(() => {
      controllerBox.current?.requestScrollOnNextMatch("history");
      root.render(<Harness rows={preManualRows} olderHistoryLoading />);
    });
    act(() => {
      controllerBox.current?.nextMatch();
    });
    expect(scrollToIndex).toHaveBeenCalledTimes(1);
    scrollToIndex.mockClear();
    const postManualRows = [makeMessageRow("m-even-older", "even older needle"), ...preManualRows];
    act(() => {
      root.render(<Harness rows={postManualRows} olderHistoryLoading={false} />);
    });
    expect(controllerBox.current?.matchCount).toBe(5);
    expect(scrollToIndex).not.toHaveBeenCalled();
  });

  it("expands both folded turns and overflowing work-toggle groups inside them on a single click", () => {
    const turnId = TurnId.make("turn-1");
    const makeWorkEntry = (idx: number): TimelineEntry => ({
      id: `act-${idx}`,
      kind: "work",
      createdAt: `2026-10-01T00:00:0${idx}.000Z`,
      entry: {
        id: `act-${idx}`,
        createdAt: `2026-10-01T00:00:0${idx}.000Z`,
        turnId,
        label: `Tool call ${idx} with HIDDEN_NEEDLE_${idx}`,
        tone: "tool",
      },
    });
    const timelineEntries: TimelineEntry[] = [
      {
        id: "msg-user",
        kind: "message",
        createdAt: "2026-10-01T00:00:00.000Z",
        message: {
          id: MessageId.make("msg-user"),
          role: "user",
          text: "Run tools",
          turnId,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
          streaming: false,
        },
      },
      makeWorkEntry(1),
      makeWorkEntry(2),
      makeWorkEntry(3),
      makeWorkEntry(4),
      makeWorkEntry(5),
      makeWorkEntry(6),
      makeWorkEntry(7),
      {
        id: "msg-asst",
        kind: "message",
        createdAt: "2026-10-01T00:00:10.000Z",
        message: {
          id: MessageId.make("msg-asst"),
          role: "assistant",
          text: "Finished running tools.",
          turnId,
          createdAt: "2026-10-01T00:00:10.000Z",
          updatedAt: "2026-10-01T00:00:10.000Z",
          streaming: false,
        },
      },
    ];

    const baseInput = {
      timelineEntries,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaryByAssistantMessageId: new Map(),
      revertTurnCountByUserMessageId: new Map(),
    };

    // Before clicking "Expand folded", the completed turn's tool calls sit behind a collapsed turn-fold.
    const beforeRows = deriveMessagesTimelineRows({
      ...baseInput,
      expandedTurnIds: new Set<TurnId>(),
      expandedWorkGroupIds: new Set<string>(),
    });
    const collapsedTurns = beforeRows.flatMap((row) =>
      row.kind === "turn-fold" && !row.expanded ? row.turnIds : [],
    );
    const collapsedWorkGroups = beforeRows.flatMap((row) =>
      row.kind === "work-toggle" && !row.expanded ? [row.groupId] : [],
    );
    expect(collapsedTurns).toEqual([turnId]);

    // Single click on "Expand folded" unfolds BOTH the turn AND every work-group inside it.
    const nextExpandedTurns = new Set<TurnId>(collapsedTurns);
    const nextExpandedWorkGroups = collectExpandedWorkGroupIdsForSearch(
      new Set<string>(),
      collapsedWorkGroups,
      collapsedTurns.length > 0,
      timelineEntries,
    );
    const afterRows = deriveMessagesTimelineRows({
      ...baseInput,
      expandedTurnIds: nextExpandedTurns,
      expandedWorkGroupIds: nextExpandedWorkGroups,
    });

    // Zero collapsed turn-folds or collapsed work-toggles remain, and hidden `act-1` is visible!
    expect(afterRows.some((row) => row.kind === "turn-fold" && !row.expanded)).toBe(false);
    expect(afterRows.some((row) => row.kind === "work-toggle" && !row.expanded)).toBe(false);
    expect(afterRows.some((row) => row.kind === "work" && row.id === "act-1")).toBe(true);
  });

  it("ignores data-chat-search-ignore chrome and aligns Markdown highlights onto the matching body cell", () => {
    const rawMarkdown = [
      "Updated [engine.ts](src/engine.ts) for rounding.",
      "",
      "| Fix | File |",
      "| --- | --- |",
      "| 5% branch | `src/engine.ts` |",
    ].join("\n");

    const mdResult = searchChatRows(
      [{ rowIndex: 0, rowId: "msg-2", kind: "message", rawText: rawMarkdown }],
      "engine",
      { mode: "exact", caseSensitive: false, markdownSource: true },
    );
    // Raw Markdown has 3 matches: link label, link href, and table cell.
    expect(mdResult.matches).toHaveLength(3);
    const tableMatch = mdResult.matches[2]!;
    expect(tableMatch.snippet.lineNumber).toBe(5);

    const rowEl = document.createElement("div");
    rowEl.innerHTML = [
      '<div class="body">',
      '<p>Updated <a href="src/engine.ts">engine.ts</a> for rounding.</p>',
      "<table><tbody><tr><td>5% branch</td><td><code>src/engine.ts</code></td></tr></tbody></table>",
      "</div>",
      '<section data-result-summary="references" data-chat-search-ignore="true" aria-label="Referenced files">',
      "<p>Referenced files · 1</p>",
      '<a href="src/engine.ts"><span>engine.ts</span></a>',
      "</section>",
      '<div data-chat-search-ignore="true"><p>engine timestamp</p></div>',
    ].join("");
    container.append(rowEl);

    const { matchRanges, activeRanges } = buildDomHighlightRangesForRow(
      rowEl,
      mdResult.matches,
      tableMatch.id,
      false,
    );

    expect(activeRanges).toHaveLength(1);
    const activeNode = activeRanges[0]!.startContainer;
    const activeEl = activeNode.parentElement;
    expect(activeEl?.tagName).toBe("CODE");
    expect(activeEl?.textContent).toBe("src/engine.ts");
    expect(activeEl?.closest("[data-chat-search-ignore]")).toBeNull();
    for (const range of [...matchRanges, ...activeRanges]) {
      expect(range.startContainer.parentElement?.closest("[data-chat-search-ignore]")).toBeNull();
    }
  });

  it("aligns Markdown DOM highlights beyond 64 occurrences and across non-Latin Unicode scripts", () => {
    // 1. 70-line Markdown row: active match #70 must land on row 70, never jump back below index 64.
    const lines70 = Array.from({ length: 70 }, (_, idx) => {
      const n = idx + 1;
      return `Row ${n}: updated \`src/mod${n}/engine.ts\``;
    });
    const res70 = searchChatRows(
      [{ rowIndex: 0, rowId: "msg-70", kind: "message", rawText: lines70.join("\n") }],
      "engine",
      { mode: "exact", caseSensitive: false, markdownSource: true },
    );
    expect(res70.matches).toHaveLength(70);
    const match70 = res70.matches[69]!;

    const row70 = document.createElement("div");
    row70.innerHTML = lines70
      .map((_, idx) => {
        const n = idx + 1;
        return `<p data-row="${n}">Row ${n}: updated <code>src/mod${n}/engine.ts</code></p>`;
      })
      .join("");
    container.append(row70);

    const { activeRanges: active70 } = buildDomHighlightRangesForRow(
      row70,
      res70.matches,
      match70.id,
      false,
    );
    expect(active70).toHaveLength(1);
    expect(
      active70[0]!.startContainer.parentElement?.closest("[data-row]")?.getAttribute("data-row"),
    ).toBe("70");

    // 2. Cyrillic Markdown row with hidden link href: matches 2 and 3 align onto exact paragraphs.
    const cyrillicMd = [
      "Альфа [модуль](src/модуль.ts) тест",
      "Бета `модуль` финал",
      "Гамма `модуль` конец",
    ].join("\n");
    const cyrRes = searchChatRows(
      [{ rowIndex: 0, rowId: "msg-cyr", kind: "message", rawText: cyrillicMd }],
      "модуль",
      { mode: "exact", caseSensitive: false, markdownSource: true },
    );
    // 4 raw matches: L1 label, L1 href, L2 code, L3 code.
    expect(cyrRes.matches).toHaveLength(4);
    const rowCyr = document.createElement("div");
    rowCyr.innerHTML = [
      '<p data-p="1">Альфа <a href="src/модуль.ts">модуль</a> тест</p>',
      '<p data-p="2">Бета <code>модуль</code> финал</p>',
      '<p data-p="3">Гамма <code>модуль</code> конец</p>',
    ].join("");
    container.append(rowCyr);

    const l2Ranges = buildDomHighlightRangesForRow(
      rowCyr,
      cyrRes.matches,
      cyrRes.matches[2]!.id,
      false,
    );
    expect(l2Ranges.activeRanges).toHaveLength(1);
    expect(
      l2Ranges.activeRanges[0]!.startContainer.parentElement?.closest("[data-p]")?.getAttribute(
        "data-p",
      ),
    ).toBe("2");

    const l3Ranges = buildDomHighlightRangesForRow(
      rowCyr,
      cyrRes.matches,
      cyrRes.matches[3]!.id,
      false,
    );
    expect(l3Ranges.activeRanges).toHaveLength(1);
    expect(
      l3Ranges.activeRanges[0]!.startContainer.parentElement?.closest("[data-p]")?.getAttribute(
        "data-p",
      ),
    ).toBe("3");
  });

  it("highlights a 2,000-match Markdown row in linear time and keeps every match on its own line", () => {
    // happy-dom has no StaticRange; browsers do, and inactive matches use it so they are
    // not live ranges the document must update on every streaming mutation.
    class TestStaticRange {
      readonly startContainer: Node;
      readonly startOffset: number;
      readonly endContainer: Node;
      readonly endOffset: number;
      constructor(init: StaticRangeInit) {
        this.startContainer = init.startContainer;
        this.startOffset = init.startOffset;
        this.endContainer = init.endContainer;
        this.endOffset = init.endOffset;
      }
    }
    vi.stubGlobal("StaticRange", TestStaticRange);
    const count = 2_000;
    const lines = Array.from({ length: count }, (_, idx) => `Row ${idx + 1}: \`engine\` ok`);
    const result = searchChatRows(
      [{ rowIndex: 0, rowId: "msg-2k", kind: "message", rawText: lines.join("\n") }],
      "engine",
      { mode: "exact", caseSensitive: false, markdownSource: true },
    );
    expect(result.matches).toHaveLength(count);

    const rowEl = document.createElement("div");
    rowEl.innerHTML = lines
      .map((_, idx) => `<p data-row="${idx + 1}">Row ${idx + 1}: <code>engine</code> ok</p>`)
      .join("");
    container.append(rowEl);

    const rowOf = (range: AbstractRange) =>
      range.startContainer.parentElement?.closest("[data-row]")?.getAttribute("data-row");

    let fastestMs = Infinity;
    for (const activeIndex of [0, 999, count - 1]) {
      const startedAt = performance.now();
      const { matchRanges, activeRanges } = buildDomHighlightRangesForRow(
        rowEl,
        result.matches,
        result.matches[activeIndex]!.id,
        false,
      );
      fastestMs = Math.min(fastestMs, performance.now() - startedAt);

      expect(activeRanges).toHaveLength(1);
      expect(rowOf(activeRanges[0]!)).toBe(String(activeIndex + 1));
      expect(matchRanges).toHaveLength(count - 1);
      expect(matchRanges.every((range) => range instanceof TestStaticRange)).toBe(true);
      // Each inactive range must sit on a distinct line: no two matches collapse onto one hit.
      expect(new Set(matchRanges.map(rowOf)).size).toBe(count - 1);
    }
    // The quadratic version is far over this bound on every run. Only the fastest run counts, so
    // warm-up or one slow run does not fail the test.
    expect(fastestMs).toBeLessThan(250);
  });
});
