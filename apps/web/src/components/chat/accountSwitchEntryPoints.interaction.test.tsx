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
import { ClaudeAccountsPanel, ProviderAccountSwitcher } from "./ProviderAccountSwitcher";
import {
  compactProviderUsageMetric,
  deriveProviderUsageSummaries,
  ProviderUsageBadgeDetails,
} from "./ProviderUsageBar";
import { ProviderUsageBadge } from "./providerUsage/ProviderUsageBadge";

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

const codex: ServerProvider = {
  ...claude,
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
};

it("shows a single-login provider's account list in place of usage, named after it", async () => {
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
  await click("Switch account");
  expect(document.querySelector("[data-test-accounts]")?.textContent).toBe("codex");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Codex accounts");
  expect(onSwitchUser).not.toHaveBeenCalled();
});

it.each([
  { auth: { status: "unauthenticated" }, label: "Sign in" },
  { auth: { status: "unknown", recovery: "repair-required" }, label: "Repair sign-in" },
] as const)("says $label on the way to the list when that is what's needed", async (state) => {
  const [summary] = deriveProviderUsageSummaries([{ ...codex, auth: state.auth }], [], {});
  await act(async () =>
    root.render(
      <ProviderUsageBadgeDetails
        summary={summary!}
        renderAccounts={(provider) => <div data-test-accounts>{provider.instanceId}</div>}
      />,
    ),
  );
  await click(state.label);
  expect(document.querySelector("[data-test-accounts]")?.textContent).toBe("codex");
});

it("offers the list without promising a switch when the app can't sign the provider in", async () => {
  const [summary] = deriveProviderUsageSummaries(
    [{ ...codex, supportsAccountSwitch: false }],
    [],
    {},
    Date.now(),
  );
  await act(async () =>
    root.render(
      <ProviderUsageBadgeDetails
        summary={summary!}
        renderAccounts={(provider) => <div data-test-accounts>{provider.instanceId}</div>}
      />,
    ),
  );
  await click("Accounts");
  expect(document.querySelector("[data-test-accounts]")).not.toBeNull();
});

it("keeps the direct action where no account list is offered, and for Deep Code's keys", async () => {
  const onSwitchUser = vi.fn();
  const deepCode: ServerProvider = {
    ...codex,
    instanceId: ProviderInstanceId.make("deepcode"),
    driver: ProviderDriverKind.make("deepcode"),
    displayName: "Deep Code",
  };
  const [codexSummary, deepCodeSummary] = deriveProviderUsageSummaries(
    [codex, deepCode],
    [],
    {},
    Date.now(),
  );
  await act(async () =>
    root.render(<ProviderUsageBadgeDetails summary={codexSummary!} onSwitchUser={onSwitchUser} />),
  );
  await click("Switch user");
  expect(onSwitchUser).toHaveBeenLastCalledWith(codex.instanceId);

  await act(async () =>
    root.render(
      <ProviderUsageBadgeDetails
        summary={deepCodeSummary!}
        onSwitchUser={onSwitchUser}
        renderAccounts={(provider) => <div data-test-accounts>{provider.instanceId}</div>}
      />,
    ),
  );
  await click("Switch account");
  expect(onSwitchUser).toHaveBeenLastCalledWith(deepCode.instanceId);
  expect(document.querySelector("[data-test-accounts]")).toBeNull();
});

it("goes straight back to a single-login provider's sign-in while it runs", async () => {
  const [summary] = deriveProviderUsageSummaries([codex], [], {}, Date.now());
  const onShowAccountSwitch = vi.fn();
  await act(async () =>
    root.render(
      <ProviderUsageBadgeDetails
        summary={summary!}
        renderAccounts={(provider) => <div data-test-accounts>{provider.instanceId}</div>}
        activeSwitch={{
          id: "switch-1",
          instanceId: codex.instanceId,
          driver: codex.driver,
          status: "waiting_for_authentication",
          authUrl: null,
          message: null,
          previousAccountLabel: null,
          currentAccountLabel: null,
          startedAt: codex.checkedAt,
          updatedAt: codex.checkedAt,
        }}
        onShowAccountSwitch={onShowAccountSwitch}
      />,
    ),
  );
  await click("Finish signing in");
  expect(onShowAccountSwitch).toHaveBeenCalledOnce();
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

it("keeps ProviderUsageBadge popover auto-sized and scrollable without inner width overflow when switching to Claude accounts", async () => {
  const accounts: ServerProvider[] = Array.from({ length: 5 }, (_, index) => ({
    ...claude,
    instanceId: ProviderInstanceId.make(index === 0 ? "claudeAgent" : `claude_${index + 1}`),
    displayName: index === 0 ? "Claude" : `Claude ${index + 1}`,
    auth: { status: "authenticated", label: "Claude Ultra", email: `acct${index + 1}@example.com` },
    models: [{ slug: "claude-opus", name: "Opus", isCustom: false, capabilities: null }],
  }));
  const [summary] = deriveProviderUsageSummaries(accounts, [], {}, Date.now());
  const compactMetric = compactProviderUsageMetric(summary!, null);
  expect(compactMetric).not.toBeNull();

  await act(async () =>
    root.render(
      <ProviderUsageBadge
        summary={summary!}
        compactMetric={compactMetric!}
        detailsSide="bottom"
        renderAccounts={(provider, close) => (
          <ClaudeAccountsPanel
            providers={accounts}
            activeInstanceId={accounts[0]!.instanceId}
            reauthInstanceId={provider.instanceId}
            activeSwitch={null}
            onSwitchUser={vi.fn()}
            onUseAccount={vi.fn()}
            onAddAccount={vi.fn(async () => false)}
            onManageAccounts={vi.fn()}
            close={close}
          />
        )}
      />,
    ),
  );

  const trigger = document.querySelector<HTMLButtonElement>(
    '[data-provider-usage-compact-driver="claudeAgent"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => trigger!.click());

  const positioner = document.querySelector<HTMLElement>('[data-slot="popover-positioner"]');
  const popup = document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
  const viewport = document.querySelector<HTMLElement>('[data-slot="popover-viewport"]');
  const usageWrapper = document.querySelector<HTMLElement>('[data-provider-usage-card-count="1"]');
  expect(positioner).not.toBeNull();
  expect(popup).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(usageWrapper).not.toBeNull();

  // Positioner must not lock to Base UI Popover.Viewport's stale auto-resize variables.
  expect(positioner!.className).not.toContain("w-(--positioner-width)");
  expect(positioner!.className).not.toContain("h-(--positioner-height)");
  expect(viewport!.querySelector("[data-current]")).toBeNull();

  // Outer popup owns responsive width; viewport owns bounded vertical scrolling.
  expect(popup!.className).toContain("w-[min(22rem,calc(100vw-1rem))]");
  expect(viewport!.className).toContain("overflow-y-auto");
  expect(viewport!.className).toContain("overflow-x-hidden");
  expect(viewport!.className).toContain("p-4");
  expect(usageWrapper!.className).toContain("w-full");
  expect(usageWrapper!.className).not.toContain("w-80");
  expect(usageWrapper!.className).not.toContain("overflow-y-auto");

  await click("Switch account");

  const accountsWrapper = document.querySelector<HTMLElement>("[data-provider-usage-accounts]");
  const panel = document.querySelector<HTMLElement>("[data-claude-accounts-panel]");
  const rows = document.querySelectorAll<HTMLLIElement>("[data-claude-account]");
  expect(accountsWrapper).not.toBeNull();
  expect(panel).not.toBeNull();
  expect(rows).toHaveLength(5);

  // Accounts view fills the popup viewport without fixed inner widths or nested scroll containers.
  expect(viewport!.className).toContain("p-3");
  expect(viewport!.className).toContain(
    "max-h-[min(36rem,calc(100dvh-2rem),var(--available-height,100dvh))]",
  );
  expect(accountsWrapper!.className).toContain("w-full");
  expect(accountsWrapper!.className).toContain("min-w-0");
  expect(accountsWrapper!.className).not.toContain("w-[min(21rem");
  expect(accountsWrapper!.className).not.toContain("overflow-y-auto");
  expect(panel!.className).toContain("w-full");
  expect(panel!.className).toContain("min-w-0");

  // Card action buttons, Add account, and footer reauth link align proportionally.
  const useButton = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Use account Claude 2"]',
  );
  const addButton = [...document.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Add account",
  );
  const reauthButton = [...document.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("with a different login"),
  );
  expect(useButton?.className).toContain("w-full");
  expect(useButton?.className).toContain("text-xs");
  expect(useButton?.className).toContain("sm:text-xs");
  expect(useButton?.className).not.toContain("sm:text-sm");
  expect(addButton?.className).toContain("w-full");
  expect(addButton?.className).toContain("text-xs");
  expect(addButton?.className).toContain("sm:text-xs");
  expect(addButton?.className).not.toContain("sm:text-sm");
  expect(reauthButton?.className).toContain("max-w-full");
  expect(reauthButton?.className).toContain("text-center");

  // Switching back to Usage restores Usage padding cleanly.
  await click("Usage");
  expect(document.querySelector("[data-provider-usage-accounts]")).toBeNull();
  expect(viewport!.className).toContain("p-4");
});

it("bounds ProviderAccountSwitcher Claude popup viewport height for tall account lists", async () => {
  await act(async () =>
    root.render(
      <ProviderAccountSwitcher
        providers={[claude]}
        activeInstanceId={claude.instanceId}
        activeSwitch={null}
        onSwitchUser={vi.fn()}
        onAddAccount={vi.fn(async () => false)}
      />,
    ),
  );

  const trigger = document.querySelector<HTMLButtonElement>(
    '[data-chat-provider-account-switcher="true"]',
  );
  expect(trigger).not.toBeNull();
  await act(async () => trigger!.click());

  const popup = document.querySelector<HTMLElement>('[data-slot="popover-popup"]');
  const viewport = document.querySelector<HTMLElement>('[data-slot="popover-viewport"]');
  expect(popup?.className).toContain("w-[min(21rem,calc(100vw-1rem))]");
  expect(viewport?.className).toContain(
    "max-h-[min(36rem,calc(100dvh-2rem),var(--available-height,100dvh))]",
  );
  expect(viewport?.className).toContain("overflow-y-auto");
  expect(viewport?.className).toContain("overflow-x-hidden");
});
