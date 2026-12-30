// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderPastAccount,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({ forget: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.forget }));

import { ProviderAccountHistoryPanel } from "./ProviderAccountHistoryPanel";

const environmentId = EnvironmentId.make("env-studio");
const HOUR_MS = 3_600_000;

const past = (
  id: string,
  overrides: Partial<ServerProviderPastAccount> = {},
): ServerProviderPastAccount => ({
  id,
  email: `${id}@example.com`,
  plan: "ChatGPT Plus Subscription",
  windows: [
    { key: "weekly", label: "Weekly", usedPercent: 64, resetAt: Date.now() + 48 * HOUR_MS },
  ],
  usageReportedAt: "2026-12-12T15:04:00.000Z",
  lastSignedInAt: "2026-12-12T15:10:00.000Z",
  ...overrides,
});

const codex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  supportsAccountSwitch: true,
  auth: { status: "authenticated", email: "work@example.com", label: "ChatGPT Pro Subscription" },
  checkedAt: "2026-12-30T12:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  pastAccounts: [past("first"), past("second")],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onSwitchUser = vi.fn();
const close = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.forget.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  onSwitchUser.mockReset();
  close.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (provider: ServerProvider, environment: EnvironmentId | null = environmentId) =>
  act(async () =>
    root.render(
      <ProviderAccountHistoryPanel
        provider={provider}
        environmentId={environment ?? undefined}
        activeSwitch={null}
        onSwitchUser={onSwitchUser}
        close={close}
      />,
    ),
  );

const rows = () => [
  ...document.querySelectorAll<HTMLElement>(
    "[data-provider-current-account], [data-provider-past-account]",
  ),
];
const pastRow = (id: string) =>
  document.querySelector<HTMLElement>(`[data-provider-past-account="${id}"]`)!;
const buttonIn = (parent: ParentNode, name: string) => {
  const button = [...parent.querySelectorAll("button")].find(
    (element) =>
      element.textContent?.trim() === name || element.getAttribute("aria-label")?.startsWith(name),
  );
  if (!button) throw new Error(`Missing button: ${name}`);
  return button;
};
const press = (button: HTMLElement) => act(async () => button.click());

it("lists the account in use first, then the past ones, with every email hidden", async () => {
  await render(codex);
  const [current, first, second] = rows();
  expect(rows()).toHaveLength(3);
  expect(current!.getAttribute("aria-current")).toBe("true");
  expect(current!.textContent).toContain("In use");
  expect(current!.textContent).toContain("ChatGPT Pro");
  expect(first).toBe(pastRow("first"));
  expect(second).toBe(pastRow("second"));
  expect(first!.textContent).toContain("ChatGPT Plus");
  expect(first!.textContent).toContain("Last signed in");
  expect(first!.textContent).toContain("64% used");
  // Not in the text, and not in a label, title or other attribute either.
  expect(container.innerHTML).not.toContain("@example.com");

  await press(buttonIn(first!, "Toggle visibility"));
  await press(buttonIn(first!, "Reveal"));
  expect(first!.textContent).toContain("first@example.com");
  expect(second!.textContent).not.toContain("second@example.com");
});

it("explains on click why a past account can't be used", async () => {
  await render(codex);
  const row = pastRow("first");
  const use = buttonIn(row, "Use account");
  const explanation = document.getElementById(use.getAttribute("aria-controls")!)!;
  // Greyed out, but still a button a finger or a keyboard can reach. The keys
  // themselves are pressed in ProviderAccountHistoryPanel.browser.tsx.
  expect(use.getAttribute("aria-disabled")).toBe("true");
  expect(use.disabled).toBe(false);
  expect(use.tabIndex).toBe(0);
  expect(use.getAttribute("aria-describedby")).toBe(explanation.id);
  expect(explanation.hidden).toBe(true);

  await press(use);
  expect(use.getAttribute("aria-expanded")).toBe("true");
  expect(explanation.hidden).toBe(false);
  expect(explanation.textContent).toMatch(
    /^This is a past account\. Its usage is from when it was last signed in, read on .*12.*\. To use it again, sign in to it\.$/u,
  );
  await press(use);
  expect(explanation.hidden).toBe(true);

  expect(onSwitchUser).not.toHaveBeenCalled();
  expect(fixture.forget).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("shows a limit that has reset since as reset, and a missing reading as missing", async () => {
  await render({
    ...codex,
    pastAccounts: [
      past("reset", {
        windows: [
          { key: "weekly", label: "Weekly", usedPercent: 91, resetAt: Date.now() - HOUR_MS },
          { key: "credits", label: "Credits", usedPercent: null, resetAt: null, detail: "$12" },
        ],
      }),
      past("unread", { windows: [], usageReportedAt: null }),
    ],
  });
  const reset = pastRow("reset");
  expect(reset.textContent).toContain("Reset since last reading");
  expect(reset.textContent).not.toContain("91");
  expect(reset.querySelector('[style*="width"]')).toBeNull();
  expect(reset.textContent).toContain("$12");

  const unread = pastRow("unread");
  expect(unread.textContent).toContain("No usage saved");
  expect(
    document.getElementById(buttonIn(unread, "Use account").getAttribute("aria-controls")!)
      ?.textContent,
  ).toMatch(/^This is a past account, last signed in on .*\. To use it again, sign in to it\.$/u);
});

it("shows the current account alone when the provider names no account", async () => {
  await render({ ...codex, auth: { status: "authenticated" }, pastAccounts: [] });
  expect(rows()).toHaveLength(1);
  expect(rows()[0]!.textContent).toContain("Codex");
  expect(rows()[0]!.textContent).toContain("In use");
  expect(document.body.textContent).not.toContain("Past accounts");
});

it("shows the current account alone on a host that keeps no history", async () => {
  const { pastAccounts: _pastAccounts, ...olderHost } = codex;
  await render(olderHost);
  expect(rows()).toHaveLength(1);
  expect(document.body.textContent).not.toContain("Past accounts");
});

it.each([
  { state: "signed in", auth: codex.auth, label: "Switch user", intent: "choose" },
  { state: "signed out", auth: { status: "unauthenticated" }, label: "Sign in", intent: "sign-in" },
  {
    state: "in need of repair",
    auth: { status: "unknown", recovery: "repair-required" },
    label: "Repair sign-in",
    intent: "reauthenticate",
  },
] as const)("keeps $label for an account that is $state", async ({ auth, label, intent }) => {
  await render({ ...codex, auth });
  await press(buttonIn(container, label));
  expect(close).toHaveBeenCalledOnce();
  expect(onSwitchUser).toHaveBeenCalledExactlyOnceWith(codex.instanceId, intent);
  expect(rows()).toHaveLength(3);
});

it("says so when the app can't sign the provider in, and still lists past accounts", async () => {
  await render({ ...codex, supportsAccountSwitch: false });
  expect(document.body.textContent).toContain(
    "In-app account switching is not supported for this provider.",
  );
  expect(rows()).toHaveLength(3);
});

it("asks before removing a past account, then forgets only that one", async () => {
  await render(codex);
  const row = pastRow("first");
  const remove = buttonIn(row, "Remove the account");
  await press(remove);
  expect(row.textContent).toContain("This only forgets its saved history.");
  expect(document.activeElement?.textContent).toBe("Cancel");
  await press(buttonIn(row, "Cancel"));
  expect(fixture.forget).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(remove);

  await press(remove);
  const confirm = [...row.querySelectorAll("button")].find(
    (button) => button.textContent === "Remove",
  )!;
  await press(confirm);
  expect(fixture.forget).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { instanceId: codex.instanceId, accountId: "first" },
  });
  await render({ ...codex, pastAccounts: [past("second")] });
  expect(rows()).toHaveLength(2);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Codex accounts");
});

it("keeps the account and says so when it couldn't be removed", async () => {
  fixture.forget.mockResolvedValue({ _tag: "Failure" });
  await render(codex);
  const row = pastRow("first");
  const remove = buttonIn(row, "Remove the account");
  await press(remove);
  await press([...row.querySelectorAll("button")].find((b) => b.textContent === "Remove")!);
  expect(row.querySelector('[role="alert"]')?.textContent).toContain("couldn’t be removed");
  expect(document.activeElement).toBe(remove);
  await press(remove);
  expect(row.querySelector('[role="alert"]')).toBeNull();
});

it("offers no removal without a computer to remove it from", async () => {
  await render(codex, null);
  expect(document.querySelector('button[aria-label^="Remove the account"]')).toBeNull();
});
