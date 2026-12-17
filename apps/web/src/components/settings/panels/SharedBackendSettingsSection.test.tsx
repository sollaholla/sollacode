// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { GeneralChatModeRow } from "./SharedBackendSettingsSection";

const fixture = vi.hoisted(() => ({
  chatMode: "standard",
  selections: {} as Record<string, { instanceId: string; model: string }>,
  update: vi.fn(),
  subscribe: vi.fn((enabled: boolean) =>
    enabled
      ? [
          {
            environmentId: "host",
            session: { status: "running", providerInstanceId: "codex", activeTurnId: "turn" },
          },
        ]
      : [],
  ),
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => [
    {
      enabled: true,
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
vi.mock("../../../state/environments", () => ({ usePrimaryEnvironmentId: () => "host" }));
vi.mock("../../../state/entities", () => ({ useThreadShellsWhen: fixture.subscribe }));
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

it("changes capacity without changing any chat assignment and redacts account labels", async () => {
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
    expect(fixture.subscribe).toHaveBeenLastCalledWith(false);
    expect(container.textContent).not.toContain("Default provider limit");
    await toggle();
    expect(fixture.update).toHaveBeenLastCalledWith({ chatMode: "shared-backend" });
    fixture.chatMode = "shared-backend";
    await act(async () => root.render(<GeneralChatModeRow />));
    expect(fixture.subscribe).toHaveBeenLastCalledWith(true);
    expect(container.textContent).toContain("Default provider limit");
    expect(container.textContent).toContain("1 active in visible chats");
    expect(container.textContent).toContain("Studio");
    expect(container.innerHTML).not.toContain("work@example.com");
    expect(container.querySelector('[aria-label="Codex shared account"]')?.textContent).toContain(
      "Use chat settings",
    );
    fixture.selections = { codex: { instanceId: "codex", model: "example" } };
    await act(async () => root.render(<GeneralChatModeRow />));
    expect(container.querySelector('[aria-label="Codex shared model"]')?.textContent).toContain(
      "Example",
    );
    expect(container.querySelector('[aria-label="Codex shared effort"]')?.textContent).toContain(
      "Low",
    );
    expect(container.querySelector('[aria-label="Provider limit"]')?.textContent).toContain("2");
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
