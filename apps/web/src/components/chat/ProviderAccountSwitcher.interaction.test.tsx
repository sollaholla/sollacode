// @vitest-environment happy-dom
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ProviderAccountSwitcher } from "./ProviderAccountSwitcher";

const provider: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude_work"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", email: "work@example.com" },
  checkedAt: "2026-07-29T15:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

it("reveals the account inside the popup without closing it or picking it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(
      (element) => element.getAttribute("aria-label") === label || element.textContent === label,
    );
    if (!button) throw new Error(`Missing button: ${label}`);
    await act(async () => button.click());
  };
  const onUseAccount = vi.fn();
  try {
    await act(async () =>
      root.render(
        <ProviderAccountSwitcher
          providers={[provider]}
          activeInstanceId={provider.instanceId}
          activeSwitch={null}
          onSwitchUser={() => undefined}
          onUseAccount={onUseAccount}
        />,
      ),
    );
    await click("Provider account and switch-user controls");
    expect(document.body.textContent).not.toContain("work@example.com");

    await click("Toggle Claude account visibility");
    // A modal dialog counts as a press outside the popup and closes it.
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.querySelector('[aria-label="Confirm account reveal"]')).not.toBeNull();

    await click("Reveal");
    expect(document.body.textContent).toContain("work@example.com");
    expect(document.querySelector("[data-claude-accounts-panel]")).not.toBeNull();
    expect(onUseAccount).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("lists every Claude login with its state, and signs in, removes, and adds them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const clickButton = async (name: string) => {
    const button = [...document.querySelectorAll("button")].find(
      (element) =>
        element.getAttribute("aria-label") === name || element.textContent?.trim() === name,
    );
    if (!button) throw new Error(`Missing button: ${name}`);
    await act(async () => button.click());
  };
  const clickRow = async (instanceId: string) => {
    const row = document.querySelector<HTMLElement>(`[data-claude-account="${instanceId}"]`);
    if (!row) throw new Error(`Missing account row: ${instanceId}`);
    await act(async () => row.click());
  };
  const model = { slug: "claude-opus", name: "Opus", isCustom: false, capabilities: null };
  const signedIn: ServerProvider = {
    ...provider,
    instanceId: ProviderInstanceId.make("claude_account_2"),
    displayName: "Claude 2",
    auth: { status: "authenticated", label: "Claude Max", email: "home@example.com" },
    models: [model],
  };
  const signedOut: ServerProvider = {
    ...provider,
    instanceId: ProviderInstanceId.make("claude_account_3"),
    displayName: "Claude 3",
    auth: { status: "unauthenticated" },
  };
  const onUseAccount = vi.fn();
  const onSignInAccount = vi.fn();
  const onAddAccount = vi.fn();
  const onRemoveAccount = vi.fn();
  const open = () => clickButton("Provider account and switch-user controls");
  try {
    await act(async () =>
      root.render(
        <ProviderAccountSwitcher
          providers={[signedOut, provider, signedIn]}
          activeInstanceId={provider.instanceId}
          activeSwitch={null}
          activeModel="claude-opus"
          onSwitchUser={() => undefined}
          onUseAccount={onUseAccount}
          onSignInAccount={onSignInAccount}
          onAddAccount={onAddAccount}
          onRemoveAccount={onRemoveAccount}
        />,
      ),
    );
    await open();
    const rows = [...document.querySelectorAll("[data-claude-account]")].map((row) =>
      row.getAttribute("data-claude-account"),
    );
    // Sorted by name, whatever order the host sent.
    expect(rows).toEqual(["claude_work", "claude_account_2", "claude_account_3"]);
    expect(document.body.textContent).toContain("Max");
    expect(document.body.textContent).toContain("Not signed in");

    // The account in use cannot be picked again.
    await clickRow("claude_work");
    expect(onUseAccount).not.toHaveBeenCalled();
    await clickRow("claude_account_2");
    expect(onUseAccount).toHaveBeenCalledWith(signedIn.instanceId, "claude-opus");

    await open();
    // A login that never signed in cannot be used, only signed in or removed.
    await clickRow("claude_account_3");
    expect(onUseAccount).toHaveBeenCalledTimes(1);
    await clickButton("Sign in");
    expect(onSignInAccount).toHaveBeenCalledWith(signedOut.instanceId);

    await open();
    await clickButton("Remove Claude 3");
    expect(onRemoveAccount).toHaveBeenCalledWith(signedOut.instanceId);

    await clickButton("Add account");
    expect(onAddAccount).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps role=radio free of nested interactive controls and supports roving tabindex with Arrow/Home/End keys", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const model = { slug: "claude-opus", name: "Opus", isCustom: false, capabilities: null };
  const signedIn: ServerProvider = {
    ...provider,
    instanceId: ProviderInstanceId.make("claude_account_2"),
    displayName: "Claude 2",
    auth: { status: "authenticated", label: "Claude Max", email: "home@example.com" },
    models: [model],
  };
  const signedOut: ServerProvider = {
    ...provider,
    instanceId: ProviderInstanceId.make("claude_account_3"),
    displayName: "Claude 3",
    auth: { status: "unauthenticated" },
  };
  try {
    await act(async () =>
      root.render(
        <ProviderAccountSwitcher
          providers={[provider, signedIn, signedOut]}
          activeInstanceId={provider.instanceId}
          activeSwitch={null}
          activeModel="claude-opus"
          onSwitchUser={() => undefined}
          onUseAccount={() => undefined}
          onSignInAccount={() => undefined}
          onRemoveAccount={() => undefined}
          onManageAccounts={() => undefined}
        />,
      ),
    );
    const trigger = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Provider account and switch-user controls"]',
    );
    if (!trigger) throw new Error("Missing switcher trigger");
    await act(async () => trigger.click());

    const radios = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios).toHaveLength(3);

    // Zero nested buttons or interactive elements inside any role="radio".
    for (const radio of radios) {
      expect(radio.tagName).toBe("BUTTON");
      expect(radio.querySelectorAll("button, a, input, [tabindex]")).toHaveLength(0);
    }

    // Secondary buttons (reveal, Sign in, Remove) exist as siblings outside role="radio".
    const revealButtons = [...document.querySelectorAll("button")].filter((button) =>
      button.getAttribute("aria-label")?.includes("account visibility"),
    );
    expect(revealButtons.length).toBeGreaterThanOrEqual(2);
    for (const button of revealButtons) {
      expect(button.closest('[role="radio"]')).toBeNull();
    }
    const removeButton = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Claude 3"]',
    );
    expect(removeButton).not.toBeNull();
    expect(removeButton?.closest('[role="radio"]')).toBeNull();
    expect(removeButton?.className).toContain("focus-visible:ring-2");
    expect(removeButton?.className).toContain("pointer-coarse:after:min-h-11");
    expect(removeButton?.className).toContain("max-md:size-11");
    const signInButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Sign in",
    );
    expect(signInButton).not.toBeNull();
    expect(signInButton?.closest('[role="radio"]')).toBeNull();
    expect(signInButton?.className).toContain("max-md:min-h-11");
    expect(signInButton?.className).toContain("pointer-coarse:after:min-h-11");
    const manageButton = [...document.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Manage",
    );
    expect(manageButton).not.toBeNull();
    expect(manageButton?.className).toContain("min-h-6");
    expect(manageButton?.className).toContain("max-md:min-h-11");
    expect(manageButton?.className).toContain("focus-visible:ring-2");
    expect(manageButton?.className).toContain("pointer-coarse:after:min-h-11");
    const switchLoginButton = [...document.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("with a different login"),
    );
    expect(switchLoginButton).not.toBeNull();
    expect(switchLoginButton?.className).toContain("min-h-6");
    expect(switchLoginButton?.className).toContain("max-md:min-h-11");
    expect(switchLoginButton?.className).toContain("focus-visible:ring-2");
    expect(switchLoginButton?.className).toContain("pointer-coarse:after:min-h-11");

    // Roving tabindex: only the active radio starts with tabIndex=0.
    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);

    // ArrowDown, End, Home, ArrowUp move focus and roving tabIndex across radios.
    await act(async () => {
      radios[0]!.focus();
      radios[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[1]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, 0, -1]);

    await act(async () => {
      radios[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[2]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1, 0]);

    await act(async () => {
      radios[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[0]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([0, -1, -1]);

    await act(async () => {
      radios[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[2]);
    expect(radios.map((radio) => radio.tabIndex)).toEqual([-1, -1, 0]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
