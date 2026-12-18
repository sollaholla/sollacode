// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { GeneralChatModeRow } from "./SharedBackendSettingsSection";

const fixture = vi.hoisted(() => ({
  chatMode: "standard",
  selections: {} as Record<string, { instanceId: string; model: string }>,
  update: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => [
    {
      enabled: true,
      installed: true,
      auth: { status: "authenticated", email: "work@example.com" },
      driver: "codex",
      instanceId: "codex",
      displayName: "Studio (work@example.com)",
      models: [
        {
          slug: "example",
          name: "Example",
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                type: "select",
                label: "Effort",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ],
    },
  ],
}));
vi.mock("../../../state/server", () => ({ primaryServerProvidersAtom: {} }));
vi.mock("../../../hooks/useSettings", () => ({
  usePrimarySettings: () => ({
    chatMode: fixture.chatMode,
    sharedBackend: {
      maxActiveThreads: 4,
      instances: { codex: { maxActiveThreads: 2 } },
      providerSelections: fixture.selections,
    },
  }),
  useUpdatePrimarySettings: () => fixture.update,
}));

it("explains shared access, preserves chat assignments and redacts account labels", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const toggle = async () => {
    const button = container.querySelector<HTMLElement>('[role="switch"]');
    if (!button) throw new Error("Missing Shared Backend switch");
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(<GeneralChatModeRow />));
    expect(container.textContent).not.toContain("Default provider limit");
    await toggle();
    expect(fixture.update).toHaveBeenLastCalledWith({ chatMode: "shared-backend" });
    fixture.chatMode = "shared-backend";
    await act(async () => root.render(<GeneralChatModeRow />));
    expect(container.textContent).not.toContain("Turn limits");
    expect(container.textContent).toContain("one conversation");
    expect(container.textContent).toContain("full access");
    expect(container.textContent).not.toContain("Use chat settings");
    expect(container.textContent).not.toContain("Default limit");
    expect(container.innerHTML).not.toContain("work@example.com");
    expect(container.querySelector('[aria-label="Codex shared account"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Codex shared effort"]')?.textContent).toContain(
      "High",
    );
    fixture.selections = { codex: { instanceId: "codex", model: "example" } };
    await act(async () => root.render(<GeneralChatModeRow />));
    expect(container.querySelector('[aria-label="Codex shared model"]')?.textContent).toContain(
      "Example",
    );
    expect(container.querySelector('[aria-label="Codex shared effort"]')?.textContent).toContain(
      "Low",
    );
    expect(container.querySelector('[aria-label="Provider limit"]')).toBeNull();
    await toggle();
    expect(fixture.update.mock.calls).toEqual([
      [{ chatMode: "shared-backend" }],
      [{ chatMode: "standard" }],
    ]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
