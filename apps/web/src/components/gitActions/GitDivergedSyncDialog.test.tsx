// @vitest-environment happy-dom
import type { VcsStatusResult } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { GitDivergedSyncDialog } from "./GitActionDialogs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let restoreGetAnimations: (() => void) | null = null;

beforeEach(() => {
  if (typeof Element.prototype.getAnimations !== "function") {
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      writable: true,
      value: () => [],
    });
    restoreGetAnimations = () => {
      delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
    };
  }
});

afterEach(() => {
  restoreGetAnimations?.();
  restoreGetAnimations = null;
});

function divergedStatus(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [{ path: "src/app.ts", insertions: 3, deletions: 1 }],
      insertions: 3,
      deletions: 1,
    },
    hasUpstream: true,
    upstreamRef: "origin/main",
    aheadCount: 1130,
    behindCount: 9,
    pr: null,
    ...overrides,
  };
}

describe("GitDivergedSyncDialog", () => {
  it("displays plain-language divergence evidence, safe non-destructive commands, and read-only Refresh status", async () => {
    const onRefreshStatus = vi.fn();
    const onOpenChange = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <GitDivergedSyncDialog
            open
            gitStatus={divergedStatus()}
            isDefaultRef
            isRefreshing={false}
            onOpenChange={onOpenChange}
            onRefreshStatus={onRefreshStatus}
          />,
        );
      });

      const dialog = document.body.querySelector('[data-testid="git-diverged-sync-dialog"]');
      expect(dialog).not.toBeNull();
      const text = dialog!.textContent ?? "";
      expect(text).toContain("Sync ref: branch has diverged");
      expect(text).toContain("main has 1130 local commits not on origin/main");
      expect(text).toContain("9 commits not on main");
      expect(text).toContain("Uncommitted changes present");
      expect(text).toContain("git merge origin/main");
      expect(text).toContain("git merge --abort");
      expect(text).toContain('git stash push -u -m "pre-sync-backup"');
      expect(text).not.toContain("reset --hard");
      expect(text).not.toContain("--force");

      const refreshBtn = [...dialog!.querySelectorAll("button")].find((btn) =>
        btn.textContent?.includes("Refresh status"),
      );
      expect(refreshBtn).toBeDefined();
      await act(async () => {
        refreshBtn!.click();
      });
      expect(onRefreshStatus).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("uses feature-branch rebase policy and omits uncommitted-edits banner when working tree is clean", async () => {
    const onRefreshStatus = vi.fn();
    const onOpenChange = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <GitDivergedSyncDialog
            open
            gitStatus={divergedStatus({
              isDefaultRef: false,
              refName: "feat/demo",
              upstreamRef: "origin/feat/demo",
              hasWorkingTreeChanges: false,
              workingTree: { files: [], insertions: 0, deletions: 0 },
              aheadCount: 2,
              behindCount: 3,
            })}
            isDefaultRef={false}
            isRefreshing={false}
            onOpenChange={onOpenChange}
            onRefreshStatus={onRefreshStatus}
          />,
        );
      });

      const dialog = document.body.querySelector('[data-testid="git-diverged-sync-dialog"]');
      expect(dialog).not.toBeNull();
      const text = dialog!.textContent ?? "";
      expect(text).toContain("git rebase origin/feat/demo");
      expect(text).toContain("git rebase --abort");
      expect(text).not.toContain("Uncommitted changes present");
      expect(text).not.toContain("reset --hard");
      expect(text).not.toContain("--force");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
