// @vitest-environment happy-dom
import { RegistryContext } from "@effect/atom-react";
import {
  deferredHostApprovalsAtom,
  hostApprovalKey,
  reviewDeferredHostApprovalAtom,
  type HostApprovalView,
} from "@t3tools/client-runtime/state/host-approval";
import type { HostApprovalPrompt } from "@t3tools/contracts";
import { AtomRegistry } from "effect/unstable/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { HostApprovalDialogHost } from "./HostApprovalDialogHost";

const mocks = vi.hoisted(() => ({
  view: null as HostApprovalView | null,
  listeners: new Set<() => void>(),
  respond: vi.fn(),
  environments: [{ environmentId: "mac", label: "Studio Mac", connection: { phase: "connected" } }],
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: mocks.environments }),
}));
vi.mock("../../state/hostApproval", () => ({
  hostApprovalEnvironment: { prompts: () => null, respond: mocks.respond },
}));
// The real query is a subscription: components re-read it when it changes,
// not when a parent happens to render again (compiled components skip that).
vi.mock("../../state/query", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    mocks.listeners.add(listener);
    return () => mocks.listeners.delete(listener);
  };
  return {
    useEnvironmentQuery: () => ({ data: useSyncExternalStore(subscribe, () => mocks.view) }),
  };
});

function setView(view: HostApprovalView | null) {
  return act(async () => {
    mocks.view = view;
    for (const listener of mocks.listeners) listener();
  });
}
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));

it("collapses a still-open native card and lets the user reopen it without expiring its controls", async () => {
  Element.prototype.getAnimations ??= () => [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () =>
    act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <HostApprovalDialogHost />
        </RegistryContext.Provider>,
      );
    });
  const now = Date.now();
  const prompt: HostApprovalPrompt = {
    requestId: "uac-example",
    kind: "windows-uac",
    inputMode: "confirm",
    title: "Administrator approval",
    message: "Approve this action?",
    createdAt: new Date(now - 120_000).toISOString(),
    expiresAt: new Date(now - 1).toISOString(),
  };
  const dialog = () => document.querySelector('[role="dialog"]');

  try {
    mocks.view = { receivedAt: now, prompts: [prompt], deferredPrompts: [] };
    await render();
    expect(dialog()?.textContent).toContain(prompt.title);

    await setView({ receivedAt: now, prompts: [], deferredPrompts: [prompt] });
    expect(dialog()).toBeNull();
    const [entry] = registry.get(deferredHostApprovalsAtom);
    expect(entry?.prompt).toBe(prompt);

    await act(async () => registry.set(reviewDeferredHostApprovalAtom, hostApprovalKey(entry!)));
    expect(dialog()?.textContent).toContain("Pending");
    expect(dialog()?.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(
      false,
    );
    const reviewLater = [...dialog()!.querySelectorAll("button")].find(
      (button) => button.textContent === "Review later",
    );
    await act(async () => reviewLater?.click());
    expect(dialog()).toBeNull();
    expect(registry.get(deferredHostApprovalsAtom)).toEqual([entry]);
    expect(mocks.respond).not.toHaveBeenCalled();

    await setView({ receivedAt: now, prompts: [], deferredPrompts: [] });
    expect(registry.get(deferredHostApprovalsAtom)).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    mocks.view = null;
    vi.unstubAllGlobals();
  }
});

it("tells the person where a dismissed native dialog notice goes", async () => {
  Element.prototype.getAnimations ??= () => [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () =>
    act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <HostApprovalDialogHost />
        </RegistryContext.Provider>,
      );
    });
  const now = Date.now();
  const privacy: HostApprovalPrompt = {
    requestId: "macos-privacy-example",
    kind: "macos-os-auth",
    inputMode: "local-only",
    macosPrivacyPrompt: true,
    title: "macOS permission request",
    message: "Choose Allow or Don’t Allow on the Mac.",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 120_000).toISOString(),
  };
  const dialog = () => document.querySelector('[role="dialog"]');

  try {
    mocks.view = { receivedAt: now, prompts: [privacy], deferredPrompts: [] };
    await render();
    expect(dialog()?.textContent).toContain(
      "Dismiss keeps this in Notifications, under Pending approvals, until the dialog on Studio Mac closes.",
    );

    // Reviewed from Pending approvals, the hint has done its job.
    await setView({ receivedAt: now, prompts: [], deferredPrompts: [privacy] });
    const [entry] = registry.get(deferredHostApprovalsAtom);
    await act(async () => registry.set(reviewDeferredHostApprovalAtom, hostApprovalKey(entry!)));
    expect(dialog()?.textContent).not.toContain("Dismiss keeps this");

    // A prompt the card itself answers gets no such hint.
    await act(async () => registry.set(reviewDeferredHostApprovalAtom, null));
    await setView({
      receivedAt: now,
      prompts: [
        { ...privacy, requestId: "uac-confirm", kind: "windows-uac", inputMode: "confirm" },
      ],
      deferredPrompts: [],
    });
    expect(dialog()?.textContent).toContain(privacy.title);
    expect(dialog()?.textContent).not.toContain("Dismiss keeps this");
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    mocks.view = null;
    vi.unstubAllGlobals();
  }
});

it("answers a Privacy dialog with one of its own buttons", async () => {
  Element.prototype.getAnimations ??= () => [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.respond.mockReset();
  mocks.respond.mockResolvedValue({ _tag: "Success", value: undefined });
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const now = Date.now();
  const privacy: HostApprovalPrompt = {
    requestId: "macos-privacy-buttons",
    kind: "macos-os-auth",
    inputMode: "local-only",
    macosPrivacyPrompt: true,
    nativeChoices: ["Don’t Allow", "Allow"],
    promptImageBase64: "iVBORw0KGgo=",
    promptImageMimeType: "image/png",
    title: "macOS permission request",
    message: "Choose an answer here.",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 120_000).toISOString(),
  };
  const dialog = () => document.querySelector('[role="dialog"]');
  const button = (label: string) =>
    [...dialog()!.querySelectorAll("button")].find((element) => element.textContent === label);

  try {
    mocks.view = { receivedAt: now, prompts: [privacy], deferredPrompts: [] };
    await act(async () => {
      root.render(
        <RegistryContext.Provider value={registry}>
          <HostApprovalDialogHost />
        </RegistryContext.Provider>,
      );
    });
    expect(dialog()?.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(button("Don’t Allow")).toBeDefined();
    expect(button("Allow")).toBeDefined();
    expect(button("Approve")).toBeUndefined();

    await act(async () => button("Allow")!.click());
    expect(mocks.respond).toHaveBeenCalledWith({
      environmentId: "mac",
      input: {
        requestId: privacy.requestId,
        createdAt: privacy.createdAt,
        decision: "approve",
        nativeChoice: "Allow",
      },
    });
  } finally {
    await act(async () => root.unmount());
    registry.dispose();
    container.remove();
    mocks.view = null;
    mocks.respond.mockReset();
    vi.unstubAllGlobals();
  }
});
