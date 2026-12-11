// @vitest-environment happy-dom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { providerUsageAccountKey, useProviderUsageStore } from "../../providerUsageStore";
import { ModelPickerContent } from "./ModelPickerContent";

const instanceId = ProviderInstanceId.make("claude_account_2");
const model = {
  slug: "claude-opus-5",
  name: "Claude Opus 5",
  shortName: "Opus 5",
  isCustom: false,
  capabilities: null,
} as const;
const signedIn: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude 2",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", email: "dev@example.test" },
  checkedAt: "2026-08-03T12:00:00.000Z",
  models: [model],
  slashCommands: [],
  skills: [],
};

describe("ModelPickerContent usage", () => {
  let container: HTMLDivElement;
  let root: Root;
  let previousUsage: ReturnType<typeof useProviderUsageStore.getState>["byAccountKey"];

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    previousUsage = useProviderUsageStore.getState().byAccountKey;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useProviderUsageStore.setState({ byAccountKey: previousUsage });
    vi.unstubAllGlobals();
  });

  const render = (provider: ServerProvider, environmentId?: EnvironmentId) =>
    act(async () => {
      root.render(
        <ModelPickerContent
          activeInstanceId={instanceId}
          model={model.slug}
          lockedProvider={null}
          instanceEntries={deriveProviderInstanceEntries([provider])}
          modelOptionsByInstance={new Map([[instanceId, [model]]])}
          terminalOpen={false}
          {...(environmentId ? { environmentId } : {})}
          onInstanceModelChange={() => undefined}
        />,
      );
    });

  it("shows the selected account's usage above its models", async () => {
    const accountKey = providerUsageAccountKey(signedIn);
    expect(accountKey).not.toBeNull();
    useProviderUsageStore.setState({
      byAccountKey: {
        [accountKey!]: {
          accountKey: accountKey!,
          driver: signedIn.driver,
          reportedAt: new Date().toISOString(),
          windows: [
            {
              key: "current_session",
              label: "Session",
              usedPercent: 42,
              resetAt: Date.now() + 3_600_000,
            },
            { key: "seven_day", label: "Weekly", usedPercent: 7, resetAt: Date.now() + 86_400_000 },
          ],
        },
      },
    });
    await render(signedIn);

    const usage = container.querySelector(`[data-model-picker-usage="${instanceId}"]`);
    expect(usage?.textContent).toContain("42%");
    expect(usage?.textContent).toContain("7%");
  });

  it("adds nothing above the list for an account with no reading", async () => {
    useProviderUsageStore.setState({ byAccountKey: {} });
    await render(signedIn);

    expect(container.querySelector("[data-model-picker-usage]")).toBeNull();
  });

  it("scopes persisted usage lookups to the provided environmentId", async () => {
    const macEnv = EnvironmentId.make("env-mac");
    const winEnv = EnvironmentId.make("env-win");
    const macKey = providerUsageAccountKey(signedIn, macEnv)!;
    const winKey = providerUsageAccountKey(signedIn, winEnv)!;
    useProviderUsageStore.setState({
      byAccountKey: {
        [macKey]: {
          accountKey: macKey,
          driver: signedIn.driver,
          reportedAt: new Date().toISOString(),
          windows: [
            {
              key: "current_session",
              label: "Session",
              usedPercent: 18,
              resetAt: Date.now() + 3_600_000,
            },
          ],
        },
        [winKey]: {
          accountKey: winKey,
          driver: signedIn.driver,
          reportedAt: new Date().toISOString(),
          windows: [
            {
              key: "current_session",
              label: "Session",
              usedPercent: 91,
              resetAt: Date.now() + 3_600_000,
            },
          ],
        },
      },
    });

    await render(signedIn, macEnv);
    const macUsage = container.querySelector(`[data-model-picker-usage="${instanceId}"]`);
    expect(macUsage?.textContent).toContain("18%");
    expect(macUsage?.textContent).not.toContain("91%");

    await render(signedIn, winEnv);
    const winUsage = container.querySelector(`[data-model-picker-usage="${instanceId}"]`);
    expect(winUsage?.textContent).toContain("91%");
    expect(winUsage?.textContent).not.toContain("18%");
  });
});
