// @vitest-environment happy-dom
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";

const fixture = vi.hoisted(() => ({ save: vi.fn(), toast: vi.fn() }));

vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: () => ({ providerInstances: {} }),
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironment: () => ({ environmentId: "legacy-host" }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { updateSettings: "updateSettings" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => fixture.save,
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: fixture.toast } }));

it("waits for the host to accept the new provider and keeps the form open on an upgrade error", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onOpenChange = vi.fn();
  const button = (text: string) => {
    const found = Array.from(document.querySelectorAll("button")).find(
      (element) => element.textContent === text,
    );
    if (!found) throw new Error("Missing button " + text);
    return found;
  };

  try {
    let resolveReceipt!: (result: unknown) => void;
    const receipt = new Promise((resolve) => {
      resolveReceipt = resolve;
    });
    fixture.save.mockReturnValueOnce(receipt);
    await act(async () =>
      root.render(<AddProviderInstanceDialog open onOpenChange={onOpenChange} />),
    );
    await act(async () => button("Next").click());
    const label = document.querySelector<HTMLInputElement>('input[placeholder="e.g. Work"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        label,
        "Work",
      );
      label.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Next").click());
    await act(async () => button("Add instance").click());
    expect(button("Adding instance…").disabled).toBe(true);
    expect(fixture.save).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("legacy-host"),
      input: {
        patch: {
          providerInstanceChanges: {
            codex_work: { driver: "codex", displayName: "Work", enabled: true },
          },
        },
      },
    });
    expect(fixture.toast).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    const message = "Update Solla Code on Legacy host to manage provider accounts and instances.";
    await act(async () =>
      resolveReceipt({ _tag: "Failure", cause: Cause.fail(new Error(message)) }),
    );
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(message);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(fixture.toast).not.toHaveBeenCalled();

    fixture.save.mockResolvedValueOnce({ _tag: "Success", value: {} });
    await act(async () => button("Add instance").click());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(fixture.toast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" }));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
