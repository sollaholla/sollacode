// @vitest-environment happy-dom
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { FilePreviewToolbar, type FilePreviewToolbarProps } from "./FilePreviewToolbar";

function buildProps(overrides: Partial<FilePreviewToolbarProps> = {}): FilePreviewToolbarProps {
  const environmentId = EnvironmentId.make("env-local");
  return {
    environmentId,
    isPrimaryEnvironment: false,
    projectName: "Acme Studio",
    relativePath: "src/engine.ts",
    absolutePath: "/Users/me/acme/src/engine.ts",
    threadRef: { environmentId, threadId: ThreadId.make("thread-1") },
    keybindings: [],
    availableEditors: [],
    explorerOpen: false,
    explorerCoversViewer: false,
    onToggleExplorer: vi.fn(),
    saveStatus: { kind: "dirty" },
    onSaveNow: vi.fn(),
    onRetrySave: vi.fn(),
    canSearchFile: true,
    findOpen: false,
    onToggleFind: vi.fn(),
    canOpenInCode: true,
    onOpenInCode: vi.fn(),
    isMarkdown: true,
    renderMarkdown: false,
    onToggleRenderMarkdown: vi.fn(),
    isMedia: false,
    canOpenInBrowser: true,
    onOpenInBrowser: vi.fn(),
    ...overrides,
  };
}

describe("FilePreviewToolbar", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    if (typeof Element !== "undefined" && typeof Element.prototype.getAnimations !== "function") {
      Element.prototype.getAnimations = () => [];
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders centered 44px mobile touch targets on all file preview controls", async () => {
    await act(async () => {
      root.render(<FilePreviewToolbar {...buildProps()} />);
    });

    const explorerToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show file explorer"]',
    )!;
    const findToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Find in file"]',
    )!;
    const codeButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open file in Code IDE"]',
    )!;
    const markdownToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show rendered markdown"]',
    )!;
    const browserToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open file in preview browser"]',
    )!;
    const dirtyPill = container.querySelector<HTMLButtonElement>(
      '[data-file-save-status="dirty"]',
    )!;

    for (const toggle of [explorerToggle, findToggle, markdownToggle, browserToggle]) {
      expect(toggle).not.toBeNull();
      expect(toggle.className).toContain("max-md:size-11");
      expect(toggle.className).toContain("pointer-coarse:size-11");
      expect(toggle.className).toContain("pointer-coarse:after:inset-1/2");
      expect(toggle.className).toContain("pointer-coarse:after:-translate-1/2");
    }
    expect(codeButton.className).toContain("max-md:size-11");
    expect(codeButton.className).toContain("pointer-coarse:size-11");
    expect(dirtyPill.className).toContain("max-md:min-h-11");
    expect(dirtyPill.className).toContain("pointer-coarse:min-h-11");
  });

  it("omits viewer-only actions when the mobile file explorer covers the viewer", async () => {
    await act(async () => {
      root.render(
        <FilePreviewToolbar {...buildProps({ explorerOpen: true, explorerCoversViewer: true })} />,
      );
    });

    expect(container.querySelector('button[aria-label="Hide file explorer"]')).not.toBeNull();
    expect(container.querySelector("[data-file-breadcrumbs]")?.textContent).toContain("engine.ts");
    expect(container.querySelector('button[aria-label="Find in file"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Open file in Code IDE"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Show rendered markdown"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Open file in preview browser"]')).toBeNull();
    expect(container.querySelector('[data-file-save-status="dirty"]')).toBeNull();
  });
});
