import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import { ModelPickerContent } from "./ModelPickerContent";
import "../../index.css";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => refresh }));

const instanceId = ProviderInstanceId.make("codex-work");
const windows = EnvironmentId.make("windows");
const mac = EnvironmentId.make("mac");
const sol = { slug: "gpt-6.2-sol", name: "GPT-6.2 Sol", isCustom: false, capabilities: null };
const astra = { ...sol, slug: "gpt-6.3-astra", name: "GPT-6.3 Astra" };
const original: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-12T00:00:00.000Z",
  models: [sol],
  slashCommands: [],
  skills: [],
};
const refreshed = { ...original, checkedAt: "2026-12-12T00:01:00.000Z", models: [astra] };

it.each([false, true])(
  "refreshes only the selected environment and selects a newly offered model (phone %s)",
  async (phone) => {
    await page.viewport(phone ? 360 : 1200, 720);
    const container = document.createElement("div");
    if (phone) container.className = "dark bg-background";
    container.style.height = "100vh";
    document.body.append(container);
    const root = createRoot(container);
    const select = vi.fn();
    const render = (environmentId: EnvironmentId, provider: ServerProvider) => {
      const entries = deriveProviderInstanceEntries([provider]);
      root.render(
        <ModelPickerContent
          environmentId={environmentId}
          activeInstanceId={instanceId}
          model={sol.slug}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={
            new Map([
              [instanceId, getAppModelOptionsForInstance(DEFAULT_UNIFIED_SETTINGS, entries[0]!)],
            ])
          }
          fullScreen={phone}
          terminalOpen={false}
          onInstanceModelChange={select}
        />,
      );
    };
    try {
      refresh
        .mockReset()
        .mockResolvedValueOnce({ _tag: "Failure" })
        .mockResolvedValueOnce({ _tag: "Success", value: { providers: [refreshed] } });
      render(windows, original);
      const button = page.getByRole("button", { name: "Refresh Codex models", exact: true });
      await expect.element(button).toBeVisible();
      await button.click();
      expect(refresh).toHaveBeenCalledWith({ environmentId: windows, input: { instanceId } });
      const retry = page.getByRole("button", { name: "Retry refreshing Codex models" });
      await expect.element(retry).toBeVisible();
      expect(retry.element().getBoundingClientRect().height).toBeLessThan(40);
      retry.element().focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(button).toBeVisible();
      expect(refresh).toHaveBeenCalledTimes(2);
      // The server subscription, rather than the command result, supplies the new list.
      render(windows, refreshed);
      const row = page.getByRole("option", { name: /Astra/i });
      await expect.element(row).toBeVisible();
      await row.click();
      expect(select).toHaveBeenCalledWith(instanceId, astra.slug);
      render(mac, original);
      await expect.element(page.getByRole("option", { name: /Sol/i })).toBeVisible();
      expect(container.textContent).not.toContain("Astra");
      render(windows, refreshed);
      await expect.element(row).toBeVisible();

      let fail!: () => void;
      const late = new Promise<void>((resolve) => {
        fail = resolve;
      });
      refresh.mockReturnValueOnce(late.then(() => ({ _tag: "Failure" })));
      await button.click();
      await expect
        .element(page.getByRole("button", { name: "Refreshing Codex models" }))
        .toBeVisible();
      render(mac, original);
      await expect.element(button).toBeVisible();
      fail();
      await late;
      await expect.element(page.getByRole("option", { name: /Sol/i })).toBeVisible();
      await expect.element(button).toBeVisible();
    } finally {
      root.unmount();
      container.remove();
    }
  },
);
