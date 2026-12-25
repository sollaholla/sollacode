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

it("says which shared files a login keeps for itself, and nothing for the others", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const since = "2026-01-02T03:04:05.000Z";
  const second: ServerProvider = {
    ...provider,
    instanceId: ProviderInstanceId.make("claude_account_2"),
    displayName: "Claude 2",
    separateAccountFiles: [
      { file: "settings.json", since },
      { file: "CLAUDE.md", since },
    ],
  };
  try {
    await act(async () =>
      root.render(
        <ProviderAccountSwitcher
          providers={[provider, second]}
          activeInstanceId={provider.instanceId}
          activeSwitch={null}
          onSwitchUser={() => undefined}
        />,
      ),
    );
    await act(async () =>
      document
        .querySelector<HTMLElement>('[aria-label="Provider account and switch-user controls"]')
        ?.click(),
    );
    const row = (id: string) => document.querySelector(`[data-claude-account="${id}"]`);
    expect(row("claude_account_2")?.textContent).toContain(
      "Keeps its own settings.json and CLAUDE.md, which differ from your main Claude folder.",
    );
    expect(row("claude_work")?.textContent).not.toContain("Keeps its own");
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
  let finishAdd!: (created: boolean) => void;
  const onAddAccount = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finishAdd = resolve;
      }),
  );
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
    expect(
      document.querySelector('[data-claude-account="claude_work"]')?.getAttribute("aria-current"),
    ).toBe("true");
    expect(
      document
        .querySelector('[data-claude-account="claude_account_2"]')
        ?.getAttribute("aria-current"),
    ).toBeNull();
    expect(document.body.textContent).toContain("Max");
    expect(document.body.textContent).toContain("Signed out");

    // Signed-in removal confirms inline inside the row without an AlertDialog portal.
    await clickButton("Remove Claude 2");
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(
      document.querySelector('[role="region"][aria-label="Confirm removing Claude 2"]'),
    ).not.toBeNull();
    await clickButton("Cancel");
    expect(onRemoveAccount).not.toHaveBeenCalled();
    await clickButton("Remove Claude 2");
    await clickButton("Remove account");
    expect(onRemoveAccount).toHaveBeenCalledWith(signedIn.instanceId);

    // The account in use cannot be picked again.
    await clickRow("claude_work");
    expect(onUseAccount).not.toHaveBeenCalled();
    await clickButton("Use account Claude 2");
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
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "Creating a login on this host",
    );
    expect(
      [...document.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Adding account"),
      )?.disabled,
    ).toBe(true);
    await act(async () => finishAdd(false));
    expect(document.body.textContent).toContain("Add account");
    await clickButton("Add account");
    await act(async () => finishAdd(true));
    expect(document.body.textContent).not.toContain("Add account");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps account activation and email reveal on separate native buttons", async () => {
  const onUseAccount = vi.fn();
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
          onUseAccount={onUseAccount}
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

    const list = document.querySelector('ul[aria-label="Claude accounts"]')!;
    expect(list.querySelectorAll("li")).toHaveLength(3);
    const row = list.querySelector('[data-claude-account="claude_account_2"]')!;
    const use = row.querySelector<HTMLButtonElement>('[aria-label="Use account Claude 2"]')!;
    const reveal = row.querySelector<HTMLButtonElement>(
      '[aria-label="Toggle Claude 2 account visibility"]',
    )!;
    expect(use).toBeInstanceOf(HTMLButtonElement);
    expect(reveal).toBeInstanceOf(HTMLButtonElement);
    expect(use.contains(reveal)).toBe(false);
    expect(reveal.contains(use)).toBe(false);
    expect(use.tabIndex).toBe(0);
    await act(async () => reveal.click());
    expect(document.body.textContent).toContain("Show the email?");
    expect(onUseAccount).not.toHaveBeenCalled();
    await act(async () => use.click());
    expect(onUseAccount).toHaveBeenCalledWith(signedIn.instanceId, model.slug);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
