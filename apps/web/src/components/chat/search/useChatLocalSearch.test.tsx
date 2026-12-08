// @vitest-environment happy-dom

import type { LegendListRef } from "@legendapp/list/react";
import { MessageId } from "@t3tools/contracts";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { ChatMessage } from "../../../types";
import type { MessagesTimelineRow } from "../MessagesTimeline.logic";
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
  });
});
