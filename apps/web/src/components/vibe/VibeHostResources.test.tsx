// @vitest-environment happy-dom

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  VibeHostResourceName,
  VibeItemId,
  VibeResourceLeaseId,
  type VibeHostResourceState,
} from "@t3tools/contracts";
import { formatVibeResourceWaitLabel } from "@t3tools/shared/vibe";
import * as Cause from "effect/Cause";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  revokeResourceLease: vi.fn<(_args?: unknown) => Promise<unknown>>(async () => ({
    _tag: "Success" as const,
  })),
  updateBoard: vi.fn<(_args?: unknown) => Promise<unknown>>(async () => ({
    _tag: "Success" as const,
  })),
}));

vi.mock("../../state/vibe", () => ({
  vibeEnvironment: {
    revokeResourceLease: { _tag: "revokeResourceLease" },
    updateBoard: { _tag: "updateBoard" },
  },
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (atom: { readonly _tag?: string }) => {
    if (atom._tag === "revokeResourceLease") return fixture.revokeResourceLease;
    if (atom._tag === "updateBoard") return fixture.updateBoard;
    return vi.fn(async () => ({ _tag: "Success" as const }));
  },
}));

vi.mock("../ui/toast", () => ({
  toastManager: {
    add: vi.fn(),
  },
}));

import { VibeHostResourcesSettingsSection, VibeHostResourcesStrip } from "./VibeHostResources";

const environmentId = EnvironmentId.make("env-local");
const projectId = ProjectId.make("project-acme");

describe("VibeHostResources", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    fixture.revokeResourceLease.mockReset();
    fixture.revokeResourceLease.mockResolvedValue({ _tag: "Success" as const });
    fixture.updateBoard.mockReset();
    fixture.updateBoard.mockResolvedValue({ _tag: "Success" as const });
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("formats waiting-on-resource labels consistently", () => {
    expect(
      formatVibeResourceWaitLabel({
        resource: VibeHostResourceName.make("game-engine"),
        position: NonNegativeInt.make(2),
        state: "waiting",
      }),
    ).toBe("Waiting on game-engine (position 2)");

    expect(
      formatVibeResourceWaitLabel({
        resource: VibeHostResourceName.make("game-engine"),
        position: NonNegativeInt.make(0),
        state: "granted",
      }),
    ).toBe("game-engine granted · next slot");
  });

  it("renders nothing when no host resources are configured", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VibeHostResourcesStrip
          environmentId={environmentId}
          projectId={projectId}
          resources={[]}
        />,
      );
    });
    expect(container.textContent).toBe("");
    await act(async () => root.unmount());
  });

  it("renders resource holder and FIFO queue and revokes leases on click", async () => {
    const resources: ReadonlyArray<VibeHostResourceState> = [
      {
        name: VibeHostResourceName.make("game-engine"),
        capacity: NonNegativeInt.make(1),
        holders: [
          {
            leaseId: VibeResourceLeaseId.make("lease-1"),
            resource: VibeHostResourceName.make("game-engine"),
            state: "held",
            projectId,
            itemId: VibeItemId.make("item-1"),
            itemTitle: "Bake lighting",
            threadId: ThreadId.make("vibe-item:item-1"),
            position: null,
            requestedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
            grantedAt: IsoDateTime.make("2026-12-14T12:00:00.000Z"),
          },
        ],
        queue: [
          {
            leaseId: VibeResourceLeaseId.make("lease-2"),
            resource: VibeHostResourceName.make("game-engine"),
            state: "waiting",
            projectId,
            itemId: VibeItemId.make("item-2"),
            itemTitle: "Rebuild navmesh",
            threadId: ThreadId.make("vibe-item:item-2"),
            position: NonNegativeInt.make(1),
            requestedAt: IsoDateTime.make("2026-12-14T12:01:00.000Z"),
            grantedAt: null,
          },
        ],
      },
    ];
    const onSelectItem = vi.fn();
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VibeHostResourcesStrip
          environmentId={environmentId}
          projectId={projectId}
          resources={resources}
          onSelectItem={onSelectItem}
        />,
      );
    });

    expect(container.textContent).toContain("game-engine");
    expect(container.textContent).toContain("1/1");
    expect(container.textContent).toContain("Bake lighting");
    expect(container.textContent).toContain("#1");
    expect(container.textContent).toContain("Rebuild navmesh");

    const revokeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke game-engine lease for Bake lighting"]',
    );
    expect(revokeBtn).not.toBeNull();
    expect(revokeBtn!.className).toContain("focus-visible:outline-2");
    expect(revokeBtn!.className).toContain("focus-visible:outline-ring");
    const waiterRevokeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Revoke game-engine wait for Rebuild navmesh"]',
    );
    expect(waiterRevokeBtn).not.toBeNull();
    expect(waiterRevokeBtn!.className).toContain("focus-visible:outline-2");
    expect(waiterRevokeBtn!.className).toContain("focus-visible:outline-ring");
    await act(async () => {
      revokeBtn!.click();
    });
    expect(fixture.revokeResourceLease).toHaveBeenCalledWith({
      environmentId,
      input: { projectId, leaseId: VibeResourceLeaseId.make("lease-1") },
    });

    await act(async () => root.unmount());
  });

  it("lets the owner add and remove configured host resources in settings", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VibeHostResourcesSettingsSection
          environmentId={environmentId}
          projectId={projectId}
          hostResources={[]}
        />,
      );
    });

    expect(container.textContent).toContain("Host resources");
    expect(container.textContent).toContain("Off");

    const nameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="New host resource name"]',
    )!;
    const capInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="New host resource capacity"]',
    )!;
    const form = container.querySelector("form")!;

    await act(async () => {
      const setNativeValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setNativeValue.call(nameInput, "game-engine");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      setNativeValue.call(capInput, "2");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(fixture.updateBoard).toHaveBeenCalledWith({
      environmentId,
      input: {
        projectId,
        hostResources: [
          {
            name: VibeHostResourceName.make("game-engine"),
            capacity: NonNegativeInt.make(2),
          },
        ],
      },
    });

    await act(async () => root.unmount());
  });

  it("edits existing resource capacity via local draft committed on Enter/blur, validates bounds, reverts on Escape, and surfaces server errors", async () => {
    const setNativeValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <VibeHostResourcesSettingsSection
          environmentId={environmentId}
          projectId={projectId}
          hostResources={[
            {
              name: VibeHostResourceName.make("game-engine"),
              capacity: NonNegativeInt.make(1),
            },
          ]}
        />,
      );
    });

    const capInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Capacity for game-engine"]',
    )!;
    const removeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove host resource game-engine"]',
    )!;
    expect(removeBtn.className).toContain("focus-visible:outline-2");
    expect(removeBtn.className).toContain("focus-visible:outline-ring");

    // Clearing to "" and typing multi-digit "12" must stay editable without firing mid-typing RPCs.
    await act(async () => {
      setNativeValue.call(capInput, "");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(capInput.value).toBe("");
    expect(capInput.disabled).toBe(false);
    expect(fixture.updateBoard).not.toHaveBeenCalled();

    await act(async () => {
      setNativeValue.call(capInput, "1");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
      setNativeValue.call(capInput, "12");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(capInput.value).toBe("12");
    expect(fixture.updateBoard).not.toHaveBeenCalled();

    // Commit on Enter.
    await act(async () => {
      capInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(fixture.updateBoard).toHaveBeenCalledTimes(1);
    expect(fixture.updateBoard).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        projectId,
        hostResources: [
          {
            name: VibeHostResourceName.make("game-engine"),
            capacity: NonNegativeInt.make(12),
          },
        ],
      },
    });

    // Values above 32 show an inline validation error without calling updateBoard.
    fixture.updateBoard.mockClear();
    await act(async () => {
      setNativeValue.call(capInput, "99");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      capInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(fixture.updateBoard).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("between 1 and 32");

    // Escape reverts the draft back to the saved value and clears the error.
    await act(async () => {
      capInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(capInput.value).toBe("1");
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Server failures surface the actual server detail instead of a generic string.
    fixture.updateBoard.mockResolvedValueOnce({
      _tag: "Failure" as const,
      cause: Cause.fail({ detail: "Host resource limit reached on this board." }),
    });
    await act(async () => {
      setNativeValue.call(capInput, "4");
      capInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      capInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Host resource limit reached on this board.",
    );

    await act(async () => root.unmount());
  });
});
