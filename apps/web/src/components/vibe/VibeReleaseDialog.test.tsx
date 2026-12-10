// @vitest-environment happy-dom

import type {
  EnvironmentId,
  ProjectId,
  VibeItemId,
  VibeReleasePreviewResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  previewAtom: { _tag: "vibe-release-preview" },
  previewResult: null as unknown,
  noopCommand: vi.fn(async () => ({ _tag: "Success" })),
  lastChatMarkdownProps: null as Record<string, unknown> | null,
}));

vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown) => {
      if (atom === fixture.previewAtom) return fixture.previewResult;
      return actual.useAtomValue(atom as never);
    },
    useAtomRefresh: () => vi.fn(),
  };
});

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    releasePreview: () => fixture.previewAtom,
    shipRelease: { _tag: "shipRelease" },
    rejectReleaseItem: { _tag: "rejectReleaseItem" },
    updateBoard: { _tag: "updateBoard" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => fixture.noopCommand,
}));

vi.mock("../ChatMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ChatMarkdown")>();
  const RealChatMarkdown = actual.default;
  return {
    ...actual,
    default: (props: Parameters<typeof RealChatMarkdown>[0]) => {
      fixture.lastChatMarkdownProps = props as unknown as Record<string, unknown>;
      return <RealChatMarkdown {...props} />;
    },
  };
});

import { TooltipProvider } from "../ui/tooltip";
import { VibeReleaseDialog } from "./VibeReleaseDialog";

const ENV_ID = "env-remote-42" as EnvironmentId;
const PROJECT_ID = "proj-acme" as ProjectId;

function makePreview(reviewSummary: string): VibeReleasePreviewResult {
  return {
    projectId: PROJECT_ID,
    usesWorktrees: true,
    baseBranch: "main",
    targetBranch: "main",
    availableBranches: ["main"],
    releaseApproval: "manual",
    autoReleaseReview: true,
    stagedItems: [
      {
        itemId: "item-1" as VibeItemId,
        title: "Render Markdown in Activity feed",
        status: "ready-to-release",
        branch: "vibe/render-markdown",
        baseBranch: "main",
        mergeStatus: "clean",
        conflictFiles: [],
        commits: [],
        files: [],
        totalAdditions: 10,
        totalDeletions: 2,
        lowestGrade: "A",
        reviewSummary,
        itemType: null,
        priority: null,
        tags: [],
        releaseApprovedAt: null,
        diff: "",
        diffTruncated: false,
        error: null,
      },
    ],
    shippingItems: [],
    overlappingFiles: [],
    totalFiles: 1,
    totalAdditions: 10,
    totalDeletions: 2,
    recentReleases: [],
  };
}

describe("VibeReleaseDialog Reviewer verdict Markdown", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    if (!Element.prototype.getAnimations) {
      Element.prototype.getAnimations = () => [];
    }
    fixture.lastChatMarkdownProps = null;
    fixture.previewResult = AsyncResult.success(
      makePreview(
        "### Verdict\n\n- **Approved** after checking `VibeItemDetailPanel.tsx`\n- See [Report](https://example.com/release/report)",
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("renders Reviewer verdict as bounded compact Markdown and threads workspaceRoot and environmentId", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <TooltipProvider>
            <VibeReleaseDialog
              open
              onOpenChange={() => {}}
              environmentId={ENV_ID}
              projectId={PROJECT_ID}
              projectTitle="Acme Demo"
              workspaceRoot="/Users/me/acme"
              releaseApproval="manual"
            />
          </TooltipProvider>,
        );
      });

      const verdictRegion = document.body.querySelector<HTMLElement>(
        "[aria-label='Reviewer verdict']",
      );
      expect(verdictRegion).not.toBeNull();
      expect(verdictRegion?.tabIndex).toBe(0);
      expect(verdictRegion?.className).toContain("max-h-40");
      expect(verdictRegion?.className).toContain("overflow-x-hidden");
      expect(verdictRegion?.className).toContain("overflow-y-auto");

      const markdownRoot = verdictRegion?.querySelector<HTMLElement>(".chat-markdown");
      expect(markdownRoot?.className).toContain("chat-markdown-compact");
      expect(verdictRegion?.querySelector("h4[data-md-heading='3']")?.textContent).toBe("Verdict");
      expect(verdictRegion?.querySelector("strong")?.textContent).toBe("Approved");
      expect(verdictRegion?.querySelector(":not(pre) > code")?.textContent).toBe(
        "VibeItemDetailPanel.tsx",
      );
      expect(
        verdictRegion?.querySelector<HTMLAnchorElement>(
          "a[href='https://example.com/release/report']",
        ),
      ).not.toBeNull();

      expect(fixture.lastChatMarkdownProps?.cwd).toBe("/Users/me/acme");
      expect(fixture.lastChatMarkdownProps?.environmentId).toBe(ENV_ID);
      expect(fixture.lastChatMarkdownProps?.minSemanticHeadingLevel).toBe(4);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
