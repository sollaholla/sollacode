// @vitest-environment happy-dom
import type { PreviewAccountPrompt } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { PreviewAccountPrompts } from "./PreviewAccountPrompts";

let container: HTMLDivElement;
let root: Root;
let answerPrompt: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  answerPrompt = vi.fn(async () => undefined);
  Object.defineProperty(window, "desktopBridge", {
    configurable: true,
    value: {
      preview: {
        accounts: {
          answerPrompt,
        },
      },
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(window, "desktopBridge");
  vi.unstubAllGlobals();
});

describe("PreviewAccountPrompts", () => {
  it("renders a saved-login picker when multiple saved credentials exist for a site", async () => {
    const prompts: ReadonlyArray<PreviewAccountPrompt> = [
      {
        id: "prompt-root",
        kind: "fill-saved",
        credentialId: "cred-1",
        origin: "https://app.example.com",
        username: "work@example.com",
        choices: [
          {
            promptId: "choice-work",
            credentialId: "cred-1",
            username: "work@example.com",
            label: "Work",
          },
          {
            promptId: "choice-personal",
            credentialId: "cred-2",
            username: "personal@example.com",
            label: "Personal",
          },
        ],
      },
    ];

    await act(async () => {
      root.render(<PreviewAccountPrompts prompts={prompts} />);
    });

    expect(container.textContent).toContain("Choose a saved login to fill");
    expect(container.textContent).toContain("Work");
    expect(container.textContent).toContain("Personal");
    expect(container.textContent).not.toContain("work@example.com");
    expect(container.textContent).not.toContain("personal@example.com");

    const buttons = [...container.querySelectorAll("button")];
    const personalButton = buttons.find(
      (button) => button.getAttribute("aria-label") === "Fill Personal",
    );
    expect(personalButton).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      personalButton?.click();
    });
    expect(answerPrompt).toHaveBeenCalledWith("choice-personal", "accept");

    const dismissButton = buttons.find((button) => button.textContent?.trim() === "Not now");
    expect(dismissButton).toBeInstanceOf(HTMLButtonElement);
    await act(async () => {
      dismissButton?.click();
    });
    expect(answerPrompt).toHaveBeenCalledWith("prompt-root", "dismiss");
  });

  it("renders remember and single fill-saved bars", async () => {
    const prompts: ReadonlyArray<PreviewAccountPrompt> = [
      {
        id: "prompt-remember",
        kind: "remember",
        origin: "https://app.example.com",
        username: "work@example.com",
        update: false,
      },
      {
        id: "prompt-fill",
        kind: "fill-saved",
        credentialId: "cred-1",
        origin: "https://app.example.com",
        username: "work@example.com",
      },
    ];

    await act(async () => {
      root.render(<PreviewAccountPrompts prompts={prompts} />);
    });

    const buttons = [...container.querySelectorAll("button")];
    const rememberButton = buttons.find((button) => button.textContent?.trim() === "Remember");
    const fillButton = buttons.find((button) => button.textContent?.trim() === "Fill");
    await act(async () => {
      rememberButton?.click();
      fillButton?.click();
    });
    expect(answerPrompt).toHaveBeenCalledWith("prompt-remember", "accept");
    expect(answerPrompt).toHaveBeenCalledWith("prompt-fill", "accept");
  });
});
