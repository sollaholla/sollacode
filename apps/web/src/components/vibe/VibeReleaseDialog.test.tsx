// @vitest-environment happy-dom

import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  VibeDeployWorkflowFile,
  VibeItemId,
  VibeReleaseHistoryEntry,
  VibeReleaseId,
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
    deployRelease: { _tag: "deployRelease" },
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
    deployMode: "manual",
    deployWorkflowFiles: [],
    deployPrompt: null,
    deployModelSelection: null,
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

  it("configures Deploy mode, workflow files, custom prompt, and triggers manual deploy on shipped releases", async () => {
    fixture.noopCommand.mockClear();
    const shippedRelease: VibeReleaseHistoryEntry = {
      releaseId: "rel-deploy-1" as VibeReleaseId,
      projectId: PROJECT_ID,
      baseBranch: "main",
      releaseVersion: "v2.0.0",
      status: "shipped",
      autoApproved: false,
      itemIds: ["item-1" as VibeItemId],
      itemTitles: ["Render Markdown in Activity feed"],
      landedCommits: ["abcdef1234567890"],
      createdAt: "2026-12-10T10:00:00.000Z",
      shippedAt: "2026-12-10T10:05:00.000Z",
      deployStatus: "failed",
      deployThreadId: "vibe-deploy:rel-deploy-1:abc" as ThreadId,
      deploySummary: "Smoke check failed",
      deployError: "Timeout reaching staging",
      deployStartedAt: "2026-12-10T10:06:00.000Z",
      deployCompletedAt: "2026-12-10T10:07:00.000Z",
    };
    const onOpenThread = vi.fn();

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
              deployMode="manual"
              deployWorkflowFiles={[".github/workflows/deploy.yml" as VibeDeployWorkflowFile]}
              deployPrompt="Run production smoke check."
              recentReleases={[shippedRelease]}
              onOpenThread={onOpenThread}
            />
          </TooltipProvider>,
        );
      });

      const deployTab = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("[role='tab']"),
      ).find((el) => el.textContent?.includes("Deploy"));
      expect(deployTab).toBeDefined();
      expect(deployTab?.getAttribute("aria-controls")).toBeTruthy();

      await act(async () => {
        deployTab!.click();
      });

      const tabPanel = document.body.querySelector<HTMLElement>("[role='tabpanel']");
      expect(tabPanel).not.toBeNull();
      expect(tabPanel?.getAttribute("aria-labelledby")).toBe(deployTab?.id);

      // Both deployError AND deploySummary are rendered, plus timestamps.
      expect(document.body.textContent).toContain(".github/workflows/deploy.yml");
      expect(document.body.textContent).toContain("Timeout reaching staging");
      expect(document.body.textContent).toContain("Smoke check failed");
      expect(document.body.textContent).toContain("Deploy started");

      // Release approval toggle and Refresh diff are hidden on the Deploy tab.
      expect(document.body.textContent).not.toContain("Approve manually");
      expect(document.body.textContent).not.toContain("Refresh diff");

      // Toggling Auto deploy mode calls updateBoard.
      const autoButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.trim() === "Auto");
      expect(autoButton).toBeDefined();
      await act(async () => {
        autoButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { projectId: PROJECT_ID, deployMode: "auto" },
      });

      // Invalid workflow path announces alert & sets aria-invalid.
      const workflowInput = document.body.querySelector<HTMLInputElement>(
        "input[placeholder*='deploy.yml']",
      );
      expect(workflowInput).not.toBeNull();
      const setNativeValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      await act(async () => {
        setNativeValue.call(workflowInput, "../escape.sh");
        workflowInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const addButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.trim() === "Add");
      await act(async () => {
        addButton!.click();
      });
      expect(workflowInput?.getAttribute("aria-invalid")).toBe("true");
      expect(document.body.querySelector("[role='alert']")?.textContent).toContain("..");

      // Typing a valid path without clicking Add enables Save and flushes it on Save.
      fixture.noopCommand.mockClear();
      await act(async () => {
        setNativeValue.call(workflowInput, "scripts/smoke.sh");
        workflowInput!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const saveButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Save deploy instructions"));
      expect(saveButton?.disabled).toBe(false);
      await act(async () => {
        saveButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          deployWorkflowFiles: [".github/workflows/deploy.yml", "scripts/smoke.sh"],
          deployPrompt: "Run production smoke check.",
        },
      });

      // Clear deploy config requires two-step confirmation.
      fixture.noopCommand.mockClear();
      const clearButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Clear deploy config"));
      expect(clearButton).toBeDefined();
      await act(async () => {
        clearButton!.click();
      });
      expect(fixture.noopCommand).not.toHaveBeenCalled();
      const confirmClearButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Confirm clear"));
      expect(confirmClearButton).toBeDefined();
      await act(async () => {
        confirmClearButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: {
          projectId: PROJECT_ID,
          deployMode: "manual",
          deployWorkflowFiles: [],
          deployPrompt: null,
          deployModelSelection: null,
        },
      });

      // Retry Deploy triggers deployRelease and Open Deploy chat invokes onOpenThread.
      fixture.noopCommand.mockClear();
      const retryButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Retry Deploy"));
      expect(retryButton).toBeDefined();
      await act(async () => {
        retryButton!.click();
      });
      expect(fixture.noopCommand).toHaveBeenCalledWith({
        environmentId: ENV_ID,
        input: { releaseId: "rel-deploy-1" },
      });

      const openChatButton = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>("button"),
      ).find((el) => el.textContent?.includes("Open Deploy chat"));
      expect(openChatButton).toBeDefined();
      await act(async () => {
        openChatButton!.click();
      });
      expect(onOpenThread).toHaveBeenCalledWith("vibe-deploy:rel-deploy-1:abc");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
