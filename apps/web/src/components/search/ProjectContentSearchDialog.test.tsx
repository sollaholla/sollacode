// @vitest-environment happy-dom
import { EnvironmentId, ThreadId, type ProjectContentMatch } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const openFileMock = vi.fn();

let mockedMatches: ReadonlyArray<ProjectContentMatch> = [];

vi.mock("~/hooks/useActiveProjectTarget", () => ({
  useActiveProjectTarget: () => ({
    environmentId: EnvironmentId.make("env-1"),
    cwd: "/Users/me/acme",
    projectName: "Acme Studio",
    threadRef: {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    },
  }),
}));

vi.mock("~/hooks/useTheme", () => ({
  useTheme: () => ({
    resolvedTheme: "dark" as const,
    diffThemeName: "pierre-dark" as const,
  }),
}));

vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({
      openFile: openFileMock,
    }),
  },
}));

vi.mock("~/state/queries", () => ({
  useProjectContentSearch: (input: { query: string }) => ({
    matches: mockedMatches,
    hasQuery: input.query.trim().length > 0,
    isPending: false,
    error: null,
    invalidRegex: false,
    truncated: false,
  }),
}));

import { ProjectContentSearchDialog } from "./ProjectContentSearchDialog";

describe("ProjectContentSearchDialog", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Element.prototype.getAnimations ??= () => [];
    openFileMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders singular count, live status, accessible listbox/option selection, and mobile non-overlapping spacing", async () => {
    mockedMatches = [
      {
        path: "src/engine.ts",
        lineNumber: 12,
        lineContent: "export function summarizeResults() {}",
        matchRanges: [{ start: 16, end: 32 }],
      },
    ];
    const onOpenChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ProjectContentSearchDialog onOpenChange={onOpenChange} />);
      });

      const input = container.querySelector<HTMLInputElement>("input")!;
      expect(input).not.toBeNull();
      expect(input.closest("[class*='max-md:pe-42']")).not.toBeNull();

      // Trigger a query so the live status region mounts.
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "summarizeResults");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const status = container.querySelector<HTMLElement>('[role="status"][aria-live="polite"]');
      expect(status?.textContent).toContain("1 result in 1 file");

      const listbox = container.querySelector<HTMLElement>('[role="listbox"]');
      const group = listbox?.querySelector<HTMLElement>('[role="group"]');
      const groupHeaderId = group?.getAttribute("aria-labelledby");
      const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
      expect(listbox).not.toBeNull();
      expect(group).not.toBeNull();
      expect(groupHeaderId).toBeTruthy();
      expect(document.getElementById(groupHeaderId!)).not.toBeNull();
      expect(options).toHaveLength(1);
      expect(options[0]!.getAttribute("aria-selected")).toBe("true");
      expect(options[0]!.getAttribute("tabindex")).toBe("-1");
      expect(options[0]!.className).toContain("max-md:min-h-11");
      expect(input.getAttribute("aria-controls")).toBe(listbox!.id);
      expect(input.getAttribute("aria-activedescendant")).toBe(options[0]!.id);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("windows long lines around late matches so mobile viewports keep the matched token visible", async () => {
    const lineContent =
      "export function summarizeResults(results: ReadonlyArray<TaskResult>): SummaryRecord {";
    const matchStart = lineContent.indexOf("TaskResult");
    mockedMatches = [
      {
        path: "src/engine.ts",
        lineNumber: 7,
        lineContent,
        matchRanges: [{ start: matchStart, end: matchStart + "TaskResult".length }],
      },
    ];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(<ProjectContentSearchDialog onOpenChange={vi.fn()} />);
      });

      const mark = container.querySelector<HTMLElement>("mark");
      expect(mark?.textContent).toBe("TaskResult");
      expect(mark?.className).toContain("text-foreground");
      expect(container.textContent).toContain("…");
      expect(container.textContent).not.toContain("export function");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
