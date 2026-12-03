// @vitest-environment happy-dom
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { deriveProviderUsageSummaries, ProviderUsageBadgeDetails } from "./ProviderUsageBar";
import { ThreadPausedCard } from "./ThreadPausedCard";

const claude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude_2"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude 2",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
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

it("opens the Claude account list from a paused chat's Switch account", async () => {
  await act(async () =>
    root.render(
      <ThreadPausedCard
        title="Claude 2 stopped"
        note={null}
        detail="Usage limit reached."
        resuming={false}
        disabled={false}
        modelGroups={[]}
        accounts={[]}
        renderAccounts={() => <div data-test-accounts>accounts</div>}
        onResume={() => undefined}
        onSwitchModel={() => undefined}
        onSwitchAccount={() => undefined}
        onDismiss={() => undefined}
        onResetSession={() => undefined}
        fixingWithAi={false}
      />,
    ),
  );
  expect(document.querySelector("[data-test-accounts]")).toBeNull();
  await click("Switch account");
  expect(document.querySelector("[data-test-accounts]")).not.toBeNull();
  expect(document.querySelector('[role="menu"]')).toBeNull();
});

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
  await click("Usage");
  expect(document.querySelector("[data-test-accounts]")).toBeNull();
  expect(document.querySelector("[data-provider-usage-card]")).not.toBeNull();
});
