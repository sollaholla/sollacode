// @vitest-environment happy-dom
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ProviderModelPicker } from "./ProviderModelPicker";

it("opens details for the shared account and offers only provider switches", async () => {
  const saved = ProviderInstanceId.make("codex");
  const shared = ProviderInstanceId.make("studio");
  const other = ProviderInstanceId.make("claudeAgent");
  const codex: ServerProvider = {
    driver: ProviderDriverKind.make("codex"),
    instanceId: saved,
    displayName: "Codex",
    installed: true,
    enabled: true,
    status: "ready",
    version: "1",
    auth: { status: "authenticated", label: "Personal" },
    checkedAt: "2026-08-03T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const claude = ProviderDriverKind.make("claudeAgent");
  const entries = deriveProviderInstanceEntries([
    codex,
    { ...codex, instanceId: shared, auth: { status: "authenticated", label: "Studio" } },
    { ...codex, instanceId: other, driver: claude, displayName: "Claude" },
  ]);
  const select = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    const render = (turnState: "switching" | "active") =>
      act(async () =>
        root.render(
          <ProviderModelPicker
            activeInstanceId={saved}
            model="previous"
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={new Map()}
            canEditSharedSettings={false}
            onInstanceModelChange={select}
            sharedDisplay={{
              turnState,
              title: "Codex",
              driver: codex.driver,
              available: true,
              account: "Account 2",
              model: "Example model",
              selection: {
                instanceId: shared,
                model: "example",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
              alternatives: [
                {
                  driver: claude,
                  title: "Claude",
                  selection: { instanceId: other, model: "example-2" },
                },
              ],
            }}
          />,
        ),
      );
    await render("switching");
    const button = container.querySelector<HTMLElement>('[aria-label="Provider details, Codex"]');
    if (!button) throw new Error("Missing provider button");
    expect(button.textContent).toBe("");
    await act(async () => button.click());
    const popup = document.querySelector('[data-slot="popover-popup"]');
    expect(popup?.textContent).toContain("Switching to shared settings");
    expect(popup?.textContent).toContain("next turn");
    expect(popup?.textContent).not.toContain("Shared mode active");
    await render("active");
    expect(popup?.textContent).toContain("Shared mode active");
    expect(popup?.textContent).not.toContain("next turn");
    expect(popup?.textContent).toContain("Example model");
    expect(popup?.textContent).toContain("Studio");
    expect(popup?.textContent).not.toMatch(/Personal|High|effort/i);
    const option = Array.from(popup?.querySelectorAll("button") ?? []).find(
      (item) => item.textContent === "Claude",
    );
    if (!option) throw new Error("Missing provider switch");
    await act(async () => option.click());
    expect(select).toHaveBeenCalledWith(other, "example-2");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
