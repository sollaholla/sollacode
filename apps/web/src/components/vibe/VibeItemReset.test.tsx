// @vitest-environment happy-dom

import type { EnvironmentId, VibeItem, VibeItemId, VibeItemResetPreview } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  previewItemReset: vi.fn<(args: unknown) => Promise<unknown>>(),
  resetItem: vi.fn<(args: unknown) => Promise<unknown>>(),
  toast: vi.fn(),
}));
vi.mock("../../state/vibe", () => ({
  vibeEnvironment: { previewItemReset: "previewItemReset", resetItem: "resetItem" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: "previewItemReset" | "resetItem") => fixture[command],
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: fixture.toast } }));

import { resetDiscardLabel, VibeItemReset } from "./VibeItemReset";

const ENV_ID = "env-1" as EnvironmentId;
const item = {
  itemId: "item-1" as VibeItemId,
  title: "Settings page",
  status: "queued",
  workspaceKind: "worktree",
  worktreePath: "/worktrees/acme/vibe-settings-page",
} satisfies Partial<VibeItem>;
const released = { ...item, workspaceKind: null, worktreePath: null };
const preview = (change: Partial<VibeItemResetPreview> = {}) => ({
  _tag: "Success",
  value: {
    refusal: null,
    uncommittedFiles: 3,
    unmergedCommits: 1,
    worktreeBytes: 5 * 1024 ** 2,
    keepWorktree: false,
    unsavedWorkNote: null,
    ...change,
  },
});
const failure = (message: string) => ({ _tag: "Failure", cause: Cause.fail(new Error(message)) });
const done = { _tag: "Success", value: { worktreeRemoved: true, savedWorkRef: null, notes: [] } };

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const focusTarget = createRef<HTMLDivElement>();
const onReset = vi.fn();

const render = (next: typeof item | typeof released = item) =>
  act(async () => {
    root.render(
      <div ref={focusTarget} tabIndex={-1}>
        <VibeItemReset
          environmentId={ENV_ID}
          item={next}
          returnFocusRef={focusTarget}
          onReset={onReset}
        />
      </div>,
    );
  });
const dialog = () => document.querySelector('[role="alertdialog"]');
const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (entry) => entry.textContent?.trim() === label,
  );
const click = (label: string) => act(async () => button(label)!.click());

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.getAnimations ??= () => [];
  vi.resetAllMocks();
  fixture.previewItemReset.mockResolvedValue(preview());
  fixture.resetItem.mockResolvedValue(done);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("VibeItemReset", () => {
  it("names what is deleted for good, with the size, kept-worktree warning, and no backup checkbox", async () => {
    fixture.previewItemReset.mockResolvedValue(preview({ keepWorktree: true }));
    await render();
    expect(dialog()).toBeNull();
    await click("Reset…");
    const text = dialog()!.textContent;
    expect(text).toContain(
      "The worktree and its branch are removed. This frees up to 5 MB. Files shared with other copies stay in use, so it can be less.",
    );
    expect(text).toContain("3 uncommitted files and 1 unmerged commit will be deleted for good.");
    expect(text).not.toContain("hidden copy");
    expect(text).toContain("such as .env and build output, are deleted too.");
    expect(text).toContain("You chose to keep this worktree. Reset removes it anyway.");
    expect(dialog()!.querySelector('[role="checkbox"]')).toBeNull();
    expect(fixture.resetItem).not.toHaveBeenCalled();
    await click("Cancel");
    expect(fixture.resetItem).not.toHaveBeenCalled();
  });

  it("names nested Git repositories or unresolved conflicts before confirming and still allows reset", async () => {
    fixture.previewItemReset.mockResolvedValue(
      preview({
        uncommittedFiles: 2,
        unmergedCommits: 0,
        unsavedWorkNote:
          "Contains another Git repository (vendor), whose files and history will also be deleted.",
      }),
    );
    await render();
    await click("Reset…");
    const text = dialog()!.textContent;
    expect(text).toContain("2 uncommitted files will be deleted for good.");
    expect(text).toContain(
      "Contains another Git repository (vendor), whose files and history will also be deleted.",
    );
    expect(button("Reset item")!.disabled).toBe(false);
    await click("Reset item");
    expect(fixture.resetItem).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_ID,
      input: { itemId: item.itemId },
    });
  });

  it("leaves out an unknown size, tolerates previews without unsavedWorkNote, and says when there is nothing to lose", async () => {
    fixture.previewItemReset.mockResolvedValue({
      _tag: "Success",
      value: {
        refusal: null,
        uncommittedFiles: 0,
        unmergedCommits: 0,
        worktreeBytes: null,
        keepWorktree: false,
      },
    });
    await render();
    await click("Reset…");
    const text = dialog()!.textContent;
    expect(text).toContain("The worktree and its branch are removed.");
    expect(text).toContain("There are no uncommitted files or unmerged commits to lose.");
    expect(text).not.toContain("You chose to keep");
    expect(resetDiscardLabel({ uncommittedFiles: 1, unmergedCommits: 0 })).toBe(
      "1 uncommitted file",
    );
  });

  it("shows why a reset is refused, offers no confirmation, and checks again", async () => {
    fixture.previewItemReset.mockResolvedValueOnce(
      preview({ refusal: "A chat is still running.", uncommittedFiles: null }),
    );
    await render();
    await click("Reset…");
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe("A chat is still running.");
    expect(button("Reset item")).toBeUndefined();
    await click("Check again");
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
    expect(button("Reset item")!.disabled).toBe(false);
  });

  it("sends one reset for a double click and stays open while the board moves on", async () => {
    let finish!: (value: unknown) => void;
    fixture.resetItem.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await render();
    await click("Reset…");
    await act(async () => {
      const confirm = button("Reset item")!;
      confirm.click();
      confirm.click();
    });
    expect(fixture.resetItem).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_ID,
      input: { itemId: item.itemId },
    });
    // The item lets go of its worktree before the folder is gone.
    await render(released);
    expect(dialog()!.textContent).toContain("Resetting…");
    await act(async () => finish(done));
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(button("Reset…")).toBeUndefined();
    expect(document.activeElement).toBe(focusTarget.current);
    expect(onReset).toHaveBeenCalledOnce();
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "success", title: "Item reset" }),
    );
  });

  it("reports a failure in the dialog, or in a toast once it is closed", async () => {
    fixture.resetItem.mockResolvedValueOnce(failure("Git ran out of disk space."));
    await render();
    await click("Reset…");
    await click("Reset item");
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe(
      "Git ran out of disk space.",
    );
    expect(fixture.toast).not.toHaveBeenCalled();

    let finish!: (value: unknown) => void;
    fixture.resetItem.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await click("Reset item");
    await click("Close");
    await act(async () => finish(failure("Git ran out of disk space.")));
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "error", description: "Git ran out of disk space." }),
    );
    expect(onReset).not.toHaveBeenCalled();
  });

  it("says when the old worktree could not be removed yet", async () => {
    fixture.resetItem.mockResolvedValueOnce({
      _tag: "Success",
      value: { worktreeRemoved: false, savedWorkRef: null, notes: ["in use"] },
    });
    await render();
    await click("Reset…");
    await click("Reset item");
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "warning",
        description: "Vibe tries again later. Until then it is listed under Storage.",
      }),
    );
    expect(onReset).toHaveBeenCalledOnce();
  });

  it("shows honest freed space for shared worktrees and reports observed space returned", async () => {
    const GB = 1024 ** 3;
    fixture.previewItemReset.mockResolvedValueOnce(
      preview({ worktreeBytes: 75 * GB, worktreePrivateBytes: 11 * GB }),
    );
    fixture.resetItem.mockResolvedValueOnce({
      _tag: "Success",
      value: {
        worktreeRemoved: true,
        savedWorkRef: null,
        notes: [],
        freedBytes: Math.round(11.2 * GB),
      },
    });
    await render();
    await click("Reset…");
    expect(dialog()!.textContent).toContain(
      "The worktree and its branch are removed. This frees at least 11 GB. The folder is 75 GB, but most of it is shared with other copies.",
    );
    await click("Reset item");
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "success",
        title: "Item reset",
        description:
          "About 11.2 GB of disk space came back. Its next start is a fresh checkout in a new chat.",
      }),
    );

    // Nearly all private: no shared note; omitted freedBytes leaves the came-back sentence out.
    fixture.toast.mockClear();
    fixture.previewItemReset.mockResolvedValueOnce(
      preview({ worktreeBytes: 10 * GB, worktreePrivateBytes: 9.5 * GB }),
    );
    await click("Reset…");
    expect(dialog()!.textContent).toContain(
      "The worktree and its branch are removed. This frees about 9.50 GB.",
    );
    expect(dialog()!.textContent).not.toContain("shared with other copies");
    await click("Reset item");
    expect(fixture.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "success",
        title: "Item reset",
        description: "Its next start is a fresh checkout in a new chat.",
      }),
    );
  });
});
