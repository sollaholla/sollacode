// @vitest-environment happy-dom
import { ThreadId } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import ProjectScriptsControl, { type ProjectActionAgentRequest } from "./ProjectScriptsControl";

// happy-dom has no Element.getAnimations, and the dialog's ScrollArea calls it
// from a timeout after the test ends. Module scope so it outlives teardown.
if (typeof Element.prototype.getAnimations !== "function") {
  Element.prototype.getAnimations = () => [];
}

const unusedAction = async () => AsyncResult.success(undefined);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const byText = (selector: string, text: string) => {
  const element = [...document.querySelectorAll<HTMLElement>(selector)].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!element) throw new Error(`Missing ${selector}: ${text}`);
  return element;
};

const openAddDialog = async (agentRequest?: ProjectActionAgentRequest) => {
  await act(async () =>
    root.render(
      <ProjectScriptsControl
        scripts={[]}
        keybindings={[]}
        onRunScript={vi.fn()}
        onAddScript={unusedAction}
        onUpdateScript={unusedAction}
        onDeleteScript={unusedAction}
        agentRequest={agentRequest}
      />,
    ),
  );
  const trigger = document.querySelector<HTMLElement>('[aria-label="Actions"]');
  await act(async () => trigger?.click());
  await act(async () => byText('[role="menuitem"]', "Add action").click());
};

it("asks the chosen chat's agent to set up the action from the AI tab", async () => {
  const onAsk = vi.fn(async () => true);
  const sideChat = ThreadId.make("thread-side");
  await openAddDialog({
    chats: [
      { threadId: ThreadId.make("thread-main"), title: "This chat" },
      { threadId: sideChat, title: "Docs side chat" },
    ],
    onAsk,
  });
  const manualTab = byText('[role="tab"]', "Manual");
  const aiTab = byText('[role="tab"]', "AI");
  expect(manualTab.getAttribute("aria-selected")).toBe("true");
  expect(manualTab.getAttribute("tabindex")).toBe("0");
  expect(aiTab.getAttribute("tabindex")).toBe("-1");

  manualTab.focus();
  await act(async () => {
    manualTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
  expect(aiTab.getAttribute("aria-selected")).toBe("true");
  expect(aiTab.getAttribute("tabindex")).toBe("0");
  expect(document.activeElement).toBe(aiTab);

  // Reverse arrow navigation must return to Manual with focus retained on the tablist.
  await act(async () => {
    aiTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  });
  expect(manualTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(manualTab);

  await act(async () => {
    manualTab.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
  });
  expect(aiTab.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(aiTab);

  const prompt = document.querySelector<HTMLTextAreaElement>("#action-agent-prompt");
  expect(prompt).not.toBeNull();
  expect(document.querySelector('[aria-label="Chat to ask"]')).not.toBeNull();

  // An empty request is refused in place.
  await act(async () => byText("button", "Ask agent").click());
  expect(onAsk).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Say what the action should do.");

  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    setValue?.call(prompt, "Make it so I can launch the docs site");
    prompt!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => byText("button", "Ask agent").click());
  expect(onAsk).toHaveBeenCalledWith({
    request: "Make it so I can launch the docs site",
    threadId: ThreadId.make("thread-main"),
  });
});

it("shows only the manual form without a chat to ask", async () => {
  await openAddDialog();
  expect(document.querySelector('[role="tab"]')).toBeNull();
  expect(document.querySelector("#script-name")).not.toBeNull();
});

it("collapses saved scripts into a single 32px Actions menu button on mobile", async () => {
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn((query: string) => ({
    matches: query === "(max-width: 767px)",
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;

  try {
    const onRunScript = vi.fn();
    await act(async () =>
      root.render(
        <ProjectScriptsControl
          scripts={[
            {
              id: "script-dev",
              name: "Dev",
              command: "pnpm dev",
              icon: "play",
              runOnWorktreeCreate: false,
              checkBeforeDone: false,
            },
          ]}
          keybindings={[]}
          onRunScript={onRunScript}
          onAddScript={unusedAction}
          onUpdateScript={unusedAction}
          onDeleteScript={unusedAction}
        />,
      ),
    );

    expect(document.querySelector('[aria-label="Project scripts"]')).toBeNull();
    const trigger = document.querySelector<HTMLElement>('[aria-label="Actions"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.className).toContain("max-sm:h-8");
    expect(trigger?.className).toContain("max-sm:w-8");

    await act(async () => trigger?.click());
    const menuItems = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(menuItems.length).toBeGreaterThanOrEqual(3);
    for (const item of menuItems) {
      expect(
        item.querySelectorAll('button, a, input, [role="button"], [role="menuitem"]').length,
      ).toBe(0);
    }
    const editItem = document.querySelector<HTMLElement>('[aria-label="Edit Dev"]');
    expect(editItem?.getAttribute("role")).toBe("menuitem");
    await act(async () => byText('[role="menuitem"]', "Dev").click());
    expect(onRunScript).toHaveBeenCalledWith(expect.objectContaining({ id: "script-dev" }));
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});
