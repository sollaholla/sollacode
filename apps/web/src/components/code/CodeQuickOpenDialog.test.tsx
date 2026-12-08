// @vitest-environment happy-dom
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("~/components/files/projectFilesQueryState", () => ({
  useProjectFilePickerQuery: () => ({
    entries: [
      { path: "src/engine.ts", kind: "file" },
      { path: "src/parser.ts", kind: "file" },
    ],
    isPending: false,
  }),
}));

import { CodeQuickOpenDialog } from "./CodeQuickOpenDialog";

describe("CodeQuickOpenDialog", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders accessible dialog, combobox, listbox semantics, keyboard selection, and 44px mobile controls", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open";
    document.body.append(trigger);
    trigger.focus();

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onClose = vi.fn();
    const onSelectFile = vi.fn();

    try {
      await act(async () => {
        root.render(
          <CodeQuickOpenDialog
            mode="files"
            environmentId={EnvironmentId.make("env-1")}
            cwd="/Users/me/acme"
            theme="dark"
            compactMobile
            symbols={[]}
            totalLines={120}
            onClose={onClose}
            onSelectFile={onSelectFile}
            onJumpToLine={vi.fn()}
          />,
        );
      });

      const dialog = container.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
      const input = container.querySelector<HTMLInputElement>('input[aria-label="Go to file"]');
      const listbox = container.querySelector<HTMLElement>('[role="listbox"]');
      const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
      const cancelBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (btn) => btn.textContent?.trim() === "Cancel",
      );

      expect(dialog?.getAttribute("aria-label")).toBe("Go to file");
      expect(input?.getAttribute("role")).toBe("combobox");
      expect(input?.getAttribute("aria-controls")).toBe(listbox?.id);
      expect(options).toHaveLength(2);
      expect(options[0]!.getAttribute("aria-selected")).toBe("true");
      expect(cancelBtn?.className).toContain("min-h-11");

      // ArrowDown moves selection to second file, Enter selects it.
      await act(async () => {
        dialog!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
      expect(options[1]!.getAttribute("aria-selected")).toBe("true");
      expect(input!.getAttribute("aria-activedescendant")).toBe(options[1]!.id);

      await act(async () => {
        dialog!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(onSelectFile).toHaveBeenCalledWith("src/parser.ts");
      expect(onClose).toHaveBeenCalledTimes(1);

      // Unmounting restores focus to the trigger element.
      await act(async () => root.unmount());
      expect(document.activeElement).toBe(trigger);
    } finally {
      container.remove();
      trigger.remove();
    }
  });

  it("renders accessible symbols and line modals with 44px mobile Go and Cancel buttons", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onJumpToLine = vi.fn();

    try {
      await act(async () => {
        root.render(
          <CodeQuickOpenDialog
            mode="line"
            environmentId={EnvironmentId.make("env-1")}
            cwd="/Users/me/acme"
            theme="dark"
            compactMobile
            symbols={[{ name: "parseInvoice", kind: "function", line: 42 }]}
            totalLines={120}
            onClose={vi.fn()}
            onSelectFile={vi.fn()}
            onJumpToLine={onJumpToLine}
          />,
        );
      });

      const dialog = container.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
      const input = container.querySelector<HTMLInputElement>('input[aria-label="Go to line"]');
      const goBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
        (btn) => btn.textContent?.trim() === "Go",
      );
      expect(dialog?.getAttribute("aria-label")).toBe("Go to line");
      expect(input).not.toBeNull();
      expect(input?.className).toContain("h-9");
      expect(input?.className).toContain("focus:ring-2");
      expect(goBtn?.className).toContain("min-h-11");

      await act(async () => {
        root.render(
          <CodeQuickOpenDialog
            mode="line"
            environmentId={EnvironmentId.make("env-1")}
            cwd="/Users/me/acme"
            theme="light"
            symbols={[]}
            totalLines={120}
            onClose={vi.fn()}
            onSelectFile={vi.fn()}
            onJumpToLine={onJumpToLine}
          />,
        );
      });
      const desktopInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Go to line"]',
      );
      expect(desktopInput?.className).toContain("h-7");
      expect(desktopInput?.className).toContain("focus:ring-2");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
