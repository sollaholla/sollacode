// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { providerAccountActionSurface, providerCanSwitchAccount } from "./providerAccountActions";
import { ProviderAccountRecoveryButton } from "./ProviderAccountActionDialog";
import { ClaudeAccountsPanel } from "./ProviderAccountSwitcher";
import { deriveProviderUsageSummaries, ProviderUsageBadgeDetails } from "./ProviderUsageBar";

const claude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude_2"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude 2",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  supportsAccountSwitch: true,
  auth: { status: "authenticated", email: "work@example.com" },
  checkedAt: "2026-11-11T15:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const click = async (name: string) => {
  const button = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === name,
  );
  if (!button) throw new Error(`Missing button: ${name}`);
  await act(async () => button.click());
};

it("shows the Claude account list in place of usage, with a way back", async () => {
  const [summary] = deriveProviderUsageSummaries([claude], [], {}, Date.now());
  const onSwitchUser = vi.fn();
  await act(async () =>
    root.render(
      <ProviderUsageBadgeDetails
        summary={summary!}
        onSwitchUser={onSwitchUser}
        renderAccounts={(provider) => <div data-test-accounts>{provider.instanceId}</div>}
      />,
    ),
  );
  await click("Switch account");
  expect(document.querySelector("[data-test-accounts]")?.textContent).toBe("claude_2");
  expect(onSwitchUser).not.toHaveBeenCalled();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Claude accounts");
  await click("Usage");
  expect(document.activeElement?.textContent).toContain("Switch account");
  expect(document.querySelector("[data-test-accounts]")).toBeNull();
  expect(document.querySelector("[data-provider-usage-card]")).not.toBeNull();
});

it("falls back to direct onSwitchUser for providers without multi-account switcher", async () => {
  const codex: ServerProvider = {
    ...claude,
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
  };
  const [summary] = deriveProviderUsageSummaries([codex], [], {}, Date.now());
  const onSwitchUser = vi.fn();
  await act(async () =>
    root.render(
      <ProviderUsageBadgeDetails
        summary={summary!}
        onSwitchUser={onSwitchUser}
        renderAccounts={(provider) => <div data-test-accounts>{provider.instanceId}</div>}
      />,
    ),
  );
  await click("Switch user");
  expect(onSwitchUser).toHaveBeenCalledWith(codex.instanceId);
  expect(document.querySelector("[data-test-accounts]")).toBeNull();
});

it("resets the open accounts view when provider.instanceId changes", async () => {
  const claudeOther: ServerProvider = {
    ...claude,
    instanceId: ProviderInstanceId.make("claude_3"),
    displayName: "Claude 3",
  };
  const [summary1, summary2] = deriveProviderUsageSummaries(
    [claude, claudeOther],
    [],
    {},
    Date.now(),
  );
  await act(async () =>
    root.render(
      <ProviderUsageBadgeDetails
        summary={summary1!}
        onSwitchUser={() => undefined}
        renderAccounts={(provider) => <div data-test-accounts>{provider.instanceId}</div>}
      />,
    ),
  );
  await click("Switch account");
  expect(document.querySelector("[data-test-accounts]")?.textContent).toBe("claude_2");

  await act(async () =>
    root.render(
      <ProviderUsageBadgeDetails
        summary={summary2!}
        onSwitchUser={() => undefined}
        renderAccounts={(provider) => <div data-test-accounts>{provider.instanceId}</div>}
      />,
    ),
  );
  expect(document.querySelector("[data-test-accounts]")).toBeNull();
  expect(document.querySelector("[data-provider-usage-card]")).not.toBeNull();
});

it("offers re-auth for reauthInstanceId when the active model is on a non-Claude provider", async () => {
  const onSwitchUser = vi.fn();
  const close = vi.fn();
  await act(async () =>
    root.render(
      <ClaudeAccountsPanel
        environmentId={EnvironmentId.make("env-mac")}
        providers={[claude]}
        activeInstanceId={ProviderInstanceId.make("codex")}
        reauthInstanceId={claude.instanceId}
        activeSwitch={null}
        onSwitchUser={onSwitchUser}
        close={close}
      />,
    ),
  );
  await click("Sign in to Claude 2 with a different login");
  expect(close).toHaveBeenCalledTimes(1);
  expect(onSwitchUser).toHaveBeenCalledWith(claude.instanceId, "reauthenticate");
});

it("confirms removal of a signed-in secondary Claude account", async () => {
  const primary = {
    ...claude,
    instanceId: ProviderInstanceId.make("claudeAgent"),
    displayName: "Claude",
  };
  const onRemoveAccount = vi.fn();
  await act(async () =>
    root.render(
      <ClaudeAccountsPanel
        providers={[primary, claude]}
        activeInstanceId={primary.instanceId}
        activeSwitch={null}
        onSwitchUser={vi.fn()}
        onRemoveAccount={onRemoveAccount}
        close={vi.fn()}
      />,
    ),
  );

  const remove = document.querySelector<HTMLButtonElement>('button[aria-label="Remove Claude 2"]');
  expect(remove).not.toBeNull();
  await act(async () => remove!.click());
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.body.textContent).toContain(
    "Remove Claude 2 from this environment’s provider list?",
  );
  expect(document.activeElement?.textContent).toBe("Cancel");
  expect(onRemoveAccount).not.toHaveBeenCalled();
  await click("Cancel");
  expect(onRemoveAccount).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(remove);
  await act(async () => remove!.click());
  expect(remove!.getAttribute("aria-expanded")).toBe("true");
  expect(remove!.disabled).toBe(false);
  await click("Remove account");
  expect(onRemoveAccount).toHaveBeenCalledExactlyOnceWith(claude.instanceId);
  // If removal fails and the row remains mounted, focus returns to the Remove trigger.
  expect(document.activeElement).toBe(remove);
  expect(remove!.getAttribute("aria-expanded")).toBe("false");
});

it("offers the Claude chooser from the expired-login action", async () => {
  const request = vi.fn();
  const switchableClaude: ServerProvider = { ...claude, supportsAccountSwitch: true };
  await act(async () =>
    root.render(
      <ProviderAccountRecoveryButton
        instanceId={switchableClaude.instanceId}
        providers={[switchableClaude]}
        onRequest={request}
      />,
    ),
  );
  await click("Choose account");
  expect(request).toHaveBeenCalledWith(switchableClaude.instanceId, "choose");
});

it("keeps the Claude chooser for repair-required Claude and hides recovery button for unsupported providers", async () => {
  const repairClaude: ServerProvider = {
    ...claude,
    supportsAccountSwitch: true,
    auth: { status: "unknown", recovery: "repair-required" },
  };
  expect(providerAccountActionSurface(repairClaude, "choose")).toBe("claude");

  const grok: ServerProvider = {
    ...claude,
    instanceId: ProviderInstanceId.make("grok"),
    driver: ProviderDriverKind.make("grok"),
    displayName: "Grok",
    supportsAccountSwitch: false,
    auth: { status: "unauthenticated" },
  };
  expect(providerCanSwitchAccount(grok)).toBe(false);
  await act(async () =>
    root.render(
      <ProviderAccountRecoveryButton
        instanceId={grok.instanceId}
        providers={[grok]}
        onRequest={vi.fn()}
      />,
    ),
  );
  expect(document.querySelector("button")).toBeNull();
});
