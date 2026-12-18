// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { TimelineRowCtx, type TimelineRowSharedState } from "../timelineContexts";
import { WorkEntryExpandedContent } from "./WorkEntryExpandedContent";

const MOCK_CTX: TimelineRowSharedState = {
  threadRef: null,
  activeThreadEnvironmentId: null,
  markdownCwd: undefined,
  diffThemeName: "pierre-dark",
  resolvedTheme: "dark",
  timestampFormat: "12-hour",
  skills: [],
  expandedImagePreviewController: null,
  onOpenTurnDiff: undefined,
  onRevertUserMessage: undefined,
  onEditUserMessage: undefined,
  onDeleteTurn: undefined,
  onExpandProposedPlan: undefined,
  onToggleMarkdownTask: undefined,
  revertingMessageId: null,
  isWorking: false,
  canRevertToTurn: false,
  hasMultipleTurns: false,
  latestTurnId: null,
  latestUserMessageId: null,
} as unknown as TimelineRowSharedState;

describe("WorkEntryExpandedContent", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("clips horizontal overflow on the outer vertical scroll box and keeps table clicks from collapsing the row", async () => {
    const onCollapse = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    const markdown = [
      "Intro paragraph.",
      "",
      "| ID | Severity | Category | Location | Summary |",
      "| --- | --- | --- | --- | --- |",
      "| F-01 | High | Correctness | apps/web/src/index.css | Rightmost summary cell |",
    ].join("\n");

    try {
      await act(async () => {
        root.render(
          <TimelineRowCtx value={MOCK_CTX}>
            <WorkEntryExpandedContent
              workEntry={{
                id: "work-1",
                createdAt: "2026-12-07T00:00:00.000Z",
                label: "Audit subagent",
                tone: "tool",
              }}
              workspaceRoot={undefined}
              panelThreadRef={null}
              expandedBody={markdown}
              loadedContent={null}
              loadingFullContent={false}
              renderOutputAsMarkdown
              canExpand
              isFileChangeEntry={false}
              showFailedIndicator={false}
              hasMeaningfulExtraToolOutput={false}
              onCollapse={onCollapse}
              onOpenFullOutput={vi.fn()}
            />
          </TimelineRowCtx>,
        );
      });

      const scrollBox = container.querySelector<HTMLElement>(".max-h-64");
      expect(scrollBox).not.toBeNull();
      expect(scrollBox!.className).toContain("overflow-y-auto");
      expect(scrollBox!.className).toContain("overflow-x-hidden");

      const tableCell = container.querySelector<HTMLElement>("td");
      expect(tableCell).not.toBeNull();
      await act(async () => {
        tableCell!.click();
      });
      expect(onCollapse).not.toHaveBeenCalled();

      const introParagraph = container.querySelector<HTMLElement>("p");
      expect(introParagraph).not.toBeNull();
      await act(async () => {
        introParagraph!.click();
      });
      expect(onCollapse).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
