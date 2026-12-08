// @vitest-environment happy-dom
import { EnvironmentId } from "@t3tools/contracts";
import { act, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useModalInertBackground } from "~/components/ui/modalInert";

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

  it("isolates #root siblings while open and fully restores interactivity and trigger focus on Escape", async () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    document.body.append(appRoot);
    const root = createRoot(appRoot);

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "dialog") {
          return {
            width: 460,
            height: 240,
            top: 40,
            left: 400,
            bottom: 280,
            right: 860,
            x: 400,
            y: 40,
            toJSON: () => ({}),
          };
        }
        return {
          width: 0,
          height: 0,
          top: 0,
          left: 0,
          bottom: 0,
          right: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      });

    function Harness() {
      // Simulate mounted ambient Base UI Dialog/Sheet keeping global observers active.
      useModalInertBackground();
      const [mode, setMode] = useState<"line" | null>(null);
      return (
        <div className="app-shell">
          <aside data-testid="sidebar">
            <button type="button">Sidebar Action</button>
          </aside>
          <main data-testid="workspace">
            <section data-testid="editor-region">
              <button type="button" data-testid="line-trigger" onClick={() => setMode("line")}>
                Ln 1, Col 1
              </button>
            </section>
            <CodeQuickOpenDialog
              mode={mode}
              environmentId={EnvironmentId.make("env-1")}
              cwd="/Users/me/acme"
              theme="light"
              symbols={[]}
              totalLines={120}
              onClose={() => setMode(null)}
              onSelectFile={vi.fn()}
              onJumpToLine={vi.fn()}
            />
          </main>
        </div>
      );
    }

    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <Harness />
          </StrictMode>,
        );
      });
      const sidebar = appRoot.querySelector<HTMLElement>('[data-testid="sidebar"]')!;
      const editorRegion = appRoot.querySelector<HTMLElement>('[data-testid="editor-region"]')!;
      const trigger = appRoot.querySelector<HTMLButtonElement>('[data-testid="line-trigger"]')!;

      trigger.focus();
      await act(async () => {
        trigger.click();
      });

      const dialog = appRoot.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')!;
      expect(dialog).not.toBeNull();
      expect(sidebar.inert).toBe(true);
      expect(sidebar.getAttribute("aria-hidden")).toBe("true");
      expect(editorRegion.inert).toBe(true);
      expect(editorRegion.getAttribute("aria-hidden")).toBe("true");
      expect(dialog.inert).toBe(false);

      await act(async () => {
        dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });

      expect(appRoot.querySelector('[role="dialog"]')).toBeNull();
      expect(sidebar.inert).toBe(false);
      expect(sidebar.getAttribute("aria-hidden")).toBeNull();
      expect(editorRegion.inert).toBe(false);
      expect(editorRegion.getAttribute("aria-hidden")).toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      rectSpy.mockRestore();
      await act(async () => root.unmount());
      appRoot.remove();
    }
  });

  it("dismisses via capture-phase Escape even when focus leaves the input, prevents outer sheet Escape, and preserves original trigger across mode switch", async () => {
    const appRoot = document.createElement("div");
    appRoot.id = "root";
    document.body.append(appRoot);
    const root = createRoot(appRoot);
    const outerSheetEscapeSpy = vi.fn();
    document.addEventListener("keydown", outerSheetEscapeSpy);

    function ModeHarness() {
      useModalInertBackground();
      const [mode, setMode] = useState<"line" | "symbols" | null>(null);
      return (
        <div>
          <button type="button" data-testid="trigger" onClick={() => setMode("line")}>
            Ln 1, Col 1
          </button>
          <button type="button" data-testid="switch-symbols" onClick={() => setMode("symbols")}>
            Switch
          </button>
          <CodeQuickOpenDialog
            mode={mode}
            environmentId={EnvironmentId.make("env-1")}
            cwd="/Users/me/acme"
            theme="dark"
            symbols={[{ name: "init", kind: "function", line: 1 }]}
            totalLines={120}
            onClose={() => setMode(null)}
            onSelectFile={vi.fn()}
            onJumpToLine={vi.fn()}
          />
        </div>
      );
    }

    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <ModeHarness />
          </StrictMode>,
        );
      });
      const trigger = appRoot.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!;
      const switchBtn = appRoot.querySelector<HTMLButtonElement>('[data-testid="switch-symbols"]')!;
      trigger.focus();

      await act(async () => {
        trigger.click();
      });

      // Synchronous focus lands inside the dialog immediately (no rAF race).
      const lineInput = appRoot.querySelector<HTMLInputElement>('input[aria-label="Go to line"]');
      expect(document.activeElement).toBe(lineInput);

      // Switching mode from line -> symbols focuses the symbols input while preserving original trigger.
      await act(async () => {
        switchBtn.click();
      });
      const symbolsInput = appRoot.querySelector<HTMLInputElement>(
        'input[aria-label="Go to symbol in file"]',
      );
      expect(document.activeElement).toBe(symbolsInput);

      // Blur focus out to document.body (simulating clicking non-input dialog text or outer container).
      symbolsInput!.blur();
      expect(document.activeElement).toBe(document.body);

      // Capture-phase Escape closes only CodeQuickOpenDialog, blocks outer Sheet bubble listener,
      // and restores focus to the original trigger button.
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(appRoot.querySelector('[role="dialog"]')).toBeNull();
      expect(outerSheetEscapeSpy).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(trigger);
    } finally {
      document.removeEventListener("keydown", outerSheetEscapeSpy);
      await act(async () => root.unmount());
      appRoot.remove();
    }
  });
});
